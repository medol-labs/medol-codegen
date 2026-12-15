const test = require('node:test');
const assert = require('node:assert/strict');
const {eventCalculation} = require('../event-calculation');
const {renderCommandAssertions} = require('../command-assertions');
const {commandWriterMethods} = require('../command-writer');
const {stateWriterMethods} = require('../state-writer');
const {readModelWriterMethods} = require('../read-model-writer');
const {selectionFor, eventArguments} = require('../model-helpers');

const id = {name: 'jobId', type: 'UUID', idAttribute: true};
const count = {name: 'count', type: 'Long'};
const limit = {name: 'limit', type: 'Long'};
const token = {name: 'token', type: 'UUID'};
const note = {name: 'note', type: 'String', optional: true};
const calculated = (field, calculation, ...from) => ({
    ...field, source: {kind: 'derived', calculation, from}
});
const next = calculated(count, {kind: 'increment', by: 1}, 'Job.count');
const cleared = calculated(note, {kind: 'clear'});
const previous = {id: 'started', name: 'Started', title: 'Started', fields: [id, count, limit, token, note]};
const event = {id: 'advanced', name: 'Advanced', title: 'Advanced', fields: [id, next, cleared]};
const command = {id: 'advance', name: 'Advance', title: 'Advance', port: true, fields: [id, token],
    dependencies: [{id: event.id, direction: 'OUTBOUND', elementType: 'EVENT'}]};
const slice = {name: 'Advance', title: 'Advance', context: 'Jobs', concepts: ['Job'],
    commands: [command], events: [event], readmodels: [],
    specifications: [{expressions: ['assert Advance.token == Job.token', 'assert Job.count < Job.limit']}]};
const model = {rootPackage: 'sample', valueTypes: [], concepts: [{name: 'Job', context: 'Jobs', states: ['Ready']}],
    slices: [{...slice, name: 'Start', title: 'Start', commands: [], events: [previous]}, slice],
    transitions: [{command, context: 'Jobs', owner: {type: 'concept', name: 'Job'}, from: 'Ready', to: 'Ready'}]};

test('typed event calculations override same-name state and reject untrusted operands', () => {
    const initial = calculated(count, {kind: 'constant', value: 1});
    assert.equal(eventCalculation(initial, [], slice), '1L');
    assert.equal(eventCalculation(cleared, [], slice), 'null');
    assert.throws(() => eventCalculation(next, [], slice), /Invalid state/);
    assert.throws(() => eventCalculation(next, [count], {concepts: ['Other']}), /Invalid state/);
    assert.throws(() => eventCalculation(calculated(count, {kind: 'constant', value: '1L)' }), [], slice));
    assert.throws(() => eventCalculation(calculated(count, {kind: 'clear'}), [count], slice));
    assert.match(eventArguments(event, command, {fields: []}, [count, note], {}, slice),
        /count = Math.addExact\(requireNotNull\(state.count\), 1L\), note = null/);
});

test('state guards and same-owner assertions run before calling the port and in the decision', () => {
    const writes = new Map();
    const writer = {...commandWriterMethods, ...stateWriterMethods, model,
        fs: {write: (path, code) => writes.set(path, code)}, _kotlinPath: x => x,
        _rootKotlinPath: x => x, _writeCreateOnly() {}, _eventPackage: () => 'sample.jobs.events'};
    const args = ['sample.jobs.advance', 'jobs', 'advance', slice, selectionFor(slice, model), [event], []];
    writer._writeCommandHandlers(...args);
    writer._writeDecision(...args);
    const handler = writes.get('jobs/advance/AdvanceCommandHandler.kt');
    const decision = writes.get('jobs/advance/AdvanceDecision.kt');
    for (const guard of ['state.currentState != JobStateEnum.Ready', 'command.token == state.token',
        'state.count != null', 'state.limit != null']) {
        assert(handler.includes(guard) && handler.indexOf(guard) < handler.indexOf('.execute(input)'), guard);
        assert(decision.includes(guard), guard);
    }
    assert.match(decision, /count = Math.addExact\(requireNotNull\(state.count\), 1L\), note = null/);
    assert.throws(() => renderCommandAssertions(model, slice, {...command, startsLifecycle: true}), /external operand/);
});

test('explicit clear overwrites projection fields while ordinary optional updates preserve them', () => {
    const readmodel = {name: 'Jobs', fields: [id, note],
        dependencies: [previous, event].map(e => ({id: e.id, direction: 'INBOUND', elementType: 'EVENT'}))};
    let result;
    const writer = {...readModelWriterMethods, model, _kotlinPath: x => x, fs: {write: (_, text) => { result = text; }}};
    writer._writeReadModelProjector('sample.jobs', 'jobs', 'jobs', slice, readmodel, 'Jobs', [id]);
    assert.match(result, /event.note\?\.let \{ entity.note = it }/);
    assert.match(result, /entity.note = event.note/);
});

test('generated rejection tests replay state before comparing command tokens', () => {
    const {testWriterMethods} = require('../test-writer');
    const spec = {
        title: 'Stale token', validates: ['assert Advance.token == Job.token'],
        given: [{id: previous.id, fields: [{...token, example: 'latest'}]}],
        when: [{id: command.id, fields: [{...token, example: 'old'}]}],
        then: {outcome: 'REJECT', title: 'Rejected', id: 'rejected'}
    };
    const writer = {...testWriterMethods, model};
    const result = writer._decisionSpecificationTest(spec, 'sample.jobs', slice,
        selectionFor(slice, model), [event], [], 'AdvanceDecision', 'JobState');
    assert.match(result.body, /state.evolve[\s\S]+latest[\s\S]+old[\s\S]+assertThrows[\s\S]+COMMAND_ASSERTION_FAILED/);
});
