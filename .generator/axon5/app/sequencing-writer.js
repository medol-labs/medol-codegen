const {createHash} = require('node:crypto');
const {pascal, kebab} = require('./model-helpers');
const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const {planSequencing} = require('./sequencing');

const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const serialKey = 'medol:serial:v1';

function describe(namespace, handlers, deployment, rootPackage) {
    const policy = handlers[0]?.policy;
    const candidate = policy?.mode ?? 'LEGACY';
    const keyed = candidate === 'KEYED';
    const methods = handlers.map(h => {
        const binding = keyed && h.policy.bindings.find(b => b.eventId === h.eventId);
        return {
            handlerClass: rootPackage + '.' + h.handlerClass, method: 'on',
            handler: h.handler, event: h.event, eventId: h.eventId, eventClass: rootPackage + '.' + h.eventClass,
            ...(policy && {origin: h.policy.origin}),
            ...(binding && {path: binding.path, type: binding.type})
        };
    }).sort((a,b) => compare(a.handler,b.handler) || compare(a.event,b.event));
    const coverage = policy ? 'MAPPED' : methods.length ? 'UNDECLARED' : 'UNVERIFIED';
    const summary = {namespace, effective: 'LEGACY', candidate, coverage, methods};
    if (!policy) return summary;

    const encoding = keyed ? (handlers[0].tenant ? 'TENANT_PAIR_V1' : 'NATIVE_V1') : 'CONSTANT_V1';
    // Only semantic identities participate. Export IDs, display names, source
    // order and the distinction between explicit and inferred are not routing inputs.
    const target = keyed && {context: policy.target.context, name: policy.target.name, field: policy.target.field};
    // The generated @Event payloads currently use Axon's default 0.0.1.
    // A future payload revision requires an explicit conversion/compatibility decision.
    // A component-wide override changes which segments can accept an event. Old
    // method-only consumers must not join this group under the same bound plan.
    const multiComponent = new Set(methods.map(m => m.handlerClass)).size > 1;
    const rule = {version: 1, eventVersion: '0.0.1', deployment, namespace, candidate, encoding,
        ...(multiComponent && {componentRouting: 'SHARED_POLICY_V1'}),
        ...(keyed ? {target, ...(handlers[0].tenant && {tenantMetadata: 'tenantId', tenantField: 'medolTenantScope'})} : {serialKey})};
    const digest = sha256({...rule, methods: methods.map(({handler, event, path, type}) => ({handler, event, path, type}))});
    const className = 'Candidate' + pascal(namespace) + '_' + sha256(namespace).slice(0, 12);
    const classes = new Map();
    for (const method of methods) {
        const previous = classes.get(method.eventClass);
        if (previous && previous !== method.eventId) throw new Error(`Ambiguous Kotlin event class in ${namespace}: ${method.eventClass}`);
        classes.set(method.eventClass, method.eventId);
        if (keyed && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(method.path[0])) throw new Error('Invalid Kotlin sequencing field in ' + namespace);
    }
    return {...summary, ...rule, digest, className};
}

// Keep the existing token namespace. Tiered scans only wake observers, whereas
// the original scan updates every idle observation and requires group serialization.
function queueCandidate(model, deployment, group) {
    const events = model.slices.filter(s => s.context === 'ModelInference').flatMap(s => s.events ?? []);
    const tiered = require('./model-inference-writer').tiered(model);
    if (!events.length) return group;
    const handlers = group.methods.map(method => {
        const matches = events.filter(e => 'ModelInference.' + e.name === method.event);
        if (matches.length !== 1) throw new Error('Missing or ambiguous queue event ' + method.event);
        const event = matches[0];
        const key = event.name === 'InferenceScanQueued' ? 'occurrenceId' : 'taskId';
        const fields = event.fields.filter(f => f.name === key);
        if (fields.length !== 1 || fields[0].type !== 'UUID' || fields[0].optional ||
            fields[0].cardinality !== 'Single' || fields[0].typeRef)
            throw new Error('Expected required scalar UUID for ' + method.event + '.' + key);
        const policy = tiered ? {mode: 'KEYED', origin: 'RUNTIME',
            target: {context: 'ModelInference', name: 'InferenceQueue', field: 'routingKey'},
            bindings: [{eventId: event.id, path: [key], type: 'UUID'}]} : {mode: 'SERIAL', origin: 'RUNTIME'};
        return {handler: method.handler, event: method.event, eventId: event.id, policy,
            handlerClass: 'modelinference.runtime.InferenceQueue', eventClass: 'modelinference.events.' + event.name + 'Event'};
    });
    return {...describe(group.namespace, handlers, deployment, model.rootPackage), coverage: 'RUNTIME'};
}

