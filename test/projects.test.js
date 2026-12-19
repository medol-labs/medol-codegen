const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

function workspace(t) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-'));
    t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
    const read = file => fs.readFileSync(path.join(cwd, file), 'utf8');
    const write = (file, data) => fs.writeFileSync(path.join(cwd, file), data, {mode: 0o755});
    const run = (script, ...args) => spawnSync(process.execPath,
        [path.join(__dirname, '../scripts', script + '.mjs'), ...args], {
            cwd, encoding: 'utf8', env: {...process.env, PATH: cwd + ':' + process.env.PATH},
        });
    const projects = ['a', 'b'].map(id => ({id, directory: id + ' project'}));
    for (const {directory} of projects) {
        fs.mkdirSync(path.join(cwd, directory, '.medol'), {recursive: true});
        write(directory + '/.medol/medol.lock', '{}');
        write(directory + '/.medol/medol.yml', 'toolchain:\n  generatorImage: gen:v1 # local\n  editorImage: edit:v1\n  exporterImage: export:v1\nname: sample\n');
        write(directory + '/medol', '#!/bin/sh\necho "$@" >> called\n');
    }
    write('inventory.json', JSON.stringify({schemaVersion: 1, projects}));
    return {read, write, run, cwd};
}

function releaseFixture(t) {
    const fixture = workspace(t);
    const {cwd, write, run} = fixture;
    const git = (...args) => {
        const result = spawnSync('git', args, {cwd, encoding: 'utf8'});
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    };
    const launcher = fs.readFileSync(path.resolve(__dirname, '../.generator/common/templates/workspace/medol.tpl'));
    for (const name of ['.generator/common/core/toolchain-release.js', '.generator/common/templates/workspace/medol.tpl',
        'scripts/project.mjs', 'src/lib/a.ts', 'public/file', 'templates/file', 'package-lock.json', 'package.json',
        'Dockerfile.project', 'Dockerfile.project.dockerignore', 'Dockerfile.codegen', '.dockerignore',
        'gen.sh', 'update-codegen-model.js', 'init-workspace.js', 'sync-release-support.js', 'index.html', 'tsconfig.json', 'vite.config.ts']) {
        fs.mkdirSync(path.dirname(path.join(cwd, name)), {recursive: true});
        write(name, name.endsWith('medol.tpl') ? launcher : 'committed');
    }
    write('b project/medol', launcher);
    git('init', '-q');
    git('add', '-f', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'source');
    write('gen.sh', 'dirty');
    write('.generator/common/core/untracked', 'dirty');
    const release = (out, ...args) => run('toolchain', 'release', 'v2', out, '--medol', cwd, '--generator', cwd, ...args);
    const publish = (out, ...args) => release(out, '--registry', 'registry:5000/team', '--push', ...args);
    write('docker', `#!/bin/sh
set -eu
if [ "$2" = imagetools ]; then
    if [ "$4" = --raw ]; then
        echo '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}'
        exit 0
    fi
    if [ -f "${cwd}/taken" ]; then exit 0; fi
    echo 'manifest unknown' >&2
    exit 1
fi
echo "$@" >> "${cwd}/calls"
if [ -f gen.sh ]; then
    test "$(cat gen.sh)" = committed
    test ! -e .generator/common/core/untracked
fi
if [ "$3" = --push ]; then
    echo '{"containerimage.digest":"sha256:${'f'.repeat(64)}"}' > "$7"
fi
`);
    return {...fixture, publish, release, commit: git('rev-parse', 'HEAD')};
}

test('release requires all three snapshots, pins pushed digests, and stages only selected projects', t => {
    const {run, read, write, publish, commit, release} = releaseFixture(t);
    const result = publish('release.json', '--platform', 'linux/amd64,linux/arm64');
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(read('release.json'));
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.sources.generator.commit, commit);
    assert.equal(manifest.sources.medol.commit, commit);
    assert.equal(manifest.launcher.version, 2);
    assert.equal(read('calls').trim().split('\n').length, 3);
    assert.match(read('calls'), /--platform linux\/amd64,linux\/arm64/);
    assert.notEqual(publish('release.json').status, 0);
    assert.equal(release('dev.json').status, 0);
    const command = ['inventory.json', 'stage', '--project', 'b', '--release', 'dev.json'];
    const file = 'b project/.medol/medol.yml';
    const before = read(file);
    assert.equal(run('projects', ...command, '--dry-run').status, 0);
    assert.equal(read(file), before);
    assert.equal(run('projects', ...command).status, 0);
    assert.equal(read('a project/.medol/medol.yml'), before);
    assert.match(read(file), /medol-codegen:v2 # local/);
    assert.equal(read('b project/.medol/medol.lock'), '{}');
    write(file, before + 'toolchain:\n');
    assert.notEqual(run('projects', ...command).status, 0);
    assert.equal(read(file), before + 'toolchain:\n');
    write(file, before.replace('  editorImage:', '  editorImage:edit:v0\n  editorImage:'));
    assert.notEqual(run('projects', ...command).status, 0);
});

