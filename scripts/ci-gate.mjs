import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import pins from './ci-pins.json' with {type: 'json'};
import matrix from './compatibility.json' with {type: 'json'};
import {compatible, policy, preparedState, projectState} from './upgrade-policy.mjs';
import {rehearse} from './toolchain.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const projects = Object.keys(matrix.projects);

const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const run = (cwd, command, ...args) => execFileSync(command, args, {cwd, stdio: 'inherit'});
const commit = cwd => execFileSync('git', ['rev-parse', 'HEAD'], {cwd, encoding: 'utf8'}).trim();

export function checkRelease(manifest, revisions, registry) {
    compatible(manifest);
    for (const name of ['medol', 'generator']) {
        assert.equal(manifest.sources[name].commit, revisions[name], name + ' commit mismatch');
    }
    if (registry) {
        assert.equal(manifest.distribution, 'registry');
        assert.equal(manifest.registry, registry);
    } else {
        assert.equal(manifest.distribution, 'local');
    }
}

// Only disposable archives may consume the reviewed launcher transition.
export function checkReview(review, launcher) {
    for (const target of Object.values(review.targets)) {
        assert.deepEqual(target.create, [], 'Unexpected generated additions');
        assert.deepEqual(target.delete, [], 'Unexpected generated removals');
        for (const file of target.update) {
            assert.match(file, /(?:^|\/)\.medol\/generation\/[\w-]+\.json$/, 'Generated content changed: ' + file);
        }
    }
    if (!review.conflicts.length) return;
    const [entry] = review.conflicts;
    assert.ok(review.conflicts.length === 1 && entry.kind === 'launcher' && entry.target === 'launcher'
        && entry.name === 'medol' && entry.local === pins.launcher.from && entry.generated === pins.launcher.to
        && entry.generated === launcher.sha256 && entry.decision === null, 'Unapproved upgrade conflict');
    entry.decision = 'replace';
}

export function verifySeed(dir) {
    const seed = 'federation-learning-platform/federation-learning-support/src/main/resources/dictionary/bootstrap/dictionary-seed.json';
    const record = json(path.join(dir, '.medol/baselines/axon5.json')).files[seed];
    const packaged = fs.readFileSync(path.join(dir, seed));
    const dictionaries = json(path.join(dir, 'dictionary-init/dictionaries.json')).dictionaries.map(item => ({
        ...item, values: item.values.filter(value => value.active !== false)
    }));
    const expected = sha(JSON.stringify({dictionaries}, null, 2) + '\n');
    assert.equal(sha(packaged), record.sha256, 'Packaged dictionary drift');
    assert.ok(['generated', 'keep'].includes(record.kind));
    assert.equal(record.kind === 'keep' ? record.generated : record.sha256, expected, 'Candidate dictionary drift');
    console.log('Dictionary ownership', record.kind);
    return record.kind;
}

function regress(name, file, manifest) {
    const source = path.resolve(root, '..', name);
    assert.equal(commit(source), pins[name], name + ' commit mismatch');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), name + '-gate-'));
    try {
        const archive = path.join(dir, 'source.tar');
        run(source, 'git', 'archive', '--output', archive, pins[name]);
        run(dir, 'tar', '-xf', archive);
        fs.unlinkSync(archive);
        const medol = (...args) => run(dir, './medol', ...args);
        const lock = () => json(path.join(dir, '.medol/medol.lock'));
        const targets = lock().targets;
        const before = projectState(dir, name, manifest).fingerprint;
        rehearse(dir, file);
        medol('upgrade', '--prepare');
        const reviewFile = path.join(dir, '.medol/upgrade/review.json');
        const review = json(reviewFile);
        checkReview(review, manifest.launcher);
        fs.writeFileSync(reviewFile, JSON.stringify(review, null, 2));
        const prepared = preparedState(dir, name, manifest);
        medol('upgrade', '--apply');
        const current = lock();
        assert.deepEqual(current.targets, targets);
        assert.deepEqual({...current.tools.release, images: current.tools.images}, manifest);
        assert.equal(sha(fs.readFileSync(path.join(dir, 'medol'))), manifest.launcher.sha256);
        medol('doctor');
        const after = projectState(dir, name, manifest).fingerprint;
        const result = {targets, before, prepared, after, status: 'passed'};
        if (name === 'medical-imaging') {
            run(dir, 'bash', 'scripts/generate-baseline.sh', '--check');
            return result;
        }
        const model = path.join(dir, '.medol/codegen-model.json');
        const modelBefore = sha(fs.readFileSync(model));
        medol('export');
        assert.equal(sha(fs.readFileSync(model)), modelBefore, 'Non-repeatable project export');
        medol('check');
        run(dir, process.execPath, '--test', 'dictionary-init/init-dictionaries.test.mjs');
        return {...result, dictionary: verifySeed(dir)};
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
}

