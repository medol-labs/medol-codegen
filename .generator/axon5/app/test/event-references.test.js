const assert = require('node:assert/strict');
const test = require('node:test');
const {readModelWriterMethods} = require('../read-model-writer');
const {processorWriterMethods} = require('../processor-writer');
const {validateEventReferences} = require('../../../common/core/event-references');

const single = (name, type) => ({name, type, cardinality: 'Single'});
const id = {...single('itemId', 'UUID'), idAttribute: true};
const contexts = ['North', 'South'];
const publishers = contexts.map(context => ({
    context, name: 'Register', title: 'Register', tags: [], commands: [], concepts: [], events: [{
        id: context, name: 'Started', title: 'Started', slice: 'Register', modelContext: context,
        fields: [id, {...single('payload', 'Payload'), optional: true,
            valueType: {fields: [single('label', 'String')]}}]
    }]
}));
const inbound = contexts.map(context => ({context, id: context, name: 'Started', direction: 'INBOUND', elementType: 'EVENT'}));
function source(context, members) {
    const path = [context, 'Started', ...members].join('.');
    return {kind: 'direct', from: [path], eventRefs: [{path, members, id: context, name: 'Started', context}]};
}

test('same-named publishers generate separate projection overloads and isolated nested assignments', () => {
    const slice = {context: 'Monitor', concepts: [], events: []};
    const view = {name: 'Records', dependencies: inbound, fields: [id,
        {...single('north', 'String'), source: source('North', ['payload', 'label'])},
        {...single('south', 'String'), source: source('South', ['payload', 'label'])},
        {...single('time', 'DateTime'), source: source('North', ['metadata', 'timestamp'])}
    ]};
    let code;
    const writer = {...readModelWriterMethods, model: {rootPackage: 'example', slices: [...publishers, slice]},
        fs: {write: (_, text) => {code = text;}}, _kotlinPath: path => path};
    writer._writeReadModelProjector('example.monitor', 'monitor', 'records', slice, view, 'Records', [id]);
    assert.doesNotMatch(code, /import .*StartedEvent/);
    const [, north, south] = code.split('open override fun update(');
    assert.match(north, /example\.north\.events\.StartedEvent/);
    assert.match(north, /event.payload\?\.label\?\.let \{ entity.north = it/);
    assert.match(north, /entity.time = eventTime/);
    assert.doesNotMatch(north, /entity.south/);
    assert.match(south, /example\.south\.events\.StartedEvent/);
    assert.match(south, /entity.south = it/);
    assert.doesNotMatch(south, /entity.north|entity.time/);
});

test('each qualified trigger has its own handler and stale event identities fail validation', () => {
    const processor = {name: 'Forward', metadata: {on: 'North.Started', on2: 'South.Started'}, dependencies: [
        ...inbound, {id: 'save', direction: 'OUTBOUND', elementType: 'COMMAND'}
    ]};
    const field = {...id, source: source('North', ['itemId'])};
    const slice = {name: 'Save', title: 'Save', context: 'Monitor', processors: [processor], commands: [{id: 'save', name: 'Save', title: 'Save', fields: [field]}]};
    const model = {rootPackage: 'example', contexts: [...contexts, 'Monitor'].map(name => ({name})), slices: [...publishers, slice]};
    const handlers = [];
    const writer = {...processorWriterMethods, model, _writeLocalCommandProcessor(...args) { handlers.push([args[3], args[4]]); }};
    validateEventReferences(model);
    writer._writeProcessor(slice, processor);
    assert.deepEqual(handlers, contexts.map(c => [`ForwardOn${c}StartedProcessor`, `example.${c.toLowerCase()}.events.StartedEvent`]));
    field.source.eventRefs[0].id = 'South';
    assert.throws(() => validateEventReferences(model), /Invalid event source/);
    field.source = source('North', ['itemId']);
    processor.metadata.on = 'Started';
    assert.throws(() => validateEventReferences(model), /Ambiguous event/);
    processor.metadata.on = 'Missing.Started';
    assert.throws(() => validateEventReferences(model), /Unbound event trigger/);
});

test('optional fields confined to another trigger are null without hiding a missing required mapping', () => {
    const fields = ['northOnly', 'required'].map(name => ({
        ...single(name, 'UUID'), optional: name === 'northOnly', source: source('North', ['itemId'])
    }));
    const command = {id: 'save', name: 'Save', title: 'Save', fields};
    const slice = {context: 'Monitor', name: 'Save', tags: [], concepts: [], title: 'Save', commands: [command], events: [], readmodels: []};
    let code;
    const writer = {...processorWriterMethods, model: {rootPackage: 'example', slices: [...publishers, slice]},
        fs: {write: (_, text) => {code = text;}}, _kotlinPath: path => path};
    for (const publisher of publishers) {
        writer._writeLocalCommandProcessor('example.monitor', 'monitor', 'save', 'SaveProcessor',
            'example.events.StartedEvent', {slice, command}, {slice: publisher, event: publisher.events[0]}, {metadata: {}}, slice);
        if (publisher.context === 'North') assert.match(code, /northOnly = event.itemId/);
        else {
            assert.match(code, /northOnly = null,/);
            assert.match(code, /TODO: provide required/);
        }
    }
});
