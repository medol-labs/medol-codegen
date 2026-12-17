// IAM resource and role keys are shared across contexts. An explicit grant
// must never resolve to a second resource or a differently named actor.
function permissionKey(name) {
    return String(name ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
}

function queryAccess(model) {
    const actors = new Map();
    const all = new Map();
    const views = [];
    const slices = model.slices ?? [];
    for (const actor of model.actors ?? []) if (actor.name) all.set(actor.name, actor);
    for (const slice of slices) {
        const context = slice.context ?? slice.chapter;
        if (!actors.has(context)) actors.set(context, new Set());
        for (const actor of slice.actors ?? []) {
            if (!actor.name) continue;
            actors.get(context).add(actor.name);
            all.set(actor.name, actor);
        }
        for (const view of slice.readmodels ?? []) {
            const name = view.name ?? view.title;
            views.push({context, view, name, key: permissionKey(name)});
        }
    }
    for (const {view, context, name, key} of views) {
        if (view.queryGrants === undefined) continue;
        const label = `Readmodel ${context}.${name}`;
        if (!key || views.some(v => v.view !== view && (v.key === key ||
            (v.view.queryGrants === undefined && permissionKey(v.view.title) === key)))) {
            throw new Error(`${label}: ambiguous query permission code ${key}`);
        }
        if (!Array.isArray(view.queryGrants) || !view.queryGrants.length) {
            throw new Error(`${label}: invalid queryGrants`);
        }
        const seen = new Set();
        for (const grant of view.queryGrants) {
            const {actor, actions} = grant ?? {};
            if (!all.has(actor)) throw new Error(`${label}: unknown actor ${actor}`);
            if ([...all.keys()].some(other => other !== actor && permissionKey(other) === permissionKey(actor))) {
                throw new Error(`${label}: ambiguous IAM actor ${actor}`);
            }
            if (seen.has(actor) || !Array.isArray(actions) || !actions.length ||
                actions.some(a => a !== 'read' && a !== 'list') || new Set(actions).size !== actions.length) {
                throw new Error(`${label}: invalid or duplicate query grant for ${actor}`);
            }
            seen.add(actor);
        }
    }

    // Recompute from the actual input, never trust an exported granted flag.
    const warnings = new Set();
    for (const slice of slices) {
        if (!slice.actors?.length) continue;
        const context = slice.context ?? slice.chapter;
        const sources = (slice.commands ?? []).flatMap(command =>
            (command.fields ?? []).flatMap(field => [field.source?.from ?? []].flat()
                .map(path => ({path, label: `Command ${context}.${command.name}`}))));
        for (const screen of slice.screens ?? []) {
            if (screen.ui?.type === 'list' || screen.ui?.type === 'detail') {
                sources.push({path: screen.name, label: `Screen ${context}.${screen.name}`, ui: screen.ui.type});
            }
        }
        for (const {path, label, ui} of sources) {
            const matches = views.filter(v => ui ? path === v.name :
                String(path).startsWith(`${v.context}.${v.name}.`) || String(path).startsWith(`${v.name}.`));
            const local = matches.filter(v => v.context === context);
            const candidates = local.length ? local : matches;
            if (candidates.length !== 1) {
                if (candidates.some(v => v.view.queryGrants)) throw new Error(`${label}: ambiguous query source ${path}`);
                continue;
            }
            const {view, name, context: owner} = candidates[0];
            if (context === owner && !view.queryGrants) continue;
            const action = (ui ? ui === 'list' : view.listElement) ? 'list' : 'read';
            for (const {name: actor} of slice.actors) {
                const granted = view.queryGrants
                    ? view.queryGrants.some(g => g.actor === actor && g.actions.includes(action))
                    : actors.get(owner).has(actor);
                if (granted) continue;
                const message = `${label}: actor ${actor} lacks ${action} on ${owner}.${name}.`;
                if (view.queryGrants) throw new Error(message);
                warnings.add(message);
            }
        }
    }
    return {actors, all, warnings: [...warnings]};
}

module.exports = {permissionKey, queryAccess};
