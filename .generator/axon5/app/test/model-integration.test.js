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

test('streaming routes follow the directory revision shape and the explicit local provider', () => {
    const g = fixture(5);
    const runtime = name => g.files.get('modelintegration/runtime/' + name + '.kt');
    directory.writeRuntime(g);
    assert.doesNotMatch(runtime('ModelDirectory'), /streamingTransport|streamingCapabilities/);
    assert.doesNotMatch(runtime('ModelTransport'), /STREAM|WARMUP/);
    assert.equal(runtime('ModelStreamingRoutes'), undefined);
    g.model.slices[0].events = [{name:'ModelServiceRevisionDefined',fields:[{name:'streamingTransport'}]}];
    directory.writeRuntime(g);
    assert.match(runtime('ModelStreamingRoutes'), /freezeStreaming/);
    assert.equal(runtime('IntegratedStreamingProvider'), undefined);
    const entry = g.model.modelIntegration.deployments[0];
    entry.streaming = {
        command:'DefineStreamingBinding', inputs:['modelRevisionId'], snapshotEvents:['StreamingBindingDefined'],
        snapshotType:'ModelStreamingRouteSnapshot', boundedByCapabilities:['maxBatchSize','maxInFlightFrames'],
        modes:{REPEATED_UNARY:{submissionActions:['Invoke']}, NATIVE_STREAM:{submissionActions:['Stream']}}
    };
    assert.throws(() => directory.writeRuntime(g), /requires a local streaming binding/);
    const slice = {context:'ModelStreamingInference',commands:[{name:entry.streaming.command}]};
    g.model.slices.push(slice);
    g.model.capabilityImports.push({name:slice.context});
    directory.writeRuntime(g);
    const provider = runtime('IntegratedStreamingProvider');
    assert.match(provider, /NATIVE_STREAM -> ModelAction.STREAM/);
    assert.match(provider, /REPEATED_UNARY -> ModelAction.INVOKE/);
    assert.match(provider, /maxInFlightFrames in 1\.\.c.maxInFlightFrames/);
    assert.match(provider, /decision.decide\(binding, reserved, result\)/);
    assert.match(directory.eventProperty(g.model,slice,{name:'StreamingBindingDefined'}), /ModelStreamingRouteSnapshot\?/);
    assert.equal(directory.eventProperty(g.model,slice,{name:'Other'}), '');
    assert.match(inference.hooks(g.model,slice,slice.commands[0]).guards, /mi_stream_/);
    delete entry.streaming;
    directory.writeRuntime(g);
    assert.equal(runtime('IntegratedStreamingProvider'), undefined);
    assert.equal(directory.eventProperty(g.model,slice,{name:'StreamingBindingDefined'}), '');
});

test('streaming catalog guards and route propagation require the corresponding local lifecycle', () => {
    const streaming = require('../model-streaming-inference-writer');
    const g = fixture(1);
    const context = 'ModelStreamingInference';
    const slice = {context,commands:[{name:'DefineStreamingCapability'}]};
    g.model.slices.push(slice);
    assert.equal(streaming.enabled(g.model), false);
    g.model.capabilityImports.push({name:context});
    assert.equal(streaming.enabled(g.model), true);
    streaming.writeRuntime(g);
    assert.ok(g.files.has('modelstreaminginference/runtime/StreamingCatalog.kt'));
    assert.match(streaming.eventProperty(g.model,slice,{name:'StreamingBindingActivated'}), /streamingCatalog/);
    const hooks = name => inference.hooks(g.model,slice,{name});
    assert.match(hooks('DefineStreamingBinding').mapEvents, /checkManual/);
    assert.match(hooks('ActivateStreamingBinding').guards, /checkActivation/);
    assert.equal(hooks('ActivateStreamingBinding').mapEvents, undefined);
    g.model.modelIntegration.deployments[0].streaming = {
        command:'DefineStreamingBinding',snapshotType:'ModelStreamingRouteSnapshot',
        snapshotEvents:['StreamingBindingDefined','StreamingBindingActivated','StreamingBindingDisabled']
    };
    assert.match(hooks('ActivateStreamingBinding').guards, /routes.active/);
    assert.match(hooks('DisableStreamingBinding').guards, /checkDeactivation/);
    assert.doesNotMatch(hooks('DisableStreamingBinding').guards, /routes.active/);
    for (const command of ['ActivateStreamingBinding','DisableStreamingBinding']) {
        assert.match(hooks(command).mapEvents, /modelRoute = state.modelRoute/);
    }
});

