const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const inference = require('../model-inference-writer');
const {buildCommandChoices} = require('../../../refine/app/command-selection');

function fixture() {
    const writes = new Map();
    const model = {
        rootPackage: 'example', capabilityImports: [{name: 'ModelInference', alias: 'Inference'}],
        slices: ['CreateInferenceTask','CompleteInference','RetryInference','DispatchCancellation'].map(name => ({
            name, title: name, context: 'ModelInference', commands: [{id: name, name, title: name, fields: []}],
            readmodels: [], events: []
        }))
    };
    return {writes, model, _kotlinPath:p => p, _destPath:p => p, _testKotlinPath:p => 'test/' + p,
        templatePath:p => path.join(__dirname, '../templates', p),
        fs:{delete:p => writes.delete(p), exists:p => writes.has(p),
            copy:(s,t) => writes.set(t, fs.readFileSync(s,'utf8')),
            copyTpl:(s,t,o) => writes.set(t, ejs.render(fs.readFileSync(s,'utf8'),o))}};
}

test('inference runtime requires explicit import and local context', () => {
    const g = fixture();
    inference.writeRuntime(g);
    assert.match(g.writes.get('modelinference/runtime/InferenceQueue.kt'), /@DisallowReplay/);
    assert.match(g.writes.get('modelinference/runtime/InferenceProvider.kt'), /package example.modelinference.runtime/);
    assert.match(g.writes.get('modelinference/runtime/InferenceWorker.kt'), /InspectInference/);
    assert.ok(g.writes.has('test/modelinference/runtime/InferenceFlowTest.kt'));
    g.model.slices = [];
    inference.writeRuntime(g);
    assert.ok(!g.writes.has('modelinference/runtime/InferenceWorker.kt'));
    assert.ok(g.writes.has('src/main/resources/db/migration/V2026121501__inference_queue.sql'));
    const other = fixture();
    other.model.capabilityImports = [];
    inference.writeRuntime(other);
    assert.equal(other.writes.size, 0);
});

test('HTTP resources and Refine choices share the same inference boundary', () => {
    const {model} = fixture();
    const names = m => buildCommandChoices(m).map(c => c.value).sort();
    assert.deepEqual(names(model), ['CreateInferenceTask','RetryInference']);
    assert.deepEqual(model.slices.filter(s => !inference.internal(model,s)).map(s => s.name), names(model));
    assert.equal(names({...model, capabilityImports: []}).length, 4);
    assert.equal(names({...model, slices:model.slices.map(s => ({...s,context:'Custom'}))}).length, 4);
});

test('inference command hooks derive actor from metadata and bind the event consistency keys', () => {
    const {model} = fixture();
    const [create, complete, retry] = model.slices;
    const hooks = s => inference.hooks(model,s,s.commands[0]);
    assert.match(hooks(create).guards, /message.metadata.*userId/);
    assert.match(hooks(create).guards, /requests.previous/);
    assert.match(hooks(complete).guards, /catalog.checkOutput/);
    assert.match(hooks(retry).guards, /state.callerScope == caller/);
    assert.match(inference.eventProperty(model,create,{name:'InferenceTaskCreated'}), /inferenceRequest/);
    assert.deepEqual(inference.hooks({},retry,retry.commands[0]), {});
});