function sequencingCatalog(generator, namespaces) {
    const {model, currentDeployment} = generator;
    const deployment = currentDeployment?.name ?? model.deployment ??
        (model.deployments?.length === 1 ? model.deployments[0].name : undefined) ?? 'application';
    const planned = planSequencing(generator);
    const names = new Set([...namespaces, ...planned.keys()]);
    // These notification handlers rely on automatic discovery rather than
    // explicitly declared EventProcessorDefinition beans.
    if (hasBuiltinCapability(model, 'SystemNotification') && model.slices.some(s => s.context === 'SystemNotification' &&
        s.commands.some(c => c.name === 'PublishSystemNotification'))) {
        for (const s of model.slices) {
            if (s.events.some(e => e.notifiable)) names.add('system-notification-' + kebab(s.context) + '-' + kebab(s.name));
        }
    }
    // Match the emission predicates of the runtime writers. Preserve Axon's
    // implicit package namespace for existing StreamControlRegistry Tokens.
    const runtime = new Map();
    function register(namespace, context, handler, methods) {
        if (planned.has(namespace) || runtime.has(namespace)) throw new Error('Duplicate runtime namespace ' + namespace);
        names.add(namespace);
        const pkg = model.rootPackage + '.' + context.toLowerCase();
        runtime.set(namespace, {namespace, effective: 'LEGACY', candidate: 'LEGACY', coverage: 'RUNTIME',
            methods: Object.entries(methods).flatMap(([method, events]) => events.map(event => ({
                handlerClass: pkg + '.runtime.' + handler, method, handler: context + '.' + handler,
                event: context + '.' + event, eventClass: pkg + '.events.' + event + 'Event'
            })))});
    }
    if (require('./model-inference-writer').localInference(generator)) {
        register('model-inference-queue', 'ModelInference', 'InferenceQueue',
            {on: ['InferenceDispatchQueued', 'InferenceCancellationQueued', 'InferenceScanQueued']});
        const queue = runtime.get('model-inference-queue');
        runtime.set(queue.namespace, queueCandidate(model, deployment, queue));
    }
    const streaming = require('./model-streaming-inference-writer');
    if (streaming.managed(model)) {
        register(model.rootPackage + '.modelstreaminginference.runtime', 'ModelStreamingInference', 'StreamControlRegistry',
            {changed: streaming.changes, lost: streaming.losses, revoked: ['StreamingBindingRevoked']});
    }
    const groups = [...names].sort().map(name => runtime.get(name) ??
        describe(name, planned.get(name) ?? [], deployment, model.rootPackage));
    return {version: 1, deployment, groups};
}

function templateData(model, catalog, catalogHash) {
    const candidates = catalog.groups.filter(g => g.className).map(g => ({
        ...g, branches: [...new Map(g.methods.map(m => [m.eventClass, m])).values()]
    }));
    // Bound the bytecode size of each initializer for large processor catalogs.
    const chunks = [];
    for (let i = 0; i < catalog.groups.length; i += 64) chunks.push(catalog.groups.slice(i, i + 64));
    return {rootPackage: model.rootPackage, deployment: catalog.deployment, catalogHash, candidates, chunks,
        literal: value => JSON.stringify(value).replaceAll('$', '\\$')};
}

function writeSequencing(generator, namespaces) {
    const catalog = sequencingCatalog(generator, namespaces);
    const resource = JSON.stringify(catalog, null, 2) + '\n';
    generator.fs.write(generator._destPath('src/main/resources/medol/axon-sequencing.json'), resource);
    generator.fs.copyTpl(generator.templatePath('sequencing/EventSequencing.kt.tpl'),
        generator._rootKotlinPath('shared/infrastructure/sequencing/EventSequencing.kt'),
        templateData(generator.model, catalog, createHash('sha256').update(resource).digest('hex')));
}

module.exports = {sequencingCatalog, writeSequencing};
