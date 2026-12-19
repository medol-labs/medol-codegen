const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {plan, run, apply} = require('../.generator/common/core/project-generation');
const {spawnSync} = require('node:child_process');
const {sha256} = require('../.generator/common/core/generation-provenance');

test('workspace launcher uses pinned tools until explicit upgrade and mounts previews read-only', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    require('../.generator/common/core/workspace-templates').writeInitialWorkspaceFiles(root);
    fs.writeFileSync(path.join(root, 'docker'), '#!/bin/sh\necho "$@"\n', {mode: 0o755});
    fs.writeFileSync(path.join(root, '.medol/medol.lock'), JSON.stringify({
        tools: {images: {generatorImage: 'generator:old', exporterImage: 'exporter:old'}}
    }, null, 2));
    const launch = (...args) => {
        const result = spawnSync('./medol', args, {cwd: root, env: {...process.env, PATH: root + ':' + process.env.PATH}, encoding: 'utf8'});
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
    };
    assert.match(launch('doctor'), /workspace:ro generator:old gen doctor/);
    assert.match(launch('export'), /workspace:rw exporter:old export/);
    assert.match(launch('export', '--upgrade'), /medol-export:p1\.2 export/);
    assert.match(launch('upgrade', '--dry-run'), /workspace:ro medol-codegen:p3\.3 gen upgrade --dry-run/);
    assert.match(launch('diff', '--base', 'before.json'), /workspace:ro generator:old gen diff --base before.json/);
    assert.match(launch('diff', '--upgrade', '--base', 'before.json'), /workspace:ro medol-codegen:p3\.3 gen diff/);
    assert.match(launch('verify'), /workspace:ro generator:old gen verify/);
    assert.match(launch('ownership', 'test.txt'), /workspace:ro generator:old gen ownership test.txt/);
});

function temp(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-test-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    return dir;
}

function write(dir, name, text) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
}

test('documentation refresh tracks generated output but preserves authored files', t => {
    const root = temp(t);
    const cli = path.resolve(__dirname, '../gen.sh');
    const execute = () => run(root, 'generate', false, cli);
    const read = file => fs.readFileSync(path.join(root, file), 'utf8');
    write(root, '.medol/medol.yml', 'generators:\n  docs:\n    mode: documentation\n    kinds: [prd, test-outline]\n');
    write(root, '.medol/source.medol', 'source');
    write(root, '.medol/codegen-model.json', JSON.stringify({domain: 'Sales', contexts: [{name: 'Orders'}],
        slices: [{id: 'slice-1', context: 'Orders', name: 'CreateOrder', title: 'Create Order'}],
        metadata: {schemaVersion: 1, medolVersion: '1.0.0', exporterSha256: sha256('tool'),
            source: {sha256: sha256('source')}, dependencies: {'.medol/source.medol': sha256('source')}}}));
    write(root, 'docs/manual/notes.md', 'human');
    write(root, 'operations/config/dev.private.yml', 'not: [valid');
    execute();
    const first = read('.medol/baselines/docs.json');
    assert.doesNotMatch(first, /dev.private/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'docs/generated')).sort(),
        ['documentation.json', 'prd-use-cases.json', 'prd.md', 'test-outline.md']);
    const {parseSimpleYaml} = require('../.generator/common/core/medol-workspace');
    assert.deepEqual(parseSimpleYaml('kinds:\n  - prd\n  - test-outline').kinds, ['prd', 'test-outline']);
    execute();
    assert.equal(read('.medol/baselines/docs.json'), first);
    write(root, 'docs/generated/prd.md', 'local change');
    assert.throws(execute, /conflict/i);
    assert.equal(read('docs/generated/prd.md'), 'local change');
    assert.equal(read('docs/manual/notes.md'), 'human');
});

