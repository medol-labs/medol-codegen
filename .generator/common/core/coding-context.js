const fs = require('node:fs');
const {indexModel} = require('./model-impact');
const {slicePortPath, manualInfrastructurePortPathForCommand} = require('../../axon5/app/infrastructure-port-writer');
const {kebab} = require('../../refine/app/model-utils');

// Keep the brief structural. Do not copy source text, examples, credentials,
// free-form instructions or the contents of project files into model context.
function locate(slice, files, resolve) {
    const backend = slicePortPath({...slice, title: slice.title ?? slice.name});
    const pages = new Set([slice, ...(slice.readmodels ?? [])].map(item =>
        'src/contexts/' + kebab(slice.context) + '/slices/' + kebab(item.title ?? item.name) + '/'));
    const tracked = [];
    const roots = new Set();
    for (const {target, name, kind} of files) {
        if (target === 'axon5') {
            const marker = '/context/' + backend + '/';
            const at = name.indexOf(marker);
            if (at < 0 || !name.slice(0, at).includes('/kotlin/')) continue;
            roots.add(name.slice(0, at));
        } else if (target !== 'refine' || ![...pages].some(page => ('/' + name).includes('/' + page))) continue;
        tracked.push({name, kind, present: fs.existsSync(resolve(name))});
    }
    const extensions = [];
    function add(directory, purpose) {
        const location = resolve(directory);
        const present = fs.statSync(location, {throwIfNoEntry: false})?.isDirectory() ?? false;
        const implementations = present ? fs.readdirSync(location, {withFileTypes: true})
            .filter(entry => entry.isFile() && entry.name.endsWith('.kt')).map(entry => entry.name).sort() : [];
        extensions.push({directory, purpose, present, implementations});
    }
    for (const root of roots) {
        if (slice.commands?.length) add(root + '/domain/' + backend, 'decision');
        for (const command of slice.commands ?? []) {
            const port = manualInfrastructurePortPathForCommand(slice, command);
            if (port) add(root + '/infrastructure/' + port, 'adapter');
        }
    }
    return {tracked, extensions};
}

function contract({id, name, fields, port}) {
    return {id, name, port: Boolean(port), fields: (fields ?? []).map(field => ({
        name: field.name, type: field.type, cardinality: field.cardinality, optional: field.optional,
        generated: field.generated, source: field.source?.kind
    }))};
}

function select(model, selector) {
    if (!selector) return {};
    const contexts = model.contexts.filter(c => c.id === selector || c.name === selector);
    if (contexts.length === 1) return {context: contexts[0].name};
    const matches = model.slices.filter(s => s.id === selector || s.name === selector ||
        s.context + '.' + s.name === selector);
    if (matches.length !== 1) throw Error('Unknown or ambiguous selector; use Context.Slice or a slice ID');
    return {context: matches[0].context, slice: matches[0]};
}

