const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {fromCodegenModel} = require('../../../common/core/codegen-model');
const {loadCodegenModel} = require('../../../common/core/codegen-model-loader');
const {filterModelByDeployment} = require('../model-helpers');
const {planSequencing, checkDeployments} = require('../sequencing');
const {readModelWriterMethods} = require('../read-model-writer');
const {processorWriterMethods} = require('../processor-writer');

const serial = () => ({version: 1, mode: 'SERIAL', origin: 'EXPLICIT'});
const field = name => ({name, type: 'UUID', cardinality: 'Single', optional: false});
const target = (name, context = 'Orders') => ({context, name, field: 'rowId'});
const source = event => ({path: event.name + '.itemId', id: event.id, name: event.name, context: 'Orders', members: ['itemId']});
const binding = e => ({eventId: e.id, event: e.name, context: 'Orders', path: ['itemId'], type: 'UUID'});
const inbound = e => ({id: e.id, name: e.name, context: 'Orders', elementType: 'EVENT', direction: 'INBOUND'});
const keyed = (name, events) => ({version: 1, mode: 'KEYED', origin: 'EXPLICIT', target: target(name), bindings: events.map(binding)});

function fixture() {
    const element = (type, name) => ({id: name, type, name, title: name, modelContext: 'Orders', dependencies: [], fields: []});
    const events = ['Created', 'Changed'].map(name => ({...element('EVENT', name), fields: [field('itemId'), field('other')]}));
    const id = () => ({...field('rowId'), idAttribute: true, source: {
        kind: 'direct', from: events.map(e => source(e).path), eventRefs: events.map(source)
    }});
    const command = {...element('COMMAND', 'Apply'), fields: [id()]};
    const processors = events.map(e => ({...element('PROCESSOR', 'On' + e.name), sequencing: keyed('Apply', [e]),
        dependencies: [inbound(e), {id: command.id, elementType: 'COMMAND', direction: 'OUTBOUND'}]}));
    const view = {...element('READMODEL', 'View'), dependencies: events.map(inbound), fields: [id()],
        sequencing: {...keyed('View', events), origin: 'PROJECTION_ID'}};
    const slice = {id: 'record', name: 'Record', context: 'Orders', title: 'Record', commands: [command],
        events, processors, readmodels: [view], concepts: [], tags: []};
    const model = {rootPackage: 'example', contexts: [{name: 'Orders'}], slices: [slice]};
    return {model, slice, events, processors, command, view};
}

test('both CodegenModel entry points preserve v1 and reject invalid input before deployment filtering', t => {
    const {model, view} = fixture();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sequencing-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const write = () => fs.writeFileSync(path.join(dir, 'codegen-model.json'), JSON.stringify(model));
    write();
    for (const loaded of [fromCodegenModel(model), loadCodegenModel(dir)]) {
        assert.deepEqual(loaded.slices[0].readmodels[0].sequencing, view.sequencing);
    }
    view.sequencing.version = 2;
    model.deployments = [{name: 'Other', contexts: [{name: 'Elsewhere'}]}];
    model.contexts.push({name: 'Elsewhere'});
    write();
    const old = process.env.CODEGEN_DEPLOYMENT;
    try {
        process.env.CODEGEN_DEPLOYMENT = 'Other';
        assert.throws(() => loadCodegenModel(dir), /Orders.View.*version/);
        assert.throws(() => fromCodegenModel(model), /Orders.View.*version/);
    } finally {
        if (old === undefined) delete process.env.CODEGEN_DEPLOYMENT;
        else process.env.CODEGEN_DEPLOYMENT = old;
    }
});

test('rejects forged identity, missing/duplicate/extra bindings, unsafe sources and unsupported declarations', () => {
    for (const change of [
        f => f.view.sequencing.bindings.pop(),
        f => f.view.sequencing.bindings.push(binding(f.events[0])),
        f => f.view.sequencing.bindings[1] = binding(f.events[0]),
        f => f.view.sequencing.bindings[0].context = 'Unknown',
        f => f.view.sequencing.bindings[0].type = 'Long',
        f => f.view.sequencing.bindings[0].path = ['other'],
        f => f.view.sequencing.bindings[0].path = ['itemId','nested'],
        f => f.view.sequencing.target.name = 'Other',
        f => f.view.sequencing.origin = 'GUESSED',
        f => f.view.sequencing.mode = 'OTHER',
        f => f.events[0].fields[0].optional = true,
        f => f.events[0].fields[0].cardinality = 'Multiple',
        f => f.view.fields[0].source.eventRefs.pop(),
        f => f.view.fields[0].generated = true,
        f => f.view.sync = true,
        f => f.command.sequencing = serial(),
        f => f.processors[0].metadata = {fanOutSource: 'Created.items'},
        f => f.processors[0].sequencing.origin = 'PROJECTION_ID',
        f => f.processors[0].sequencing.mode = 'SERIAL',
        f => f.processors[0].sequencing.target.field = 'other'
    ]) {
        const f = fixture();
        change(f);
        assert.throws(() => fromCodegenModel(f.model), /sequencing/, String(change));
    }
});