test('requirements and simulation drafts share spec IDs and preserve authored cases', async t => {
    const root = temp(t);
    const cli = path.resolve(__dirname, '../gen.sh');
    const read = file => fs.readFileSync(path.join(root, file), 'utf8');
    write(root, '.medol/medol.yml', 'generators:\n  docs:\n    mode: requirements\n  simulation:\n    mode: drafts\n');
    write(root, '.medol/source.medol', 'source');
    write(root, 'simulation.config.json', '{"maxScenarios":1}');
    write(root, 'simulation/cases/approved/manual.json', 'unchanged');
    const command = {id: 'command-1', title: 'Place Order', name: 'PlaceOrder', type: 'COMMAND', fields: []};
    const specs = ['a', 'b'].map(id => ({id, title: 'Invalid order', when: [command],
        then: {title: 'Rejected', outcome: 'REJECT', description: 'Invalid quantity'}}));
    specs[1].then = {title: 'Error', outcome: 'ERROR', description: 'Store unavailable'};
    const model = {
        userJourneys: [{name: 'Checkout', stages: [{id: 'one', name: 'Review'}, {id: 'two', name: 'Order'}],
            transitions: [{source: 'one', target: 'two', condition: 'Stock available'}]}],
        domain: 'Orders', contexts: [{name: 'Sales'}], slices: [{id: 'slice-1', context: 'Sales', name: 'PlaceOrder',
            title: 'Place Order', commands: [command], specifications: specs}],
        metadata: {schemaVersion: 1, medolVersion: '1.0.0', exporterSha256: sha256('tool'),
            source: {sha256: sha256('source')}, dependencies: {'.medol/source.medol': sha256('source')}}
    };
    write(root, '.medol/codegen-model.json', JSON.stringify(model));
    run(root, 'generate', false, cli);
    const file = 'simulation/cases/generated/model-drafts.json';
    const drafts = JSON.parse(read(file));
    const catalog = JSON.parse(read('simulation/cases/generated/model-journeys.json'));
    assert.deepEqual(catalog.journeys, model.userJourneys);
    assert.equal(catalog.slices[0].commands[0].id, command.id);
    const scenarios = JSON.parse(read('simulation/cases/generated/model-scenarios.json'));
    const {checkCases} = await import('../.generator/simulation/app/case-design.mjs');
    checkCases(drafts, {draft: true, model: scenarios});
    assert.throws(() => checkCases(drafts), /approval/);
    const explicit = drafts.cases.filter(item => item.sourceSpecificationId);
    assert.deepEqual(explicit.map(item => item.sourceSpecificationId), ['a', 'b']);
    assert.equal(explicit[0].assertions[0].reason, 'Invalid quantity');
    assert.equal(explicit[1].steps[0].expectedError, 'Store unavailable');
    assert.deepEqual(explicit[1].assertions, []);
    assert.ok(explicit[1].reviewIssues.some(issue => issue.includes('Store unavailable')));
    assert.match(read('docs/generated/requirements.md'), /Review -> Order: Stock available/);
    assert.match(read('docs/generated/requirements.md'), /ERROR: Store unavailable/);
    assert.match(read('docs/generated/requirements.md'), /Invalid order \(b\)/);
    assert.equal(read('simulation/cases/approved/manual.json'), 'unchanged');
    assert.equal(fs.existsSync(path.join(root, 'simulation/src')), false);
    run(root, 'doctor', false, cli);
    write(root, file, '{}');
    assert.throws(() => run(root, 'doctor', false, cli), /Drift/);
});

test('protect extensions, detect drift and stale generated files', t => {
    const root = temp(t);
    const stage = temp(t);
    const component = 'src/main/kotlin/org/domain/Override.kt';
    for (const name of [component, 'pom.xml', 'context/A.kt', 'custom/index.ts']) {
        write(root, name, 'local');
        write(stage, name, 'new');
    }
    const prior = {'context/A.kt': {sha256: sha256('old')}};
    assert.deepEqual(plan(root, stage, prior).changes.map(c => c.action), ['conflict', 'conflict']);
    fs.unlinkSync(path.join(stage, 'context/A.kt'));
    assert.equal(plan(root, stage, prior).changes[0].action, 'conflict');
    write(root, 'context/A.kt', 'old');
    assert.equal(plan(root, stage, prior).changes[0].action, 'delete');
    assert.throws(() => plan(root, stage, {'../unsafe': {}}), /Invalid project path/);
    fs.symlinkSync(stage, path.join(root, 'linked'));
    assert.throws(() => plan(root, stage, {'linked/file': {}}), /Symlink/);
});

