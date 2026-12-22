// Check the complete, unfiltered export. Deployment filtering can hide event
// definitions and command owners, and normalization can supply missing defaults.
function scalar(field) {
    return field && field.cardinality === 'Single' && field.optional === false && !field.typeRef &&
        ['UUID', 'Long', 'String'].includes(field.type);
}

function directId(item) {
    const ids = (item.fields ?? []).filter(f => f.idAttribute === true);
    const id = ids[0];
    const source = id?.source;
    if (ids.length !== 1 || id.generated || !scalar(id) || source?.kind !== 'direct' ||
        source.lookup || source.rule || source.calculation || !Array.isArray(source.from) ||
        !Array.isArray(source.eventRefs) || !source.eventRefs.length ||
        source.from.length !== source.eventRefs.length ||
        new Set(source.from).size !== source.from.length ||
        new Set(source.eventRefs.map(r => r.path)).size !== source.from.length ||
        !source.eventRefs.every(r => Array.isArray(r.members) && r.members.length === 1 &&
            source.from.includes(r.path) && [r.name, r.context + '.' + r.name].some(p => r.path === p + '.' + r.members[0]))) return;
    return {id, refs: source.eventRefs};
}

function mapsKey(key, binding) {
    const refs = key?.refs.filter(r => r.id === binding.eventId);
    return refs?.length === 1 && key.id.type === binding.type && refs[0].name === binding.event &&
        refs[0].context === binding.context && refs[0].members[0] === binding.path[0];
}

function automationTarget(model, item, binding) {
    const fallback = {context: binding.context, name: binding.event, field: binding.path[0]};
    const outs = item.dependencies.filter(d => d.direction === 'OUTBOUND' && d.elementType === 'COMMAND');
    if (outs.length !== 1) return fallback;
    const commands = model.slices.flatMap(s => s.commands ?? []).filter(c => c.id === outs[0].id);
    if (commands.length !== 1) return fallback;
    const command = commands[0];
    const key = directId(command);
    if (!mapsKey(key, binding)) return fallback;
    const context = command.modelContext;
    const owners = new Map((model.transitions ?? []).filter(t => t.command?.id === command.id && t.context === context)
        .map(t => [t.owner.id, t.owner.name]));
    const name = owners.size === 1 ? [...owners.values()][0] : command.aggregate?.name ?? command.name;
    return {context, name, field: key.id.name};
}

function validateSequencing(model) {
    const events = new Map();
    const duplicates = new Set();
    const consumers = [];
    const syncSources = new Set();
    const ids = new Set();
    function collect(item, context, type) {
        if (ids.has(item.id)) duplicates.add(item.id);
        ids.add(item.id);
        if (type === 'EVENT') events.set(item.id, {item, context});
        if (item.syncSource) syncSources.add(item.syncSource);
        if (item.sequencing !== undefined) consumers.push({item, context, type});
    }
    for (const s of model.slices ?? []) {
        for (const [list, type] of [['events','EVENT'], ['commands','COMMAND'], ['screens','SCREEN'],
            ['processors','PROCESSOR'], ['readmodels','READMODEL']]) {
            for (const item of s[list] ?? []) collect(item, s.context, type);
        }
    }
    for (const c of model.contexts ?? []) {
        for (const item of c.standaloneElements ?? []) collect(item, c.name, item.type);
    }
    for (const {item, context, type} of consumers) {
        const p = item.sequencing;
        const fail = message => { throw new Error(`Invalid sequencing on ${context}.${item.name}: ${message}`); };
        if (!p || p.version !== 1) fail('unsupported version');
        if (!['SERIAL', 'KEYED'].includes(p.mode)) fail('unknown mode');
        if (p.origin !== 'EXPLICIT' && !(p.origin === 'PROJECTION_ID' && p.mode === 'KEYED' && type === 'READMODEL')) {
            fail('invalid origin');
        }
        if (!context || !item.name || !item.id || duplicates.has(item.id) || item.modelContext !== context ||
            item.type !== type || !['READMODEL', 'PROCESSOR'].includes(type) || item.sync ||
            Object.entries(item.metadata ?? {}).some(([k,v]) => /^on\d*Kind$/.test(k) && v === 'todo')) {
            fail('expected a unique asynchronous event consumer');
        }
        const inputs = new Map();
        for (const dep of item.dependencies ?? []) {
            if (dep.direction !== 'INBOUND' || dep.elementType !== 'EVENT') continue;
            const entry = events.get(dep.id);
            const event = entry?.item;
            if (!dep.id || !event || duplicates.has(dep.id) || inputs.has(dep.id) || event.type !== 'EVENT' ||
                !dep.context || !dep.name || entry.context !== dep.context || event.modelContext !== dep.context ||
                event.name !== dep.name) fail('missing, duplicate or inconsistent event dependency ' + dep.id);
            inputs.set(dep.id, event);
        }
        if (!inputs.size) fail('no inbound events');
        for (const [key, ref] of Object.entries(item.metadata ?? {})) {
            if (!/^on\d*$/.test(key)) continue;
            const matches = [...events.values()].filter(e => e.item.name === ref || e.context + '.' + e.item.name === ref);
            const local = matches.filter(e => e.context === context);
            const candidates = local.length ? local : matches;
            if (candidates.length !== 1 || !inputs.has(candidates[0].item.id)) fail('unbound trigger ' + ref);
        }
        if (p.mode === 'SERIAL') {
            if ('bindings' in p || 'target' in p) fail('serial policy cannot have bindings or a target');
            continue;
        }
        if (!Array.isArray(p.bindings) || p.bindings.length !== inputs.size) fail('expected one binding per event');
        const key = type === 'READMODEL' && directId(item);
        if (type === 'READMODEL') {
            if (!key || key.refs.length !== inputs.size || item.projectionExtension) fail('expected a single directly mapped projection ID');
            if (p.origin === 'PROJECTION_ID' && (item.todo || item.syncSource || syncSources.has(item.name) ||
                syncSources.has(context + '.' + item.name) || item.fields.some(f => f.source?.lookup))) fail('unsafe projection inference');
        } else if (item.metadata?.fanOutSource || inputs.size !== 1) fail('keyed automation requires one trigger without fan-out');
        for (const b of p.bindings) {
            const event = inputs.get(b?.eventId);
            if (!event || event.modelContext !== b.context || event.name !== b.event ||
                !Array.isArray(b.path) || b.path.length !== 1 || typeof b.path[0] !== 'string' || !b.path[0]) {
                fail('invalid or duplicate binding ' + b?.eventId);
            }
            inputs.delete(b.eventId);
            const fields = (event.fields ?? []).filter(f => f.name === b.path[0]);
            if (fields.length !== 1 || !scalar(fields[0]) || fields[0].type !== b.type) {
                fail('invalid scalar key ' + [b.context, b.event, ...b.path].join('.'));
            }
            if (key && !mapsKey(key, b)) fail('binding differs from projection ID source for ' + b.event);
        }
        const target = key ? {context, name: item.name, field: key.id.name} : automationTarget(model, item, p.bindings[0]);
        if (['context', 'name', 'field'].some(k => !target[k] || p.target?.[k] !== target[k])) fail('inconsistent target identity');
    }
}

module.exports = {validateSequencing};