test('a shared namespace requires complete policy coverage, compatible modes, type and target', () => {
    const {model, processors} = fixture();
    const groups = planSequencing({model});
    assert.equal(groups.get('automation-orders-record').length, 2);
    assert(!groups.has('integration-orders-record'));
    const [a,b] = processors;
    b.sequencing.bindings[0].type = 'Long';
    assert.throws(() => planSequencing({model}), /incompatible target/);
    b.sequencing.bindings[0].type = 'UUID';
    b.sequencing.target.name = 'Other';
    assert.throws(() => planSequencing({model}), /incompatible target/);
    b.sequencing = serial();
    assert.throws(() => planSequencing({model}), /mixed SERIAL/);
    a.sequencing = serial();
    assert.doesNotThrow(() => planSequencing({model}));
    delete b.sequencing;
    assert.throws(() => planSequencing({model}), /partial coverage/);
    delete a.sequencing;
    assert.doesNotThrow(() => planSequencing({model}));
});

test('one event cannot select two paths inside one group', () => {
    const {model, processors} = fixture();
    const other = structuredClone(processors[0]);
    other.name = 'Other';
    other.sequencing.bindings[0].path = ['other'];
    processors.push(other);
    assert.throws(() => planSequencing({model}), /conflicting paths/);
});

test('preflight and emitted Kotlin use the same projection key even when the field was renamed', () => {
    const {model, slice, view} = fixture();
    let text;
    const writer = {...readModelWriterMethods, model, _kotlinPath: p => p, fs: {write: (_, t) => {text = t;}}};
    const write = () => writer._writeReadModelProjector('example.orders', 'orders', 'record', slice, view, 'View', view.fields);
    write();
    assert.equal(text.match(/findProjectionById\(event.itemId\)/g).length, 2);
    view.fields[0].source.eventRefs[0].members = ['other'];
    assert.throws(write, /projection writes event.other, expected event.itemId/);
    assert.throws(() => planSequencing(writer), /projection writes event.other/);
});

test('deployment-local commands and remote calls use separate generated namespaces', () => {
    const {model, slice, processors, command} = fixture();
    const remote = {name: 'Remote', contexts: [{name: 'Warehouse'}]};
    const local = {name: 'Local', contexts: model.contexts};
    const other = {...command, id: 'send', modelContext: 'Warehouse', name: 'Send'};
    const fullModel = {...model, deployments: [local, remote], slices: [...model.slices,
        {context: 'Warehouse', commands: [other], events: [], readmodels: [], processors: []}]};
    processors[1].dependencies[1].id = other.id;
    processors[1].sequencing = serial();
    const generator = {model: filterModelByDeployment(fullModel, local), fullModel};
    const routes = [];
    const writer = {...processorWriterMethods, ...generator,
        _writeLocalCommandProcessor: () => routes.push('local'), _writeRemoteCommandProcessor: () => routes.push('remote'),
        _writeIntegrationClient() {}, _integrationClientClass() {return 'Client';}};
    writer._writeProcessors(slice);
    assert.deepEqual(routes, ['local','remote']);
    const groups = planSequencing(generator);
    assert.equal(groups.get('automation-orders-record')[0].policy.mode, 'KEYED');
    assert.equal(groups.get('integration-orders-record')[0].policy.mode, 'SERIAL');
    assert.doesNotThrow(() => checkDeployments({...generator, model: fullModel, _isMonoMode: () => true,
        _withDeployment(deployment, run) {this.model = filterModelByDeployment(fullModel, deployment); run();}}));
});

test('missing handlers fail closed, legacy models without a contract skip preflight', () => {
    const {model, processors, view} = fixture();
    processors[0].dependencies.pop();
    assert.throws(() => planSequencing({model}), /no command handler/);
    for (const item of [...processors, view]) delete item.sequencing;
    assert.doesNotThrow(() => checkDeployments({model}));
});

const {sequencingCatalog, writeSequencing} = require('../sequencing-writer');
const ejs = require('ejs');

function render(model, namespaces = []) {
    const writes = new Map();
    writeSequencing({model, _destPath: p => p, _rootKotlinPath: p => p,
        templatePath: p => path.join(__dirname, '../templates', p),
        fs: {write: (p, text) => writes.set(p, text),
            copyTpl: (src, p, data) => writes.set(p, ejs.render(fs.readFileSync(src, 'utf8'), data))}}, namespaces);
    return {catalog: JSON.parse(writes.get('src/main/resources/medol/axon-sequencing.json')),
        kotlin: writes.get('shared/infrastructure/sequencing/EventSequencing.kt')};
}

