const {escape, list} = require('./requirements');

function renderDesign({model, contexts, slices, entries, section, paragraph, t, title, names, table, detail}) {
    for (const context of contexts) {
        const local = item => item.context === context.name;
        section(title(context), context.id);
        detail(t('Domain', '所属领域'), escape(context.domain));
        for (const note of list(context.notes)) paragraph(escape(note));
        table([t('Business object', '业务对象'), t('States', '状态'), t('Slices', '切片')],
            [...list(model.aggregates), ...list(model.concepts)].filter(local).map(o =>
                [title(o), list(o.states).map(escape).join(', '), names(o.slices)]));
        table([t('Slice', '切片'), t('Commands', '命令'), t('Events', '事件'), t('Port', '外部端口')],
            slices.filter(local).map(s => [title(s), names(s.commands), names(s.events), s.port ? names(s.commands) : '-']));
        table([t('Owner', '对象'), t('From', '源状态'), t('Command', '命令'), t('Event', '事件'), t('To', '目标状态')],
            list(model.transitions).filter(local).map(link => [title(link.owner),
                link.startsLifecycle ? t('Initial', '初始') : list(link.fromStates ?? link.from).map(escape).join(', '),
                names(link.command), names(link.event), escape(link.to)]));
        table([t('External system', '外部系统'), t('Protocol', '协议'), t('Capabilities', '能力')],
            list(model.externalSystems).filter(local).map(e => [title(e), escape(e.protocol), names(e.capabilities)]));
        table([t('Integration', '集成'), t('Source', '来源'), t('Target', '目标')],
            entries.filter(e => e.type === 'INTEGRATION' && e.modelContext === context.name)
                .map(e => [title(e), escape(e.source), escape(e.target)]));
    }
}

function renderDatabase({model, views, sources, section, t, title, names, table, detail, fieldType, paragraph}) {
    paragraph(t('Logical projections only. Physical tables and indexes require storage configuration.',
        '仅描述逻辑投影。物理表和索引以存储配置为准。'));
    function fields(item) {
        table([t('Field', '字段'), t('Type', '类型'), t('Attributes', '属性'), t('Source / rule', '来源或规则')],
            list(item.fields).map(field => {
                const mapping = field.source;
                const flags = ['idAttribute', 'query', 'display', 'generated', 'technicalAttribute'].filter(key => field[key]);
                const origin = [list(mapping?.from).join(', '), mapping?.rule,
                    mapping?.calculation && JSON.stringify(mapping.calculation)].filter(Boolean).join('; ');
                return [escape(field.name), fieldType(field), flags.join(', '), escape(origin)];
            }));
    }
    for (const view of views) {
        section(escape(view.modelContext) + ' / ' + title(view), view.id);
        detail(t('Updated by', '更新事件'), names([...(sources.get(view.id) ?? [])]));
        detail(t('Query access', '查询权限'), list(view.queryGrants).map(g => escape(g.actor + ': ' + g.actions.join(', '))).join('; '));
        fields(view);
    }
    for (const value of list(model.valueTypes)) {
        section(escape(value.context) + ' / ' + title(value), value.id);
        detail(t('Type', '类型'), escape(value.baseType || value.kind));
        detail(t('Allowed values', '可选值'), list(value.values).map(escape).join(', '));
        detail(t('Constraints', '约束'), list(value.constraints).map(rule => escape(JSON.stringify(rule))).join('; '));
        fields(value);
    }
}

function renderProcess({slices, entries, section, title, t, names, table, viewsFor}) {
    const processors = entries.filter(e => e.type === 'PROCESSOR');
    if (processors.length) {
        section(t('Automated reactions', '自动响应'), processors.map(p => p.id));
        const values = (meta, key) => Object.entries(meta ?? {}).filter(([name]) => name.replace(/\d+$/, '') === key)
            .map(([, value]) => escape(value)).join(', ');
        table([t('Automation', '自动化'), t('Trigger', '触发'), t('For each', '遍历集合'), t('Condition', '条件'), t('Command', '命令')],
            processors.map(p => [title(p), values(p.metadata, 'on'), escape(p.metadata?.fanOutSource),
                values(p.metadata, 'condition'), values(p.metadata, 'emits')]));
    }
    for (const slice of slices.filter(s => s.commands?.length || s.events?.length)) {
        section(title(slice), slice.id);
        table([t('Commands', '命令'), t('Possible events', '可能事件'), t('Views', '投影'), t('Primary target state', '主事件目标状态')],
            [[names(slice.commands), names(slice.events), names(viewsFor(slice)), escape(slice.stateChange?.to)]]);
    }
}

