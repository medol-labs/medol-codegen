// Only typed MEDOL calculations are executable. Never interpolate a prose rule.
function eventCalculation(field, stateFields, slice) {
    const calc = field.source?.calculation;
    if (!calc) return undefined;
    if (calc.kind === 'clear' && field.optional && field.cardinality !== 'Multiple') return 'null';
    const amount = calc.kind === 'constant' ? calc.value : calc.by;
    if (field.optional || field.cardinality === 'Multiple' || !['Long', 'Int'].includes(field.type)
        || !Number.isSafeInteger(amount) || (field.type === 'Int' && (amount < -2147483648 || amount > 2147483647))) {
        throw new Error(`Invalid event calculation for ${field.name}`);
    }
    const literal = String(amount) + (field.type === 'Long' ? 'L' : '');
    if (calc.kind === 'constant') return literal;
    const [owner, name, ...rest] = String(field.source.from?.[0]).split('.');
    const previous = stateFields.find(candidate => candidate.name === name);
    if (calc.kind !== 'increment' || !name || rest.length || owner !== slice?.concepts?.[0]
        || !previous || previous.type !== field.type || previous.cardinality === 'Multiple') {
        throw new Error(`Invalid state source for ${field.name}`);
    }
    return `Math.addExact(requireNotNull(state.${name}), ${literal})`;
}

module.exports = {eventCalculation};
