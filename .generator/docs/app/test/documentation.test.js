const test = require('node:test');
const assert = require('node:assert/strict');
const {buildDocumentation} = require('../documentation');

function sample() {
    const view = {id: 'v', title: 'Sales Report', type: 'READMODEL', modelContext: 'Sales',
        queryGrants: [{actor: 'Manager', actions: ['list']}], fields: [{name: 'amount', type: 'Decimal', query: true,
            source: {kind: 'direct', from: ['Sold.amount']}}]};
    return {
        domain: 'Demo', metadata: {source: {sha256: 'abc'}},
        contexts: [{id: 'ctx', name: 'Sales', standaloneElements: [view]}],
        deployments: [{id: 'd', name: 'Server', contexts: [{name: 'Sales'}], password: 'never-print'}],
        frontendApplications: [{id: 'f', name: 'Client', contexts: [{name: 'Sales', backend: 'Server'}]}],
        slices: [
            {id: 'slice-a', title: 'Sell', name: 'Sell', context: 'Sales', actors: [{name: 'Clerk'}],
                commands: [{id: 'c', name: 'Sell', type: 'COMMAND', modelContext: 'Sales',
                    fields: [{name: 'internalId', type: 'UUID', generated: true}, {name: 'amount', type: 'Decimal'}]}],
                events: [{id: 'e', name: 'Sold', type: 'EVENT', modelContext: 'Sales'}],
                specifications: ['ERROR', 'REJECT'].map(outcome => ({id: outcome, title: outcome, rule: 'Valid amount',
                    when: [{id: 'c', title: 'Sell'}], then: {outcome, description: 'Not allowed'}}))},
            {id: 'slice-b', title: 'Automatic', context: 'Sales', processors: [{id: 'p', type: 'PROCESSOR',
                name: 'Send', metadata: {on: 'Sold', condition: 'a | b', emits: 'Notify'}}]}
        ],
        relationships: [{source: 'c', target: 'e', label: 'emits'}, {source: 'e', target: 'v', label: 'updates'}],
        userJourneys: [{id: 'j', name: 'Buy', stages: [{id: 'a', name: 'Cart'}, {id: 'b', name: 'Payment'}],
            transitions: [{source: 'a', target: 'b', condition: 'check | "x"'}]}]
    };
}

test('all nine documents derive from the export and have deterministic traceable sections', () => {
    const files = buildDocumentation(sample());
    assert.deepEqual(files, buildDocumentation(sample()));
    const index = JSON.parse(files['documentation.json']);
    assert.equal(index.documents.length, 9);
    assert.equal(index.sourceSha256, 'abc');
    for (const d of index.documents) {
        assert.ok(files[d.file].startsWith('# Demo'));
        for (const section of d.sections) assert.ok(files[d.file].includes('<!-- section: ' + section.id + ' -->'));
    }
    const [uc] = JSON.parse(files['prd-use-cases.json']).useCases;
    assert.deepEqual(uc.inputs.map(f => f.origin), ['generated', 'user']);
    assert.deepEqual(uc.flows.map(flow => flow.then[0].outcome), ['ERROR', 'REJECT']);
    assert.deepEqual(uc.views.map(view => view.id), ['v']);
    assert.match(files['test-outline.md'], /ERROR: Not allowed/);
    assert.match(files['test-outline.md'], /REJECT: Not allowed/);
    assert.match(files['database-design.md'], /Sold.amount/);
    assert.match(files['database-design.md'], /Manager: list/);
    assert.match(files['process.md'], /Notify/);
    assert.match(files['installation-manual.md'], /Client .* Sales .* Server/);
    assert.match(files['user-journey.md'], /Cart .* Payment/);
    assert.match(files['diagrams.md'], /#124;/);
    assert.doesNotMatch(files['user-manual.md'], /internalId|Automatic/);
    assert.doesNotMatch(JSON.stringify(files), /never-print|\[object Object\]/);
});

test('select documents, localize and fail closed on invalid requests', () => {
    const config = {kinds: ['user-manual'], language: 'zh-CN', translations: {'zh-CN': {Sell: '销售'}}};
    const files = buildDocumentation(sample(), config);
    assert.deepEqual(Object.keys(files), ['user-manual.md', 'documentation.json']);
    assert.match(files['user-manual.md'], /销售/);
    for (const kinds of [[], ['prd', 'prd'], ['../custom'], ['constructor']]) {
        assert.throws(() => buildDocumentation(sample(), {kinds}), /docs.kinds/);
    }
    const invalid = sample();
    invalid.userJourneys[0].transitions[0].target = 'unknown';
    assert.throws(() => buildDocumentation(invalid), /Unknown journey stage/);
});
