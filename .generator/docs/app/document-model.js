const {list} = require('./requirements');

function inputOrigin(field, slice) {
    if (field.generated) return 'generated';
    if (field.portOutput) return 'port';
    if (field.source) return field.source.kind;
    if (field.technicalAttribute) return 'technical';
    if (slice.actors?.length && !slice.processors?.length) return 'user';
    return 'unspecified';
}

function useCase(slice, viewsFor) {
    const actors = list(slice.actors);
    const processors = list(slice.processors);
    const commands = list(slice.commands);
    const events = list(slice.events);
    const specifications = list(slice.specifications);
    const views = viewsFor(slice);
    const initiation = actors.length && processors.length ? 'mixed'
        : actors.length ? 'user' : processors.length ? 'automation' : 'unspecified';
    return {
        id: 'UC-' + slice.id.replace(/^slice-/, '').toUpperCase(), sliceId: slice.id,
        name: slice.name ?? slice.title, context: slice.context, initiation,
        actors: actors.map(a => a.name), screens: list(slice.screens).map(s => s.name),
        commands: commands.map(c => c.name),
        triggers: processors.map(p => ({id: p.id, name: p.name, ...p.metadata})),
        businessRules: specifications.filter(s => s.rule).map(s => ({text: s.rule, sourceRefs: [s.id]})),
        flows: specifications.map(spec => ({
            sourceRefs: [spec.id], given: list(spec.given).map(e => e.id), when: list(spec.when).map(c => c.id),
            then: list(spec.then).map(e => e.outcome ? {outcome: e.outcome, message: e.description} : {eventId: e.id})
        })),
        openQuestions: [
            ...(initiation === 'unspecified' ? ['initiator'] : []),
            ...(!specifications.length ? ['acceptanceCriteria'] : []),
            ...list(slice.hotspots)
        ],
        inputs: commands.flatMap(command => list(command.fields).map(field => ({
            commandId: command.id, name: field.name, type: field.type, optional: !!field.optional,
            cardinality: field.cardinality, origin: inputOrigin(field, slice), source: field.source,
            required: !field.optional, sourceRefs: [command.id]
        }))),
        outcomes: events.map(e => ({id: e.id, name: e.name})),
        stateChange: slice.stateChange,
        views: views.map(v => ({id: v.id, name: v.name})),
        specifications,
        sourceRefs: [slice.id, ...[actors, processors, commands, events, specifications, list(slice.screens),
            views].flat().map(entry => entry.id)].filter(Boolean)
    };
}

function documentModel(model) {
    const slices = list(model.slices);
    if (slices.some(slice => !slice.id) || new Set(slices.map(slice => slice.id)).size !== slices.length) {
        throw new Error('Documentation requires unique slice IDs. Re-export the project model.');
    }
    const contexts = list(model.contexts);
    const entries = slices.flatMap(slice => ['screens', 'commands', 'events', 'readmodels', 'processors', 'specifications']
        .flatMap(key => list(slice[key]))).concat(contexts.flatMap(c => list(c.standaloneElements)));
    const byId = new Map(entries.map(item => [item.id, item]));
    const relations = list(model.relationships);
    const projections = new Map();
    const sources = new Map();
    function subscribe(event, view) {
        if (!event || !view) return;
        if (!projections.has(event.id)) projections.set(event.id, new Set());
        if (!sources.has(view.id)) sources.set(view.id, new Set());
        projections.get(event.id).add(view);
        sources.get(view.id).add(event);
    }
    for (const link of relations) {
        if (link.label === 'updates') subscribe(byId.get(link.source), byId.get(link.target));
    }
    const views = entries.filter(e => e.type === 'READMODEL');
    const viewsFor = slice => [...new Set([...list(slice.readmodels),
        ...list(slice.events).flatMap(e => [...(projections.get(e.id) ?? [])])])];
    return {model, slices, contexts, entries, byId, relations, views, sources, viewsFor};
}

module.exports = {documentModel, useCase};
