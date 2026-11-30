const { collectTechnologyStack } = require('../../common/core/engineering-technology');
const { titleCase } = require('../../refine/app/model-utils');

const labels = {
    en: {
        title: 'Engineering Design', units: 'Software Units', stack: 'Technology Stack', storage: 'Storage Inventory',
        environment: 'Configuration Environment', unit: 'Software unit', kind: 'Type', contexts: 'Business contexts',
        technology: 'Technology', version: 'Declared version', evidence: 'Source', objects: 'Stored objects',
        backend: 'Backend', frontend: 'Frontend', planned: 'Generator configuration',
        pending: 'Not verified', missingManifest: 'Build manifest not found',
        storageNote: 'Configured storage is not proof of deployment. Stored objects require project evidence.',
    },
    zh: {
        title: '工程设计说明', units: '软件单元', stack: '技术栈', storage: '存储对象清单',
        environment: '配置环境', unit: '软件单元', kind: '类型', contexts: '业务上下文',
        technology: '技术', version: '声明版本', evidence: '依据', objects: '存储对象',
        backend: '后端', frontend: '前端', planned: '生成配置', pending: '待确认', missingManifest: '未找到构建清单',
        storageNote: '存储选型来自生成配置，不代表已部署。各存储对象须有项目依据。',
    },
};
const storageTypes = { postgres: 'PostgreSQL', umadb: 'UmaDB', 'axon-server': 'Axon Server' };
const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
// Dependency specifications can be private Git or registry URLs, not just versions.
const portableVersion = (version) => typeof version === 'string' &&
    /^[a-z0-9.*^~+<>=| @-]+$/i.test(version) ? version : undefined;

function buildEngineeringDocument(model, { root, environment, language, input = {}, medol = {}, translations = {} }) {
    const copy = { ...(language.startsWith('zh') ? labels.zh : labels.en), ...input.labels };
    const terms = translations[language] ?? {};
    const translate = (value) => text(terms[value]) ?? text(terms[titleCase(value)]) ?? value;
    const applications = model.applications ?? [];
    const contexts = new Map((medol.contexts ?? []).map((context) => [context.name, context.title ?? context.name]));
    const selectedStorage = input.storage ?? [];
    if (!Array.isArray(selectedStorage)) throw new Error('docs input storage must be an array.');
    for (const item of selectedStorage) {
        if (!item || !applications.some((app) => app.name === item.unit) || !text(item.technology) ||
            !text(item.objects) || !text(item.evidence)) {
            throw new Error('Each storage entry needs a known unit, technology, objects and evidence.');
        }
    }
    const titleFor = (app) => text(input.unitTitles?.[app.name]) ?? translate(text(app.title) ?? app.name);
    const stack = applications.flatMap((app) => {
        const facts = collectTechnologyStack(app, root);
        if (!facts) return [[titleFor(app), copy.pending, '', copy.missingManifest]];
        return facts.technologies.length
            ? facts.technologies.map(({ name, version }) => [titleFor(app), name, portableVersion(version) ?? copy.pending, facts.manifest])
            : [[titleFor(app), copy.pending, '', facts.manifest]];
    });
    const storage = applications.flatMap((app) => {
        const authored = selectedStorage.filter((entry) => entry.unit === app.name);
        const configured = (model.infrastructure ?? []).filter((item) => item.enabled !== false &&
            Object.hasOwn(storageTypes, item.type) &&
            (app.dependencies ?? []).some((dependency) => dependency === item.name || dependency === item.type));
        const remaining = [...new Set(configured.map((item) => storageTypes[item.type]))]
            .filter((technology) => !authored.some((entry) => entry.technology.toLowerCase() === technology.toLowerCase()));
        return [
            ...remaining.map((technology) => [titleFor(app), technology, copy.pending, copy.planned]),
            ...authored.map((entry) => [titleFor(app), entry.technology, entry.objects, entry.evidence]),
        ];
    });
    return {
        version: 'medol.engineering-document/v1',
        language,
        environment,
        title: text(input.title) ?? translate(text(medol.title) ?? model.title ?? model.name),
        label: copy.title,
        environmentLabel: copy.environment,
        sections: [
            { id: 'software-units', title: copy.units, columns: [copy.unit, copy.kind, copy.contexts],
                rows: applications.map((app) => [titleFor(app), copy[app.kind] ?? app.kind,
                    (app.contexts ?? []).map((name) => translate(contexts.get(name) ?? name)).join(', ')]) },
            { id: 'technology-stack', title: copy.stack, columns: [copy.unit, copy.technology, copy.version, copy.evidence], rows: stack },
            { id: 'storage', title: copy.storage, description: copy.storageNote,
                columns: [copy.unit, copy.technology, copy.objects, copy.evidence], rows: storage },
        ],
    };
}

function renderMarkdown(document) {
    const cell = (value) => String(value ?? '').replace(/[\\|`*_<>\[\]]/g, '\\$&').replace(/\r?\n/g, ' ');
    const row = (values) => `| ${values.map(cell).join(' | ')} |`;
    return [
        `# ${cell(document.title)}: ${cell(document.label)}`, '',
        `${cell(document.environmentLabel)}: ${cell(document.environment)}`, '',
        ...document.sections.flatMap((section) => [
            `## ${cell(section.title)}`, '', ...(section.description ? [cell(section.description), ''] : []),
            row(section.columns), row(section.columns.map(() => '---')), ...section.rows.map(row), '',
        ]),
    ].join('\n');
}

module.exports = { buildEngineeringDocument, renderMarkdown };
