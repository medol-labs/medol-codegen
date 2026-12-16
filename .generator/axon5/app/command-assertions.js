const {constant, valueTypeForField} = require('./model-helpers');
const {resolvedBaseType} = require('../../common/util/value-types');

const numeric = new Set(['int', 'integer', 'long', 'float', 'double', 'number', 'decimal', 'bigdecimal']);
const kotlinString = value => JSON.stringify(String(value)).replace(/\$/g, '\\$').replace(/\\f/g, '\\u000c');

function parseAssertion(expression) {
    const input = String(expression).replace(/^assert\s+/, '');
    const tokens = [];
    let rest = input;
    while (rest.trim()) {
        rest = rest.trimStart();
        const match = /^("(?:\\.|[^"\\])*"|>=|<=|==|!=|>|<|-?\d+(?:\.\d+)?|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(rest);
        if (!match) throw new Error(`Unsupported assertion: ${expression}`);
        tokens.push(match[0]);
        rest = rest.slice(match[0].length);
    }
    if (tokens.length !== 3 || !['>=', '<=', '==', '!=', '>', '<'].includes(tokens[1])) {
        throw new Error(`Unsupported assertion: ${expression}`);
    }
    return tokens;
}

function operand(token, command, model, slice) {
    if (/^-?\d+(?:\.\d+)?$/.test(token)) return {expression: `java.math.BigDecimal("${token}")`, kind: 'numeric', literal: true};
    if (token.startsWith('"')) return {expression: kotlinString(JSON.parse(token)), kind: 'string'};
    if (['true', 'false', 'null'].includes(token)) return {expression: token, kind: token === 'null' ? 'null' : 'boolean'};
    const parts = token.split('.');
    const name = parts.at(-1);
    const state = parts.length === 2 && parts[0] !== command.name;
    if (parts.length > 2 || (state && (parts[0] !== slice.concepts?.[0] || command.startsLifecycle || command.createsAggregate))) {
        throw new Error(`Cannot generate ${command.name} assertion with an external operand: ${token}`);
    }
    const field = state ? (model.slices ?? [])
        .filter(s => s.context === slice.context && s.concepts?.[0] === parts[0])
        .flatMap(s => s.events ?? []).flatMap(e => e.fields ?? []).find(f => f.name === name)
        : command.fields?.find(item => item.name === name);
    if (!field || field.cardinality === 'Multiple') throw new Error(`Unsupported assertion field: ${token}`);
    const valueType = valueTypeForField(field);
    const type = String(valueType?.kind === 'scalar' ? resolvedBaseType(valueType) : field.type).toLowerCase();
    const base = `${state ? 'state' : 'command'}.${field.name}`;
    const nullable = state || field.optional;
    const access = valueType?.kind === 'scalar' ? `${base}${nullable ? '?' : ''}.value` : base;
    return {expression: access, enumValues: valueType?.kind === 'enum' ? valueType.values : undefined, kind: numeric.has(type) ? 'numeric' : type, nullable};
}

function renderCommandAssertions(model, slice, command, options = {}) {
    const expressions = [...new Set((slice.specifications ?? []).flatMap(spec => spec.expressions ?? []))]
        .filter(expression => /^assert\s/.test(expression));
    return expressions.map(expression => {
        const [leftToken, operator, rightToken] = parseAssertion(expression);
        if ([leftToken, rightToken].some(token => !token.startsWith('"')
            && (options.excludeFields ?? []).includes(token.split('.').at(-1)))) return '';
        // Specifications may describe another command in the same slice.
        const owners = [leftToken, rightToken]
            .map(token => /^([A-Za-z_]\w*)\./.exec(token)?.[1])
            .filter(Boolean);
        if (owners.length && owners.every(owner => owner !== command.name && slice.commands?.some(item => item.name === owner))) return '';
        const left = operand(leftToken, command, model, slice);
        const right = operand(rightToken, command, model, slice);
        for (const [field, literal, token] of [[left, right, rightToken], [right, left, leftToken]]) {
            if (!field.enumValues || !token.startsWith('"')) continue;
            const value = JSON.parse(token);
            if (!field.enumValues.includes(value)) throw new Error(`Unknown enum literal: ${token}`);
            field.expression += field.nullable ? '?.name' : '.name';
            field.kind = 'string';
            literal.expression = kotlinString(constant(value));
        }
        let predicate;
        if (left.kind === 'numeric' && right.kind === 'numeric') {
            const decimal = value => value.literal ? value.expression : `java.math.BigDecimal(${value.expression}.toString())`;
            predicate = `${decimal(left)}.compareTo(${decimal(right)}) ${operator} 0`;
        } else {
            if (!['==', '!='].includes(operator) || (left.kind !== right.kind && left.kind !== 'null' && right.kind !== 'null')) {
                throw new Error(`Unsupported assertion comparison: ${expression}`);
            }
            predicate = `${left.expression} ${operator} ${right.expression}`;
        }
        if (left.kind !== 'null' && right.kind !== 'null') {
            const checks = [left, right].filter(value => value.nullable).map(value => `${value.expression} != null`);
            predicate = [...checks, predicate].join(' && ');
        }
        // Only attribute a scenario's rejection to an unambiguous single guard.
        const reasons = new Set((slice.specifications ?? []).filter(spec =>
            spec.expressions?.filter(e => /^assert\s/.test(e)).length === 1 &&
            spec.expressions.includes(expression) &&
            spec.when?.some(w => w.id && w.id === command.id || w.title && w.title === command.title)
        ).flatMap(spec => [spec.then].flat().filter(t => t?.outcome === 'REJECT' && t.description).map(t => t.description)));
        const message = reasons.size === 1 ? [...reasons][0] : 'Command validation failed.';
        return `        if (!(${predicate})) {
            throw ${model.rootPackage}.shared.domain.CommandRejectedException(
                code = "COMMAND_ASSERTION_FAILED",
                i18nKey = "errors.commandAssertionFailed",
                args = mapOf("command" to ${kotlinString(command.name)}, "expression" to ${kotlinString(expression)}),
                message = ${kotlinString(message)}
            )
        }`;
    }).filter(Boolean).join('\n');
}

module.exports = {parseAssertion, renderCommandAssertions};