test('execution is a shared runtime, independent of model imports and optional provider routes', () => {
    const render = name => ejs.render(fs.readFileSync(path.join(__dirname, '../templates/execution', name + '.kt.tpl'), 'utf8'),
        {rootPackage: 'sample.app'});
    const runtime = render('ExecutionRuntime');
    assert.match(runtime, /package sample\.app\.shared\.infrastructure\.execution/);
    assert.doesNotMatch(runtime, /inference|modelintegration|Triton/i);
    assert.match(runtime, /TransactionPhase.AFTER_COMMIT/);
    assert.match(render('ExecutionRuntimeTest'), /onlyCommittedHintsWake/);
    const g = fixture();
    inference.writeRuntime(g);
    const worker = g.writes.get('modelinference/runtime/InferenceWorker.kt');
    const queue = g.writes.get('modelinference/runtime/InferenceQueue.kt');
    assert.match(worker, /example\.shared\.infrastructure\.execution\.ExecutionSource/);
    assert.doesNotMatch(worker, /@Scheduled|inferenceScheduler/);
    assert.match(worker, /medol\.inference\.execution\.submit:default/);
    assert.match(worker, /medol\.inference\.execution\.control:default/);
    assert.match(worker, /ConditionalOnProperty\(prefix = "medol\.inference", name = \["worker-enabled"\], havingValue = "true", matchIfMissing = false\)\s+class InferenceWorker/);
    assert.doesNotMatch(worker, /flyway/i);
    assert.doesNotMatch(worker, /interactiveBatchSize|interactive-batch-size/);
    assert.match(queue, /InferenceQueueStore[\s\S]*WorkAvailable\(it\)[\s\S]*tiered = false/);
    assert.match(worker, /engine\.process/);
    assert.doesNotMatch(queue, /medol_inference_work/);
    // Admission stays in the engine. The queue decorator only records its latency.
    const observedAdmission = /override fun begin\([^)]*\) =\s*timed\(w, "admit"\) \{ queue\.begin\(w, timeout, limits\) \}/;
    assert.match(worker, observedAdmission);
    assert.match(worker, /InferenceEngine\(observedQueue, schedule\)/);
    assert.doesNotMatch(worker.replace(observedAdmission, ''), /applyReceipt|queue\.begin/);
    assert.doesNotMatch(queue, /provider\.submit|provider\.cancel/);
});

