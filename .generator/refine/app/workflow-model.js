/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const {
    normalizeArray,
    uniqueElements,
    unique,
    idFieldName,
    tableName,
    optionLabelField,
    dictionaryProviderFor,
    dictionaryProviderField,
    normalizeFields,
    normalizeReadModelFields,
    optionLabel,
    isReferenceSelectField,
    isJsonField,
    cleanTitle,
    titleCase,
    snake,
    axonRoute,
    camel,
    pascal
} = require('./model-utils');
const {backendModuleForContext} = require('./backend-modules');
const {aggregateName} = require('./resource-naming');

function buildWorkflowModel(
    slices,
    aggregates,
    contexts,
    selectedCommands,
    backendModules,
    transitions = [],
    backendModuleForSlice = (slice) => backendModuleForContext(slice.context ?? slice.chapter, backendModules)
) {
    const warnings = [];
    const seenWarnings = new Set();
    const selectableReadModels = new Map();
    const selectableReadModelsByFieldSource = new Map();
    let dictionaryProviderSelect = null;
    const commandsById = new Map();
    const eventsById = new Map();
    const commandContextsById = new Map();
    const commandSlicesById = new Map();
    const commandScreenKeysById = new Map();
    const producerCommandsByReadModelId = new Map();
    const nextCommandsByReadModelId = new Map();
    const transitionsByCommandId = new Map();
    const automationCommandKeys = buildAutomationCommandKeys(slices);

    transitions
        .filter((transition) => transition?.command)
        .forEach((transition) => {
            const keys = [
                transition.command.id,
                transition.command.name,
                transition.command.title
            ].filter(Boolean);
            keys.forEach((key) => transitionsByCommandId.set(String(key), transition));
        });

    slices.flatMap((slice) => (slice.commands ?? []).map((command) => ({command, slice})))
        .filter(({command}) => command?.title)
        .filter(({command}) => !isAutomationCommand(command, automationCommandKeys))
        .filter(({command}) => !selectedCommands || selectedCommands.has(commandKey(command)))
        .forEach(({command, slice}) => {
            const screenKeys = screenKeysForSlice(slice);
            commandsById.set(commandKey(command), command);
            commandContextsById.set(commandKey(command), slice.context ?? slice.chapter);
            commandSlicesById.set(commandKey(command), slice);
            commandScreenKeysById.set(commandKey(command), screenKeys);
            if (command.id) {
                commandsById.set(command.id, command);
                commandContextsById.set(command.id, slice.context ?? slice.chapter);
                commandSlicesById.set(command.id, slice);
                commandScreenKeysById.set(command.id, screenKeys);
            }
        });

    slices.flatMap((slice) => slice.events ?? [])
        .filter((event) => event?.title)
        .forEach((event) => {
            const title = String(event.title);
            eventsById.set(title, eventsById.has(title) ? undefined : event);
            if (event.id) {
                eventsById.set(event.id, event);
            }
        });

    const readModelInfos = slices
        .flatMap((slice) => (slice.readmodels ?? []).map((readModel) => ({readModel, slice})))
        .filter(({readModel}) => readModel?.title && readModel.listElement)
        .map(({readModel, slice}) => ({
            readModel,
            slice,
            context: slice.context ?? slice.chapter,
            screenKeys: unique([
                ...screenKeysForSlice(slice),
                ...screenKeysForReadModel(readModel)
            ]),
            aggregate: aggregateName(readModel, { ...slice, title: readModel.slice ?? slice.title }, aggregates, contexts),
            deployment: backendModuleForSlice(slice)
        }));

    readModelInfos
        .forEach(({readModel, slice, aggregate}) => {
            const id = idFieldName(readModel);
            if (!id) {
                return;
            }

            const deployment = backendModuleForSlice(slice);
            const optionLabel = optionLabelField(readModel);
            const eligibility = eligibilityForReadModel(readModel);
            const fields = normalizeReadModelFields(readModel.fields);
            const baseSelectModel = {
                resource: snake(cleanTitle(readModel.title)),
                dataProviderName: deployment.dataProviderName,
                optionLabel,
                ...(eligibility.length ? {eligibility} : {}),
                meta: {
                    idField: id,
                    label: cleanTitle(readModel.title),
                    aggregateRoute: axonRoute(aggregate.title),
                    queryRoute: axonRoute(readModel.title),
                    queryFields: queryFieldsForReadModel(readModel),
                    fields: fields.map((field) => field.name).filter(Boolean),
                    fieldDefinitions: fields
                        .filter((field) => field?.name)
                        .map((field) => ({
                            name: field.name,
                            type: field.type,
                            options: field.options,
                            enumOptions: field.enumOptions
                        }))
                }
            };
            const selectModel = {
                ...baseSelectModel,
                optionValue: id
            };
            // Keep the first implicit selector, but index every explicitly named projection.
            if (!selectableReadModels.has(id)) {
                selectableReadModels.set(id, selectModel);
            }
            readModelFieldSourceKeys(readModel, id).forEach((key) => {
                selectableReadModelsByFieldSource.set(key, selectModel);
            });
            fields
                .filter((field) => !isJsonField(field))
                .forEach((field) => {
                    const fieldSelectModel = {
                        ...baseSelectModel,
                        optionValue: field.name
                    };
                    readModelFieldSourceKeys(readModel, field.name).forEach((key) => {
                        selectableReadModelsByFieldSource.set(key, fieldSelectModel);
                    });
                });
            const dictionaryProvider = dictionaryProviderFor(readModel);
            if (dictionaryProvider) {
                dictionaryProviderSelect = {
                    ...selectModel,
                    optionValue: dictionaryProviderField(readModel, 'value') ?? id,
                    optionLabel: dictionaryProviderField(readModel, 'label') ?? optionLabel,
                    optionI18nPrefix: null,
                    dictionaryCodeField: dictionaryProviderField(readModel, 'code'),
                    stateField: dictionaryProviderField(readModel, 'state'),
                    activeField: dictionaryProviderField(readModel, 'active'),
                    sortField: dictionaryProviderField(readModel, 'order')
                };
            }
        });

    const preferredReadModelIdForCommand = (command) =>
        preferredReadModelForCommand(
            command,
            transitionsByCommandId,
            commandContextsById,
            commandScreenKeysById,
            readModelInfos
        )?.readModel?.id;

    readModelInfos
        .forEach(({readModel}) => {
            const inboundEventIds = (readModel.dependencies ?? [])
                .filter((dependency) => dependencyDirection(dependency) === 'INBOUND' && dependency.elementType === 'EVENT')
                .map((dependency) => dependency.id ?? String(dependency.title ?? ''));
            const inboundEvents = inboundEventIds
                .map((eventId) => eventsById.get(eventId))
                .filter(Boolean)
                .filter((event) => eventTargetsReadModel(event, readModel));
            const producerCommands = uniqueElements(inboundEvents
                .flatMap((event) => (event.dependencies ?? [])
                    .filter((dependency) => dependencyDirection(dependency) === 'INBOUND' && dependency.elementType === 'COMMAND')
                    .map((dependency) => commandsById.get(dependency.id) ?? commandsById.get(String(dependency.title ?? '')))
                    .filter(Boolean)))
                .filter((command) => {
                    const preferredReadModelId = preferredReadModelIdForCommand(command);
                    return !preferredReadModelId || preferredReadModelId === readModel.id;
                });
            const nextCommands = uniqueElements(inboundEvents
                .flatMap((event) => (event.dependencies ?? [])
                    .filter((dependency) => dependencyDirection(dependency) === 'OUTBOUND' && dependency.elementType === 'COMMAND')
                    .map((dependency) => commandsById.get(dependency.id) ?? commandsById.get(String(dependency.title ?? '')))
                    .filter(Boolean)));
            const reactiveCommands = uniqueElements(inboundEvents
                .flatMap((event) => commandsReactingToEvent(commandsById, event)));

            if (producerCommands.length > 0) {
                producerCommandsByReadModelId.set(readModel.id, producerCommands);
            }
            const itemCommands = uniqueElements([...nextCommands, ...reactiveCommands]);
            if (itemCommands.length > 0) {
                nextCommandsByReadModelId.set(readModel.id, itemCommands);
            }
        });

    uniqueElements(Array.from(commandsById.values())).forEach((command) => {
        const preferredReadModelId = preferredReadModelIdForCommand(command);
        if (!preferredReadModelId) {
            return;
        }
        producerCommandsByReadModelId.set(preferredReadModelId, uniqueElements([
            ...(producerCommandsByReadModelId.get(preferredReadModelId) ?? []),
            command
        ]));
    });

    return {
        warnings,
        reportEligibilityWarning(message) {
            if (!message || seenWarnings.has(message)) {
                return;
            }
            seenWarnings.add(message);
            warnings.push(message);
        },
        selectableReadModels,
        commandsForReadModel(readModel) {
            return uniqueElements([
                ...(producerCommandsByReadModelId.get(readModel.id) ?? []),
                ...(nextCommandsByReadModelId.get(readModel.id) ?? [])
            ]);
        },
        producerCommandKeys(readModel) {
            return new Set((producerCommandsByReadModelId.get(readModel.id) ?? []).map(commandKey));
        },
        itemCommandKeys(readModel) {
            return new Set((nextCommandsByReadModelId.get(readModel.id) ?? []).map(commandKey));
        },
        commandSliceFor(command) {
            return commandSlicesById.get(commandKey(command))
                ?? (command.id ? commandSlicesById.get(command.id) : undefined)
                ?? null;
        },
        stateControlForCommand(command, readModel) {
            const transition = transitionsByCommandId.get(commandKey(command))
                ?? transitionsByCommandId.get(String(command.name ?? ''))
                ?? transitionsByCommandId.get(String(command.title ?? ''));
            const transitionControl = stateControlForTransition(transition, readModel);
            if (transitionControl.allowedStates.length > 0) {
                return transitionControl;
            }
            const slice = this.commandSliceFor(command);
            return eligibilityStateControlForCommand(command, readModel, slice) ?? transitionControl;
        },
        lifecycleSelectionFor(command, select, field) {
            if (!field?.idAttribute || field.name !== select?.meta?.idField) return null;
            const transition = transitionsByCommandId.get(commandKey(command));
            if (!transition || transition.startsLifecycle) return null;
            const info = readModelInfos.find(info =>
                info.slice.context === transition.context
                && axonRoute(info.aggregate.title) === axonRoute(transition.owner?.name ?? transition.owner?.title)
                && snake(cleanTitle(info.readModel.title)) === select.resource
                && info.deployment.dataProviderName === select.dataProviderName);
            if (!info) return null;
            const control = stateControlForTransition(transition, info.readModel);
            return control.stateField && control.allowedStates.length ? control : null;
        },
        selectForField(field) {
            return readModelSelectForFieldSource(field, selectableReadModelsByFieldSource);
        },
        selectForSnapshotField(field) {
            return readModelSelectForSnapshotField(field, selectableReadModelsByFieldSource);
        },
        historyPrefillForField(command, ownerReadModel, field, ownerFields) {
            return historyPrefillForField(readModelInfos, command, ownerReadModel, field, ownerFields);
        },
        selectionFieldsForCommand(command) {
            const slice = this.commandSliceFor(command);
            if (!slice) {
                return [];
            }
            const {commandSelectionFields} = require('./selection-fields');
            return commandSelectionFields(command, slice, slices);
        },
        dictionaryValueSelect(dictionaryCode) {
            if (!dictionaryProviderSelect || !dictionaryProviderSelect.dictionaryCodeField || !dictionaryCode) {
                return null;
            }
            const filters = [{
                field: dictionaryProviderSelect.dictionaryCodeField,
                operator: 'eq',
                value: dictionaryCode
            }];
            if (dictionaryProviderSelect.stateField) {
                filters.push({
                    field: dictionaryProviderSelect.stateField,
                    operator: 'eq',
                    value: activeDictionaryStateValue(dictionaryProviderSelect)
                });
            } else if (dictionaryProviderSelect.activeField) {
                filters.push({
                    field: dictionaryProviderSelect.activeField,
                    operator: 'eq',
                    value: true
                });
            }
            return {
                ...dictionaryProviderSelect,
                optionI18nPrefix: `dictionaries.${dictionaryCode}.`,
                meta: {
                    ...dictionaryProviderSelect.meta,
                    queryFields: unique([
                        ...(dictionaryProviderSelect.meta?.queryFields ?? []),
                        dictionaryProviderSelect.dictionaryCodeField,
                        dictionaryProviderSelect.stateField,
                        dictionaryProviderSelect.activeField
                    ])
                },
                filters,
                pagination: {
                    currentPage: 1,
                    pageSize: 100,
                    mode: 'server'
                },
                sorters: dictionaryProviderSelect.sortField
                    ? [{ field: dictionaryProviderSelect.sortField, order: 'asc' }]
                    : []
            };
        }
    };
}