test('an explicitly accepted release candidate can rejoin generation across different timestamps', t => {
    const root = temp(t);
    const stage = temp(t);
    const name = 'app/.medol/generation/backend.json';
    const previous = {[name]: {kind: 'keep', sha256: sha256('prior')}};
    const local = JSON.stringify({generatedAt: 'preview', model: 'same'});
    write(root, name, local);
    write(stage, name, JSON.stringify({generatedAt: 'apply', model: 'same'}));
    const accepted = plan(root, stage, previous);
    assert.deepEqual(accepted.changes, []);
    assert.deepEqual(accepted.manifest[name], {kind: 'generated', sha256: sha256(local)});
    write(stage, name, JSON.stringify({generatedAt: 'apply', model: 'other'}));
    assert.equal(plan(root, stage, previous).changes[0].action, 'conflict');
});

function legacyProject(t) {
    const root = temp(t);
    const cli = path.join(temp(t), 'writer.js');
    const execute = (action, dry = false) => run(root, action, dry, cli);
    write(root, '.medol/source.medol', 'source');
    write(root, '.medol/medol.yml', 'generators:\n  simulation:\n    output: simulation\n');
    write(root, '.medol/codegen-model.json', JSON.stringify({metadata: {
        schemaVersion: 1, medolVersion: '1.0.0', exporterSha256: sha256('tool'), source: {sha256: sha256('source')},
        dependencies: {'.medol/source.medol': sha256('source')}
    }}));
    for (const name of ['keep.txt', 'replace.txt', 'custom.txt']) write(root, name, 'local');
    write(root, 'same.txt', 'same');
    write(root, 'manual.txt', 'manual');
    fs.writeFileSync(cli, `
        const fs = require('node:fs');
        const output = fs.existsSync('simulation.config.json') ? 'updated' : 'next';
        for (const name of ['keep.txt', 'replace.txt', 'custom.txt', 'created.txt']) fs.writeFileSync(name, output);
        fs.writeFileSync('same.txt', 'same');
        fs.mkdirSync('.medol/generation');
        fs.writeFileSync('.medol/generation/test.json', JSON.stringify({generatedAt: new Date().toISOString()}));
    `);
    const read = name => fs.readFileSync(path.join(root, name), 'utf8');
    const file = '.medol/adoption/review.json';
    const review = () => JSON.parse(read(file));
    const approve = () => {
        const draft = review();
        for (const item of draft.conflicts) item.decision = item.name.split('.')[0];
        write(root, file, JSON.stringify(draft));
    };
    return {root, execute, read, file, review, approve, cli};
}

test('verify re-renders without writing even if tools, inputs and file hashes match', t => {
    const {root, execute, read, approve, cli} = legacyProject(t);
    const external = path.join(path.dirname(cli), 'external');
    fs.appendFileSync(cli, "\nfs.writeFileSync('same.txt', fs.readFileSync(" + JSON.stringify(external) + "));");
    fs.writeFileSync(external, 'same');
    execute('adopt');
    approve();
    execute('adopt-apply');
    const lock = read('.medol/medol.lock');
    fs.writeFileSync(external, 'different');
    execute('doctor');
    assert.throws(() => execute('verify'), /Regeneration differs/);
    assert.equal(read('same.txt'), 'same');
    assert.equal(read('.medol/medol.lock'), lock);
});

test('locked upgrades bind reviews to local files and candidate inputs and preserve decisions', t => {
    const {root, execute, read, approve, cli} = legacyProject(t);
    execute('adopt');
    approve();
    execute('adopt-apply');
    const review = '.medol/upgrade/review.json';
    const original = read('.medol/medol.lock');
    write(root, 'simulation.config.json', '{}');
    write(root, 'replace.txt', 'manual');
    fs.appendFileSync(cli, "fs.writeFileSync('extra.txt','extra');");
    execute('upgrade-review');
    assert.equal(original, read('.medol/medol.lock'));
    assert.throws(() => execute('upgrade-apply'), /Unresolved/);
    assert.throws(() => execute('upgrade'), /in progress/);
    assert.throws(() => execute('verify'), /in progress/);
    const report = JSON.parse(read(review));
    assert.deepEqual(report.targets.simulation.changedInputs, ['simulation.config.json']);
    assert.deepEqual(report.targets.simulation.create, ['extra.txt']);
    assert.deepEqual(report.conflicts.map(c => c.name), ['keep.txt', 'replace.txt']);
    for (const c of report.conflicts) c.decision = 'replace';
    write(root, review, JSON.stringify(report));
    write(root, 'replace.txt', 'later');
    assert.throws(() => execute('upgrade-apply'), /Stale/);
    assert.equal(original, read('.medol/medol.lock'));
    write(root, 'replace.txt', 'manual');
    execute('upgrade-apply');
    assert.equal(read('custom.txt'), 'local');
    assert.equal(read('keep.txt'), 'updated');
    assert.equal(read('replace.txt'), 'updated');
    assert.equal(JSON.parse(read('.medol/upgrade.json')).decisions.length, 2);
    execute('verify');
    const {explainOwnership} = require('../.generator/common/core/project-generation');
    assert.equal(explainOwnership(root, 'custom.txt').baseline, 'custom');
    assert.equal(explainOwnership(root, 'keep.txt').baseline, 'generated');
    assert.equal(explainOwnership(root, 'src/main/kotlin/org/domain/Extension.kt').policy, 'scaffold');
    assert.throws(() => explainOwnership(root, '../outside'), /Invalid/);
});

