const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const directory = require('../model-integration-writer');
const inference = require('../model-inference-writer');

function fixture(mask) {
    const imports = ['ModelIntegration','AiIntegration','ModelInference']
        .filter((_,i) => mask & (1 << i)).map(name => ({name}));
    const entry = {name:'Support'};
    if (mask & 2) entry.ai = {ports:[{context:'Docs', command:'Extract', operation:'Read@v1'}]};
    if (mask & 4) entry.inference = {
        snapshotEvents:['BindingDefined','BindingActivated','BindingDisabled','InferenceTaskCreated','InferenceCompleted'],
        inputs:['capabilityId','modelRevisionId','revision','executionMode','timeoutSeconds','maxAttempts']
    };
    const files = new Map();
    const model = {rootPackage:'demo', deployment:'Support', capabilityImports:imports,
        modelIntegration:{deployments:[entry]}, slices:imports.map(i => ({context:i.name}))};
    return {model,files, _kotlinPath:p => p, _testKotlinPath:p => 'test/' + p, _destPath:p => p,
        templatePath:p => path.join(__dirname,'../templates',p),
        fs:{exists:p => files.has(p),delete:p => files.delete(p),copy:()=>{},
            copyTpl:(s,t,o)=>files.set(t,ejs.render(fs.readFileSync(s,'utf8'),o))}};
}

test('only local, explicitly imported consumers receive directory adapters', () => {
    for (let mask=0;mask<8;mask++) {
        const g = fixture(mask);
        directory.writeRuntime(g);
        inference.writeRuntime(g);
        const generated = name => g.files.has('modelintegration/runtime/' + name + '.kt');
        assert.equal(generated('ModelDirectory'), !!(mask & 1));
        assert.equal(generated('IntegratedAiExecutor'), (mask & 3) === 3);
        assert.equal(generated('IntegratedInferenceProvider'), (mask & 5) === 5);
        const worker = g.files.get('modelinference/runtime/InferenceWorker.kt') ?? '';
        assert.equal(worker.includes('if (s.modelRoute != null)'), (mask & 5) === 5);
        g.model.deployment = 'Other';
        directory.writeRuntime(g);
        assert.ok(!generated('ModelDirectory'));
    }
});

test('AI allowlist requires exact command, context and operation', () => {
    const {model} = fixture(7);
    const slice = {context:'Docs',aiPort:{operation:'Read@v1'}};
    assert.ok(directory.aiPort(model,slice,{name:'Extract'}));
    assert.ok(!directory.aiPort(model,slice,{name:'Other'}));
    assert.ok(!directory.aiPort(model,{...slice,context:'Other'},{name:'Extract'}));
    assert.ok(!directory.aiPort(model,{...slice,aiPort:{operation:'Read@v2'}},{name:'Extract'}));
});

test('task idempotency precedes publication check and route is copied only to specified snapshots', () => {
    const {model} = fixture(5);
    const slice = {context:'ModelInference'};
    const hook = inference.hooks(model, slice, {name:'CreateInferenceTask'});
    assert.match(hook.guards,/requests.previous[\s\S]*routes.active/);
    assert.match(hook.mapEvents,/modelRoute = selectedRoute/);
    assert.match(directory.eventProperty(model,slice,{name:'InferenceCompleted'}),/ModelRouteSnapshot\? = null/);
    assert.equal(directory.eventProperty(model,slice,{name:'InferenceFailed'}),'');
    assert.equal(directory.eventProperty(model,{context:'Other'},{name:'InferenceCompleted'}),'');
});
