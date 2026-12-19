const {createHash} = require('node:crypto');
const {terminology, escape} = require('./requirements');
const {documentModel, useCase} = require('./document-model');
const {renderDesign, renderDatabase, renderProcess, renderDiagrams, renderInstallation} = require('./technical-documents');
const {renderPrd, renderTests, renderJourney, renderManual} = require('./business-documents');

const renderers = {
    prd: ['Product requirements', '产品需求说明', renderPrd],
    'software-design': ['Software design', '软件设计说明', renderDesign],
    'database-design': ['Database design', '数据库设计说明', renderDatabase],
    process: ['Business processes', '业务流程说明', renderProcess],
    'test-outline': ['Test outline', '测试大纲', renderTests],
    'user-journey': ['User journeys', '用户旅程', renderJourney],
    diagrams: ['Model diagrams', '模型图集', renderDiagrams],
    'installation-manual': ['Installation guide', '安装手册', renderInstallation],
    'user-manual': ['User guide', '用户手册', renderManual]
};

function buildDocumentation(model, {language = 'en', translations = {}, kinds = Object.keys(renderers)} = {}) {
    if (typeof kinds === 'string') kinds = kinds.split(',').map(s => s.trim());
    if (!Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length ||
        kinds.some(k => typeof k !== 'string' || !Object.hasOwn(renderers, k))) {
        throw new Error('Expected a non-empty, unique selection of docs.kinds: ' + Object.keys(renderers).join(', '));
    }
    if (!['en', 'en-US', 'zh-CN'].includes(language)) throw new Error('Unsupported documentation language: ' + language);
    const data = documentModel(model);
    for (const journey of model.userJourneys ?? []) {
        const ids = new Set((journey.stages ?? []).map(stage => stage.id));
        if (journey.transitions?.some(link => !ids.has(link.source) || !ids.has(link.target))) {
            throw new Error('Unknown journey stage: ' + journey.name);
        }
    }
    const words = terminology(language, translations);
    const t = (en, zh) => words.zh ? zh : en;
    const fieldType = f => escape(f.type) + (f.cardinality === 'Multiple' ? '[]' : '') + (f.optional ? '?' : '');
    const domain = words.title(model.domain || model.name || 'MEDOL');
    const provenance = {language, sourceSha256: model.metadata?.source?.sha256};
    const files = {};
    const documents = [];
    for (const kind of kinds) {
        const [en, zh, render] = renderers[kind];
        const heading = t(en, zh);
        const sections = [];
        const lines = ['# ' + domain + ' · ' + heading, ''];
        const section = (name, ...refs) => {
            const sourceRefs = [...new Set(refs.flat().filter(Boolean))];
            const key = sourceRefs.length ? sourceRefs.slice().sort() : [name];
            const id = kind + '-' + createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 16);
            sections.push({id, title: name, sourceRefs});
            lines.push('<!-- section: ' + id + ' -->', '## ' + name, '');
        };
        const paragraph = text => lines.push(text, '');
        const detail = (label, value) => { if (value && value !== '-') paragraph('**' + label + '**: ' + value); };
        const table = (headers, rows) => {
            if (!rows.length) return;
            const row = cells => '| ' + cells.map(cell => cell || '-').join(' | ') + ' |';
            lines.push(row(headers), row(headers.map(() => '---')), ...rows.map(row), '');
        };
        render({...data, ...words, t, fieldType, section, paragraph, detail, table});
        if (lines.length === 2) paragraph(t('No matching model declarations.', '模型未声明相关内容。'));
        const file = kind + '.md';
        files[file] = lines.join('\n').trimEnd() + '\n';
        documents.push({kind, file, title: heading, sections});
        if (kind === 'prd') {
            files['prd-use-cases.json'] = JSON.stringify({version: 'medol.use-cases/v2', ...provenance,
                useCases: data.slices.map(slice => useCase(slice, data.viewsFor))}, null, 2) + '\n';
        }
    }
    files['documentation.json'] = JSON.stringify({version: 'medol.documentation/v1', ...provenance, documents}, null, 2) + '\n';
    return files;
}

module.exports = {buildDocumentation};