test('revisit reopens only explicitly kept divergences and still requires approval', t => {
    const {root, execute, read, approve, cli} = legacyProject(t);
    execute('adopt');
    approve();
    execute('adopt-apply');
    const reopen = name => run(root, 'upgrade-review', false, cli, undefined, [name]);
    assert.throws(() => reopen('custom.txt'), /Not a divergent keep/);
    assert.throws(() => reopen('../x'), /Invalid/);
    reopen('keep.txt');
    assert.throws(() => execute('upgrade-apply'), /Unresolved/);
    const file = '.medol/upgrade/review.json';
    const report = JSON.parse(read(file));
    assert.deepEqual(report.conflicts.map(c => c.name), ['keep.txt']);
    report.conflicts[0].decision = 'replace';
    write(root, file, JSON.stringify(report));
    execute('upgrade-apply');
    assert.equal(read('keep.txt'), 'next');
    assert.equal(read('custom.txt'), 'local');
    execute('verify');
});

test('upgrade review handles retired outputs and intentionally absent files', t => {
    const {root, execute, read, approve, cli} = legacyProject(t);
    execute('adopt');
    approve();
    execute('adopt-apply');
    fs.unlinkSync(path.join(root, 'same.txt'));
    fs.writeFileSync(cli, "require('fs').writeFileSync('same.txt','new')");
    execute('upgrade-review');
    const file = '.medol/upgrade/review.json';
    const report = JSON.parse(read(file));
    assert.ok(report.targets.simulation.delete.includes('created.txt'));
    for (const item of report.conflicts) item.decision = 'keep';
    write(root, file, JSON.stringify(report));
    execute('upgrade-apply');
    assert.ok(!fs.existsSync(path.join(root, 'same.txt')));
    assert.equal(read('keep.txt'), 'local');
    execute('verify');
});

test('adoption requires explicit decisions, preserves ownership and does not touch unrelated files', t => {
    const {root, execute, read, file, review, approve} = legacyProject(t);
    execute('adopt', true);
    assert.ok(!fs.existsSync(path.join(root, file)));
    execute('adopt');
    assert.equal(review().targets.simulation.identical, 1);
    assert.equal(review().conflicts.length, 3);
    assert.match(read('.medol/adoption/' + review().conflicts[0].diff), /-local/);
    assert.throws(() => execute('adopt-apply'), /Unresolved/);
    assert.throws(() => execute('generate'), /review in progress/);
    approve();
    execute('adopt');
    execute('adopt-apply', true);
    assert.equal(read('replace.txt'), 'local');
    assert.ok(!fs.existsSync(path.join(root, 'created.txt')));
    assert.ok(!fs.existsSync(path.join(root, '.medol/medol.lock')));
    execute('adopt-apply');
    assert.equal(read('replace.txt'), 'next');
    assert.equal(read('created.txt'), 'next');
    assert.equal(read('keep.txt'), 'local');
    assert.equal(read('manual.txt'), 'manual');
    assert.equal(JSON.parse(read('.medol/adoption.json')).decisions.length, 3);
    assert.throws(() => execute('adopt'), /unlocked/);
    write(root, 'custom.txt', 'mine');
    execute('generate');
    execute('doctor');
    assert.equal(read('custom.txt'), 'mine');
    write(root, 'simulation.config.json', '{}');
    assert.throws(() => execute('generate'), /Conflicts/);
    assert.equal(read('keep.txt'), 'local');
    assert.equal(read('replace.txt'), 'next');
});