function activeDictionaryStateValue(dictionaryProviderSelect) {
    const stateField = dictionaryProviderSelect?.meta?.fieldDefinitions
        ?.find((field) => field.name === dictionaryProviderSelect.stateField);
    const values = normalizeArray(stateField?.enumOptions)
        .map((option) => option.value ?? option.name ?? option.label)
        .filter(Boolean)
        .map(String);
    const preferred = ['Active', 'Enabled', 'Available']
        .map((candidate) => values.find((value) => value.toLowerCase() === candidate.toLowerCase()))
        .find(Boolean);
    return preferred ?? 'Active';
}

function preferredReadModelForCommand(
    command,
    transitionsByCommandId,
    commandContextsById,
    commandScreenKeysById,
    readModelInfos
) {
    const transition = transitionForCommand(command, transitionsByCommandId);
    const commandContext = transition?.context
        ?? commandContextsById.get(commandKey(command))
        ?? (command.id ? commandContextsById.get(command.id) : undefined);
    const commandScreenKeys = commandScreenKeysById.get(commandKey(command))
        ?? (command.id ? commandScreenKeysById.get(command.id) : undefined)
        ?? [];
    if (commandScreenKeys.length > 0) {
        const screenReadModel = readModelInfos.find((info) => {
            const sameContext = !commandContext || !info.context || info.context === commandContext;
            return sameContext && info.screenKeys.some((key) => commandScreenKeys.includes(key));
        });
        if (screenReadModel) {
            return screenReadModel;
        }
    }
    const ownerTitle = cleanTitle(
        transition?.owner?.title
        ?? transition?.owner?.name
        ?? command.concept
        ?? command.concepts?.[0]
        ?? command.aggregateName
        ?? command.aggregate
    );
    if (!ownerTitle) {
        return null;
    }

    const ownerKey = normalizeOwnerKey(ownerTitle);
    return readModelInfos.find((info) => {
        const sameContext = !commandContext || !info.context || info.context === commandContext;
        return sameContext && normalizeOwnerKey(info.aggregate.title) === ownerKey;
    }) ?? null;
}

