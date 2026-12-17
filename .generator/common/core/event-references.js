// Validate against the complete model before filtering a deployment. A short
// event name is local first, then globally unique, never declaration-order based.
function validateEventReferences(model) {
    const byId = new Map();
    const byName = new Map();
    for (const slice of model.slices ?? []) {
        for (const event of slice.events ?? []) {
            const record = {id: event.id, context: slice.context ?? slice.chapter, name: event.name};
            if (event.id) byId.set(event.id, record);
            if (!event.name) continue;
            for (const key of [event.name, `${record.context}.${event.name}`]) {
                if (!byName.has(key)) byName.set(key, []);
                byName.get(key).push(record);
            }
        }
    }
    function resolve(context, name) {
        const matches = byName.get(name) ?? [];
        const local = matches.filter(m => m.context === context);
        const candidates = local.length ? local : matches;
        if (candidates.length > 1) throw new Error(`Ambiguous event ${name} in ${context}: qualify its context`);
        return candidates[0];
    }
    for (const slice of model.slices ?? []) {
        const context = slice.context ?? slice.chapter;
        for (const item of ['commands', 'events', 'readmodels', 'processors'].flatMap(k => slice[k] ?? [])) {
            for (const dep of item.dependencies ?? []) {
                if (dep.elementType !== 'EVENT' || !dep.context) continue;
                const event = byId.get(dep.id);
                if (!event || dep.context !== event.context || dep.name !== event.name) {
                    throw new Error(`Invalid event dependency ${dep.context}.${dep.name} on ${context}.${item.name}`);
                }
            }
            for (const [key, name] of Object.entries(item.metadata ?? {})) {
                if (!/^on\d*$/.test(key) || item.metadata[key + 'Kind'] === 'todo') continue;
                const event = resolve(context, name);
                if (name.includes('.') && (!event || !item.dependencies?.some(d => d.id === event.id &&
                    (d.direction ?? d.type) === 'INBOUND' && d.elementType === 'EVENT'))) {
                    throw new Error(`Unbound event trigger ${name} on ${context}.${item.name}`);
                }
            }
            for (const field of [...(item.fields ?? []), ...(item.resultFields ?? [])]) {
                const source = field.source;
                for (const path of Array.isArray(source?.from) ? source.from : []) {
                    const parts = path.split('.');
                    if (parts.length < 2 || source.eventRefs?.some(ref => ref.path === path)) continue;
                    if (parts.length > 2 && byName.has(parts.slice(0, 2).join('.'))) continue;
                    if (byName.has(parts[0])) resolve(context, parts[0]);
                }
                for (const ref of source?.eventRefs ?? []) {
                    const event = byId.get(ref.id);
                    const suffix = '.' + ref.members.join('.');
                    const owner = ref.path.slice(0, -suffix.length);
                    const key = owner.split('.').slice(-2).join('.');
                    const resolved = resolve(context, key);
                    if (!event || event.context !== ref.context || event.name !== ref.name ||
                        !source.from?.includes(ref.path) || !ref.path.endsWith(suffix) ||
                        resolved?.id !== ref.id) {
                        throw new Error(`Invalid event source ${ref.path} on ${context}.${item.name}.${field.name}`);
                    }
                }
            }
        }
    }
}

// Empty means this mapping belongs to a different event. Undefined denotes a
// legacy mapping without resolved identities.
function eventPaths(source, event) {
    if (!source?.eventRefs?.length) return undefined;
    return source.eventRefs.filter(ref => ref.id === event.id).map(ref => ref.members);
}

module.exports = {validateEventReferences, eventPaths};
