const {isDeepStrictEqual: equal} = require('node:util');

const groups = ['commands', 'events', 'readmodels', 'processors', 'screens', 'specifications'];
const collections = ['contexts', 'domains', 'deployments', 'frontendApplications', 'valueTypes', 'aggregates',
    'concepts', 'transitions', 'actors', 'externalSystems', 'accessPolicies', 'userJourneys'];

function index(model) {
    const nodes = new Map();
    const edges = new Map();
    const unresolved = new Set();
    const projections = new Map();
    function add(kind, item, slice) {
        const {id} = item;
        if (!id || nodes.has(id)) throw Error('Missing or duplicate model ID in ' + kind + ': ' + id);
        const context = slice?.context ?? item.context ?? (kind === 'contexts' ? item.name : undefined);
        nodes.set(id, {data: item, info: {id, kind, name: item.name ?? item.title ?? id,
            context, slice: slice?.name, sliceId: slice?.id}});
        if (kind === 'readmodels') {
            projections.set(context + '.' + item.name, id);
            projections.set(item.name, projections.has(item.name) ? null : id);
        }
    }
    function link(from, to) {
        if (!from || !to) return;
        if (!nodes.has(from) || !nodes.has(to)) {
            unresolved.add(from + ' -> ' + to);
            return;
        }
        if (!edges.has(from)) edges.set(from, new Set());
        edges.get(from).add(to);
    }
    for (const kind of collections) for (const item of model[kind] ?? []) {
        if (kind === 'contexts' && item.standaloneElements) {
            const {standaloneElements, ...context} = item;
            add(kind, context);
            for (const element of standaloneElements) add('standaloneElements', {...element, context: item.name});
        } else add(kind, item);
    }
    for (const slice of model.slices) {
        const data = {...slice};
        delete data.index;
        for (const kind of groups) {
            delete data[kind];
            for (const item of slice[kind] ?? []) add(kind, item, slice);
        }
        add('slices', data);
    }
    for (const {source, target, label} of model.relationships ?? []) {
        if (label === 'then') link(target, source);
        else link(source, target);
    }
    for (const [id, {data, info}] of nodes) {
        link(info.sliceId, id);
        for (const actor of data.actors ?? []) link(actor.id, id);
        for (const dep of data.dependencies ?? []) {
            if (dep.direction === 'INBOUND') link(dep.id, id);
            if (dep.direction === 'OUTBOUND') link(id, dep.id);
            // A form consumes the contract of the command it sends.
            if (info.kind === 'screens') link(dep.id, id);
            if (dep.elementType === 'SCREEN') link(id, dep.id);
        }
        for (const field of [...(data.fields ?? []), ...(data.resultFields ?? [])]) {
            link(field.typeRef?.id, id);
            const lookup = field.source?.lookup?.cacheProjection;
            if (lookup) {
                const key = lookup.includes('.') ? lookup : info.context + '.' + lookup;
                const ref = projections.get(key) ?? projections.get(lookup);
                if (ref) link(ref, id);
                else unresolved.add(key + ' -> ' + id);
            }
        }
        if (info.kind === 'specifications') {
            for (const step of [data.given, data.when, data.then].flat()) {
                if (step?.id && !step.outcome) link(step.id, id);
            }
        }
        if (info.kind === 'transitions') link(id, data.slice?.id);
        if (['concepts', 'aggregates'].includes(info.kind)) {
            for (const slice of data.slices ?? []) link(id, slice.id);
        }
    }
    return {nodes, edges, unresolved};
}

function changedKeys(before, after) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => !equal(before[k], after[k])).sort();
}

function compareNode(before, after) {
    const status = !before ? 'added' : !after ? 'removed' : 'modified';
    const result = {...(after ?? before).info, status};
    if (!before || !after) return result;
    const properties = changedKeys(before.data, after.data);
    if (before.info.sliceId !== after.info.sliceId) properties.push('sliceId');
    if (!properties.length) return;
    const fields = [];
    for (const group of ['fields', 'resultFields'].filter(k => properties.includes(k))) {
        const byName = item => new Map((item[group] ?? []).map(f => [f.name, f]));
        const old = byName(before.data);
        const next = byName(after.data);
        for (const name of new Set([...old.keys(), ...next.keys()])) {
            const a = old.get(name);
            const b = next.get(name);
            if (equal(a, b)) continue;
            const changed = changedKeys(a ?? {}, b ?? {});
            const review = !b || (!a && !b.optional && !b.generated) ||
                (a && ((!b.optional && a.optional) || ['type', 'typeRef', 'cardinality', 'idAttribute'].some(k => changed.includes(k))));
            const describe = f => f && ({type: f.type, cardinality: f.cardinality, optional: f.optional});
            fields.push({group, name, status: !a ? 'added' : !b ? 'removed' : 'modified',
                before: describe(a), after: describe(b), changed, review: Boolean(review)});
        }
    }
    return {...result, properties, fields};
}