function screenKeysForSlice(slice) {
    return unique((slice.screens ?? [])
        .flatMap((screen) => [screen?.name, screen?.title])
        .filter(Boolean)
        .map((value) => cleanTitle(value).replace(/\s+/g, '').toLowerCase()));
}

function screenKeysForReadModel(readModel) {
    return unique([
        readModel?.name,
        readModel?.title
    ]
        .filter(Boolean)
        .flatMap((value) => {
            const compact = cleanTitle(value).replace(/\s+/g, '');
            return [compact, `${compact}Screen`];
        })
        .map((value) => value.toLowerCase()));
}

function transitionForCommand(command, transitionsByCommandId) {
    return transitionsByCommandId.get(commandKey(command))
        ?? (command.id ? transitionsByCommandId.get(command.id) : undefined)
        ?? transitionsByCommandId.get(String(command.name ?? ''))
        ?? transitionsByCommandId.get(String(command.title ?? ''));
}

function normalizeOwnerKey(value) {
    return cleanTitle(value).replace(/\s+/g, '').toLowerCase();
}

function readModelFieldSourceKeys(readModel, idField) {
    return unique([
        readModel.id,
        readModel.name,
        readModel.title,
        cleanTitle(readModel.title)
    ].filter(Boolean)).flatMap((readModelKey) => [
        `${readModelKey}.${idField}`,
        `${cleanTitle(readModelKey)}.${idField}`,
        `${pascal(cleanTitle(readModelKey))}.${idField}`
    ]);
}

