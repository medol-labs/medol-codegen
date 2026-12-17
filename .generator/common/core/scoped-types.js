// CodegenModel keeps source spelling. Bind it before a writer loses the
// declaring context (e.g. when merging event fields into projection state).
function typeIndex(definitions) {
    const exact = new Map();
    const short = new Map();
    for (const definition of definitions) {
        const key = qualified(definition);
        if (exact.has(key)) throw new Error(`Duplicate type definition: ${key}`);
        exact.set(key, definition);
        short.set(definition.name, short.has(definition.name) ? null : definition);
    }
    function lookup(name, context) {
        if (!name) return;
        if (name.includes('.')) return exact.get(name);
        if (context) return exact.get(`${context}.${name}`) ?? exact.get(name);
        if (short.get(name) === null) throw new Error(`Ambiguous type: ${name}. Specify its context.`);
        return short.get(name);
    }
    return {lookup, ambiguous: name => short.get(name) === null, known: name => short.has(name)};
}

function qualified(type) {
    return type.context ? `${type.context}.${type.name}` : type.name;
}

function resolveTypes(source, target = 'model') {
    const values = typeIndex(source.valueTypes ?? []);
    const states = typeIndex((source.concepts ?? []).filter(c => c.name && c.states?.length));
    const bound = new Map();
    const visiting = new Set();
    const symbols = new Set();
    function resolve(name, context, ref, state = false) {
        const index = state ? states : values;
        const type = index.lookup(name, context);
        const kind = state ? 'CONCEPT_STATE' : type?.kind === 'enum' ? 'ENUM' : 'VALUE_TYPE';
        if (ref && (!type || ref.kind !== kind || ref.context !== type.context ||
            ref.name !== type.name || ref.id !== type.id)) {
            throw new Error(`Invalid type reference for ${context}.${name}: ${JSON.stringify(ref)}`);
        }
        if (!type && (name?.includes('.') || index.known(name))) {
            throw new Error(`Unknown type ${name} in context ${context}`);
        }
        return type;
    }

    function fieldOf(field, context) {
        const name = field.type;
        if (!name && !field.typeRef) return field;
        const state = field.typeRef ? field.typeRef.kind === 'CONCEPT_STATE'
            : name?.endsWith('.State') && !values.lookup(name, context);
        if (state && !name?.endsWith('.State')) throw new Error(`Invalid state reference: ${name}`);
        const type = resolve(state ? name.slice(0, -6) : name, context, field.typeRef, state);
        if (!type) return field;
        // Keep Owner.State intact for transition, eligibility and policy checks.
        if (state) return {...field, stateContext: type.context};
        const spelling = target === 'kotlin'
            ? (values.ambiguous(type.name) ? qualified(type) : type.name) : name;
        return {...field, type: spelling, valueType: visit(type)};
    }

    function visit(type) {
        if (bound.has(type)) return bound.get(type);
        if (visiting.has(type)) throw new Error(`Cyclic type definition: ${qualified(type)}`);
        visiting.add(type);
        const result = {...type, fields: (type.fields ?? []).map(field => fieldOf(field, type.context))};
        if (type.kind === 'scalar') {
            const base = resolve(type.baseType, type.context, type.baseTypeRef);
            const parent = base && visit(base);
            result.resolvedBaseType = parent?.resolvedBaseType ?? type.baseType ?? type.resolvedBaseType;
            result.resolvedConstraints = [...(parent?.resolvedConstraints ?? []), ...(type.constraints ?? [])];
        }
        if (target === 'typescript') {
            result.tsName = values.ambiguous(type.name) ? `${type.context}_${type.name}` : type.name;
            if (symbols.has(result.tsName)) throw new Error(`Conflicting TypeScript type: ${result.tsName}`);
            symbols.add(result.tsName);
        }
        visiting.delete(type);
        bound.set(type, result);
        return result;
    }

    // Dependencies first: Zod schemas are evaluated eagerly.
    const definitions = (source.valueTypes ?? []).map(visit);
    function elementOf(element, owner) {
        const map = fields => fields.map(field => fieldOf(field, element.modelContext ?? owner));
        return {...element, fields: map(element.fields ?? []),
            ...(element.resultFields ? {resultFields: map(element.resultFields)} : {})};
    }
    const slices = (source.slices ?? []).map(slice => {
        const result = {...slice};
        for (const key of ['commands', 'events', 'readmodels', 'processors', 'screens']) {
            if (slice[key]) result[key] = slice[key].map(item => elementOf(item, slice.context ?? slice.chapter));
        }
        return result;
    });
    return {...source, slices, valueTypes: target === 'typescript' ? [...bound.values()] : definitions,
        aggregates: (source.aggregates ?? []).map(item => elementOf(item, item.context))};
}

module.exports = {typeIndex, resolveTypes};
