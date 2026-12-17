const {queryAccess, permissionKey} = require('../../common/core/query-access');
const {validateAccessGrantNames, dataAccessEnabled} = require('./access-policy');

function roleCode(actorName) {
    return `ACTOR_${permissionKey(actorName).toUpperCase()}`;
}

function queryCode(view) {
    return permissionKey(view.queryGrants ? view.name ?? view.title : titleOf(view));
}

function titleOf(item) {
    return item?.title ?? item?.name ?? '';
}

function permissionName(code) {
    if (code === '*:*') return 'All Permissions';
    return String(code ?? '')
        .replace(/[_:]+/g, ' ')
        .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function uniqBy(items, key) {
    const seen = new Set();
    const result = [];
    for (const item of items) {
        const value = key(item);
        if (seen.has(value)) continue;
        seen.add(value);
        result.push(item);
    }
    return result;
}

function actorSecurityModel(model, options = {}) {
    validateAccessGrantNames(model);
    const queries = queryAccess(model);
    const selectedContexts = options.contexts ? new Set(options.contexts) : null;
    const slices = (model.slices ?? [])
        .filter((slice) => !selectedContexts || selectedContexts.has(slice.context));
    const actorNames = uniqBy(
        [
            ...(selectedContexts ? [] : (model.actors ?? [])),
            ...slices.flatMap((slice) => slice.actors ?? []),
            ...slices.flatMap(s => (s.readmodels ?? []).flatMap(view =>
                (view.queryGrants ?? []).map(grant => queries.all.get(grant.actor))))
        ].filter((actor) => actor?.name),
        (actor) => actor.name
    ).map((actor) => ({
        name: actor.name,
        title: actor.title ?? actor.name,
        roleCode: roleCode(actor.name)
    }));
    const actorsByName = new Map(actorNames.map((actor) => [actor.name, actor]));
    const permissions = new Map();
    const grants = new Map();

    function addPermission(code, description) {
        if (!code) return;
        permissions.set(code, {
            code,
            name: permissionName(code),
            description
        });
    }

    function grant(actorName, permissionCode) {
        const actor = actorsByName.get(actorName);
        if (!actor || !permissionCode) return;
        addPermission(permissionCode, permissionCode);
        const key = `${actor.roleCode}:${permissionCode}`;
        grants.set(key, {roleCode: actor.roleCode, permissionCode});
    }

    for (const slice of slices) {
        for (const actor of slice.actors ?? []) {
            if (!actor?.name) continue;
            for (const command of slice.commands ?? []) {
                const commandCode = permissionKey(command.name ?? command.title);
                grant(actor.name, `${commandCode}:execute`);

                for (const readModel of slice.readmodels ?? []) {
                    const readModelCode = queryCode(readModel);
                    grant(actor.name, `${readModelCode}:${command.name}`);
                }
            }
        }
    }

    for (const slice of slices) {
        for (const readModel of slice.readmodels ?? []) {
            const readModelCode = queryCode(readModel);
            addPermission(`${readModelCode}:read`, `Read ${titleOf(readModel)}`);
            addPermission(`${readModelCode}:list`, `List ${titleOf(readModel)}`);

            if (readModel.queryGrants) {
                for (const {actor, actions} of readModel.queryGrants) {
                    for (const action of actions) grant(actor, `${readModelCode}:${action}`);
                }
                continue;
            }
            const actorNamesForContext = queries.actors.get(slice.context ?? slice.chapter) ?? new Set();
            for (const actorName of actorNamesForContext) {
                grant(actorName, `${readModelCode}:read`);
                grant(actorName, `${readModelCode}:list`);
            }
        }
    }

    // Register scope grants, but never infer them from an actor's command/read permission.
    for (const policy of dataAccessEnabled(model) ? (model.accessPolicies ?? []) : []) {
        const additions = (model.slices ?? []).flatMap(slice => (slice.readmodels ?? [])
            .filter(r => (r.accessPolicy ?? model.defaultAccessPolicy) === policy.name).flatMap(r => r.accessRules ?? []));
        for (const rule of [...(policy.rules ?? []), ...additions].filter(r => r.kind === 'scope')) {
            const prefix = `data:${policy.name}:${rule.field}`.toLowerCase();
            addPermission(`${prefix}:scope`, `${policy.name}: modeled ${rule.field} scope`);
            addPermission(`${prefix}:all`, `${policy.name}: all ${rule.field} values`);
        }
    }
    addPermission('*:*', 'All permissions');

    actorNames.push({
        name: 'ServiceAccount',
        title: 'Service Account',
        roleCode: 'SERVICE_ACCOUNT'
    });

    return {
        actors: actorNames.sort((left, right) => left.roleCode.localeCompare(right.roleCode)),
        permissions: Array.from(permissions.values()).sort((left, right) => left.code.localeCompare(right.code)),
        grants: Array.from(grants.values()).sort((left, right) =>
            left.roleCode.localeCompare(right.roleCode) || left.permissionCode.localeCompare(right.permissionCode)
        )
    };
}

function findContext(model, contextName) {
    return (model.contexts ?? []).find((context) => context.name === contextName);
}

function iamSecurityContract(model) {
    const context = findContext(model, 'IdentityAccessManagement');
    if (!context) {
        throw new Error('Embedded IAM security artifacts require IdentityAccessManagement context.');
    }

    return {
        mode: 'builtin',
        repository: {
            interfaceName: 'AuthIdentityRepository',
            defaultImplementationName: 'BuiltinReadModelAuthIdentityRepository'
        }
    };
}

module.exports = {
    actorSecurityModel,
    iamSecurityContract
};