function readModelSelectForFieldSource(field, selectableReadModelsByFieldSource) {
    const sources = normalizeArray(field?.source?.from);
    for (const source of sources) {
        const select = selectableReadModelsByFieldSource.get(String(source));
        if (select) {
            return select;
        }
    }
    return null;
}

function readModelSelectForSnapshotField(field, selectableReadModelsByFieldSource) {
    const lookup = field?.source?.lookup;
    const key = singleLookupKey(lookup);
    if (!key || field?.source?.kind !== 'derived') {
        return null;
    }

    const sourceField = lookup?.sourceField
        ?? normalizeArray(field?.source?.from)
            .map((source) => String(source).split('.').filter(Boolean).at(-1))
            .find(Boolean)
        ?? field.name;
    const sourceSelect = readModelSelectForFieldSource(field, selectableReadModelsByFieldSource);
    const idField = sourceSelect?.meta?.idField;
    if (!sourceSelect || !idField) {
        return null;
    }

    return {
        ...sourceSelect,
        optionValue: idField,
        optionLabel: sourceField,
        snapshot: {
            fieldName: field.name,
            sourceField,
            keyField: key,
            display: !!field.display
        }
    };
}

function singleLookupKey(lookup) {
    const keys = normalizeArray(lookup?.keys?.length ? lookup.keys : lookup?.key)
        .map((key) => String(key).trim())
        .filter(Boolean);
    return keys.length === 1 ? keys[0] : null;
}