test('stale or edited review never authorizes a write; refresh resets decisions', t => {
    const {root, execute, read, file, review, approve} = legacyProject(t);
    execute('adopt');
    approve();
    write(root, file, JSON.stringify({...review(), conflicts: []}));
    assert.throws(() => execute('adopt-apply'), /Stale/);
    execute('adopt-refresh');
    assert.ok(review().conflicts.every(item => item.decision === null));
    approve();
    write(root, 'replace.txt', 'later');
    assert.throws(() => execute('adopt-apply'), /Stale/);
    assert.equal(read('replace.txt'), 'later');
    execute('adopt-refresh');
    approve();
    write(root, 'simulation.config.json', '{}');
    assert.throws(() => execute('adopt-apply'), /Stale/);
    assert.ok(!fs.existsSync(path.join(root, '.medol/medol.lock')));
});

test('per-target inputs and independent regeneration', t => {
    const root = temp(t);
    const cli = path.join(temp(t), 'writer.js');
    write(root, '.medol/source.medol', 'source');
    write(root, '.medol/codegen-model.json', JSON.stringify({metadata: {
        schemaVersion: 1, medolVersion: '1.0.0', exporterSha256: sha256('tool'), source: {sha256: sha256('source')},
        dependencies: {'.medol/source.medol': sha256('source')}
    }}));
    write(root, '.medol/medol.yml', 'generators:\n  axon5:\n    dictionarySeed: seeds/data.json\n  simulation:\n    output: simulation\n');
    write(root, 'seeds/data.json', 'one');
    write(root, 'simulation.config.json', '{}');
    fs.writeFileSync(cli, `
        const fs = require('node:fs');
        const target = process.argv[3];
        fs.writeFileSync(target + '.out', fs.readFileSync(target === 'axon5' ? 'seeds/data.json' : 'simulation.config.json'));
    `);
    run(root, 'generate', false, cli);
    const before = fs.readFileSync(path.join(root, '.medol/baselines/axon5.json'));
    const config = JSON.stringify({journey: {bundle: 'approved.json', contracts: ['contract.json'], preparation: 'flows.json'}});
    write(root, 'simulation.config.json', config);
    for (const file of ['approved.json', 'contract.json', 'flows.json']) write(root, file, '{}');
    assert.throws(() => run(root, 'doctor', false, cli), /Inputs changed: simulation/);
    run(root, 'generate', false, cli, 'simulation');
    assert.deepEqual(fs.readFileSync(path.join(root, '.medol/baselines/axon5.json')), before);
    assert.equal(fs.readFileSync(path.join(root, 'simulation.out'), 'utf8'), config);
    run(root, 'doctor', false, cli);
    write(root, 'contract.json', '{"schemaVersion":1}');
    assert.throws(() => run(root, 'doctor', false, cli), /Inputs changed: simulation/);
});

test('generation, drift, pinned upgrades and previews', t => {
    const root = temp(t);
    const cli = path.join(temp(t), 'writer.js');
    const execute = (action, dry = false) => run(root, action, dry, cli);
    write(root, '.medol/source.medol', 'source');
    write(root, '.medol/medol.yml', 'generators:\n  simulation:\n    output: simulation\n');
    write(root, '.medol/codegen-model.json', JSON.stringify({metadata: {
        schemaVersion: 1, medolVersion: '1.0.0', exporterSha256: sha256('exporter'), source: {sha256: sha256('source')},
        dependencies: {'.medol/source.medol': sha256('source'), '.medol/part.medol': sha256('part')}
    }}));
    write(root, '.medol/part.medol', 'part');
    const lock = path.join(root, '.medol/medol.lock');
    const writer = value => fs.writeFileSync(cli, "require('node:fs').writeFileSync('result', '" + value + "')");
    writer('one');
    execute('generate', true);
    assert.deepEqual(fs.readdirSync(root), ['.medol']);
    execute('generate');
    execute('doctor');
    const initial = fs.readFileSync(lock, 'utf8');
    assert.equal(JSON.parse(initial).files, undefined);
    assert.ok(fs.existsSync(path.join(root, '.medol/baselines/simulation.json')));
    write(root, '.medol/part.medol', 'changed');
    assert.throws(() => execute('doctor'), /dependency/);
    assert.throws(() => execute('generate', true), /dependency/);
    write(root, '.medol/part.medol', 'part');
    execute('generate');
    assert.equal(fs.readFileSync(lock, 'utf8'), initial);
    writer('two');
    assert.throws(() => execute('generate'), /Toolchain changed/);
    execute('upgrade', true);
    assert.equal(fs.readFileSync(lock, 'utf8'), initial);
    execute('upgrade');
    assert.equal(fs.readFileSync(path.join(root, 'result'), 'utf8'), 'two');
    write(root, 'result', 'manual');
    assert.throws(() => execute('doctor'), /Drift/);
    assert.throws(() => execute('generate'), /Conflicts/);
    write(root, '.medol/source.medol', 'edited');
    assert.throws(() => execute('generate'), /SHA-256/);
});

