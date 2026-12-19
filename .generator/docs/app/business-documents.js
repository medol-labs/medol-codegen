const {escape, list} = require('./requirements');
const {useCase} = require('./document-model');

function renderPrd({contexts, slices, viewsFor, section, title, names, detail, t, paragraph, table, fieldType, describe}) {
    for (const context of contexts) {
        section(title(context), context.id);
        for (const [key, heading] of [['notes', t('Scope', '范围')], ['decisions', t('Decisions', '决策')],
            ['risks', t('Risks', '风险')], ['metrics', t('Metrics', '指标')]]) {
            detail(heading, list(context[key]).map(escape).join('; '));
        }
        table([t('Capability', '业务能力'), t('Actors', '角色'), t('Views', '查询视图')],
            slices.filter(s => s.context === context.name).map(s => [title(s), names(s.actors), names(viewsFor(s))]));
    }
    for (const slice of slices) {
        const uc = useCase(slice, viewsFor);
        section(escape(uc.id) + ' · ' + title(slice), uc.sourceRefs);
        detail(t('Context', '上下文'), escape(uc.context));
        detail(t('Actors', '角色'), names(slice.actors));
        detail(t('Entry', '入口'), names(slice.screens));
        detail(t('Automation', '自动化'), names(slice.processors));
        detail(t('Commands', '命令'), names(slice.commands));
        detail(t('Possible events', '可能事件'), names(slice.events));
        detail(t('Result views', '结果视图'), names(viewsFor(slice)));
        detail(t('Rules', '业务规则'), uc.specifications.map(spec => escape(spec.rule || spec.title)).join('; '));
        table([t('Scenario', '场景'), t('Given', '前置条件'), t('When', '操作'), t('Then', '预期')],
            uc.specifications.map(spec => [title(spec), ...['given', 'when', 'then'].map(key =>
                list(spec[key]).map(describe).join('; '))]));
        detail(t('Open questions', '待确认事项'), list(slice.hotspots).map(escape).join('; '));
        if (uc.inputs.length) table([t('Input', '输入'), t('Type', '类型'), t('Origin', '来源')],
            uc.inputs.map(field => [escape(field.name), fieldType(field), field.origin]));
        if (!uc.specifications.length) paragraph(t('Acceptance criteria not specified.', '未声明验收规格。'));
    }
}

function renderTests({slices, title, section, t, describe, table, detail, paragraph}) {
    const gaps = slices.filter(s => !s.specifications?.length);
    const specs = slices.flatMap(slice => list(slice.specifications).map(spec => ({slice, spec})));
    paragraph(t('Modeled specifications, not executed test results.', '以下为建模规格，不代表已执行或通过测试。'));
    detail(t('Specifications / slices without specs', '规格数 / 未声明规格的切片数'), specs.length + ' / ' + gaps.length);
    paragraph(t('Review integration boundaries, data integrity, authorization, performance targets and regression coverage separately. Record the environment, fixture version and acceptance evidence for each run.',
        '另行评审集成边界、数据完整性、访问权限、性能目标和回归范围。执行时记录环境、数据版本和验收证据。'));
    for (const {slice, spec} of specs) {
        section(title(slice) + ' · ' + title(spec), slice.id, spec.id);
        detail(t('Rule', '规则'), escape(spec.rule));
        detail(t('Validates', '验证表达式'), list(spec.validates).map(escape).join('; '));
        table([t('Phase', '阶段'), t('Expectation or action', '动作或预期')],
            ['given', 'when', 'then'].flatMap(key => list(spec[key]).map(item => [key, describe(item)])));
    }
    if (gaps.length) {
        section(t('Slices without explicit specifications', '未声明规格的切片'), gaps.map(s => s.id));
        table([t('Context', '上下文'), t('Slice', '切片')], gaps.map(s => [escape(s.context), title(s)]));
    }
}

function renderJourney({model, slices, viewsFor, title, section, names, t, table, detail}) {
    for (const journey of list(model.userJourneys)) {
        section(title(journey), journey.id);
        detail(t('Actor', '角色'), journey.actor && title(journey.actor));
        const stages = new Map(list(journey.stages).map(stage => [stage.id, stage]));
        table([t('Stage', '阶段'), t('Context', '上下文')], [...stages.values()].map(s => [title(s), escape(s.context)]));
        table([t('From', '起点'), t('To', '终点'), t('Condition', '条件')], list(journey.transitions).map(link =>
            [title(stages.get(link.source)), title(stages.get(link.target)), escape(link.condition)]));
    }
    const actions = slices.filter(s => s.actors?.length);
    if (actions.length) {
        section(t('Actor actions (not an ordered journey)', '角色操作清单（不表示执行顺序）'), actions.map(s => s.id));
        table([t('Actors', '角色'), t('Action', '操作'), t('Evidence', '结果视图')],
            actions.map(s => [names(s.actors), title(s), names(viewsFor(s))]));
    }
}

function renderManual({slices, views, viewsFor, title, section, names, t, table, detail, fieldType, paragraph}) {
    if (views.length) {
        section(t('Query reference', '查询视图索引'), views.map(view => view.id));
        paragraph(t('Only explicit query grants are shown. A listed view does not imply access.',
            '仅列出显式声明的查询授权。视图存在不表示当前用户有权访问。'));
        table([t('Context', '上下文'), t('View', '视图'), t('Filters', '查询字段'), t('Grants', '显式授权')],
            views.map(view => [escape(view.modelContext), title(view), names(list(view.fields).filter(f => f.query)),
                list(view.queryGrants).map(g => escape(g.actor + ': ' + g.actions.join(', '))).join('; ')]));
    }
    for (const slice of slices.filter(s => s.actors?.length || s.screens?.length)) {
        section(title(slice), slice.id);
        detail(t('Role', '操作角色'), names(slice.actors));
        detail(t('Open', '进入页面'), names(slice.screens));
        for (const command of list(slice.commands)) {
            detail(t('Action', '操作'), title(command));
            const inputs = list(command.fields).filter(f => !f.generated && !f.technicalAttribute && !f.portOutput && !f.source);
            table([t('Field', '字段'), t('Type', '类型'), t('Required', '是否必填')], inputs.map(field =>
                [title(field), fieldType(field), field.optional ? t('No', '否') : t('Yes', '是')]));
        }
        detail(t('Possible outcomes', '可能结果'), names(slice.events));
        detail(t('Check results in', '查看结果'), names(viewsFor(slice)));
        const exceptions = list(slice.specifications).flatMap(s => list(s.then)).filter(item => item.outcome);
        detail(t('Exception messages', '异常提示'), exceptions.map(e => escape(e.description)).join('; '));
    }
}

module.exports = {renderPrd, renderTests, renderJourney, renderManual};