export function platformImage(image, index, platform) {
    const matches = index.manifests.filter(m => m.platform?.os + '/' + m.platform?.architecture === platform);
    assert.equal(matches.length, 1, 'Expected a single image for ' + platform);
    assert.match(matches[0].digest, /^sha256:[a-f0-9]{64}$/);
    return image.split('@')[0] + '@' + matches[0].digest;
}

function smoke(manifest) {
    // Classic Docker cannot store two architectures at the same index digest.
    const native = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
    for (const platform of manifest.platforms) {
        for (const [key, image] of Object.entries(manifest.images)) {
            const arch = platform === 'linux/amd64' ? 'x64' : 'arm64';
            const revision = manifest.sources[key === 'generatorImage' ? 'generator' : 'medol'].commit;
            const probe = {editorImage: 'vite.config.ts', exporterImage: 'scripts/project.mjs',
                generatorImage: '/usr/local/bin/gen'}[key];
            const pull = manifest.distribution === 'registry' ? 'always' : 'never';
            const ref = platform === native || manifest.distribution === 'local' ? image
                : platformImage(image, JSON.parse(execFileSync('docker', ['buildx', 'imagetools', 'inspect', '--raw', image])), platform);
            const id = execFileSync('docker', ['create', '--platform', platform, '--pull', pull, '--entrypoint', 'node', ref,
                '-e', 'if(process.arch!==process.argv[1]) process.exit(1); require("fs").accessSync(process.argv[2])', arch, probe],
            {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']}).trim();
            try {
                const label = execFileSync('docker', ['inspect', '--format',
                    '{{index .Config.Labels "org.opencontainers.image.revision"}}', id], {encoding: 'utf8'}).trim();
                assert.equal(label, revision, 'Unexpected image source');
                run(root, 'docker', 'start', '-a', id);
                assert.equal(execFileSync('docker', ['wait', id], {encoding: 'utf8'}).trim(), '0', key + ' failed on ' + platform);
            } finally {
                run(root, 'docker', 'rm', '-f', id);
            }
        }
    }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [mode, file, report, registry] = process.argv.slice(2);
    if (!['local', 'registry'].includes(mode) || !report || (mode === 'registry') !== Boolean(registry)) {
        throw Error('Expected local MANIFEST REPORT or registry MANIFEST REPORT REGISTRY');
    }
    assert.ok(!fs.existsSync(report), 'Use a fresh report path');
    const raw = fs.readFileSync(file);
    const original = sha(raw);
    const manifest = JSON.parse(raw);
    const revisions = {medol: pins.medol, generator: commit(root)};
    assert.equal(commit(path.resolve(root, '../medol')), pins.medol);
    checkRelease(manifest, revisions, registry);
    smoke(manifest);
    if (process.env.GITHUB_ACTIONS === 'true' && registry === 'ghcr.io/medol-labs') {
        run(root, 'docker', 'logout', 'ghcr.io');
    }
    const results = {};
    for (const name of projects) results[name] = {commit: pins[name], ...regress(name, file, manifest)};
    assert.equal(sha(fs.readFileSync(file)), original, 'Manifest changed during gate');
    const rehearsal = registry?.startsWith('localhost:');
    fs.writeFileSync(report, JSON.stringify({schemaVersion: matrix.gate, policy, status: 'passed',
        mode: rehearsal ? 'rehearsal' : mode, revisions, projects: results,
        platforms: manifest.platforms, manifestSha256: original}, null, 2) + '\n', {flag: 'wx'});
}