test('late failures restore updates, creates and deletes', t => {
    const root = temp(t);
    write(root, '.medol/medol.lock', 'locked');
    write(root, 'updated', 'one');
    write(root, 'deleted', 'two');
    assert.throws(() => apply(root, [
        {name: 'updated', current: sha256('one'), content: 'changed'},
        {name: 'deleted', current: sha256('two')},
        {name: 'created', current: null, content: 'created'},
        {name: '.medol/medol.lock', current: null, content: 'new'}
    ]), /Concurrent/);
    assert.equal(fs.readFileSync(path.join(root, 'updated'), 'utf8'), 'one');
    assert.equal(fs.readFileSync(path.join(root, 'deleted'), 'utf8'), 'two');
    assert.deepEqual(fs.readdirSync(root).sort(), ['.medol', 'deleted', 'updated']);
    for (const [script, ...args] of [['init-workspace.js', '--force', '--skip-update'], ['gen.sh', '--generator', 'refine'], ['update-codegen-model.js']]) {
        const result = spawnSync(process.execPath, [path.resolve(__dirname, '..', script), ...args], {cwd: root, encoding: 'utf8'});
        assert.match(result.stderr, /Locked project/);
    }
    assert.deepEqual(fs.readdirSync(path.join(root, '.medol')), ['medol.lock']);
});

test('declared command selection uses actor, screen and cross-context automation identities', () => {
    const {projectCommandArgs} = require('../.generator/refine/app/project-commands');
    const settings = {commandSelection: 'declared', excludeActors: ['Device']};
    const slice = (id, extra = {}) => ({
        context: 'Sales', screens: [{}], actors: [{name: 'Operator'}],
        commands: [{id, name: 'Submit'}], ...extra
    });
    const model = {capabilityImports: [{name: 'FileUpload'}], slices: [
        slice('human'), slice('auto', {context: 'Stock'}),
        slice('headless', {screens: []}), slice('anonymous', {actors: []}),
        slice('device', {actors: [{name: 'Device'}, {name: 'Operator'}]}),
        slice('builtin', {context: 'FileUpload', screens: [], actors: []}),
        slice('legacy', {context: 'Shipping'}),
        {context: 'Sales', processors: [
            {dependencies: [{direction: 'OUTBOUND', elementType: 'COMMAND', id: 'auto'}]},
            {metadata: {emits: 'Shipping.Submit'}}
        ]}
    ]};
    assert.deepEqual(projectCommandArgs(model), ['--all-commands']);
    assert.deepEqual(projectCommandArgs(model, settings), ['--commands=human,builtin']);
    assert.throws(() => projectCommandArgs(model, {commandSelection: 'typo'}), /commandSelection/);
    assert.throws(() => projectCommandArgs(model, {excludeActors: ['Device']}), /requires declared/);
    assert.throws(() => projectCommandArgs(model, {...settings, excludeActors: ['Other']}), /Unknown/);
    assert.throws(() => projectCommandArgs(model, {...settings, excludeActors: 'Device'}), /array/);
    model.slices.push(slice('human'));
    assert.throws(() => projectCommandArgs(model, settings), /duplicate/);
});