test('service class comes from the server only for models with the new creation contract', () => {
    const g = fixture();
    const ports = 'modelinference/runtime/InferencePorts.kt';
    const migration = 'src/main/resources/db/migration/V2026121601__inference_service_class.sql';
    inference.writeRuntime(g);
    assert.doesNotMatch(g.writes.get(ports), /InferenceServiceClass/);
    assert.ok(!g.writes.has('modelinference/runtime/InferenceCapacitySignals.kt'));
    assert.ok(!g.writes.has(migration));
    g.model.slices[0].events = [{name:'InferenceTaskCreated', fields:[
        {name:'serviceClass', type:'InferenceServiceClass', portOutput:true}
    ]}];
    inference.writeRuntime(g);
    assert.match(g.writes.get(ports), /policy\?\.resolve\(input, b\) \?: InferenceServiceClass.BATCH/);
    assert.match(g.writes.get(migration), /default 'BATCH'/);
    const queue = g.writes.get('modelinference/runtime/InferenceQueue.kt');
    assert.match(queue, /Tier.valueOf\(e.serviceClass.name\)/);
    assert.match(queue, /tiered = true/);
    const capacity = g.writes.get('modelinference/runtime/InferenceCapacitySignals.kt');
    assert.match(capacity, /worker-enabled/);
    assert.match(capacity, /PostgresCapacityChannel/);
    assert.match(capacity, /TransactionSynchronization.STATUS_COMMITTED/);
    assert.match(capacity, /config.maximumPoolSize = 1/);
    assert.match(queue, /ISOLATION_READ_COMMITTED/);
    assert.ok(g.writes.has('src/main/resources/db/migration/V2026121602__inference_admission.sql'));
    const worker = g.writes.get('modelinference/runtime/InferenceWorker.kt');
    assert.match(worker, /InferencePool\(batch, InferenceLimits\(batchRate, batchCapacity\)/);
    assert.match(worker, /InferencePool\(interactive, InferenceLimits\(interactiveRate, interactiveCapacity\)/);
    assert.ok(worker.includes('medol.inference.execution.interactive-batch-size:'));
    assert.ok(worker.includes('batchSize = if (spec.lane == InferenceLane.INTERACTIVE) interactiveBatchSize else ExecutionLane.DEFAULT_BATCH_SIZE'));
    assert.match(worker, /schedule.lanes\(\)/);
});

test('observation deadlines and trusted hints are opt-in with the service class contract', () => {
    const g = fixture();
    const migration = 'src/main/resources/db/migration/V2026121603__inference_observation.sql';
    const worker = 'modelinference/runtime/InferenceWorker.kt';
    inference.writeRuntime(g);
    assert.ok(!g.writes.has(migration));
    assert.doesNotMatch(g.writes.get(worker), /ObservationCadence|InferenceObservationHints/);
    g.model.slices[0].events = [{name: 'InferenceTaskCreated', fields: [
        {name:'serviceClass', type:'InferenceServiceClass', portOutput:true}
    ]}];
    inference.writeRuntime(g);
    assert.match(g.writes.get(migration), /hint_sequence bigint/);
    assert.match(g.writes.get(worker), /queue::nextObservationMs/);
    assert.match(g.writes.get(worker), /class InferenceObservationHints/);
    assert.doesNotMatch(g.writes.get(worker), /@RestController|@PostMapping/);
});

test('streaming confirmations stay inside the backend while owner controls check trusted identity', () => {
    const internal = ['RequestSessionAllocation','ConfirmSessionReady','ConfirmStreamingSessionStarted',
        'ConfirmStreamingSessionPaused','ConfirmStreamingSessionResumed','BeginStreamReconnection',
        'ConfirmStreamReconnected','ConfirmStreamingSessionStopped','FailStreamingSession','ConfirmSessionReleased'];
    const controls = ['StartStreamingSession','PauseStreamingSession','ResumeStreamingSession','StopStreamingSession'];
    const create = 'CreateStreamingInferenceSession';
    const context = 'ModelStreamingInference';
    const model = {rootPackage:'demo',capabilityImports:[{name:context}],slices:
        ['DefineStreamingCapability',create,...controls,...internal].map(name => ({
            context,name,title:name,commands:[{id:name,name,title:name,fields:[]}],readmodels:[],events:[]
        }))};
    const choices = buildCommandChoices(model).map(choice => choice.value);
    assert.deepEqual(choices.sort(), ['DefineStreamingCapability',create,...controls].sort());
    for (const slice of model.slices) {
        assert.equal(inference.internal(model,slice), internal.includes(slice.name));
        const hook = inference.hooks(model,slice,slice.commands[0]);
        if (controls.includes(slice.name)) assert.match(hook.guards,/metadata.*userId[\s\S]*callerScope == caller/);
        if (slice.name === create) {
            assert.match(hook.guards,/requests.previous[\s\S]*catalog.resolve/);
            assert.equal(hook.echo,true);
        }
    }
    assert.equal(buildCommandChoices({...model,capabilityImports:[]}).length, model.slices.length);
});

test('allocation lifecycle is internal and generated only for models with stream allocation support', () => {
    const streaming = require('../model-streaming-inference-writer');
    const g = fixture();
    const context = 'ModelStreamingInference';
    const workers = ['RequestStreamAllocation','GrantStreamAllocation','RejectStreamAllocation','ActivateStreamAllocation',
        'RenewStreamLease','RecordStreamCheckpoint','RecordStreamingMetrics','ReleaseStreamAllocation',
        'ConfirmStreamAllocationReleased','ExpireStreamAllocation','ReclaimStreamAllocation'];
    g.model.capabilityImports = [{name:context}];
    const slice = name => ({context,name,title:name,concepts:workers.includes(name) ? ['StreamAllocation'] : [],
        commands:[{id:name,name,title:name,fields:[]}],readmodels:[],events:[]});
    g.model.slices = ['DefineStreamingCapability','CreateStreamingInferenceSession','ConfirmSessionReady'].map(slice);
    const path = 'modelstreaminginference/runtime/StreamLeases.kt';
    streaming.writeRuntime(g);
    assert(!g.writes.has(path));
    g.model.slices.push(...workers.map(slice));
    streaming.writeRuntime(g);
    assert(g.writes.has(path));
    assert.deepEqual(buildCommandChoices(g.model).map(c => c.value).sort(), ['CreateStreamingInferenceSession','DefineStreamingCapability']);
    for (const name of workers) {
        assert(inference.internal(g.model,slice(name)));
        assert.match(inference.hooks(g.model,slice(name),{name}).guards,/session\./);
    }
    for (const name of ['ConfirmSessionReady','StartStreamingSession','ConfirmStreamReconnected']) {
        assert.match(inference.hooks(g.model,slice(name),{name}).guards,/requireActive/);
    }
    assert.match(inference.hooks(g.model,slice('ConfirmSessionReleased'),{name:'ConfirmSessionReleased'}).guards,/requireCleared/);
    g.model.capabilityImports = [];
    streaming.writeRuntime(g);
    assert(!g.writes.has(path));
});

test('standalone inference shares one runtime dependency with an optional directory', () => {
    const g = fixture();
    const pom = fs.readFileSync(g.templatePath('pom.xml.tpl'), 'utf8');
    const render = (modelIntegration, streaming = false) => ejs.render(pom, {
        rootPackage: 'example', appName: 'test', appPort: 8080, hasInfra: false, hasSharedKernel: false,
        modelInference: inference.localInference(g) || streaming, modelIntegration
    });
    for (const integrated of [false, true]) {
        assert.equal(render(integrated).match(/<artifactId>medol-ai-runtime-core<\/artifactId>/g)?.length, 1);
    }
    inference.writeRuntime(g);
    assert.match(g.writes.get('modelinference/runtime/InferenceJson.kt'), /typealias InferenceJson/);
    const provider = g.writes.get('modelinference/runtime/InferenceProvider.kt');
    assert.match(provider, /HttpInferenceClient/);
    assert.doesNotMatch(provider, /java.net.http|Authorization/);
    g.model.slices = [];
    assert.doesNotMatch(render(false), /medol-ai-runtime/);
    assert.match(render(false, true), /medol-ai-runtime-core/);
});

test('queue guards derive dispatch and cancellation rounds exclusively from the built-in event stream', () => {
    const {model} = fixture();
    const slice = model.slices[0];
    const events = ['InferenceDispatchQueued', 'InferenceCancellationQueued', 'InferenceCancellationRequested'].map(name => ({name}));
    const changes = e => inference.queueAssignments(model, slice, e, events).join('');
    assert.equal(inference.queueState(model, slice, events).length, 2);
    assert.match(changes(events[0]), /dispatchedAttemptId = event.attemptId/);
    assert.match(changes(events[1]), /cancellationQueued = true/);
    assert.match(changes(events[2]), /cancellationQueued = false/);
    assert.match(inference.hooks(model, slice, {name: 'DispatchInference'}).guards, /dispatchedAttemptId == command.attemptId/);
    assert.match(inference.hooks(model, slice, {name: 'DispatchCancellation'}).guards, /state.cancellationQueued/);
    assert.match(inference.queueArgument(model, slice, events[1], {name: 'queuedAt'}), /plusNanos/);
    model.capabilityImports = [];
    assert.deepEqual(inference.queueState(model, slice, events), []);
    assert.equal(changes(events[1]), '');
    assert.equal(inference.queueArgument(model, slice, events[1], {name: 'queuedAt'}), undefined);
});

test('only deployments hosting ModelInference opt into execution in combined Compose', () => {
    const g = fixture();
    for (const local of [true, false]) {
        if (!local) g.model.slices = [];
        const render = name => ejs.render(fs.readFileSync(g.templatePath(name), 'utf8'), {
            modelInference: inference.localInference(g), appName: 'example', appPort: 8080,
            dbName: 'example', dbPort: 5432, umadbPort: 50051, envFile: '.env', moduleEnvFile: '.env',
            hasInfra: false, rootPackage: 'example', composeFile: 'docker-compose.yml',
            dockerComposeEnabled: 'false', migrationTable: 'history', deploymentFrontends: [],
            externalSystems: [], integrationClients: [], syncSourceContexts: []
        });
        assert.equal(render('application.yml').includes('  inference:\n    worker-enabled: ${MEDOL_INFERENCE_WORKER_ENABLED:false}'), local);
        assert.equal(render('docker-compose.yml').includes('MEDOL_INFERENCE_WORKER_ENABLED: "${MEDOL_INFERENCE_WORKER_ENABLED:-true}"'), local);
    }
});