test('fleet separates review from apply, checks IDs first and reports partial failures', t => {
    const {run, read, write, cwd} = workspace(t);
    const fleet = (...args) => run('projects', 'inventory.json', ...args);
    assert.notEqual(fleet('apply', '--project', 'b', '--project', 'missing').status, 0);
    assert.ok(!fs.existsSync(path.join(cwd, 'b project/called')));
    write('a project/medol', '#!/bin/sh\nexit 3\n');
    assert.equal(fleet('verify', '--report', 'report.json').status, 1);
    assert.deepEqual(JSON.parse(read('report.json')).results, [{id: 'a', status: 3}, {id: 'b', status: 0}]);
    for (const action of ['export', 'review', 'apply']) assert.equal(fleet(action, '--project', 'b').status, 0);
    assert.equal(read('b project/called'), 'verify\nexport --upgrade\nupgrade --review\nupgrade --apply\n');
});

test('failed, repeated or incomplete registry builds cannot produce a usable release', t => {
    const {publish, release, cwd, write, read} = releaseFixture(t);
    const missing = file => assert.ok(!fs.existsSync(path.join(cwd, file)), file);
    assert.equal(publish('preview.json', '--dry-run').status, 0);
    missing('calls');
    missing('preview.json');
    assert.notEqual(release('local.json', '--platform', 'linux/amd64,linux/arm64').status, 0);
    write('taken', '');
    assert.match(publish('taken.json').stderr, /already exists/);
    missing('calls');
    missing('taken.json');
    fs.unlinkSync(path.join(cwd, 'taken'));
    const mock = read('docker');
    write('docker', mock.replace('echo "$@"', 'case "$5" in *medol-project*) exit 23;; esac\necho "$@"'));
    assert.notEqual(publish('partial.json').status, 0);
    assert.match(read('partial.json.partial'), /exporterImage/);
    missing('partial.json');
    assert.match(publish('partial.json').stderr, /pending build/);
    write('docker', mock.replace('f'.repeat(64), 'bad'));
    assert.match(publish('bad.json').stderr, /Missing registry digest/);
    missing('bad.json');
    write('docker', mock.replace('arm64', 'other'));
    assert.match(publish('index.json', '--platform', 'linux/amd64,linux/arm64').stderr, /index missing/);
    missing('index.json');
});

test('staging validates the full release before touching the project and refuses digest downgrades', t => {
    const {publish, release, run, read, write} = releaseFixture(t);
    assert.equal(publish('release.json', '--platform', 'linux/amd64,linux/arm64').status, 0);
    const file = 'b project/.medol/medol.yml';
    const before = read(file);
    const stage = () => run('toolchain', 'stage', 'b project', 'candidate.json');
    for (const mutate of [
        r => { r.images.generatorImage = 'registry:5000/team/medol-codegen:v2'; },
        r => { r.images.editorImage = r.images.generatorImage; },
        r => { r.images.exporterImage = r.images.exporterImage.replace('f'.repeat(64), 'a'.repeat(64)); },
        r => { r.sources.medol.commit = 'main'; },
        r => { r.contracts.projectLockVersion = 100; },
        r => { r.launcher.minimumCompatibleVersion = 42; },
        r => { r.launcher.sha256 = 'invalid'; }
    ]) {
        const candidate = JSON.parse(read('release.json'));
        mutate(candidate);
        write('candidate.json', JSON.stringify(candidate));
        assert.notEqual(stage().status, 0);
        assert.equal(read(file), before);
    }
    write('candidate.json', read('release.json'));
    const launcher = read('b project/medol');
    write('b project/medol', launcher + '# local change\n');
    assert.match(stage().stderr, /Local launcher changes/);
    assert.equal(read(file), before);
    write('b project/medol', launcher);
    assert.notEqual(stage().status, 0);
    assert.equal(read(file), before);
    assert.equal(release('local.json').status, 0);
    write('candidate.json', read('local.json'));
    assert.equal(stage().status, 0);
    const staged = read(file);
    assert.equal(stage().status, 0);
    assert.equal(read(file), staged);
    write('b project/.medol/medol.lock', JSON.stringify({tools: {release: {distribution: 'registry'}}}));
    assert.match(stage().stderr, /downgrade/);
    assert.equal(read(file), staged);
});

