const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { loadGeneratorModel } = require('../../../common/core/config-loader');
const { buildFrontendModel } = require('../model-builder');

test('unique rejection messages use modeled descriptions and preserve translations', () => {
    const result = buildFrontendModel({rootPackage: 'sample.app', domain: 'Demo', contexts: [], concepts: [], transitions: [],
        locales: ['zh-CN'], translations: {'zh-CN': {'Membership Already Exists': '成员关系已存在'}},
        slices: [{context: 'Teams', title: 'Invite Member', commands: [{title: 'Invite Member', fields: []}],
            specifications: [{expressions: ['unique (Membership.teamId, Membership.memberId)'],
                then: {outcome: 'REJECT', description: 'Membership Already Exists'}}]}]
    });
    assert.equal(result.i18n.messages.en['errors.teams.inviteMember.uniqueViolation'], 'Membership Already Exists');
    assert.equal(result.i18n.messages['zh-CN']['errors.teams.inviteMember.uniqueViolation'], '成员关系已存在');
});

test('multi-source state rejection messages translate each allowed state', () => {
    const result = buildFrontendModel({rootPackage: 'sample.app', domain: 'Demo', contexts: [], slices: [], concepts: [], locales: ['zh-CN'], defaultLocale: 'zh-CN',
        translations: {'zh-CN': {'Calibrate': '校准', 'Device': '设备', 'Registered': '已登记', 'Expired': '已超期'}},
        transitions: [{context: 'Equipment', owner: {type: 'concept', name: 'Device'}, command: {name: 'Calibrate'}, from: 'Registered', fromStates: ['Registered', 'Expired']}]
    });
    assert.equal(result.i18n.messages['zh-CN']['errors.equipment.calibrate.requiresState'], '校准要求设备处于已登记、已超期状态。');
});

test('loads locale-specific model translations without replacing existing codegen translations', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'refine-i18n-'));
    try {
        fs.writeFileSync(
            path.join(workspace, 'codegen-model.json'),
            JSON.stringify({
                rootPackage: 'tech.medo',
                domain: 'Demo',
                locales: ['zh-CN'],
                defaultLocale: 'zh-CN',
                translations: {
                    'zh-CN': {
                        'Order Catalog': '订单目录'
                    }
                },
                contexts: [{
                    name: 'Sales',
                    title: 'Sales',
                    notes: [],
                    risks: [],
                    decisions: [],
                    metrics: [],
                    valueTypes: [],
                    aggregates: [],
                    concepts: [],
                    externalSystems: []
                }],
                valueTypes: [],
                aggregates: [],
                concepts: [],
                transitions: [],
                actors: [],
                slices: [{
                    context: 'Sales',
                    chapter: 'Sales',
                    title: 'Order Catalog',
                    aggregate: 'Order',
                    commands: [],
                    events: [],
                    readmodels: [{
                        title: 'Order Catalog',
                        name: 'OrderCatalog',
                        listElement: true,
                        fields: [{
                            name: 'orderId',
                            type: 'UUID'
                        }]
                    }],
                    screens: [],
                    processors: [],
                    specifications: [],
                    hotspots: []
                }]
            }, null, 2)
        );
        fs.writeFileSync(
            path.join(workspace, 'model-translations.zh-CN.json'),
            JSON.stringify({
                locales: ['zh-CN'],
                defaultLocale: 'zh-CN',
                translations: {
                    'zh-CN': {
                        'Order Catalog': '旧订单目录',
                        'Order Id': '订单ID'
                    }
                }
            }, null, 2)
        );

        const loaded = loadGeneratorModel(workspace);
        const frontendModel = buildFrontendModel(loaded.codegenModel);
        const messages = frontendModel.i18n.messages['zh-CN'];

        assert.equal(messages['resources.order_catalog.label'], '订单目录');
        assert.equal(messages['resources.order_catalog.fields.orderId.label'], '订单ID');
        assert.equal(messages['breadcrumb.actions.create'], '创建');
        assert.equal(messages['table.pagination.totalRows'], '共 {{total}} 行');
        assert.equal(messages['table.pagination.rowsPerPage'], '每页行数');
        assert.equal(messages['table.pagination.pageOf'], '第 {{page}} / {{pageCount}} 页');
    } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
    }
});

