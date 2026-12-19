const list = value => value == null ? [] : Array.isArray(value) ? value : [value];
const label = value => typeof value === 'string' ? value : value.title || value.name || value.id;
const escape = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[\\|*_`<>\[\]#]/g, '\\$&');

// Keep the model's outcome alternatives and constraints; a slice is not a
// promise that every event in it occurs on every command.
function terminology(language, translations) {
    const zh = language.startsWith('zh');
    const terms = translations[language] ?? {};
    const title = value => {
        const key = label(value);
        return escape(Object.hasOwn(terms, key) && terms[key] || key);
    };
    const names = items => list(items).map(title).join(', ') || '-';
    const describe = item => {
        if (['ERROR', 'REJECT'].includes(item.outcome)) return item.outcome + ': ' + escape(item.description ?? item.reason ?? item.title);
        const examples = list(item.fields).filter(field => field.example !== undefined)
            .map(field => escape(field.name) + '=' + escape(JSON.stringify(field.example)));
        return title(item) + (examples.length ? ' (' + examples.join(', ') + ')' : '');
    };
    return {zh, title, names, describe};
}

function buildRequirements(model, language = 'en-US', translations = {}) {
    const {zh, title, names, describe} = terminology(language, translations);
    const sections = list(model.slices).map(slice => ({
        id: slice.id, context: slice.context ?? slice.chapter, title: label(slice),
        actors: list(slice.actors), commands: list(slice.commands), events: list(slice.events), screens: list(slice.screens),
        startsLifecycle: Boolean(slice.startsLifecycle), stateChange: slice.stateChange, hotspots: list(slice.hotspots),
        readmodels: list(slice.readmodels), processors: list(slice.processors),
        specifications: list(slice.specifications)
    }));
    const document = {version: 'medol.requirements/v1', domain: model.domain, language,
        sourceSha256: model.metadata?.source?.sha256, sections, contexts: list(model.contexts),
        userJourneys: list(model.userJourneys), relationships: list(model.relationships)};
    const lines = ['# ' + title(model.domain || model.name || 'MEDOL') + (zh ? ' 需求与验收说明' : ' Requirements and acceptance')];
    for (const journey of document.userJourneys) {
        lines.push('', '## ' + (zh ? '用户旅程：' : 'Journey: ') + title(journey), '');
        if (journey.actor) lines.push((zh ? '角色：' : 'Actor: ') + title(journey.actor), '');
        const stages = new Map();
        for (const stage of list(journey.stages)) {
            stages.set(stage.id, title(stage));
            lines.push('- ' + title(stage) + (stage.context ? ' (' + title(stage.context) + ')' : ''));
        }
        lines.push('');
        for (const link of list(journey.transitions)) {
            if (!stages.has(link.source) || !stages.has(link.target)) throw new Error('Unknown journey stage: ' + journey.name);
            lines.push('- ' + stages.get(link.source) + ' -> ' + stages.get(link.target)
                + (link.condition ? ': ' + escape(link.condition) : ''));
        }
    }
    for (const context of document.contexts) {
        if (!context.standaloneElements?.length) continue;
        lines.push('', '## ' + title(context), '');
        for (const element of context.standaloneElements) {
            lines.push('- ' + element.type + ': ' + title(element) + (element.type === 'INTEGRATION'
                ? ' (' + escape(element.source || '?') + ' -> ' + escape(element.target || '?') + ')' : ''));
        }
    }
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

module.exports = {buildRequirements, terminology, escape, list};