test('project generation passes explicit empty command sets, locks selection and re-renders on changes', t => {
    const {root, execute, read, cli} = legacyProject(t);
    const config = 'generators:\n  refine:\n    output: console\n    frontendApp: Portal\n';
    const settings = '.medol/medol.yml';
    write(root, settings, config);
    fs.writeFileSync(cli, "require('fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)))");
    const args = () => JSON.parse(read('args.json'));
    execute('generate');
    assert.ok(args().includes('--all-commands'));
    write(root, settings, config + '    commandSelection: declared\n');
    assert.throws(() => execute('doctor'), /Inputs changed/);
    execute('generate');
    assert.ok(args().includes('--commands='));
    assert.ok(!args().includes('--all-commands'));
    assert.equal(args()[args().indexOf('--frontend-app') + 1], 'Portal');
    execute('verify');
});

test('ownership overrides Kotlin defaults with longest prefix, retaining protected paths and drift checks', t => {
    const {explainOwnership} = require('../.generator/common/core/project-generation');
    const {root, execute, cli, read} = legacyProject(t);
    const base = 'backend/src/main/kotlin/org';
    const value = base + '/orders/domain/Value.kt';
    const processor = base + '/shared/infrastructure/Processor.kt';
    const decision = base + '/domain/Decision.kt';
    const settings = '.medol/medol.yml';
    const config = read(settings) + 'ownership:\n  backend: scaffold\n' +
        '  ' + base + '/orders/domain: generated\n  ' + processor + ': generated\n' +
        '  ' + base + '/orders/domain/Local.kt: custom\n';
    write(root, settings, config);
    const policy = name => explainOwnership(root, name).policy;
    assert.equal(policy(value), 'generated');
    assert.equal(policy(base + '/orders/domain/Local.kt'), 'custom');
    assert.equal(policy(base + '/orders/domainExtra/File.kt'), 'scaffold');
    assert.equal(policy(processor), 'generated');
    for (const name of ['.env.production', 'custom/X', 'manual/X', 'a.private.json', 'a.local.yml']) {
        assert.equal(policy(base + '/orders/domain/' + name), 'custom');
    }
    assert.equal(policy(base + '/orders/domain/X.custom.kt'), 'scaffold');
    write(root, decision, 'manual');
    write(root, value, 'v1');
    fs.writeFileSync(cli, `
        const fs = require('fs');
        for (const file of ${JSON.stringify([value, processor, decision])}) {
            fs.mkdirSync(require('path').dirname(file), {recursive: true});
            fs.writeFileSync(file, fs.existsSync('simulation.config.json') ? 'v2' : 'v1');
        }
    `);
    execute('adopt');
    execute('adopt-apply');
    assert.equal(explainOwnership(root, value).baseline, 'generated');
    write(root, 'simulation.config.json', '{}');
    write(root, value, 'edited');
    assert.throws(() => execute('generate'), /conflict/i);
    assert.equal(read(processor), 'v1');
    write(root, value, 'v1');
    execute('generate');
    assert.equal(read(value), 'v2');
    assert.equal(read(processor), 'v2');
    assert.equal(read(decision), 'manual');
    write(root, settings, config.replace('domain: generated', 'domain: scaffold'));
    write(root, value, 'handwritten');
    execute('generate');
    assert.equal(explainOwnership(root, value).baseline, 'scaffold');
    execute('verify');
    write(root, settings, config);
    assert.throws(() => execute('generate'), /conflict/i);
    assert.equal(read(value), 'handwritten');
    write(root, settings, config.replace('domain: generated', 'domain: typo'));
    assert.throws(() => execute('generate'), /Invalid ownership/);
});

