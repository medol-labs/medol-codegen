const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ejs = require('ejs');
const { infrastructurePortWriterMethods } = require('../infrastructure-port-writer');

function render(aiPort) {
    const fields = [
        {name: 'taskId', type: 'UUID', idAttribute: true},
        {name: 'request', type: 'String'},
        {name: 'doNotSend', type: 'String'}
    ];
    const command = {name: 'Extract', title: 'Extract', port: true, fields,
        dependencies: (aiPort ? ['success'] : ['success', 'failure']).map(id => ({id, direction: 'OUTBOUND', elementType: 'EVENT'}))};
    const events = [{id: 'success', name: 'FailureSummaryExtracted', fields: [{name: 'number', type: 'String', portOutput: true}]},
        ...(!aiPort ? [{id: 'failure', name: 'ExtractionFailed', fields: [{name: 'failureReason', type: 'String', portOutput: true}]}] : [])];
    const slice = {context: 'Documents', name: 'Extract', title: 'Extract', commands: [command], events, aiPort};
    const files = new Map();
    const writer = {
        model: {rootPackage: 'sample.app', slices: [slice], valueTypes: [], capabilityImports: [{name: 'AiIntegration'}]},
        fs: {write: (key, source) => files.set(key, source),
            copy: (source, target) => files.set(target, fs.readFileSync(source, 'utf8')),
            copyTpl: (source, target, data) => files.set(target, ejs.render(fs.readFileSync(source, 'utf8'), data))},
        templatePath: (file) => path.join(__dirname, '../templates', file),
        _kotlinPath: (file) => file,
        _destPath: (file) => file,
        _sharedKernelKotlinPath: (file) => file
    };
    infrastructurePortWriterMethods._writeInfrastructurePortArtifacts.call(writer, slice, command, events);
    return files;
}

test('bound port sends only the selected input through the shared adapter', () => {
    const files = render({operation: 'ExtractFields@v1', input: 'request', invocationId: 'taskId', completionEvent: 'FailureSummaryExtracted'});
    const router = [...files.entries()].find(([name]) => name.endsWith('Router.kt'))[1];
    assert.match(router, /"ExtractFields@v1"/);
    assert.match(router, /"Documents.Extract:" \+ input.taskId.toString\(\)/);
    assert.match(router, /input.request,/);
    assert.doesNotMatch(router, /input.doNotSend|ObjectProvider/);
    assert.match(router, /catch \(ex: AiExecutionUnresolved\) \{\s*ExtractResult.Deferred\(ex.status\)/);
    assert.ok(files.has('src/main/resources/db/migration/V20261130_01__ai_invocations.sql'));
    const adapter = files.get('shared/infrastructure/ai/AiIntegrationAdapter.kt');
    assert.match(adapter, /private fun runModel/);
    assert.match(adapter, /private fun submitAgent/);
    assert.match(adapter, /ON CONFLICT DO NOTHING/);
    assert.match(adapter, /FAIL_ON_MISSING_CREATOR_PROPERTIES/);
});

test('plain port still uses handwritten adapter discovery; invalid binding fails', () => {
    const files = render();
    assert.equal(files.size, 2);
    assert.match([...files.values()][1], /ObjectProvider/);
    assert.throws(() => render({operation: 'ExtractFields@v1', input: 'missing', invocationId: 'taskId', completionEvent: 'FailureSummaryExtracted'}), /Invalid AI port binding/);
    assert.throws(() => render({operation: 'ExtractFields@v1', input: 'request', invocationId: 'taskId'}), /explicitly modeled command completion event/);
});