test('registry gate binds both tested revisions, registry and both architectures', async t => {
    const {checkRelease} = await import('../scripts/ci-gate.mjs');
    const {read, publish, commit, release} = releaseFixture(t);
    const registry = 'registry:5000/team';
    const revisions = {generator: commit, medol: commit};
    assert.equal(publish('both.json', '--platform', 'linux/arm64,linux/amd64').status, 0);
    const both = JSON.parse(read('both.json'));
    checkRelease(both, revisions, registry);
    assert.throws(() => checkRelease(both, revisions, 'another.team'));
    for (const key of Object.keys(revisions)) {
        assert.throws(() => checkRelease(both, {...revisions, [key]: 'b'.repeat(40)}, registry), /commit mismatch/);
    }
    assert.throws(() => checkRelease({...both, platforms: ['linux/amd64']}, revisions, registry));
    assert.equal(release('local.json').status, 0);
    const local = JSON.parse(read('local.json'));
    checkRelease(local, revisions);
    assert.throws(() => checkRelease(local, revisions, registry));
});

test('downstream rehearsal accepts only pinned launcher replacement and provenance refresh', async () => {
    const {checkReview} = await import('../scripts/ci-gate.mjs');
    const {launcher} = require('../scripts/ci-pins.json');
    const candidate = {sha256: launcher.to};
    const entry = {target: 'launcher', name: 'medol', kind: 'launcher', decision: null,
        local: launcher.from, generated: launcher.to};
    const targets = {axon5: {update: ['backend/.medol/generation/axon5.json'], create: [], delete: []}};
    const review = {targets, conflicts: [{...entry}]};
    checkReview(review, candidate);
    assert.equal(review.conflicts[0].decision, 'replace');
    checkReview({targets, conflicts: []}, candidate);
    for (const change of [{kind: 'generated'}, {local: 'other'}, {generated: 'other'}, {decision: 'keep'}]) {
        assert.throws(() => checkReview({targets, conflicts: [{...entry, ...change}]}, candidate), /Unapproved/);
    }
    assert.throws(() => checkReview({targets, conflicts: [entry, entry]}, candidate));
    for (const key of ['update', 'create', 'delete']) {
        const changed = structuredClone(targets);
        changed.axon5[key].push('src/Adapter.kt');
        assert.throws(() => checkReview({targets: changed, conflicts: []}, candidate));
    }
});

test('dictionary gate verifies both the retained file and the freshly generated seed', async t => {
    const {verifySeed} = await import('../scripts/ci-gate.mjs');
    const {cwd, write} = workspace(t);
    const hash = data => require('node:crypto').createHash('sha256').update(data).digest('hex');
    const seed = 'federation-learning-platform/federation-learning-support/src/main/resources/dictionary/bootstrap/dictionary-seed.json';
    for (const dir of [path.dirname(seed), '.medol/baselines', 'dictionary-init']) fs.mkdirSync(path.join(cwd, dir), {recursive: true});
    const generated = JSON.stringify({dictionaries: [{values: []}]}, null, 2) + '\n';
    const retained = '{"dictionaries":[]}';
    write(seed, retained);
    write('dictionary-init/dictionaries.json', '{"dictionaries":[{"values":[{"active":false}]}]}');
    const record = {kind: 'keep', sha256: hash(retained), generated: hash(generated)};
    write('.medol/baselines/axon5.json', JSON.stringify({files: {[seed]: record}}));
    assert.equal(verifySeed(cwd), 'keep');
    write(seed, generated);
    assert.throws(() => verifySeed(cwd), /Packaged dictionary drift/);
    write(seed, retained);
    write('dictionary-init/dictionaries.json', retained);
    assert.throws(() => verifySeed(cwd), /Candidate dictionary drift/);
});

