const slugify = require('slugify');

const {typeIndex} = require('../core/scoped-types');
let registry = typeIndex([]);
let conceptRegistry = typeIndex([]);
let rootPackage = 'tech.medo';

function configureValueTypes(valueTypes = [], packageName = 'tech.medo', concepts = []) {
    registry = typeIndex(valueTypes);
    conceptRegistry = typeIndex(concepts);
    rootPackage = packageName || 'tech.medo';
}

function findValueType(name, context) {
    return registry.lookup(name, context);
}

function isValueType(name) {
    return Boolean(findValueType(name));
}

function contextPackage(context) {
    return context ? slugify(String(context)).replaceAll('-', '').replaceAll('_', '').toLowerCase() : 'eventmodel';
}

function kotlinTypeName(type) {
    return registry.ambiguous(type.name)
        ? `${rootPackage}.${contextPackage(type.context)}.domain.types.${type.name}`
        : type.name;
}

function valueTypeImport(name, context) {
    const valueType = findValueType(name, context);
    return valueType && (context || !registry.ambiguous(valueType.name))
        ? `import ${rootPackage}.${contextPackage(valueType.context)}.domain.types.${valueType.name}`
        : null;
}

function conceptState(type) {
    const match = String(type ?? '').match(/^((?:[A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z_][A-Za-z0-9_]*)\.State$/);
    if (!match) {
        return undefined;
    }
    const concept = conceptRegistry.lookup(match[1]);
    if (!concept) return;
    const prefix = conceptRegistry.ambiguous(concept.name)
        ? `${rootPackage}.${contextPackage(concept.context)}.domain.states.` : '';
    return {concept, typeName: `${prefix}${concept.name}StateEnum`};
}

function conceptStateImport(type) {
    const state = conceptState(type);
    return state && !conceptRegistry.ambiguous(state.concept.name)
        ? `import ${rootPackage}.${contextPackage(state.concept.context)}.domain.states.${state.typeName}`
        : null;
}

function resolvedBaseType(valueTypeOrName) {
    const valueType = typeof valueTypeOrName === 'string' ? findValueType(valueTypeOrName) : valueTypeOrName;
    return valueType?.resolvedBaseType ?? valueType?.baseType ?? valueTypeOrName ?? 'String';
}

function resolvedConstraints(valueTypeOrName) {
    const valueType = typeof valueTypeOrName === 'string' ? findValueType(valueTypeOrName) : valueTypeOrName;
    return valueType?.resolvedConstraints ?? valueType?.constraints ?? [];
}

module.exports = {
    configureValueTypes,
    conceptState,
    conceptStateImport,
    contextPackage,
    findValueType,
    kotlinTypeName,
    isValueType,
    resolvedBaseType,
    resolvedConstraints,
    valueTypeImport
};