test('generates i18n messages for read model enum field options', () => {
    const frontendModel = buildFrontendModel({
        rootPackage: 'tech.medo',
        domain: 'Demo',
        locales: ['zh-CN'],
        defaultLocale: 'zh-CN',
        translations: {
            'zh-CN': {
                'Order Catalog': '订单目录',
                'State': '状态',
                'Active': '已启用',
                'Draft': '草稿'
            }
        },
        contexts: [{
            name: 'Sales',
            title: 'Sales',
            notes: [],
            risks: [],
            decisions: [],
            metrics: [],
            valueTypes: [],
            aggregates: [],
            concepts: [],
            externalSystems: []
        }],
        valueTypes: [],
        aggregates: [],
        concepts: [{
            name: 'Order',
            title: 'Order',
            states: ['Draft', 'Active']
        }],
        transitions: [],
        actors: [],
        slices: [{
            context: 'Sales',
            chapter: 'Sales',
            title: 'Order Catalog',
            aggregate: 'Order',
            commands: [],
            events: [],
            readmodels: [{
                title: 'Order Catalog',
                name: 'OrderCatalog',
                listElement: true,
                fields: [{
                    name: 'orderId',
                    type: 'UUID',
                    idAttribute: true
                }, {
                    name: 'state',
                    type: 'Order.State'
                }]
            }],
            screens: [],
            processors: [],
            specifications: [],
            hotspots: []
        }]
    });

    const messages = frontendModel.i18n.messages['zh-CN'];

    assert.equal(messages['resources.order_catalog.fields.state.label'], '状态');
    assert.equal(messages['resources.order_catalog.fields.state.options.Active'], '已启用');
    assert.equal(messages['resources.order_catalog.fields.state.options.Draft'], '草稿');
});

test('localizes shared dashboard and menu copy alongside model deployment and extension labels', () => {
    const {i18n} = buildFrontendModel({
        domain: 'Demo',
        deployments: [{name: 'SampleBackend', title: 'Sample Backend'}],
        translations: {
            en: {'extensions.sample.choose': 'Choose'},
            'zh-CN': {
                'backendModules.sample-backend.label': '示例后端',
                'extensions.sample.choose': '选择'
            }
        }
    });
    assert.equal(i18n.messages.en['backendModules.sample-backend.label'], 'Sample Backend');
    assert.equal(i18n.messages['zh-CN']['backendModules.sample-backend.label'], '示例后端');
    assert.equal(i18n.messages['zh-CN']['extensions.sample.choose'], '选择');
    assert.equal(i18n.messages['zh-CN']['header.logout'], '退出登录');
    assert.equal(i18n.messages['zh-CN']['dashboard.resource.other'], '{{count}} 个资源');
});

test('form placeholders use shared prompts and preserve only meaningful field overrides', () => {
    const {buildI18nModel, normalizeFields} = require('../model-utils');
    const key = 'resources.order.commands.createOrder.fields.reference.placeholder';
    const fields = normalizeFields([{name: 'reference', type: 'String'}]).map((field) => ({
        ...field, i18nKey: key.replace(/placeholder$/, 'label'), placeholderKey: key,
        requiredKey: key.replace(/placeholder$/, 'required')
    }));
    const resources = [{i18nKey: 'resources.order.label', label: 'Order', fields, commands: []}];
    const defaults = buildI18nModel({locales: ['zh-CN']}, [], resources).messages;
    assert.equal(defaults.en[key], undefined);
    assert.equal(defaults['zh-CN']['form.placeholder.select'], '请选择');

    const localized = buildI18nModel({
        translations: {en: {[key]: 'Example: ORD-123'}, 'zh-CN': {[key]: '例如 ORD-123'}}
    }, [], resources).messages;
    assert.equal(localized.en[key], 'Example: ORD-123');
    assert.equal(localized['zh-CN'][key], '例如 ORD-123');
});

test('generation can keep one language or omit message catalogs completely', () => {
    const input = {
        domain: 'Demo', locales: ['en', 'zh-CN', 'ja-JP'],
        translations: {'zh-CN': {'app.brand.title': '示例'}, 'ja-JP': {'app.brand.title': 'デモ'}}
    };
    const all = buildFrontendModel(input).i18n;
    assert.equal(all.messages['ja-JP']['app.brand.title'], 'デモ');
    assert.equal(all.defaultLocale, 'en');

    const chinese = buildFrontendModel(input, undefined, {i18n: {locale: 'zh-CN'}}).i18n;
    assert.deepEqual(Object.keys(chinese.messages), ['zh-CN']);
    assert.equal(chinese.defaultLocale, 'zh-CN');
    assert.equal(chinese.messages['zh-CN']['app.brand.title'], '示例');

    const disabled = buildFrontendModel(input, undefined, {i18n: {enabled: false}}).i18n;
    assert.deepEqual(disabled, {locales: ['en'], defaultLocale: 'en', messages: {en: {}}});
});
