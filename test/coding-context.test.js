const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {sha256} = require('../.generator/common/core/generation-provenance');
const {context} = require('../.generator/common/core/project-generation');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-context-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    function put(name, data) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        const bytes = typeof data === 'string' ? data : JSON.stringify(data);
        fs.writeFileSync(file, bytes);
        return sha256(bytes);
    }
    const source = put('.medol/source.medol', 'source');
    const config = put('.medol/medol.yml', 'generators:\n  axon5:\n    output: backend\n  refine:\n    output: console\n');
    const model = {
        metadata: {schemaVersion: 1, medolVersion: '1', source: {sha256: source},
            dependencies: {'.medol/source.medol': source, '.medol/import.medol': put('.medol/import.medol', 'import')}},
        domain: 'Shop', contexts: [{id: 'a', name: 'Sales'}, {id: 'b', name: 'Shipping'}],
        slices: [
            {id: 's', context: 'Sales', name: 'CreateOrder', title: 'Create Order', concepts: ['Order'],
                commands: [{id: 'c', name: 'CreateOrder', title: 'Create Order', port: true,
                    fields: [{name: 'items', type: 'String', cardinality: 'Multiple'}]}],
                events: [{id: 'e', name: 'OrderCreated'}],
                specifications: [{id: 'sp', title: 'Create', then: [{id: 'e', example: 'secret'}]}]},
            {id: 'other', context: 'Shipping', name: 'CreateOrder',
                readmodels: [{id: 'view', name: 'Queue', dependencies: [{id: 'e', direction: 'INBOUND'}]}]}
        ]
    };
    const hash = put('.medol/codegen-model.json', model);
    function baseline(target, files) {
        put('.medol/baselines/' + target + '.json', {version: 1, target, files,
            inputs: {'.medol/codegen-model.json': hash, '.medol/medol.yml': config}});
    }
    return {root, put, model, baseline, query: selector => JSON.parse(context(root, selector, {json: true}))};
}

test('context reads tracked paths and extension names without reading examples or source into the brief', t => {
    const {root, put, baseline, query} = fixture(t);
    assert.equal(query().targets[0].state, 'not generated');
    assert.equal(query('Sales').slices.length, 1);
    assert.throws(() => query('CreateOrder'), /ambiguous/);
    assert.throws(() => query('unknown'), /Unknown/);
    const kotlin = 'backend/app/src/main/kotlin/acme/';
    const decision = kotlin + 'context/sales/createorder/CreateOrderDecision.kt';
    put('.medol/medol.lock', {version: 2, targets: ['axon5', 'refine']});
    put(decision, 'secret');
    put(kotlin + 'domain/sales/createorder/Custom.kt', 'secret');
    baseline('axon5', {[decision]: {kind: 'keep'}});
    baseline('refine', {'console/src/contexts/sales/slices/create-order/form.tsx': {kind: 'generated'}});
    const report = query('s');
    assert.equal(report.targets[0].state, 'model/config match');
    assert.deepEqual(report.slice.tracked.map(f => [f.kind, f.present]), [['keep', true], ['generated', false]]);
    assert.deepEqual(report.slice.extensions[0].implementations, ['Custom.kt']);
    assert.equal(report.slice.extensions[1].purpose, 'adapter');
    assert.ok(report.slice.neighbors.some(n => n.id === 'view' && n.direction === 'out'));
    assert.doesNotMatch(JSON.stringify(report), /secret/);
    assert.match(context(root, 'Sales.CreateOrder', {}), /items: String\[\]/);
    assert.equal(fs.existsSync(path.join(root, report.slice.extensions[1].directory)), false);
    put('.medol/import.medol', 'changed');
    assert.throws(() => query('s'), /Re-export/);
});

test('CLI scopes impact to the selected slice and rejects baseline traversal', t => {
    const {root, model} = fixture(t);
    model.slices[0].commands[0].fields = [];
    model.slices[1].readmodels[0].name = 'OldQueue';
    const result = spawnSync(process.execPath,
        [path.resolve(__dirname, '../gen.sh'), 'context', 's', '--base', '-', '--json'],
        {cwd: root, input: JSON.stringify(model), encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    const {impact} = JSON.parse(result.stdout);
    assert.ok(impact.items.some(i => i.id === 'c'));
    assert.ok(!impact.items.some(i => i.id === 'view'));
    assert.throws(() => context(root, 's', {base: '../prior.json'}), /Invalid project path/);
});