test('stream supervision is gated by imports and the execution contract', () => {
    const writer = require('../model-streaming-inference-writer');
    const g = fixture(0);
    const context = 'ModelStreamingInference';
    const session = {context, name:'CreateStreamingInferenceSession',
        events:[{name:'StreamingInferenceSessionCreated',fields:[{name:'sourceIdentity'}]}]};
    g.model.slices.push({context,commands:[{name:'DefineStreamingCapability'}]},
        {context,name:'RequestStreamAllocation'},session);
    const runtime = 'modelstreaminginference/runtime/StreamSupervision.kt';
    writer.writeRuntime(g);
    assert.equal(g.files.has(runtime),false);
    g.model.capabilityImports.push({name:context});
    writer.writeRuntime(g);
    assert.match(g.files.get(runtime),/requireDelivery/);
    const command = {name:'FailStreamingSession',fields:[{name:'execution'},{name:'stateEnteredAt'}]};
    const failure = {context,events:[{name:'StreamingSessionFailed'}]};
    assert.match(writer.hooks(g.model,failure,command).guards,/lease.verify/);
    session.events[0].fields = [];
    writer.writeRuntime(g);
    assert.equal(g.files.has(runtime),false);
});

test('managed streaming binds switch, allocation and withdrawal guards to the new lifecycle only', () => {
    const writer = require('../model-streaming-inference-writer');
    const g = fixture(0);
    const context = 'ModelStreamingInference';
    g.model.capabilityImports.push({name:context});
    g.model.slices.push({context,commands:[{name:'DefineStreamingCapability'}]},
        {context,name:'RequestStreamAllocation'}, {context,name:'CreateStreamingInferenceSession',
            events:[{name:'StreamingInferenceSessionCreated',fields:[{name:'sourceIdentity'}]}]});
    const path = 'modelstreaminginference/runtime/StreamResources.kt';
    writer.writeRuntime(g);
    assert.equal(g.files.has(path), false);
    g.model.slices.push({context,name:'SwitchStreamingBinding'});
    writer.writeRuntime(g);
    assert.match(g.files.get(path), /StreamReservationVerifier/);
    const sw = writer.hooks(g.model,{context},{name:'SwitchStreamingBinding'});
    assert.match(sw.guards,/checkSwitch/);
    assert.match(sw.mapEvents,/activateReplacement/);
    const allocation = {context,concepts:['StreamAllocation']};
    const grant = writer.hooks(g.model,allocation,{name:'GrantStreamAllocation'});
    assert.match(grant.guards,/requireAllowed/);
    assert.match(grant.guards,/resources.grant/);
    for (const name of ['ConfirmStreamAllocationReleased','ReclaimStreamAllocation']) {
        assert.match(writer.hooks(g.model,allocation,{name}).guards,/resources.verifyRelease/);
    }
    assert.doesNotMatch(writer.hooks(g.model,allocation,{name:'ExpireStreamAllocation'}).guards,/verifyRelease/);
    assert.match(writer.hooks(g.model,allocation,{name:'ExpireStreamAllocation'}).mapEvents,/resources.fail/);
    assert.match(writer.eventProperty(g.model,allocation,{name:'StreamAllocationReclaimed'}),/streamCapacity/);
    assert.doesNotMatch(writer.eventProperty(g.model,allocation,{name:'StreamAllocationExpired'}),/streamCapacity/);
});