test('generated candidates stay inactive and distinguish reserved groups from mapped methods', () => {
    const {model, processors} = fixture();
    processors.forEach(p => p.sequencing = serial());
    const {catalog, kotlin} = render(model, ['model-inference-queue', 'integration-orders-record']);
    assert.equal(catalog.version, 1);
    assert(catalog.groups.every(g => g.effective === 'LEGACY'));
    assert.deepEqual(catalog.groups.map(g => g.candidate), ['SERIAL', 'LEGACY', 'LEGACY', 'KEYED']);
    assert.equal(catalog.groups[0].eventVersion, '0.0.1');
    assert.equal(kotlin.match(/checkEventVersion\(message, "0.0.1"\)/g).length, 2);
    assert.match(kotlin, /message.metadata\(\)\["axon_event_version"\]/);
    assert.equal(catalog.groups[2].coverage, 'UNVERIFIED');
    assert.equal(catalog.groups[3].methods.length, 2);
    assert.equal(catalog.groups[3].methods[0].origin, 'PROJECTION_ID');
    assert.match(kotlin, /effective: Mode get\(\) = Mode.LEGACY/);
    assert.match(kotlin, /return "medol:serial:v1"/);
    assert.match(kotlin, /is example.orders.events.CreatedEvent -> event.`itemId`/);
    assert.doesNotMatch(kotlin, /@Bean|@Component|@SequencingPolicy|ThreadLocal|Optional.empty|hashCode\(\) %/);
    for (const g of catalog.groups.filter(g => g.className)) {
        assert(kotlin.includes('class ' + g.className + ' : SequencingPolicy<EventMessage>'));
        assert(kotlin.includes(g.digest));
    }
});

test('semantic digests ignore export IDs and ordering but change with deployment, key path, type and tenant composition', () => {
    const {model, processors, events, slice} = fixture();
    const digest = () => sequencingCatalog({model}, []).groups[0].digest;
    const initial = digest();
    assert.match(initial, /^[0-9a-f]{64}$/);
    processors.reverse();
    events.reverse();
    assert.equal(digest(), initial);
    const oldId = events[0].id;
    const changed = JSON.parse(JSON.stringify(model, (key, value) =>
        (key === 'id' || key === 'eventId') && value === oldId ? 'new-id' : value));
    assert.equal(sequencingCatalog({model: changed}, []).groups[0].digest, initial);
    model.deployment = 'Other';
    assert.notEqual(digest(), initial);
    delete model.deployment;
    processors[0].sequencing.bindings[0].path = ['other'];
    assert.notEqual(digest(), initial);
    processors[0].sequencing.bindings[0].path = ['itemId'];
    for (const p of processors) p.sequencing.bindings[0].type = 'String';
    assert.notEqual(digest(), initial);
    slice.readmodels = [];
    assert.match(render(model).kotlin, /!key.isNullOrBlank\(\)/);
    for (const p of processors) p.sequencing.bindings[0].type = 'UUID';
    model.tenancy = {enabled: true, managementContexts: ['Admin'],
        directory: {context:'Admin', readModel:'Directory', mappings:{id:'id', state:'state'}},
        memberships: {context:'Admin', readModel:'Memberships', mappings:{id:'id', tenant:'tenant', user:'user', state:'state'}}};
    assert.notEqual(digest(), initial);
    const {catalog, kotlin} = render(model);
    assert.equal(catalog.groups[0].encoding, 'TENANT_PAIR_V1');
    assert.match(kotlin, /message.metadata\(\)\["tenantId"\]/);
    assert.match(kotlin, /event.medolTenantScope == tenant/);
    assert.match(kotlin, /return TenantKey\(tenant, key\)/);
});

test('legacy and empty catalogs emit no policy, duplicate Kotlin event types are rejected', () => {
    const {model, processors, view, events} = fixture();
    events[1].title = events[0].title;
    assert.throws(() => render(model), /Ambiguous Kotlin event class/);
    for (const item of [...processors, view]) delete item.sequencing;
    const legacy = render(model);
    assert(legacy.catalog.groups.every(g => !g.digest && !g.className && g.coverage === 'UNDECLARED'));
    assert.doesNotMatch(legacy.kotlin, /class Candidate/);
    assert.deepEqual(render({...model, slices: []}).catalog.groups, []);
});

