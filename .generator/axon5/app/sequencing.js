const {isDataExchangeExecutionProcessor, automationProcessingGroup, integrationProcessingGroup, readModelProcessingGroupFor} = require('./axon-processing');
const {processorRoute, triggerProcessorName} = require('./processor-writer');
const {projectionWrites, checkProjectionKey} = require('./read-model-writer');
const {pascal} = require('./model-helpers');
const {_eventTitle, _sliceTitle, _readmodelTitle} = require('../../common/util/naming');
const {contextPackage} = require('../../common/util/value-types');
const {tenantScoped} = require('./tenant-support');

function validateGroup(deployment, namespace, handlers) {
    if (!handlers.some(h => h.policy)) return;
    const fail = reason => {
        const methods = handlers.map(h => h.handler + '(' + h.event + ')').join(', ');
        throw new Error(`Invalid sequencing in ${deployment}/${namespace}: ${reason}. Handlers: ${methods}`);
    };
    if (handlers.some(h => !h.policy)) fail('partial coverage');
    if (new Set(handlers.map(h => h.policy.mode)).size !== 1) fail('mixed SERIAL and KEYED policies');
    if (handlers[0].policy.mode === 'SERIAL') return;

    const paths = new Map();
    const targets = new Set();
    for (const h of handlers) {
        const {context, name, field} = h.policy.target;
        const binding = h.policy.bindings.find(b => b.eventId === h.eventId);
        if (!binding) fail('missing binding for ' + h.event);
        targets.add(JSON.stringify([context, name, field, binding.type, h.tenant]));
        // One event class in one namespace can only select one key, even when
        // several handlers consume the same payload.
        const path = binding.path[0];
        if (paths.has(h.eventClass) && paths.get(h.eventClass) !== path) fail('conflicting paths for ' + h.event);
        paths.set(h.eventClass, path);
    }
    if (targets.size !== 1) fail('incompatible target, key type or tenant scope');
}

// Inspect the entire deployment even for partial slice generation. The bean
// catalog also reserves unused namespaces, so it cannot identify actual routes.
function planSequencing(generator) {
    const {model} = generator;
    const deployment = generator.currentDeployment?.name ?? model.deployment ?? 'application';
    const groups = new Map();
    const events = new Map(model.slices.flatMap(s => (s.events ?? []).map(e => [e.id, e])));
    function add(namespace, item, event, slice, className) {
        if (!groups.has(namespace)) groups.set(namespace, []);
        groups.get(namespace).push({
            handlerClass: [contextPackage(slice.context), _sliceTitle(slice.title ?? slice.name), className].join('.'),
            handler: item.modelContext + '.' + item.name, eventId: event.id,
            event: event.modelContext + '.' + event.name, policy: item.sequencing,
            eventClass: contextPackage(event.modelContext) + '.events.' + _eventTitle(event.title ?? event.name),
            tenant: tenantScoped(model, event.modelContext)
        });
    }
    function unmapped(item, reason) {
        if (item.sequencing) throw new Error(`Unmapped sequencing in ${deployment} for ${item.modelContext}.${item.name}: ${reason}`);
    }
    for (const context of model.contexts ?? []) {
        for (const item of context.standaloneElements ?? []) unmapped(item, 'no slice handler');
    }
    for (const slice of model.slices) {
        for (const item of [...slice.readmodels, ...slice.processors]) {
            const inbound = (item.dependencies ?? []).filter(d => d.direction === 'INBOUND' && d.elementType === 'EVENT');
            for (const dep of inbound) {
                if (slice.processors.includes(item)) {
                    if (isDataExchangeExecutionProcessor(item)) {
                        unmapped(item, 'custom data exchange handler');
                        continue;
                    }
                    const route = processorRoute(generator, item, dep);
                    if (!route) {
                        unmapped(item, 'no command handler for ' + dep.id);
                        continue;
                    }
                    const name = inbound.length > 1 ? triggerProcessorName(item, route.eventRef) : item.name;
                    add(route.targetDeployment ? integrationProcessingGroup(slice) : automationProcessingGroup(slice),
                        item, route.eventRef.event, slice, pascal(name) + 'Processor');
                    continue;
                }
                const event = events.get(dep.id);
                if (!event || !item.fields.length) {
                    unmapped(item, 'no projection handler for ' + dep.id);
                    continue;
                }
                if (item.projectionExtension || (model.operationAudit?.context === slice.context &&
                    model.operationAudit.readModel === item.name)) unmapped(item, 'custom projector');
                const namespace = readModelProcessingGroupFor(generator, slice.context, item);
                if (item.sequencing?.mode === 'KEYED') {
                    const ids = item.fields.filter(f => f.idAttribute);
                    const {keySource, keyValue} = projectionWrites(item, event);
                    const source = ids.length === 1 && keySource(ids[0]);
                    checkProjectionKey(item, event, ids, source && !source.optional ? keyValue(ids[0]) : undefined);
                }
                add(namespace, item, event, slice, _readmodelTitle(item.title ?? item.name) + 'Projector');
            }
        }
    }
    for (const [namespace, handlers] of groups) validateGroup(deployment, namespace, handlers);
    return groups;
}

function hasSequencing(model) {
    return model.slices.some(s => [...s.readmodels, ...s.processors].some(e => e.sequencing)) ||
        model.contexts.some(c => c.standaloneElements?.some(e => e.sequencing));
}

function checkDeployments(generator) {
    const model = generator.model;
    if (!hasSequencing(model)) return;
    if (generator._isMonoMode()) {
        for (const deployment of model.deployments) {
            generator._withDeployment(deployment, () => planSequencing(generator));
        }
    } else {
        planSequencing(generator);
    }
}

module.exports = {planSequencing, checkDeployments, hasSequencing};