test('Refine project renders a large declared selection and can narrow it to zero without prompting', t => {
    const {root, read} = legacyProject(t);
    const cli = path.resolve(__dirname, '../gen.sh');
    const file = '.medol/codegen-model.json';
    const model = JSON.parse(read(file));
    model.domain = 'Sales';
    model.contexts = [{name: 'Orders', title: 'Orders'}];
    model.slices = Array.from({length: 320}, (_, i) => ({
        id: 'slice-' + i, context: 'Orders', name: 'Place' + i, title: 'Place ' + i,
        actors: [{name: i % 2 ? 'Operator' : 'Device'}], screens: [{name: 'Entry'}],
        commands: [{id: 'cmd-' + i, name: 'Place' + i, title: 'Place ' + i, fields: []}]
    }));
    write(root, file, JSON.stringify(model));
    const render = actors => {
        write(root, '.medol/medol.yml', 'generators:\n  refine:\n    output: console\n    commandSelection: declared\n    excludeActors: [' + actors + ']\n');
        run(root, 'generate', false, cli);
        const selection = JSON.parse(read('console/.medol/generation/refine.json')).selection;
        assert.equal(selection.allCommands, undefined);
        return selection.commands;
    };
    assert.equal(render('Device'), model.slices.filter((_, i) => i % 2).map(s => s.commands[0].id).join(','));
    assert.deepEqual(render('Device, Operator'), []);
    run(root, 'verify', false, cli);
});

test('release upgrade reviews the launcher, checks both tool hashes and locks the executable', t => {
    const {root, execute, read, cli, approve} = legacyProject(t);
    const {generatorHash} = require('../.generator/common/core/generation-provenance');
    const {builds, contracts, launcherInfo, imageHash} = require('../.generator/common/core/toolchain-release');
    const template = fs.readFileSync(path.resolve(__dirname, '../.generator/common/templates/workspace/medol.tpl'), 'utf8');
    const old = template.replace('# MEDOL launcher v2 minimum v1\n', '').replace('        echo "launcher: v2"\n', '');
    write(root, 'medol', old);
    fs.chmodSync(path.join(root, 'medol'), 0o755);
    assert.equal(launcherInfo(Buffer.from(old)).version, 1);
    execute('adopt');
    approve();
    execute('adopt-apply');
    const lock = '.medol/medol.lock';
    const before = read(lock);
    const images = Object.fromEntries(Object.entries(builds).map(([key, [name]]) =>
        [key, 'registry/team/' + name + '@sha256:' + sha256(key)]));
    const release = {schemaVersion: 2, version: 'v2', contracts, launcher: launcherInfo(Buffer.from(template)),
        channel: 'candidate', distribution: 'registry', registry: 'registry/team', platforms: ['linux/amd64'], imagesSha256: imageHash(images),
        sources: {medol: {commit: 'a'.repeat(40), sha256: sha256('tool')},
            generator: {commit: 'b'.repeat(40), sha256: sha256(generatorHash() + sha256(fs.readFileSync(cli)))}}};
    const config = '.medol/medol.yml';
    const base = read(config) + 'toolchain: ' + JSON.stringify(images) + '\n';
    const configure = value => write(root, config, base + 'toolchainRelease: ' + JSON.stringify(value) + '\n');
    for (const key of ['generator', 'medol']) {
        const bad = structuredClone(release);
        bad.sources[key].sha256 = sha256('wrong');
        configure(bad);
        assert.throws(() => execute('upgrade-review'), /source mismatch/);
    }
    configure(release);
    assert.throws(() => execute('upgrade'), /Launcher replacement/);
    execute('upgrade-review');
    assert.equal(read('medol'), old);
    assert.throws(() => execute('upgrade-apply'), /Unresolved/);
    const file = '.medol/upgrade/review.json';
    const report = JSON.parse(read(file));
    const change = report.conflicts.find(c => c.kind === 'launcher');
    assert.match(read('.medol/upgrade/' + change.diff), /MEDOL launcher v2/);
    change.decision = 'keep';
    write(root, file, JSON.stringify(report));
    assert.throws(() => execute('upgrade-apply'), /requires replace/);
    assert.equal(read(lock), before);
    change.decision = 'replace';
    write(root, file, JSON.stringify(report));
    write(root, 'medol', old + '# manual\n');
    assert.throws(() => execute('upgrade-apply'), /Local launcher changes/);
    write(root, 'medol', old);
    execute('upgrade-apply');
    assert.equal(read('medol'), template);
    assert.ok(fs.statSync(path.join(root, 'medol')).mode & 0o111);
    assert.deepEqual(JSON.parse(read(lock)).tools.release, release);
    assert.equal(JSON.parse(read('.medol/upgrade.json')).decisions[0].kind, 'launcher');
    execute('verify');
    write(root, 'medol', template + '# manual\n');
    assert.throws(() => execute('doctor'), /Local launcher changes/);
});
