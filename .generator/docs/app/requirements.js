const list = value => value == null ? [] : Array.isArray(value) ? value : [value];
const label = value => typeof value === 'string' ? value : value.title || value.name || value.id;
const escape = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[\\|*_`<>\[\]#]/g, '\\$&');

// Keep the model's outcome alternatives and constraints; a slice is not a
// promise that every event in it occurs on every command.
function buildRequirements(model, language = 'en-US', translations = {}) {
    const zh = language.startsWith('zh');
    const terms = translations[language] ?? {};
    const title = value => {
        const key = label(value);
        return escape(Object.hasOwn(terms, key) && terms[key] || key);
    };
    const names = items => list(items).map(title).join(', ') || '-';
    const describe = item => {
        if (item.outcome === 'REJECT') return 'REJECT: ' + escape(item.description ?? item.reason ?? item.title);
        const examples = list(item.fields).filter(field => field.example !== undefined)
            .map(field => escape(field.name) + '=' + escape(JSON.stringify(field.example)));
        return title(item) + (examples.length ? ' (' + examples.join(', ') + ')' : '');
    };
    const sections = list(model.slices).map(slice => ({
        id: slice.id, context: slice.context ?? slice.chapter, title: label(slice),
        actors: list(slice.actors), commands: list(slice.commands), events: list(slice.events),
        readmodels: list(slice.readmodels), processors: list(slice.processors),
        specifications: list(slice.specifications)
    }));
    const document = {version: 'medol.requirements/v1', domain: model.domain, language,
        sourceSha256: model.metadata?.source?.sha256, sections};
    const lines = ['# ' + title(model.domain || model.name || 'MEDOL') + (zh ? ' 需求与验收说明' : ' Requirements and acceptance')];
    const fields = zh ? ['参与角色', '命令', '可能事件', '查询模型', '自动化'] :
        ['Actors', 'Commands', 'Possible events', 'Read models', 'Automations'];
    for (const section of sections) {
        lines.push('', '## ' + escape(section.context) + ' / ' + title(section), '', escape(section.id), '');
        ['actors', 'commands', 'events', 'readmodels', 'processors'].forEach((key, i) => {
            if (section[key].length) lines.push('- ' + fields[i] + ': ' + names(section[key]));
        });
        if (!section.specifications.length) lines.push('', zh ? '未声明验收规格。' : 'No explicit acceptance specification.');
        for (const spec of section.specifications) {
            lines.push('', '### ' + title(spec) + ' (' + escape(spec.id) + ')', '');
            if (spec.rule) lines.push(escape(spec.rule), '');
            for (const key of ['given', 'when', 'then']) {
                for (const item of list(spec[key])) lines.push('- **' + key + '** ' + describe(item));
            }
        }
    }
    return {document, markdown: lines.join('\n') + '\n'};
}

module.exports = {buildRequirements};