// Traverse each version independently: a removed edge and a newly added edge
// must never form a path which existed in neither version.
function trace(graph, changes) {
    const paths = new Map();
    for (const {id} of changes) if (graph.nodes.has(id)) paths.set(id, [id]);
    for (const [id, chain] of paths) {
        for (const next of graph.edges.get(id) ?? []) {
            if (!paths.has(next)) paths.set(next, [...chain, next]);
        }
    }
    return paths;
}

function impact(before, after) {
    if (![before, after].every(model => Array.isArray(model.slices))) throw Error('Expected two exported models with slices');
    const old = index(before);
    const current = index(after);
    const ids = [...new Set([...old.nodes.keys(), ...current.nodes.keys()])].sort();
    const changes = ids.map(id => compareNode(old.nodes.get(id), current.nodes.get(id))).filter(Boolean);
    const previous = trace(old, changes);
    const next = trace(current, changes);
    const affected = [];
    const contexts = new Set();
    const slices = new Set();
    for (const id of ids) {
        if (!previous.has(id) && !next.has(id)) continue;
        for (const graph of [old, current]) {
            const info = graph.nodes.get(id)?.info;
            if (info?.context) contexts.add(info.context);
            if (info?.sliceId || info?.kind === 'slices') slices.add(info.sliceId ?? id);
        }
        const path = next.get(id) ?? previous.get(id);
        if (path.length > 1) affected.push({...(next.has(id) ? current : old).nodes.get(id).info,
            via: next.has(id) ? 'after' : 'before', path});
    }
    const scope = model => Object.fromEntries(Object.entries(model).filter(([key]) =>
        !['metadata', 'slices', ...collections].includes(key)));
    const deployments = kind => [...new Set([before, after].flatMap(model => (model[kind] ?? [])
        .filter(item => item.contexts?.some(c => contexts.has(c.name))).map(item => item.name)))].sort();
    const journeys = [...new Set([before, after].flatMap(model => (model.userJourneys ?? [])
        .filter(j => j.stages?.some(stage => contexts.has(stage.context))).map(j => j.name)))].sort();
    const impacted = [...changes, ...affected];
    const idsFor = (...kinds) => impacted.filter(item => kinds.includes(item.kind)).map(item => item.id);
    return {schemaVersion: 1, before: before.metadata?.source?.sha256, after: after.metadata?.source?.sha256,
        exporterChanged: before.metadata?.exporterSha256 !== after.metadata?.exporterSha256,
        projectChanges: changedKeys(scope(before), scope(after)), changes, affected,
        contexts: [...contexts].sort(), slices: [...slices].sort(),
        deployments: deployments('deployments'), frontendApplications: deployments('frontendApplications'), journeys,
        review: {
            contracts: idsFor('commands', 'readmodels'),
            projections: idsFor('readmodels'),
            specifications: idsFor('specifications'),
            compatibility: changes.filter(c => c.fields?.some(f => f.review) ||
                (c.status === 'removed' && ['valueTypes', 'commands', 'readmodels', 'events'].includes(c.kind)) ||
                (c.kind === 'valueTypes' && c.properties?.includes('values'))).map(c => c.id),
        },
        unresolved: [...current.unresolved].sort(),
        introduced: [...current.unresolved].filter(ref => !old.unresolved.has(ref)).sort(),
        resolved: [...old.unresolved].filter(ref => !current.unresolved.has(ref)).sort()};
}

function formatImpact(report) {
    const label = item => item.kind + ' ' + [item.kind === 'contexts' ? null : item.context, item.name].filter(Boolean).join('.');
    const lines = ['Model: ' + report.before + ' -> ' + report.after,
        'Direct: ' + report.changes.length + ' | Downstream: ' + report.affected.length +
        ' | Contexts: ' + report.contexts.length + ' | Slices: ' + report.slices.length];
    if (report.exporterChanged) lines.push('Exporter changed: differences may include tool changes.');
    if (report.review.compatibility.length) lines.push('Compatibility review: ' + report.review.compatibility.join(', '));
    for (const key of ['projectChanges', 'deployments', 'frontendApplications', 'journeys']) {
        if (report[key].length) lines.push(key + ': ' + report[key].join(', '));
    }
    for (const item of report.changes) {
        lines.push(item.status + ' ' + label(item) + ' [' + item.id + '] ' + (item.properties ?? []).join(', '));
        for (const f of item.fields ?? []) {
            lines.push('  ' + (f.review ? '[review] ' : '') + f.status + ' ' + f.group + '.' + f.name +
                ' ' + (f.before?.type ?? '-') + ' -> ' + (f.after?.type ?? '-') + (f.status === 'modified' ? ' (' + f.changed.join(', ') + ')' : ''));
        }
    }
    for (const item of report.affected) lines.push('  -> ' + label(item) + ' [' + item.via + ': ' + item.path.join(' -> ') + ']');
    if (report.unresolved.length) lines.push('Unresolved references: ' + report.unresolved.length +
        ' (' + report.introduced.length + ' new; see --json)');
    return lines.join('\n');
}

module.exports = {impact, formatImpact, indexModel: index};
