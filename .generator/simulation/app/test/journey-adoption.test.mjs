import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {journeyCaseFingerprint} from '../journey-case-bundle.mjs';
import {compileJourneyCases} from '../journey-compiler.mjs';
import {adoptJourneyUpdate, preflightJourney, prepareJourneyData, previewJourneyUpdate, readJourneyCatalog, resolveJourneyPlan} from '../journey-adoption.mjs';
import {executeCases} from '../case-executor.mjs';
import {createHttpExecutor} from '../http-case-executor.mjs';

const model = {workspaceId: 'test', versionId: 'v1', sourceSha256: 'a'.repeat(64)};
const codegen = {metadata: {source: {sha256: model.sourceSha256, workspaceId: model.workspaceId, versionId: model.versionId}}};
const field = {name: 'recordId', type: 'String', cardinality: 'Single', required: true};
const record = {name: 'aggregateId', type: 'String', cardinality: 'Single'};
const role = 'Platform';
const body = {
    schemaVersion: 1, model: {sha256: model.sourceSha256}, application: {deployment: role},
    operations: [
        {elementId: 'submit-record', name: 'SubmitRecord', kind: 'command', method: 'POST', path: '/records/submit',
            request: {encoding: 'json', fields: [field]}, response: {kind: 'command-echo', fields: [field]}},
        {elementId: 'catalog', name: 'Catalog', kind: 'query', method: 'GET', path: '/records/catalog',
            request: {filters: [{field: field.name, operator: 'equals', parameter: 'recordId.equals'}], page: {index: 'page', size: 'size', firstIndex: 0}},
            response: {kind: 'page', items: 'content', total: 'page.totalElements', fields: [field, record]}}
    ]
};
const contract = {...body, fingerprint: createHash('sha256').update(JSON.stringify(body)).digest('hex')};
const flows = {schemaVersion: 1, flows: [{
    id: 'records', binding: {module: 'prepare.mjs', export: 'seed'}, targets: ['test'],
    inputs: {recordId: {type: 'String'}}, outputs: {recordId: {type: 'String'}}
}]};
const preparedId = {output: {step: 'prepare', path: ['recordId']}};
const observedId = {output: {step: 'read', path: ['aggregateId']}};

function compile(version = 1, title = 'Record uses the expected aggregate') {
    const item = {
        id: 'lineage', title, version, parameters: {recordId: {type: 'String'}},
        given: [{id: 'prepare', kind: 'prepare', flow: 'records', inputs: {recordId: {parameter: 'recordId'}}}],
        when: [{id: 'submit', kind: 'command', elementId: 'submit-record', inputs: {recordId: preparedId}}],
        then: [
            {id: 'read', kind: 'observe', elementId: 'catalog', match: [{field: 'recordId', value: preparedId}], count: {literal: 1}},
            {id: 'check-aggregate', kind: 'compare', left: observedId, right: {literal: 'expected-model'}, operator: 'equals', nonNull: true}
        ]
    };
    item.approval = {reviewer: 'fixture', reviewedAt: '2000-01-01T00:00:00Z', fingerprint: journeyCaseFingerprint(model,item)};
    return compileJourneyCases({schemaVersion: 1, model, cases: [item]}, codegen, [contract],
        {select: [{id: item.id, version}], endpoints: {[role]: {alias: 'platform', repeated: false}}}, flows);
}

test('preview leaves the catalog unchanged and rejects stale tokens and in-place source revisions', t => {
    const root = mkdtempSync(join(tmpdir(), 'journey-adoption-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const first = compile();
    const second = compile(2);
    const initial = previewJourneyUpdate(root, first);
    const stale = previewJourneyUpdate(root, second);
    assert.equal(initial.changes[0].result, 'new');
    assert.deepEqual(readJourneyCatalog(root).active, []);
    adoptJourneyUpdate(root, first, initial.token);
    assert.throws(() => adoptJourneyUpdate(root, second, stale.token), /Preview again/);
    const changed = compile(1, 'Changed');
    assert.equal(previewJourneyUpdate(root, changed).changes[0].result, 'blocked');
    assert.equal(previewJourneyUpdate(root, first).changes[0].result, 'unchanged');
    const upgrade = previewJourneyUpdate(root, second);
    assert.equal(upgrade.changes[0].result, 'upgrade');
    adoptJourneyUpdate(root, second, upgrade.token);
    assert.equal(resolveJourneyPlan(root, 'lineage').cases[0].journey.version, 2);
    assert.deepEqual(resolveJourneyPlan(root, 'lineage', 1), first[0].plan);
});

test('compiled journeys run through the existing executor and preserve failure evidence', async t => {
    const root = mkdtempSync(join(tmpdir(), 'journey-execution-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    writeFileSync(join(root, 'prepare.mjs'), 'export const seed = ({inputs}) => ({recordId: inputs.recordId});');
    const [{plan,error}] = compile();
    assert.ok(plan, error);
    const environment = {status: 'ready', target: 'test', environment: 'test', deploymentId: 'once', endpoints: {platform: 'http://platform.test'}};
    const data = await prepareJourneyData(plan, environment, {recordId: 'record-1'}, {root, runId: 'example', preparation: flows});
    const writes = [];
    let aggregateId = 'expected-model';
    let total = 1;
    const adapter = createHttpExecutor({endpoints: {platform: {anonymous: true}}, probes: [{endpoint: 'platform', path: '/health'}]}, {
        fetchImpl: async (url, options) => {
            if (url.pathname === '/health') return Response.json({});
            if (options.method === 'POST') {
                writes.push(JSON.parse(options.body));
                return Response.json(writes.at(-1));
            }
            assert.equal(url.pathname, '/records/catalog');
            assert.equal(url.searchParams.get('recordId.equals'), 'record-1');
            return Response.json({content: [{recordId: 'record-1', aggregateId}], page: {totalElements: total}});
        }
    });
    const passed = await executeCases(plan, environment, data, adapter);
    assert.equal(passed.status, 'passed');
    assert.equal(passed.runId, 'example');
    assert.deepEqual(writes, [{recordId: 'record-1'}]);
    aggregateId = 'wrong-model';
    const failed = await executeCases(plan, environment, data, adapter);
    assert.equal(failed.status, 'failed');
    const comparison = failed.cases[0].steps.find(step => step.journeyRow === 'check-aggregate');
    assert.equal(comparison.phase, 'then');
    assert.deepEqual(comparison.output, {actual: 'wrong-model', expected: 'expected-model'});
    total = 2;
    const duplicate = await executeCases(plan, environment, data, adapter);
    assert.equal(duplicate.status, 'failed');
    assert.equal(duplicate.cases[0].steps.some(step => step.journeyRow === 'check-aggregate'), false);
});

test('configuration preflight checks deployment bindings without loading preparation code', t => {
    const root = mkdtempSync(join(tmpdir(), 'journey-preflight-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    writeFileSync(join(root, 'prepare.mjs'), 'throw new Error("must not import");');
    const [{plan}] = compile();
    const env = {status: 'ready', target: 'test', environment: 'test', deploymentId: 'demo', endpoints: {platform: 'https://example.test'}};
    const check = () => preflightJourney(plan, env, {recordId: 'a'}, {root, runId: 'trial', preparation: flows}, {endpoints: {platform: {}}});
    assert.equal(check().status, 'configuration-checked');
    delete env.endpoints.platform;
    assert.throws(check, /Invalid deployment URL/);
});