test('foreign platform smoke selects only an unambiguous child of the pinned index', async () => {
    const {platformImage} = await import('../scripts/ci-gate.mjs');
    const parent = 'localhost:5000/team/editor@sha256:' + 'a'.repeat(64);
    const child = {platform: {os: 'linux', architecture: 'arm64'}, digest: 'sha256:' + 'b'.repeat(64)};
    const index = {manifests: [{platform: {os: 'unknown', architecture: 'unknown'}}, child]};
    assert.equal(platformImage(parent, index, 'linux/arm64'), 'localhost:5000/team/editor@' + child.digest);
    assert.throws(() => platformImage(parent, index, 'linux/amd64'));
    assert.throws(() => platformImage(parent, {manifests: [child, child]}, 'linux/arm64'));
    assert.throws(() => platformImage(parent, {manifests: [{...child, digest: 'tag'}]}, 'linux/arm64'));
});

async function downstream(t) {
    const {policy, projectState} = await import('../scripts/upgrade-policy.mjs');
    const {cwd, run, read, write, publish, commit} = releaseFixture(t);
    assert.equal(publish('release.json', '--platform', 'linux/amd64,linux/arm64').status, 0);
    const manifest = JSON.parse(read('release.json'));
    const {images, ...release} = manifest;
    const id = 'medical-imaging';
    const dir = path.join(cwd, 'b project');
    const git = (...args) => require('node:child_process').execFileSync('git',
        ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args],
        {cwd: dir, encoding: 'utf8'}).trim();
    git('init', '-q');
    write('docker', '#!/bin/sh\nexit 0\n');
    const targets = ['axon5', 'refine'];
    const original = {schema: 1, medol: '0.1.0', generator: '1.0.0'};
    const put = (name, data) => write('b project/.medol/' + name, JSON.stringify(data, null, 2));
    const save = () => {
        git('add', '.');
        git('commit', '-qm', 'fixture');
        return git('rev-parse', 'HEAD');
    };
    put('medol.lock', {version: 2, targets, tools: original});
    fs.mkdirSync(path.join(dir, '.medol/baselines'));
    for (const target of targets) put('baselines/' + target + '.json', {version: 1, target, files: {}});
    write('b project/.medol/source.medol', 'context Sample {}');
    put('codegen-model.json', {});
    const base = save();
    const fingerprint = () => projectState(dir, id, manifest).fingerprint;
    const before = fingerprint();
    const entry = {targets, commit: base, before, prepared: 'c'.repeat(64), after: '0'.repeat(64), status: 'passed'};
    const gate = {schemaVersion: 2, policy, mode: 'registry', status: 'passed', platforms: manifest.platforms,
        manifestSha256: require('node:crypto').createHash('sha256').update(read('release.json')).digest('hex'),
        revisions: {medol: commit, generator: commit}, projects: {
            [id]: entry, 'federation-learning': {...entry, targets: ['axon5', 'operations', 'refine'], commit}
        }};
    const writeGate = (value = gate) => write('gate.json', JSON.stringify(value));
    const cli = (command, ...args) => run('toolchain', command, 'b project', 'release.json', '--gate', 'gate.json', ...args);
    const success = (command, ...args) => {
        const result = cli(command, ...args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    };
    writeGate();
    const apply = () => {
        success('stage');
        const tools = {...original, release, images, exporter: release.sources.medol.sha256, sha256: release.sources.generator.sha256};
        put('medol.lock', {version: 2, targets, tools});
        put('upgrade.json', {version: 1, tools, previous: original});
        entry.after = fingerprint();
        writeGate();
    };
    return {cwd, manifest, gate, writeGate, cli, success, apply, save, git, run, read, write, put, fingerprint, before, base};
}

