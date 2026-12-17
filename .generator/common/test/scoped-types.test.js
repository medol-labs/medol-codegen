const test = require('node:test');
const assert = require('node:assert/strict');
const {resolveTypes} = require('../core/scoped-types');
const {fromCodegenModel} = require('../core/codegen-model');
const {configureValueTypes, findValueType} = require('../util/value-types');
const {mappedType, kotlinFieldImports, renderObjectValueType} = require('../../axon5/app/model-helpers');
const {buildDomainModel} = require('../../refine/app/domain-model');

function fixture() {
    const contexts = ['Source', 'Consumer'].map(name => ({name}));
    return {
        contexts,
        concepts: contexts.map(({name}) => ({id: name, context: name, name: 'Run', states: [name]})),
        valueTypes: [
            {id: 'pair', name: 'Pair', context: 'Consumer', kind: 'object', fields: [
                {name: 'remote', type: 'Source.Record'},
                {name: 'local', type: 'Record'}
            ]},
            ...contexts.flatMap(({name: context}) => [
                {id: context + 'Record', name: 'Record', context, kind: 'object', fields: [
                    {name: 'status', type: 'Status'}, {name: 'state', type: 'Run.State'}
                ]},
                {id: context + 'Status', name: 'Status', context, kind: 'enum', values: [context]}
            ])
        ],
        slices: [{name: 'Save', context: 'Consumer', commands: [{name: 'Save', title: 'Save', fields: [
            {name: 'pair', type: 'Pair'},
            {name: 'flag', type: 'Source.Status', typeRef: {
                context: 'Source', name: 'Status', kind: 'ENUM', id: 'SourceStatus'
            }}
        ], resultFields: [{name: 'record', type: 'Record'}]}]}]
    };
}

test('Kotlin binds colliding objects, enum members and state classes independently of registration order', () => {
    const input = fixture();
    for (const values of [input.valueTypes, [...input.valueTypes].reverse()]) {
        const model = resolveTypes({...input, valueTypes: values}, 'kotlin');
        configureValueTypes(model.valueTypes, 'example', model.concepts);
        try {
            assert.throws(() => findValueType('Record'), /Ambiguous/);
            const pair = renderObjectValueType(findValueType('Pair'), 'example');
            assert.match(pair, /remote: example.source.domain.types.Record/);
            assert.match(pair, /local: example.consumer.domain.types.Record/);
            for (const context of ['Source', 'Consumer']) {
                const record = findValueType('Record', context);
                const prefix = 'example.' + context.toLowerCase() + '.domain.';
                assert.equal(mappedType(record.fields[0]), prefix + 'types.Status');
                assert.equal(record.fields[1].type, 'Run.State');
                assert.equal(mappedType(record.fields[1]), prefix + 'states.RunStateEnum');
                assert.equal(kotlinFieldImports(record.fields, 'example'), '');
            }
            const command = model.slices[0].commands[0];
            assert.equal(command.resultFields[0].type, 'Consumer.Record');
            assert.equal(command.fields[1].valueType.id, 'SourceStatus');
        } finally { configureValueTypes([]); }
    }
});

test('Refine keeps distinct TS names and orders nested Zod schemas before use', () => {
    const model = fromCodegenModel(fixture());
    assert.equal(model.concepts.length, 2);
    const {valueTypes, commands} = buildDomainModel(model);
    const pair = valueTypes.find(t => t.name === 'Pair');
    assert.match(pair.tsBaseType, /remote: Source_Record/);
    assert.match(pair.tsBaseType, /local: Consumer_Record/);
    assert.match(pair.schema, /Source_RecordSchema/);
    const record = valueTypes.find(t => t.name === 'Source_Record');
    assert.match(record.schema, /Source_StatusSchema/);
    assert(valueTypes.indexOf(record) < valueTypes.indexOf(pair));
    assert.match(commands[0].fields[1].schema, /Source_StatusSchema/);
});

test('scalar inheritance follows its owner and rejects cycles and stale references', () => {
    const source = fixture();
    const range = {kind: 'range', min: 1, max: 10};
    source.valueTypes.push(
        {context: 'Source', name: 'Count', kind: 'scalar', baseType: 'Int', constraints: [range]},
        {context: 'Consumer', name: 'Count', kind: 'scalar', baseType: 'Source.Count'}
    );
    const count = resolveTypes(source).valueTypes.at(-1);
    assert.equal(count.resolvedBaseType, 'Int');
    assert.deepEqual(count.resolvedConstraints, [range]);
    source.valueTypes.at(-2).baseType = 'Consumer.Count';
    assert.throws(() => resolveTypes(source), /Cyclic/);
    const stale = fixture();
    stale.slices[0].commands[0].fields[1].typeRef.id = 'ConsumerStatus';
    assert.throws(() => resolveTypes(stale), /Invalid type reference/);
    assert.throws(() => resolveTypes({valueTypes: [{name: 'Foreign', context: 'Other'}],
        slices: [{context: 'Local', commands: [{fields: [{type: 'Foreign'}]}]}]}), /Unknown type/);
});
