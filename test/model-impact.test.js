const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {sha256} = require('../.generator/common/core/generation-provenance');
const {impact, formatImpact} = require('../.generator/common/core/model-impact');

function example() {
    return {
        metadata: {schemaVersion: 1, medolVersion: '1', source: {sha256: sha256('a')},
            dependencies: {'.medol/source.medol': sha256('a'), '.medol/part.medol': sha256('part')}},
        valueTypes: [{id: 'v', name: 'Amount', baseType: 'Int'}],
        deployments: [{id: 'd', name: 'Billing', contexts: [{name: 'Orders'}]}],
        frontendApplications: [{id: 'f', name: 'Console', contexts: [{name: 'Sales'}]}],
        userJourneys: [{id: 'j', name: 'Checkout', stages: [{context: 'Sales'}]}],
        slices: [
            {id: 's', context: 'Orders', name: 'Create', commands: [{id: 'c', name: 'Create',
                fields: [{name: 'total', type: 'Amount', typeRef: {id: 'v'}, optional: true}]}],
            screens: [{id: 'ui', name: 'Form', dependencies: [{id: 'c', direction: 'OUTBOUND'}]}],
            events: [{id: 'e', name: 'Created', dependencies: [{id: 'c', direction: 'INBOUND'}]}]},
            {id: 't', context: 'Sales', name: 'List', readmodels: [{id: 'r', name: 'List',
                dependencies: [{id: 'e', direction: 'INBOUND'}]}],
            processors: [{id: 'p', name: 'Notify', dependencies: [
                {id: 'e', direction: 'INBOUND'}, {id: 'c', direction: 'OUTBOUND'}]}],
            specifications: [{id: 'spec', title: 'Accepted', then: [{id: 'e'}]}]},
        ],
    };
}

test('field and type changes reach cross-context contracts, forms, specifications and cycles once', () => {
    const original = example();
    const changed = example();
    changed.slices[0].commands[0].fields[0].optional = false;
    const r = impact(original, changed);
    assert.deepEqual(r.review.compatibility, ['c']);
    assert.deepEqual(r.review.contracts, ['c', 'r']);
    assert.deepEqual(r.review.specifications, ['spec']);
    assert.deepEqual(r.affected.map(i => i.id), ['e', 'p', 'r', 'spec', 'ui']);
    assert.deepEqual(r.affected.find(i => i.id === 'r').path, ['c', 'e', 'r']);
    assert.deepEqual(r.deployments, ['Billing']);
    assert.deepEqual(r.frontendApplications, ['Console']);
    assert.deepEqual(r.journeys, ['Checkout']);
    assert.match(formatImpact(r), /review.*total.*optional/);
    changed.slices[0].commands[0].fields[0].optional = true;
    changed.valueTypes[0].baseType = 'Long';
    assert.deepEqual(impact(original, changed).affected.find(i => i.id === 'r').path, ['v', 'c', 'e', 'r']);
});

test('deletions preserve prior consumers, but never combine old and new edges', () => {
    const original = example();
    const changed = example();
    changed.slices[0].events = [];
    const r = impact(original, changed);
    assert.equal(r.changes[0].status, 'removed');
    assert.equal(r.affected.find(i => i.id === 'r').via, 'before');
    assert.ok(r.unresolved.includes('e -> r'));
    assert.ok(r.introduced.includes('e -> r'));
    assert.deepEqual(impact(changed, changed).introduced, []);
    changed.relationships = [{source: 'r', target: 'v', label: 'updates'}];
    assert.ok(!impact(original, changed).affected.some(i => i.id === 'v'));
});

test('ignores slice index churn and tracks tool changes separately', () => {
    const after = example();
    after.slices.reverse();
    after.slices[0].index = 99;
    after.metadata.exporterSha256 = sha256('new');
    const result = impact(example(), after);
    assert.equal(result.exporterChanged, true);
    assert.deepEqual(result.changes, []);
    assert.deepEqual(result.affected, []);
    after.slices.push(after.slices[0]);
    assert.throws(() => impact(example(), after), /duplicate/);
});

test('CLI compares an exported baseline read-only and rejects stale imports and path escapes', t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-diff-'));
    t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
    const write = (file, value) => fs.writeFileSync(path.join(cwd, file), value);
    const model = example();
    const input = JSON.stringify(model);
    fs.mkdirSync(path.join(cwd, '.medol'));
    write('.medol/source.medol', 'a');
    write('.medol/part.medol', 'part');
    write('old.json', input);
    model.slices[0].commands[0].fields = [];
    write('.medol/codegen-model.json', JSON.stringify(model));
    const run = base => spawnSync(process.execPath,
        [path.resolve(__dirname, '../gen.sh'), 'diff', '--base', base, '--json'], {cwd, encoding: 'utf8', input});
    const result = run('old.json');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).review.compatibility, ['c']);
    assert.equal(run('-').stdout, result.stdout);
    assert.match(run('../x').stderr, /Invalid project path/);
    write('.medol/part.medol', 'edit');
    assert.match(run('-').stderr, /Re-export changed model dependency/);
    assert.deepEqual(fs.readdirSync(cwd).sort(), ['.medol', 'old.json']);
});