function renderInstallation({model, section, t, title, names, table, paragraph}) {
    section(t('Deployment inventory', '部署清单'), list(model.deployments).map(d => d.id));
    paragraph(t('These bindings describe the model, not a live environment. Obtain image references, endpoints and ports from the deployment manifest.',
        '以下为模型声明的部署关系，不代表现网状态。镜像、地址和端口以目标环境的部署清单为准。'));
    paragraph(t('Confirm versioned images, storage, network and secret references in the deployment configuration before installation.',
        '安装前请核对部署配置中的镜像版本、存储、网络和密钥引用。'));
    table([t('Backend', '后端服务'), t('Domain', '领域'), t('Contexts', '上下文')],
        list(model.deployments).map(d => [title(d), escape(d.domain), names(d.contexts)]));
    section(t('Frontend routing', '前端路由'), list(model.frontendApplications).map(a => a.id));
    table([t('Frontend', '前端'), t('Context', '上下文'), t('Backend', '后端服务')],
        list(model.frontendApplications).flatMap(a => list(a.contexts).map(c => [title(a), title(c), escape(c.backend)])));
    paragraph(t('Start dependencies and backends first. Verify readiness, then check each frontend route and authorization with a test account.',
        '先启动依赖和后端服务，确认就绪后，用测试账号逐项验证前端路由及授权。'));
    section(t('Release checks and recovery', '上线检查与恢复'));
    paragraph(t('Before changing a running system, record the current image digests and configuration revision, verify backups and confirm whether schema changes are reversible.',
        '变更前记录当前镜像摘要和配置版本，验证备份可恢复，并确认数据库变更是否可逆。'));
    paragraph(t('Run a representative command in a test tenant and verify its projected result. Record the request ID, expected state, observed state and readiness checks.',
        '在测试租户执行一条代表性命令并核对投影结果，记录请求标识、预期状态、实际状态和服务就绪检查结果。'));
    paragraph(t('If verification fails, stop the rollout and preserve logs. Confirm data compatibility before restoring the previous images and configuration. Repeat checks and hand off the evidence to operations.',
        '验证失败时暂停发布并保留日志。确认数据兼容性后再恢复上一版镜像和配置，重新验证并向运维交接证据。'));
}

function renderDiagrams({model, contexts, byId, relations, section, paragraph, title, t}) {
    // Only numeric node IDs enter Mermaid syntax; labels are data, never directives.
    function graph(nodes, links) {
        const ids = new Map(nodes.map((n, i) => [n.id, 'N' + i]));
        const safe = text => text.replace(/\\(.)/g, '$1').replace(/[^\p{L}\p{N} ._-]/gu, c => '#' + c.codePointAt(0) + ';');
        const lines = ['```mermaid', 'flowchart LR'];
        for (const n of nodes) lines.push('  ' + ids.get(n.id) + '["' + safe(title(n)) + '"]');
        for (const {source, target, condition, label} of links) {
            if (!ids.has(source) || !ids.has(target)) throw new Error('Unknown diagram endpoint: ' + source + ' -> ' + target);
            const text = condition || label;
            lines.push('  ' + ids.get(source) + ' -->' + (text ? '|' + safe(text) + '|' : '') + ' ' + ids.get(target));
        }
        paragraph([...lines, '```'].join('\n'));
    }
    for (const journey of list(model.userJourneys)) {
        section(title(journey), journey.id);
        graph(list(journey.stages), list(journey.transitions));
    }
    for (const context of contexts) {
        const links = relations.filter(r => byId.get(r.source)?.modelContext === context.name &&
            byId.has(r.target) && !['given', 'when', 'then'].includes(r.label));
        if (!links.length) continue;
        const nodes = [...new Set(links.flatMap(l => [l.source, l.target]))].map(id => byId.get(id));
        section(t('Event flow: ', '事件流：') + title(context), context.id);
        graph(nodes, links);
    }
}

module.exports = {renderDesign, renderDatabase, renderProcess, renderInstallation, renderDiagrams};
