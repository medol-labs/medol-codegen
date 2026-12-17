const assert = require('node:assert/strict');
const test = require('node:test');
const {actorSecurityModel, iamSecurityContract} = require('../security-model');

const iamModel = () => ({
    contexts: [
        {
            name: 'IdentityAccessManagement'
        }
    ],
    slices: [
        {
            context: 'IdentityAccessManagement',
            readmodels: [
                {
                    name: 'UserAccountCatalog',
                    fields: ['accountId', 'loginName', 'credentialDigest'].map((name) => ({name}))
                },
                {
                    name: 'RoleCatalog',
                    fields: ['code', 'name', 'grants'].map((name) => ({name}))
                },
                {
                    name: 'PermissionCatalog',
                    fields: ['code', 'name', 'summary'].map((name) => ({name}))
                }
            ]
        }
    ]
});

test('derives embedded IAM security contract without fixed read model fields', () => {
    const contract = iamSecurityContract(iamModel());

    assert.equal(contract.mode, 'builtin');
    assert.equal(contract.repository.interfaceName, 'AuthIdentityRepository');
    assert.equal(contract.repository.defaultImplementationName, 'BuiltinReadModelAuthIdentityRepository');
});

test('rejects embedded IAM security artifacts when IAM context is missing', () => {
    assert.throws(
        () => iamSecurityContract({contexts: [], slices: []}),
        /require IdentityAccessManagement context/
    );
});

test('derives actor permissions for selected deployment contexts only', () => {
    const security = actorSecurityModel({
        actors: [],
        slices: [{
            context: 'Support',
            actors: [{name: 'SupportAdmin', title: 'Support Admin'}],
            commands: [{name: 'RegisterDictionary'}],
            readmodels: [{name: 'DictionaryCatalog'}]
        }, {
            context: 'RuntimeAgentOperations',
            actors: [{name: 'NodeOperator', title: 'Node Operator'}],
            commands: [{name: 'DeclareDataset'}],
            readmodels: [{name: 'DatasetCapability'}]
        }]
    }, {contexts: ['RuntimeAgentOperations']});

    assert(security.permissions.some((permission) => permission.code === 'declare_dataset:execute'));
    assert(security.permissions.every((permission) => permission.name));
    assert(security.permissions.some((permission) => permission.code === 'dataset_capability:list'));
    assert(!security.permissions.some((permission) => permission.code === 'register_dictionary:execute'));
    assert(!security.permissions.some((permission) => permission.code === 'dictionary_catalog:list'));
    assert.deepEqual(security.actors.map((actor) => actor.roleCode), ['ACTOR_NODE_OPERATOR', 'SERVICE_ACCOUNT']);
});

function queryFixture() {
    return {slices: [
        {context: 'Directory', actors: [{name: 'Owner'}, {name: 'Auditor'}], commands: [{name: 'UpdateEntry'}],
            readmodels: [{name: 'EntryCatalog', title: 'Localized Title', listElement: true,
                queryGrants: [{actor: 'Auditor', actions: ['read']}, {actor: 'Picker', actions: ['list']}]}]},
        {context: 'Requests', actors: [{name: 'Picker'}], commands: [{name: 'PickEntry',
            fields: [{name: 'entryId', source: {kind: 'direct', from: ['EntryCatalog.entryId']}}]}]}
    ]};
}

test('explicit grants replace both context defaults and same-slice query rights', () => {
    const security = actorSecurityModel(queryFixture(), {contexts: ['Directory']});
    const allowed = actor => security.grants.filter(g => g.roleCode === actor).map(g => g.permissionCode);
    assert.deepEqual(allowed('ACTOR_AUDITOR').filter(p => /:(read|list)$/.test(p)), ['entry_catalog:read']);
    assert.deepEqual(allowed('ACTOR_PICKER'), ['entry_catalog:list']);
    assert.deepEqual(allowed('ACTOR_OWNER'), ['entry_catalog:UpdateEntry', 'update_entry:execute']);
    assert(!security.grants.some(g => g.permissionCode.startsWith('data:')));
    const requests = actorSecurityModel(queryFixture(), {contexts: ['Requests']});
    assert.deepEqual(requests.grants.map(g => g.permissionCode), ['pick_entry:execute']);
});

test('query contracts are revalidated even for stale CodegenModel permission checks', () => {
    const model = queryFixture();
    const view = model.slices[0].readmodels[0];
    model.queryAccessChecks = [{granted: true}];
    view.queryGrants[1].actions = ['read'];
    assert.throws(() => actorSecurityModel(model), /Picker lacks list on Directory.EntryCatalog/);
    for (const grants of [[], null, [{actor: 'Picker', actions: ['execute']}],
        [{actor: 'Picker', actions: ['read', 'read']}], [{actor: 'Missing', actions: ['list']}],
        [{actor: 'Picker', actions: ['read']}, {actor: 'Picker', actions: ['list']}]]) {
        view.queryGrants = grants;
        assert.throws(() => actorSecurityModel(model), /Readmodel Directory.EntryCatalog/);
    }
    view.queryGrants = [{actor: 'Picker', actions: ['list']}];
    model.slices[1].readmodels = [{name: 'entry_catalog'}];
    assert.throws(() => actorSecurityModel(model), /ambiguous query permission/);
    delete model.slices[1].readmodels;
    model.slices[0].actors.push({name: 'PICKER'});
    assert.throws(() => actorSecurityModel(model), /ambiguous IAM actor/);
});

test('legacy references report missing access but do not grant cross-context rights', () => {
    const model = queryFixture();
    const view = model.slices[0].readmodels[0];
    delete view.queryGrants;
    delete view.title;
    const {warnings} = require('../../../common/core/query-access').queryAccess(model);
    assert.match(warnings.join(' '), /Picker lacks list/);
    const grants = actorSecurityModel(model).grants;
    assert.deepEqual(grants.filter(g => g.roleCode === 'ACTOR_PICKER').map(g => g.permissionCode), ['pick_entry:execute']);
    assert.equal(grants.filter(g => /:(list|read)$/.test(g.permissionCode)).length, 4);
});

test('detail screens cannot use a collection selector grant', () => {
    const model = queryFixture();
    model.slices[1].screens = [{name: 'EntryCatalog', ui: {type: 'detail'}}];
    assert.throws(() => actorSecurityModel(model), /Screen Requests.EntryCatalog: actor Picker lacks read/);
    model.slices[1].screens[0].ui.type = 'list';
    assert.doesNotThrow(() => actorSecurityModel(model));
});