function describe(model, selector, targets, files, resolve, impact) {
    const {context, slice} = select(model, selector);
    const slices = model.slices.filter(s => !context || s.context === context);
    const scope = items => (items ?? []).filter(item => !context || item.contexts?.some(c => c.name === context))
        .map(item => item.name);
    const report = {
        schemaVersion: 1, domain: model.domain, source: '.medol/source.medol', revision: model.metadata.source.sha256,
        targets, deployments: scope(model.deployments), frontends: scope(model.frontendApplications),
        contexts: model.contexts.filter(c => !context || c.name === context).map(c => ({
            id: c.id, name: c.name, sliceCount: slices.filter(s => s.context === c.name).length
        })),
        boundaries: [
            'Edit domain behavior in the project model, not generated code.',
            'Use domain/ for decision overrides and infrastructure/ for adapters, outside context/.',
            'Check ./medol ownership FILE before editing. A keep decision is not manual ownership.',
            'Review ./medol diff and run ./medol check plus affected application tests.'
        ]
    };
    if (context && !slice) report.slices = slices.map(({id, name, port}) => ({id, name, port: Boolean(port)}));
    if (slice) {
        const {nodes, edges} = indexModel(model);
        const local = new Set([...nodes.values()].filter(n => n.info.sliceId === slice.id).map(n => n.info.id));
        const neighbors = new Map();
        for (const [from, tos] of edges) for (const to of tos) {
            if (local.has(from) === local.has(to)) continue;
            const direction = local.has(from) ? 'out' : 'in';
            const info = nodes.get(direction === 'out' ? to : from).info;
            if (info.id !== slice.id) neighbors.set(direction + ':' + info.id, {direction, ...info});
        }
        const {event, eventId, from, to} = slice.stateChange ?? {};
        report.slice = {
            id: slice.id, name: slice.name, context, concepts: slice.concepts,
            stateChange: slice.stateChange && {event, eventId, from, to},
            commands: (slice.commands ?? []).map(contract), events: (slice.events ?? []).map(contract),
            readmodels: (slice.readmodels ?? []).map(contract),
            processors: (slice.processors ?? []).map(({id, name}) => ({id, name})),
            specifications: (slice.specifications ?? []).map(({id, title, given, when, then}) => ({
                id, title, references: [given, when, then].flat().map(step => step?.id).filter(Boolean)
            })),
            neighbors: [...neighbors.values()], ...locate(slice, files, resolve)
        };
    }
    if (impact) {
        const relevant = item => slice ? item.id === slice.id || item.sliceId === slice.id : !context || item.context === context;
        const direct = impact.changes.filter(relevant);
        const downstream = impact.affected.filter(relevant);
        report.impact = {
            before: impact.before, exporterChanged: impact.exporterChanged, direct: direct.length, downstream: downstream.length,
            compatibility: direct.filter(item => impact.review.compatibility.includes(item.id)).map(item => item.id),
            ...(context && {items: [...direct, ...downstream].map(i => ({id: i.id, status: i.status ?? 'downstream', path: i.path}))})
        };
    }
    return report;
}

function format(r) {
    const out = [r.domain + ' | ' + r.source + ' @ ' + r.revision, ...r.boundaries];
    for (const t of r.targets) out.push(t.target + ': ' + t.output + ' (' + t.state + ')');
    out.push('Deployments: ' + r.deployments.join(', '), 'Frontends: ' + r.frontends.join(', '));
    for (const c of r.contexts) out.push(c.name + ': ' + c.sliceCount + ' slices');
    for (const s of r.slices ?? []) out.push('  ' + s.name + ' [' + s.id + ']' + (s.port ? ' port' : ''));
    const s = r.slice;
    if (s) {
        out.push(s.context + '.' + s.name + ' [' + s.id + ']');
        if (s.concepts?.length) out.push('Concepts: ' + s.concepts.join(', '));
        if (s.stateChange) out.push('Transition: ' + JSON.stringify(s.stateChange));
        for (const group of ['commands', 'events', 'readmodels', 'processors', 'specifications']) {
            for (const item of s[group]) {
                out.push(group + ': ' + (item.name ?? item.title) + ' [' + item.id + ']' + (item.port ? ' port' : ''));
                if (item.fields?.length) out.push('  ' + item.fields.map(f =>
                    f.name + ': ' + f.type + (f.cardinality === 'Multiple' ? '[]' : '') + (f.optional ? '?' : '') +
                    (f.generated ? ' generated' : f.source ? ' ' + f.source : '')).join(', '));
            }
        }
        for (const n of s.neighbors) out.push(n.direction + ' ' + n.kind + ': ' + [n.context, n.slice, n.name].filter(Boolean).join('.'));
        for (const e of s.extensions) {
            out.push(e.purpose + (e.present ? ': ' : ' (proposed): ') + e.directory);
            for (const name of e.implementations) out.push('  ' + name);
        }
        for (const f of s.tracked) out.push(f.kind + (f.present ? ': ' : ' (missing): ') + f.name);
    }
    if (r.impact) {
        out.push('Impact: ' + r.impact.direct + ' direct, ' + r.impact.downstream + ' downstream');
        if (r.impact.exporterChanged) out.push('Exporter changed');
        for (const item of r.impact.items ?? []) out.push(item.status + ': ' + (item.path?.join(' -> ') ?? item.id));
        if (r.impact.compatibility.length) out.push('Review: ' + r.impact.compatibility.join(', '));
    }
    return out.join('\n');
}

module.exports = {describe, format};