test('compiled catalog pins generated handler names, including split automation triggers', () => {
    const {model, processors, events} = fixture();
    processors.pop();
    processors[0].dependencies.push(inbound(events[1]));
    processors[0].sequencing = keyed('Apply', events);
    const {catalog, kotlin} = render(model);
    assert.equal(catalog.groups.find(g => g.namespace.startsWith('automation-')).componentRouting, 'SHARED_POLICY_V1');
    assert.equal(catalog.groups.find(g => g.namespace.startsWith('readmodel-')).componentRouting, undefined);
    const methods = catalog.groups.flatMap(g => g.methods);
    assert.deepEqual(methods.map(m => m.handlerClass), [
        'example.orders.record.OnCreatedOnOrdersChangedProcessor',
        'example.orders.record.OnCreatedOnOrdersCreatedProcessor',
        'example.orders.record.ViewReadModelProjector',
        'example.orders.record.ViewReadModelProjector'
    ]);
    assert(methods.every(m => m.method === 'on'));
    const hash = require('node:crypto').createHash('sha256').update(JSON.stringify(catalog, null, 2) + '\n').digest('hex');
    assert(kotlin.includes('const val catalogHash = "' + hash + '"'));
});

test('runtime catalog follows local writer gates and preserves existing legacy namespaces', () => {
    const model = {rootPackage: 'demo', slices: [], capabilityImports: []};
    const groups = () => sequencingCatalog({model}, ['model-inference-queue']).groups;
    assert.deepEqual(groups()[0].methods, []);
    model.capabilityImports.push({name: 'ModelInference'}, {name: 'ModelStreamingInference'});
    model.slices.push({readmodels: [], processors: [], context: 'ModelInference', name: 'CreateInferenceTask'});
    const queue = groups()[0];
    assert.equal(queue.coverage, 'RUNTIME');
    assert.equal(queue.candidate, 'LEGACY');
    assert.deepEqual(queue.methods.map(m => m.eventClass),
        ['DispatchQueued', 'CancellationQueued', 'ScanQueued'].map(e => 'demo.modelinference.events.Inference' + e + 'Event'));
    assert.ok(queue.methods.every(m => m.method === 'on' && m.handlerClass === 'demo.modelinference.runtime.InferenceQueue'));
    model.slices.push({readmodels: [], processors: [], context: 'ModelStreamingInference', name: 'RequestStreamAllocation',
        commands: [{name: 'DefineStreamingCapability'}],
        events: [{name: 'StreamingInferenceSessionCreated', fields: [{name: 'sourceIdentity'}]}]});
    assert.equal(groups().length, 1);
    model.slices.push({readmodels: [], processors: [], context: 'ModelStreamingInference', name: 'SwitchStreamingBinding'});
    const stream = groups().find(g => g.namespace === 'demo.modelstreaminginference.runtime');
    assert.equal(stream.candidate, 'LEGACY');
    assert.equal(stream.methods.length, 20);
    assert.equal(new Set(stream.methods.map(m => m.eventClass)).size, 20);
    assert.ok(stream.methods.every(m => m.handlerClass === stream.namespace + '.StreamControlRegistry'));
    assert.equal(stream.methods.find(m => m.event.endsWith('.StreamingBindingRevoked')).method, 'revoked');
});

test('inference queue binds tasks and wake-only scans in the existing namespace; mutating scans stay serial', () => {
    const events = ['InferenceDispatchQueued', 'InferenceCancellationQueued', 'InferenceScanQueued'].map((name, i) =>
        ({name, id: String(i), fields: [field(i === 2 ? 'occurrenceId' : 'taskId')]}));
    const model = {rootPackage: 'demo', capabilityImports: [{name: 'ModelInference'}],
        slices: [{context: 'ModelInference', name: 'Queue', events, processors: [], readmodels: []}]};
    const queue = () => render(model).catalog.groups.find(g => g.namespace === 'model-inference-queue');
    const legacy = queue();
    assert.equal(legacy.candidate, 'SERIAL');
    assert.equal(legacy.encoding, 'CONSTANT_V1');
    events.push({name: 'InferenceTaskCreated', fields: [{name: 'serviceClass', type: 'InferenceServiceClass'}]});
    const candidate = queue();
    assert.equal(candidate.effective, 'LEGACY');
    assert.equal(candidate.candidate, 'KEYED');
    assert.equal(candidate.coverage, 'RUNTIME');
    assert.notEqual(candidate.digest, legacy.digest);
    assert.deepEqual(Object.fromEntries(candidate.methods.map(m => [m.event, m.path[0]])), {
        'ModelInference.InferenceDispatchQueued': 'taskId', 'ModelInference.InferenceCancellationQueued': 'taskId',
        'ModelInference.InferenceScanQueued': 'occurrenceId'
    });
    assert.match(render(model).kotlin, /InferenceScanQueuedEvent -> event.`occurrenceId`/);
    events.reverse();
    assert.equal(queue().digest, candidate.digest);
    const scan = events.find(e => e.name === 'InferenceScanQueued');
    scan.fields[0].optional = true;
    assert.throws(queue, /required scalar UUID/);
    events.splice(events.indexOf(scan), 1);
    assert.throws(queue, /Missing or ambiguous queue event/);
});
