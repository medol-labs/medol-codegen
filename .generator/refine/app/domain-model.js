/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const {
    constant,
    normalizeFields,
    tsValueType,
    zodValueTypeExpression,
    zodFieldExpression,
    cleanTitle,
    pascal
} = require('./model-utils');
const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const {buildAutomationCommandKeys, isAutomationCommand, commandKey} = require('./workflow-model');
const {commandFieldsWithSelection} = require('./selection-fields');

function buildDomainModel(source) {
    source = withResolvedValueTypes(source);
    const slices = source.slices ?? [];
    const automationCommandKeys = buildAutomationCommandKeys(slices);
    const valueTypes = source.valueTypes.map((valueType) => ({
        ...valueType,
        name: valueType.tsName,
        tsBaseType: tsValueType(valueType),
        schema: zodValueTypeExpression(valueType)
    }));
    const commands = uniqueCommandsWithSlices(slices.flatMap((slice) => (slice.commands ?? []).map((command) => ({command, slice}))))
        .filter(({command}) => command?.title)
        .filter(({command}) => !isAutomationCommand(command, automationCommandKeys))
        .map(({command, slice}) => {
            const component = pascal(cleanTitle(command.title));
            return {
                name: component,
                schemaName: `${component}CommandSchema`,
                inputTypeName: `${component}CommandInput`,
                fields: normalizeFields(commandFieldsWithSelection(command, slice, slices))
                    .filter((field) => !field.portOutput)
                    .map((field) => ({
                        ...field,
                        schema: zodFieldExpression(field)
                    }))
            };
        });
    return {valueTypes, commands};
}

function withResolvedValueTypes(source) {
    // Axon persists the directory's action and health enums using Kotlin enum constants.
    const directory = hasBuiltinCapability(source, 'ModelIntegration');
    const wireTypes = (source.valueTypes ?? []).map(t =>
        directory && t.context === 'ModelIntegration' && t.kind === 'enum'
            ? {...t, values: t.values.map(constant)} : t);
    return require('../../common/core/scoped-types').resolveTypes({...source, valueTypes: wireTypes}, 'typescript');
}

function uniqueCommands(commands) {
    const byName = new Map();
    commands.filter(Boolean).forEach((command) => {
        if (!byName.has(command.name)) {
            byName.set(command.name, command);
        }
    });
    return Array.from(byName.values());
}

function uniqueCommandsWithSlices(items) {
    const byName = new Map();
    items.filter((item) => item?.command).forEach((item) => {
        if (!byName.has(item.command.name)) {
            byName.set(item.command.name, item);
        }
    });
    return Array.from(byName.values());
}

module.exports = {
    buildDomainModel,
    withResolvedValueTypes
};
