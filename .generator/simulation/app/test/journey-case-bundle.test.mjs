import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {journeyCaseFingerprint, verifyJourneyInterfaces, verifyJourneyModelPair} from '../journey-case-bundle.mjs';

const model = {sourceSha256: 'f'.repeat(64), workspaceId: 'orders', versionId: 'snapshot-1'};
const codegenModel = {metadata: {source: {sha256: model.sourceSha256, workspaceId: 'orders', versionId: 'snapshot-1'}}};

function example() {
    const item = {
        id: 'submit-order', version: 1, title: 'Order is visible',
        parameters: {customers: {type: 'Int', minimum: 1}},
        given: [{id: 'prepare', kind: 'prepare', flow: 'prepare-orders', inputs: {count: {parameter: 'customers'}}}],
        when: [{id: 'submit', kind: 'command', elementId: 'command-submit', inputs: {id: {output: {step: 'prepare', path: ['id']}}}}],
        then: [{id: 'records', kind: 'observe', elementId: 'readmodel-orders',
            match: [{field: 'id', value: {output: {step: 'prepare', path: ['id']}}}], count: {literal: 1}}]
    };
    item.approval = {reviewer: 'fixture', reviewedAt: '2000-01-01T00:00:00Z', fingerprint: journeyCaseFingerprint(model, item)};
    return {schemaVersion: 1, model: {...model}, cases: [item],
        parameterSets: [{id: 'smoke', version: 1, caseId: item.id, caseVersion: 1, values: {customers: 2}}]};
}

test('journey bundle pairs on source content and checks the saved version in the same workspace', () => {
    assert.doesNotThrow(() => verifyJourneyModelPair(example(), {...codegenModel, locales: ['en']}));
    assert.throws(() => verifyJourneyModelPair(example(), {metadata: {source: {...codegenModel.metadata.source, versionId: 'snapshot-2'}}}), /snapshot version/);
    assert.throws(() => verifyJourneyModelPair(example(), {}), /SHA-256/);
    const changed = example();
    changed.model.versionId = 'snapshot-2';
    assert.throws(() => verifyJourneyModelPair(changed, codegenModel), /stale approval/);
});

test('journey bundle rejects forward references and parameter sets outside approved constraints', () => {
    const bundle = example();
    bundle.parameterSets[0].values.customers = 0;
    assert.throws(() => verifyJourneyModelPair(bundle, codegenModel), /approved bounds/);
    bundle.parameterSets[0].values.customers = 2;
    bundle.cases[0].when[0].inputs.id.output.step = 'records';
    assert.throws(() => verifyJourneyModelPair(bundle, codegenModel), /unknown or later step/);
});

test('selected application contracts must cover the requested operation and lookup', () => {
    const contract = {schemaVersion: 1, model: {sha256: model.sourceSha256}, operations: [
        {elementId: 'command-submit', kind: 'command', request: {fields: [{name: 'id', required: true}]}},
        {elementId: 'readmodel-orders', kind: 'query', request: {filters: [{field: 'id', operator: 'equals'}]}, response: {fields: [{name: 'id'}]}}
    ]};
    const seal = body => ({...body, fingerprint: createHash('sha256').update(JSON.stringify(body)).digest('hex')});
    assert.doesNotThrow(() => verifyJourneyInterfaces(example(), [seal(contract)]));
    assert.throws(() => verifyJourneyInterfaces(example(), [seal(contract), seal(contract)]), /submit.*expected one command/);
    const changed = example();
    changed.cases[0].then[0].match[0].field = 'unsupported';
    changed.cases[0].approval.fingerprint = journeyCaseFingerprint(model, changed.cases[0]);
    assert.throws(() => verifyJourneyInterfaces(changed, [seal(contract)]), /records.*unsupported lookup/);
});