function historyPrefillForField(readModelInfos, command, ownerReadModel, field, ownerFields) {
    if (!field?.list) {
        return null;
    }

    const selectSource = normalizeArray(field?.source?.from)[0];
    const valueField = singularFieldName(field.name);
    if (!selectSource || !valueField || valueField === field.name) {
        return null;
    }

    const ownerFieldNames = new Set((ownerReadModel?.fields ?? []).map((ownerField) => ownerField.name));
    const contextFields = ownerFields
        .filter((ownerField) => !ownerField.list)
        .filter((ownerField) => ownerFieldNames.has(ownerField.name))
        .filter((ownerField) => ownerField.name !== valueField)
        .filter((ownerField) => isLikelyContextField(ownerField));
    if (contextFields.length === 0) {
        return null;
    }

    const candidates = readModelInfos
        .filter(({readModel}) => readModel?.id !== ownerReadModel?.id)
        .map(({readModel, aggregate, deployment}) => {
            const fields = normalizeReadModelFields(readModel.fields);
            const fieldNames = new Set(fields.map((candidateField) => candidateField.name));
            const contextField = contextFields.find((candidateField) => fieldNames.has(candidateField.name));
            if (!contextField || !fieldNames.has(valueField)) {
                return null;
            }

            return {
                resource: snake(cleanTitle(readModel.title)),
                dataProviderName: deployment.dataProviderName,
                contextField: contextField.name,
                valueField,
                meta: {
                    tableName: tableName(readModel, cleanTitle(readModel.title)),
                    idField: idFieldName(readModel),
                    label: cleanTitle(readModel.title),
                    aggregateRoute: axonRoute(aggregate.title),
                    queryRoute: axonRoute(readModel.title),
                    queryFields: unique([
                        ...queryFieldsForReadModel(readModel),
                        contextField.name,
                        valueField
                    ])
                },
                score: historyPrefillScore(command, readModel, valueField, contextField.name, selectSource)
            };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score);

    const best = candidates[0];
    if (!best || best.score <= 0) {
        return null;
    }

    return best;
}

function singularFieldName(name) {
    const value = String(name ?? '');
    if (value.endsWith('ies')) return `${value.slice(0, -3)}y`;
    if (value.endsWith('ses')) return value.slice(0, -2);
    if (value.endsWith('s')) return value.slice(0, -1);
    return value;
}

function isLikelyContextField(field) {
    return field.idAttribute || /id$/i.test(field.name) || /code$/i.test(field.name);
}

function historyPrefillScore(command, readModel, valueField, contextField, selectSource) {
    const haystack = [
        command?.title,
        command?.name,
        readModel?.title,
        readModel?.name,
        valueField,
        contextField,
        selectSource
    ].filter(Boolean).join(' ').toLowerCase();
    let score = 1;
    if (haystack.includes(valueField.toLowerCase())) score += 2;
    if (haystack.includes(contextField.toLowerCase())) score += 2;
    if ((readModel?.dependencies ?? []).some((dependency) => dependencyDirection(dependency) === 'INBOUND' && dependency.elementType === 'EVENT')) score += 1;
    return score;
}

function queryFieldsForReadModel(readModel) {
    return unique((readModel?.fields ?? [])
        .filter((field) => field?.query)
        .map((field) => field.name));
}

function eventTargetsReadModel(event, readModel) {
    const outboundReadModels = (event.dependencies ?? [])
        .filter((dependency) => dependencyDirection(dependency) === 'OUTBOUND' && dependency.elementType === 'READMODEL');
    if (outboundReadModels.length === 0) {
        return true;
    }
    const readModelKeys = new Set([
        readModel.id,
        readModel.name,
        readModel.title,
        cleanTitle(readModel.title)
    ].filter(Boolean).map(String));
    return outboundReadModels.some((dependency) => dependency.id && readModel.id ? dependency.id === readModel.id : [
        dependency.id,
        dependency.name,
        dependency.title,
        cleanTitle(dependency.title)
    ].filter(Boolean).some((key) => readModelKeys.has(String(key))));
}

function commandsReactingToEvent(commandsById, event) {
    const eventKeys = new Set([
        event.id,
        event.name,
        event.title,
        cleanTitle(event.title)
    ].filter(Boolean).map(String));
    const commands = uniqueElements(Array.from(commandsById.values()));
    return commands.filter((command) => (command.dependencies ?? [])
        .filter((dependency) => dependencyDirection(dependency) === 'INBOUND' && dependency.elementType === 'EVENT')
        .some((dependency) => dependency.id && event.id ? dependency.id === event.id : [
            dependency.id,
            dependency.name,
            dependency.title,
            cleanTitle(dependency.title)
        ].filter(Boolean).some((key) => eventKeys.has(String(key)))));
}

function buildAutomationCommandKeys(slices) {
    const keys = new Set();
    const addReference = (reference) => {
        [reference?.id, reference?.name, reference?.title]
            .filter(Boolean)
            .forEach((value) => {
                keys.add(String(value));
                keys.add(cleanTitle(value));
            });
    };

    slices.forEach((slice) => {
        [...normalizeArray(slice.processors), ...normalizeArray(slice.automations)]
            .flatMap((processor) => processor.dependencies ?? [])
            .filter((dependency) => dependencyDirection(dependency) === 'OUTBOUND' && dependency.elementType === 'COMMAND')
            .forEach(addReference);

        (slice.commands ?? [])
            .filter((command) => (command.dependencies ?? [])
                .some((dependency) => dependencyDirection(dependency) === 'INBOUND' && dependency.elementType === 'PROCESSOR'))
            .forEach(addReference);
    });

    return keys;
}

function isAutomationCommand(command, automationCommandKeys) {
    return [
        commandKey(command),
        command.id,
        command.name,
        command.title,
        cleanTitle(command.title)
    ].filter(Boolean).some((key) => automationCommandKeys.has(String(key)));
}

function commandWorkflowFields(command, readModel, allEvents, workflow) {
    const inboundEventIds = (command.dependencies ?? [])
        .filter((dependency) => dependencyDirection(dependency) === 'INBOUND' && dependency.elementType === 'EVENT')
        .map((dependency) => dependency.id ?? String(dependency.title ?? ''));
    const inboundEvents = allEvents.filter((event) => inboundEventIds.includes(event.id) || inboundEventIds.includes(event.title));
    const upstreamFieldNames = new Set([
        ...(readModel?.fields ?? []).map((field) => field.name),
        ...inboundEvents.flatMap((event) => event.fields ?? []).map((field) => field.name)
    ]);
    const prefill = new Set();
    const selects = new Map();

    normalizeFields(command.fields)
        .filter((field) => !field.generated)
        .forEach((field) => {
            if (upstreamFieldNames.has(field.name)) {
                prefill.add(field.name);
            }

            const select = eligibilitySelectForCommand(
                workflow.selectForField(field) ?? workflow.selectableReadModels.get(field.name),
                command,
                workflow.commandSliceFor(command),
                workflow,
                field
            );
            if (select && (hasExplicitReadModelSource(field) || (!field.idAttribute && isReferenceSelectField(field)))) {
                selects.set(field.name, select);
            }

            const dictionarySelect = workflow.dictionaryValueSelect(field.dictionary);
            if (dictionarySelect && !field.idAttribute && !isJsonField(field)) {
                selects.set(field.name, dictionarySelect);
            }
        });

    return { prefill, selects };
}

function eligibilityForReadModel(readModel) {
    return normalizeArray(readModel?.eligibility)
        .filter((eligibility) => normalizeArray(eligibility?.conditions).length > 0)
        .map((eligibility) => ({
            ...(eligibility.profile ? {profile: String(eligibility.profile)} : {}),
            operator: eligibility.operator ?? 'AND',
            conditions: normalizeArray(eligibility.conditions)
                .filter((condition) => condition?.left && condition?.operator)
                .map((condition) => ({
                    left: String(condition.left),
                    operator: condition.operator,
                    value: condition.right
                }))
        }))
        .filter((eligibility) => eligibility.conditions.length > 0);
}

function eligibilitySelectForCommand(select, command, slice, workflow, field) {
    if (!select) {
        return select;
    }

    const lifecycle = workflow?.lifecycleSelectionFor?.(command, select, field);
    const declared = eligibilityForCommand(select.eligibility ?? [], command, slice);
    const eligibility = lifecycle && !declared?.profile ? null : declared;
    const {filters, unmappedConditions} = eligibilityFiltersForSelect(eligibility, select);
    if (lifecycle) filters.push({field: lifecycle.stateField, operator: lifecycle.allowedStates.length === 1 ? 'eq' : 'in', value: lifecycle.allowedStates.length === 1 ? lifecycle.allowedStates[0] : lifecycle.allowedStates});
    if (unmappedConditions.length > 0) {
        workflow?.reportEligibilityWarning?.(
            `Projection eligibility for ${select.meta?.label ?? select.resource}${eligibility?.profile ? ` profile ${eligibility.profile}` : ''} cannot be generated for command ${cleanTitle(command?.title ?? command?.name)} selector: unmapped condition(s) ${unmappedConditions.map(eligibilityConditionText).join(', ')}. Materialize these fields on the projection or enforce the rule in command policy.`
        );
    }
    if (filters.length === 0) {
        return select;
    }

    return {
        ...select,
        filters: uniqueCrudFilters([
            ...(select.filters ?? []),
            ...filters
        ]),
        meta: {
            ...select.meta,
            queryFields: unique([
                ...(select.meta?.queryFields ?? []),
                ...filters.map((filter) => filter.field)
            ])
        }
    };
}

function eligibilityForCommand(eligibilities, command, slice) {
    const profileKeys = commandEligibilityProfileKeys(command, slice);
    return eligibilities.find((eligibility) =>
        eligibility.profile && profileKeys.has(normalizeEligibilityKey(eligibility.profile))
    ) ?? eligibilities.find((eligibility) => !eligibility.profile) ?? null;
}

function commandEligibilityProfileKeys(command, slice) {
    return new Set([
        command?.id,
        command?.name,
        command?.title,
        cleanTitle(command?.title),
        slice?.id,
        slice?.name,
        slice?.title,
        cleanTitle(slice?.title)
    ].filter(Boolean).map(normalizeEligibilityKey));
}

function normalizeEligibilityKey(value) {
    return cleanTitle(String(value)).replace(/[^a-zA-Z0-9]+/g, '').toLowerCase();
}

function eligibilityFiltersForSelect(eligibility, select) {
    if (!eligibility) {
        return {filters: [], unmappedConditions: []};
    }

    const conditions = normalizeArray(eligibility.conditions);
    if (conditions.length === 0) {
        return {filters: [], unmappedConditions: []};
    }

    const selectableFields = new Set([
        ...(select.meta?.fields ?? []),
        select.meta?.idField,
        select.optionLabel,
        select.optionValue
    ].filter(Boolean));
    const fieldDefinitionsByName = new Map(normalizeArray(select.meta?.fieldDefinitions)
        .filter((field) => field?.name)
        .map((field) => [field.name, field]));

    const filters = conditions
        .map((condition) => eligibilityConditionToFilter(condition, selectableFields, fieldDefinitionsByName, select));
    const unmappedConditions = conditions.filter((condition, index) => !filters[index]);
    return filters.every(Boolean)
        ? {filters, unmappedConditions: []}
        : {filters: [], unmappedConditions};
}

function eligibilityConditionToFilter(condition, selectableFields, fieldDefinitionsByName, select) {
    const field = eligibilityConditionField(condition?.left, selectableFields, select);
    const operator = eligibilityConditionOperator(condition?.operator);
    if (!field || !operator) {
        return null;
    }
    return {
        field,
        operator,
        value: eligibilityConditionValue(condition.value, fieldDefinitionsByName.get(field))
    };
}

function eligibilityConditionValue(value, field) {
    if (typeof value !== 'string') {
        return value;
    }
    return value;
}

function eligibilityConditionField(left, selectableFields, select) {
    const parts = String(left ?? '').split('.').filter(Boolean);
    if (parts.length > 1 && !eligibilityOwnerMatchesSelect(parts[0], select)) {
        return selectableFields.has(String(left ?? '')) ? String(left ?? '') : null;
    }
    const candidates = unique([
        String(left ?? ''),
        parts.at(-1)
    ].filter(Boolean));
    return candidates.find((candidate) => selectableFields.has(candidate)) ?? null;
}

function eligibilityOwnerMatchesSelect(owner, select) {
    const ownerKey = normalizeEligibilityKey(owner);
    const selectKeys = [
        select?.resource,
        select?.meta?.label,
        select?.meta?.queryRoute,
        select?.meta?.aggregateRoute
    ].filter(Boolean).map(normalizeEligibilityKey);
    return selectKeys.some((key) =>
        key === ownerKey
        || key.startsWith(ownerKey)
        || key.endsWith(ownerKey)
        || ownerKey.startsWith(key)
        || ownerKey.endsWith(key)
    );
}

function eligibilityConditionOperator(operator) {
    switch (operator) {
        case '==': return 'eq';
        case '!=': return 'ne';
        case '>': return 'gt';
        case '>=': return 'gte';
        case '<': return 'lt';
        case '<=': return 'lte';
        default: return null;
    }
}

function uniqueCrudFilters(filters) {
    const seen = new Set();
    return filters.filter((filter) => {
        const key = JSON.stringify([filter.field, filter.operator, filter.value]);
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

function eligibilityConditionText(condition) {
    return `${condition?.left ?? '?'} ${condition?.operator ?? '?'} ${JSON.stringify(condition?.value)}`;
}

function hasExplicitReadModelSource(field) {
    return normalizeArray(field?.source?.from).length > 0;
}

function stateControlForTransition(transition, readModel) {
    const allowedStates = unique(normalizeArray(transition?.fromStates?.length ? transition.fromStates : transition?.from).filter(Boolean));
    const conceptName = transition?.owner?.name ?? transition?.owner?.title;
    return {
        allowedStates,
        targetState: transition?.to,
        stateField: allowedStates.length > 0 ? stateFieldForReadModel(readModel, conceptName, transition) : undefined
    };
}

function eligibilityStateControlForCommand(command, readModel, slice) {
    const eligibility = eligibilityForCommand(eligibilityForReadModel(readModel), command, slice);
    // Default eligibility governs selection; row actions require an explicit command profile.
    if (!eligibility?.profile || String(eligibility.operator ?? 'AND').toUpperCase() !== 'AND') {
        return null;
    }

    const fields = normalizeReadModelFields(readModel?.fields ?? []);
    const selectableFields = new Set(fields.map((field) => field.name).filter(Boolean));
    const fieldDefinitionsByName = new Map(fields
        .filter((field) => field?.name)
        .map((field) => [field.name, field]));
    const select = {
        resource: snake(cleanTitle(readModel?.title)),
        meta: {
            label: cleanTitle(readModel?.title),
            queryRoute: axonRoute(readModel?.title),
            fields: [...selectableFields]
        }
    };

    const filters = normalizeArray(eligibility.conditions)
        .map((condition) => eligibilityConditionToFilter(condition, selectableFields, fieldDefinitionsByName, select));
    if (filters.length !== 1 || filters.some((filter) => !filter)) {
        return null;
    }

    const [filter] = filters;
    if (filter.operator !== 'eq' || filter.value === undefined || filter.value === null) {
        return null;
    }

    return {
        allowedStates: [String(filter.value)],
        targetState: undefined,
        stateField: filter.field
    };
}

function stateFieldForReadModel(readModel, conceptName, transition) {
    const fields = normalizeReadModelFields(readModel?.fields ?? []);
    const conceptStateType = conceptName ? `${conceptName}.State` : undefined;
    const workflowStateTokens = workflowTokensForTransition(transition);
    const statusFields = fields.filter((field) => /Status$/.test(field.name ?? ''));
    const candidates = [
        fields.find((field) => conceptStateType && field.type === conceptStateType),
        fields.find((field) => field.name === 'state'),
        fields.find((field) => conceptName && field.name === `${camel(conceptName)}State`),
        fields.find((field) => conceptName && field.name === `${camel(conceptName)}Status`),
        statusFields.find((field) => workflowStateTokens.some((token) => statusFieldMatchesToken(field.name, token))),
        statusFields[0],
        fields.find((field) => field.name === 'status')
    ];
    return candidates.filter(Boolean)[0]?.name;
}

function workflowTokensForTransition(transition) {
    return unique([
        ...normalizeArray(transition?.fromStates?.length ? transition.fromStates : transition?.from),
        transition?.to
    ].filter(Boolean)
        .flatMap(splitWorkflowStateName)
        .map((token) => token.toLowerCase())
        .filter((token) => token.length >= 4)
        .filter((token) => !['state', 'status', 'completed', 'failed'].includes(token)));
}

function splitWorkflowStateName(value) {
    return String(value)
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
}

function statusFieldMatchesToken(fieldName, token) {
    const normalized = String(fieldName ?? '').toLowerCase();
    if (normalized.includes(token)) {
        return true;
    }
    if (token.startsWith('approv') && normalized.includes('approval')) {
        return true;
    }
    return false;
}

function dependencyDirection(dependency) {
    return dependency?.direction ?? dependency?.type;
}

function commandKey(command) {
    return String(command.id ?? command.title);
}

function findActionControlField(command, resourceFields) {
    const fields = new Set(resourceFields.map((field) => field.name));
    const candidates = unique([
        `can${pascal(command.title)}`,
        `can${pascal(command.name)}`,
        ...verbActionCandidates(command.title),
        ...verbActionCandidates(command.name),
        ...verbObjectActionCandidates(command.title),
        ...verbObjectActionCandidates(command.name)
    ]);
    return candidates.find((candidate) => fields.has(candidate));
}

function verbActionCandidates(value) {
    const words = titleCase(value).split(/\s+/).filter(Boolean);
    return words.length > 0 ? [`can${pascal(words[0])}`] : [];
}

function verbObjectActionCandidates(value) {
    const words = titleCase(value).split(/\s+/).filter(Boolean);
    if (words.length < 2) {
        return [];
    }
    return [`can${pascal(words[0])}${pascal(words[words.length - 1])}`];
}

function actionControls(fields) {
    return {
        availableActionsField: fields.find((field) => field.name === 'availableActions')?.name,
        blockedReasonField: fields.find((field) => field.name === 'blockedReason')?.name,
        enabledFields: fields.filter((field) => /^can[A-Z]/.test(field.name)).map((field) => field.name)
    };
}

module.exports = {
    buildWorkflowModel,
    buildAutomationCommandKeys,
    isAutomationCommand,
    commandWorkflowFields,
    stateControlForTransition,
    stateFieldForReadModel,
    dependencyDirection,
    findActionControlField,
    actionControls,
    commandKey
};