test('stream frame runtime is local to managed sessions and does not generate per-frame commands', () => {
    const writer = require('../model-streaming-inference-writer');
    const g = fixture(1);
    const context = 'ModelStreamingInference';
    g.model.capabilityImports.push({name:context});
    g.model.slices.push({context,commands:[{name:'DefineStreamingCapability'},{name:'DefineStreamingBinding'}]},
        {context,name:'RequestStreamAllocation'}, {context,name:'CreateStreamingInferenceSession',
            events:[{name:'StreamingInferenceSessionCreated',fields:[{name:'sourceIdentity'}]}]});
    const plane = 'modelstreaminginference/runtime/StreamDataPlane.kt';
    const types = 'modelstreaminginference/runtime/StreamFrames.kt';
    const contracts = ['StreamingInspection','StreamControlRegistry','StreamPreparation']
        .map(name => 'modelstreaminginference/runtime/' + name + '.kt');
    const integrated = 'modelintegration/runtime/IntegratedStreamFrames.kt';
    writer.writeRuntime(g);
    assert.equal(g.files.has(plane),false);
    for (const file of contracts) assert.equal(g.files.has(file), false);
    g.model.slices.push({context,name:'SwitchStreamingBinding'});
    writer.writeRuntime(g);
    assert.match(g.files.get(plane),/rules.requireDelivery/);
    assert.match(g.files.get(plane),/RuntimePreview\(frozen/);
    assert.doesNotMatch(g.files.get(plane),/class PendingFrame|Thread.startVirtualThread|fun checkpointDue/);
    const workers = ['StreamWorkerPool', 'StreamWorkerBridge', 'StreamWorkerExecution']
        .map(name => 'modelstreaminginference/runtime/' + name + '.kt');
    assert.match(g.files.get(workers[0]), /WorkerPool\(source, config, process\)/);
    assert.match(g.files.get(workers[0]), /JdbcWorkerDirectory\(source/);
    assert.match(g.files.get(workers[0]), /settings: WorkerSettings\?/);
    assert.match(g.files.get(workers[0]), /resources.process.ready\(\)/);
    assert.match(g.files.get(workers[0]), /resources.process.drain\(\)/);
    assert.match(g.files.get(workers[1]), /: WorkerAllocation/);
    assert.match(g.files.get(workers[2]), /: ExecutionControl/);
    assert.match(g.files.get(workers[0]), /StreamRouteResolver\(directory, process\)/);
    assert.match(g.files.get(workers[2]), /class StreamRouteInspection/);
    assert.match(g.files.get(workers[2]), /rules.authorized/);
    assert.match(g.files.get(workers[2]), /control.lease.verify/);
    assert.doesNotMatch(g.files.get(workers[2]), /rules.requireDelivery/);
    assert.match(g.files.get(workers[2]), /created.warmupRequired && !latest.evidence.warmupCompleted/);
    for (const file of workers) assert.doesNotMatch(g.files.get(file), /CREATE TABLE|scheduleWithFixedDelay|FileChannel/);
    const mapping = 'modelstreaminginference/runtime/StreamMapping.kt';
    const progress = g.files.get('modelstreaminginference/runtime/StreamProgress.kt');
    assert.match(progress, /StreamProgressCoordinator/);
    assert.doesNotMatch(progress, /Thread.sleep|ConcurrentHashMap/);
    assert.match(g.files.get(mapping), /RecoverableStreamChannel/);
    assert.match(g.files.get(contracts[1]), /AuthorityWindow/);
    assert.match(g.files.get(contracts[2]), /StreamWarmup/);
    for (const file of contracts) assert.doesNotMatch(g.files.get(file), /modelintegration|modelRoute|RestController/);
    assert.match(g.files.get(contracts[0]), /class StreamHistory/);
    assert.match(g.files.get(contracts[1]), /class StreamControlWindow/);
    assert.doesNotMatch(g.files.get(contracts[1]), /domain.types.StreamServingIdentity/);
    g.model.valueTypes = [...(g.model.valueTypes || []), {name:'StreamServingIdentity'}];
    writer.writeRuntime(g);
    assert.match(g.files.get(contracts[1]), /domain.types.StreamServingIdentity/);
    assert.match(g.files.get(contracts[1]), /serving.permits/);
    assert.match(g.files.get('modelstreaminginference/runtime/StreamSupervision.kt'), /resolveServing/);
    assert.match(g.files.get(contracts[2]), /class PreparedStream/);
    assert.doesNotMatch(g.files.get(types),/modelintegration|@Command|@Event/);
    assert.doesNotMatch(g.files.get(plane),/SubmitFrameCommand|FrameProcessedEvent/);
    g.model.slices[0].events = [{name:'ModelServiceRevisionDefined',fields:[{name:'streamingTransport'}]}];
    g.model.modelIntegration.deployments[0].streaming = {
        command:'DefineStreamingBinding',inputs:[],boundedByCapabilities:[],modes:{}
    };
    directory.writeRuntime(g);
    writer.writeRuntime(g);
    assert.match(g.files.get(integrated),/routes.frozen/);
    assert.match(g.files.get(integrated), /ModelStreamReadiness/);
    assert.match(g.files.get(integrated), /registerExecution/);
    assert.match(g.files.get('modelstreaminginference/runtime/StreamExecution.kt'), /interface StreamExecutionHandle/);
    assert.match(g.files.get(integrated), /route.adapter.openUnary/);
    assert.match(g.files.get(integrated), /JsonUnaryChannel/);
    assert.doesNotMatch(g.files.get(integrated), /newVirtualThreadPerTaskExecutor/);
    assert.match(g.files.get(integrated), /require\(s.inputFormat == "application\/json"/);
    const binary = g.files.get('modelintegration/runtime/ModelTransport.kt');
    assert.match(binary, /fun sendBinary/);
    assert.match(binary, /http\.sendBinary/);
    assert.doesNotMatch(binary, /HttpClient|limitedBody|Authorization/);
    assert.match(g.files.get(contracts[0]), /directory::streamSnapshot/);
    assert.match(g.files.get(types),/modelintegration.runtime.ModelDirectory/);
    delete g.model.modelIntegration.deployments[0].streaming;
    directory.writeRuntime(g);
    assert.equal(g.files.has(integrated),false);
    g.model.capabilityImports = [];
    writer.writeRuntime(g);
    assert.equal(g.files.has(plane),false);
    for (const file of contracts) assert.equal(g.files.has(file), false);
    assert.equal(g.files.has(types),false);
    for (const file of [mapping, ...workers]) assert.equal(g.files.has(file), false);
});

test('only directory deployments depend on the runtime and regeneration removes it cleanly', () => {
    const {preserveBusinessMavenDependencies} = require('../maven-dependencies');
    const g = fixture(7);
    const template = fs.readFileSync(g.templatePath('pom.xml.tpl'), 'utf8');
    const render = () => ejs.render(template, {
        rootPackage:'example.app', appName:'example', appPort:8080, hasInfra:false, hasSharedKernel:false,
        modelIntegration:!!directory.local(g.model), modelInference:false
    });
    const pom = render();
    assert.equal(pom.match(/<artifactId>medol-ai-runtime-core<\/artifactId>/g)?.length, 1);
    assert.doesNotMatch(pom, /medol-ai-runtime-(testkit|worker)/);
    const managed = ejs.render(template, {
        rootPackage:'example.app', appName:'example', appPort:8080, hasInfra:false, hasSharedKernel:false,
        modelIntegration:true, modelInference:true, streamWorker:true
    });
    assert.equal(managed.match(/<artifactId>medol-ai-runtime-(?:worker|core)<\/artifactId>\s*<version>0\.2\.1<\/version>/g)?.length, 2);
    assert.equal(managed.match(/<artifactId>medol-ai-runtime-worker<\/artifactId>/g)?.length, 1);
    directory.writeRuntime(g);
    const runtime = name => g.files.get('modelintegration/runtime/' + name + '.kt');
    assert.match(runtime('ModelDirectory'), /ExecutionRoutes\.resolve/);
    assert.doesNotMatch(runtime('ModelDirectory'), /MessageDigest|JsonMapper/);
    assert.match(runtime('IntegratedInferenceProvider'), /ProviderCalls\.inference/);
    assert.match(runtime('IntegratedAiExecutor'), /ProviderCalls\.ai/);
    assert.doesNotMatch(runtime('ModelTransport'), /HttpClient|Authorization|chat-completions-v1/);
    g.model.deployment = 'Elsewhere';
    const next = preserveBusinessMavenDependencies(render(), pom, 'example');
    assert.doesNotMatch(next, /medol-ai-runtime/);
    assert.doesNotMatch(next, /json-schema-validator/);
});