test('candidate admission rejects missing, incomplete, stale and unrelated evidence before writing', async t => {
    const {gate, writeGate, cli, success, git, run, put} = await downstream(t);
    assert.match(run('toolchain', 'stage', 'b project', 'release.json').stderr, /requires --gate/);
    for (const mutate of [
        g => {g.mode = 'rehearsal';}, g => {g.policy.sha256 = 'stale';}, g => {g.schemaVersion = 1;},
        g => {g.status = 'failed';}, g => {g.revisions.generator = 'new';}, g => {g.platforms.pop();},
        g => {g.manifestSha256 = 'other';}, g => {delete g.projects['federation-learning'];},
        g => {g.projects['federation-learning'].status = 'failed';},
        g => {g.projects['medical-imaging'].before = 'b'.repeat(64);},
        g => {g.projects['medical-imaging'].commit = 'a'.repeat(40);},
        g => {g.projects['medical-imaging'].targets.pop();}
    ]) {
        const invalid = structuredClone(gate);
        mutate(invalid);
        writeGate(invalid);
        assert.notEqual(cli('stage').status, 0);
        assert.equal(git('status', '--porcelain'), '');
    }
    writeGate();
    assert.match(cli('stage', '--project', 'federation-learning').stderr, /identity/);
    assert.match(success('stage', '--dry-run'), /Admitted medical-imaging/);
    assert.equal(git('status', '--porcelain'), '');
    put('medol.lock', {version: 5});
    assert.match(cli('stage').stderr, /Dirty/);
});

test('rollback previews a verified inverse, rejects stale plans and preserves later business commits', async t => {
    const {success, cli, apply, git, save, read, write, fingerprint, before} = await downstream(t);
    apply();
    success('verify-upgrade');
    const args = ['--commit', save()];
    const preview = () => JSON.parse(success('rollback', ...args)).plan;
    const first = preview();
    assert.equal(git('status', '--porcelain'), '');
    write('b project/adapter.kt', 'business change');
    assert.match(cli('rollback', ...args).stderr, /Dirty/);
    const latest = save();
    assert.match(cli('rollback', ...args, '--apply', first).stderr, /Stale rollback/);
    const next = preview();
    write('docker', '#!/bin/sh\nexit 2\n');
    assert.notEqual(cli('rollback', ...args, '--apply', next).status, 0);
    assert.equal(git('status', '--porcelain'), '');
    write('docker', '#!/bin/sh\nexit 0\n');
    success('rollback', ...args, '--apply', next);
    assert.equal(fingerprint(), before);
    assert.equal(git('rev-parse', 'HEAD'), latest);
    assert.match(git('diff', '--cached', '--name-only'), /medol.lock/);
    assert.equal(read('b project/adapter.kt'), 'business change');
    assert.notEqual(cli('rollback', ...args, '--apply', next).status, 0);
});

test('mixed business and tool changes cannot be admitted or rolled back', async t => {
    const {apply, cli, save, write, git} = await downstream(t);
    apply();
    write('b project/adapter.kt', 'manual changes');
    assert.match(cli('verify-upgrade').stderr, /Unrelated/);
    assert.match(cli('rollback', '--commit', save()).stderr, /Unrelated/);
    assert.equal(git('status', '--porcelain'), '');
});

test('incompatible installations and changed review decisions block application', async t => {
    const {cwd, success, cli, manifest, write, read, put, gate, writeGate, fingerprint} = await downstream(t);
    const {preparedState} = await import('../scripts/upgrade-policy.mjs');
    success('stage');
    const original = JSON.parse(read('b project/.medol/medol.lock'));
    put('medol.lock', {...original, tools: {...original.tools, generator: '100.0.0'}});
    assert.throws(fingerprint, /Unsupported MEDOL/);
    put('medol.lock', original);
    const dir = path.join(cwd, 'b project');
    fs.mkdirSync(path.join(dir, '.medol/upgrade'));
    write('b project/.git/info/exclude', '.medol/upgrade/\n');
    const {images, ...release} = manifest;
    const review = {tools: {images, release}, conflicts: [{decision: 'replace'}]};
    put('upgrade/review.json', review);
    gate.projects['medical-imaging'].prepared = preparedState(dir, 'medical-imaging', manifest);
    writeGate();
    review.conflicts[0].decision = 'keep';
    put('upgrade/review.json', review);
    assert.match(cli('apply-upgrade').stderr, /Review differs/);
    assert.deepEqual(JSON.parse(read('b project/.medol/medol.lock')), original);
});

test('fleet enforces registry gates and rejects the legacy apply shortcut', async t => {
    const {run, write} = await downstream(t);
    write('inventory.json', JSON.stringify({schemaVersion: 1, projects: [{id: 'medical-imaging', directory: 'b project'}]}));
    const fleet = (...args) => run('projects', 'inventory.json', ...args);
    assert.notEqual(fleet('stage', '--release', 'release.json').status, 0);
    assert.equal(fleet('stage', '--release', 'release.json', '--gate', 'gate.json').status, 0);
    assert.match(fleet('apply').stderr, /Use apply-upgrade/);
});
