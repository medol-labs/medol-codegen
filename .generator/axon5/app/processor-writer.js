const fileUpload = require('./file-upload-runtime');
const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const {
    commandFieldsWithSelection,
    fallbackValue,
    httpRoute,
    kotlinFieldImports,
    mappedType,
    pascal,
    kebab,
    selectionFor,
    eventFieldsWithTags,
    eventTagFieldsFor,
    escapeKotlin,
    safeIdentifier,
    uniqueBy
} = require('./model-helpers');
const {automationProcessingGroup, integrationProcessingGroup} = require('./axon-processing');
const {eventPaths} = require('../../common/core/event-references');
const {contextPackage, findValueType, valueTypeImport} = require('../../common/util/value-types');
const {_commandTitle, _eventTitle, _readmodelTitle, _sliceTitle} = require('../../common/util/naming');
const {isCriteriaField, criteriaFilterType} = require('./read-model-writer');
const {tenantScoped} = require('./tenant-support');

function lowerCamel(value) {
    const name = pascal(value);
    return safeIdentifier(name.charAt(0).toLowerCase() + name.slice(1));
}

function allSlices(generator) {
    return generator.fullModel?.slices ?? generator.model.slices ?? [];
}

function deploymentForContext(generator, contextName) {
    return (generator.fullModel?.deployments ?? generator.model.deployments ?? [])
        .find((deployment) => (deployment.contexts ?? []).some((context) => context.name === contextName));
}

function findCommand(generator, commandId) {
    for (const slice of allSlices(generator)) {
        const command = (slice.commands ?? []).find((candidate) => candidate.id === commandId);
        if (command) return {slice, command};
    }
    return null;
}

function findCommandByName(generator, commandName) {
    const expected = String(commandName ?? '').toLowerCase();
    for (const slice of allSlices(generator)) {
        const command = (slice.commands ?? []).find((candidate) =>
            String(candidate.name ?? '').toLowerCase() === expected
            || String(candidate.title ?? '').toLowerCase() === expected
        );
        if (command) return {slice, command};
    }
    return null;
}

function findEvent(generator, eventId) {
    for (const slice of allSlices(generator)) {
        const event = (slice.events ?? []).find((candidate) => candidate.id === eventId);
        if (event) return {slice, event};
    }
    return null;
}

function findReadModel(generator, readmodelId) {
    for (const slice of allSlices(generator)) {
        const readmodel = (slice.readmodels ?? []).find((candidate) => candidate.id === readmodelId);
        if (readmodel) return {slice, readmodel};
    }
    return null;
}

function isDataExportExecutionAutomation(processor) {
    const metadata = processor.metadata ?? {};
    const uses = String(metadata.uses ?? '').toLowerCase();
    const emits = Object.entries(metadata)
        .filter(([key]) => /^emits\d*$/.test(key))
        .map(([, value]) => String(value).toLowerCase());
    return metadata.on === 'DataExportRequested'
        && (uses === 'platformdataexchange.export' || uses.endsWith('dataexchange.export'))
        && emits.includes('markdataexportprocessing')
        && emits.includes('completedataexport')
        && emits.includes('faildataexport');
}

function triggerProcessorName(processor, ref) {
    return `${processor.name}On${pascal(ref.slice.context)}${pascal(ref.event.name)}`;
}

function processorRoute(generator, processor, inbound) {
    if (!inbound || processor.metadata?.onKind === 'todo' || isDataExportExecutionAutomation(processor)) return;
    const outbound = dependency(processor, 'OUTBOUND', 'COMMAND');
    if (!outbound) return;
    const eventRef = findEvent(generator, inbound.id);
    const commandRef = findCommand(generator, outbound.id);
    if (!eventRef || !commandRef) return;
    const local = new Set((generator.model.contexts ?? []).map(c => c.name));
    if (!local.has(eventRef.slice.context)) return;
    if (local.has(commandRef.slice.context)) return {eventRef, commandRef};
    const targetDeployment = deploymentForContext(generator, commandRef.slice.context);
    if (targetDeployment) return {eventRef, commandRef, targetDeployment};
}

function dependency(processor, direction, elementType) {
    return (processor.dependencies ?? []).find((candidate) =>
        candidate.direction === direction && candidate.elementType === elementType
    );
}

function sourceFieldMatch(field, sourceFields, element, readModelSource = false) {
    // A scheduled command generates its own value unless the model explicitly maps it.
    // A same-named projection field may still be null or refer to a previous attempt.
    if (readModelSource && field.generated && !field.source?.from?.length) return null;
    const elementName = element.name;
    const bound = readModelSource ? undefined : eventPaths(field.source, element);
    if (bound && !bound.length) return null;
    const paths = bound ? bound.map(parts => [elementName, ...parts].join('.'))
        : (field.source?.from ?? []).map(path => path.startsWith(`${element.modelContext}.${elementName}.`)
            ? path.slice(element.modelContext.length + 1) : path);
    const specific = paths.filter(path => path.startsWith(`${elementName}.`));
    const candidates = specific.length ? specific : paths;
    for (const path of candidates) {
        const parts = path.split('.');
        if (parts.length > 1) {
            if (parts.length > 2 && parts[0] !== elementName) continue;
            parts.shift();
        }
        let sourceName = parts.shift();
        let sourceField = sourceFields.get(sourceName);
        let nullable = false;
        let root = true;
        for (const part of parts) {
            if (!sourceField || ['Many', 'Multiple'].includes(sourceField.cardinality)) return null;
            nullable ||= sourceFieldNullable(sourceField, root && readModelSource);
            sourceName += (nullable ? '?.' : '.') + part;
            sourceField = findValueType(sourceField.type)?.fields?.find(child => child.name === part);
            root = false;
        }
        if (sourceField && fieldsCompatible(field, sourceField)) {
            return {sourceName, sourceField: nullable ? {...sourceField, optional: true} : sourceField};
        }
    }
    // An explicit nested path must never bind a similarly named top-level field.
    if (bound || candidates.some(path => path.split('.').length > 2)) return null;
    const sourceField = sourceFields.get(field.name);
    return sourceField && fieldsCompatible(field, sourceField) ? {sourceName: field.name, sourceField} : null;
}

function fanOutFieldExpression(field, fanOut) {
    if (!fanOut?.alias || !fanOut?.itemParameter) return null;
    const source = field.source?.from?.find((name) => String(name).startsWith(`${fanOut.alias}.`));
    if (!source) return null;
    const parts = String(source).split('.');
    if (parts.length < 2) return null;
    return `${fanOut.itemParameter}.${parts.slice(1).join('.')}`;
}

function sourceFieldNullable(field, readModelSource = false) {
    if (field.optional) return true;
    return readModelSource && field.cardinality !== 'Many';
}

// An optional field mapped exclusively to another trigger is absent on this event.
// Keep missing or invalid mappings visible for all other fields.
function absentOnTrigger(field, event) {
    return field.optional && eventPaths(field.source, event)?.length === 0;
}

function commandExpression(command, sourceElement, sourceParameter = 'event', selection = {fields: []}, readModelSource = false, fanOut = null, defaults = {}) {
    const sourceFields = new Map((sourceElement.fields ?? []).map((field) => [field.name, field]));
    const args = commandFieldsWithSelection(command, selection).flatMap((field) => {
        if (Object.hasOwn(defaults, field.name)) return [`${field.name} = ${defaults[field.name]}`];
        const fanOutExpression = fanOutFieldExpression(field, fanOut);
        if (fanOutExpression) {
            return [`${field.name} = ${fanOutExpression}`];
        }
        const match = sourceFieldMatch(field, sourceFields, sourceElement, readModelSource);
        if (match) {
            const value = sourceFieldNullable(match.sourceField, readModelSource) && !field.optional
                ? `${sourceParameter}.${match.sourceName}!!`
                : `${sourceParameter}.${match.sourceName}`;
            return [`${field.name} = ${value}`];
        }
        if (field.generated) return [];
        if (!readModelSource && absentOnTrigger(field, sourceElement)) return [`${field.name} = null`];
        return [`${field.name} = ${fallbackValue(field)} /* TODO: provide ${field.name} */`];
    });
    return `${_commandTitle(command.title)}(${args.join(', ')})`;
}

function fanOutSourceExpression(processor, sourceElement, sourceParameter = 'event') {
    const source = processor.metadata?.fanOutSource;
    if (!source) return null;
    const sourceParts = String(source).split('.');
    const sourceName = sourceParts.length > 1 ? sourceParts.at(-1) : sourceParts[0];
    const sourceField = (sourceElement.fields ?? []).find((field) => field.name === sourceName);
    if (!sourceField) return null;
    const expression = `${sourceParameter}.${sourceName}`;
    return sourceField.optional ? `${expression}.orEmpty()` : expression;
}

function requiredSourcePredicates(command, sourceElement, sourceParameter = 'todo', selection = {fields: []}, readModelSource = false) {
    const sourceFields = new Map((sourceElement.fields ?? []).map((field) => [field.name, field]));
    return commandFieldsWithSelection(command, selection)
        .map((field) => ({field, match: sourceFieldMatch(field, sourceFields, sourceElement, readModelSource)}))
        .filter(({field, match}) => match && sourceFieldNullable(match.sourceField, readModelSource) && !field.optional)
        .map(({match}) => `${sourceParameter}.${match.sourceName} != null`);
}

function payloadExpression(command, event, eventParameter = 'event') {
    const eventFields = new Map((event.fields ?? []).map((field) => [field.name, field]));
    const args = commandFieldsWithSelection(command, {fields: []}).flatMap((field) => {
        const match = sourceFieldMatch(field, eventFields, event);
        if (!match && field.generated) return [];
        if (!match && absentOnTrigger(field, event)) return [`${field.name} = null`];
        const value = match
            ? `${eventParameter}.${match.sourceName}${match.sourceField.optional && !field.optional ? '!!' : ''}`
            : `${fallbackValue(field)} /* TODO: provide ${field.name} */`;
        return [`${field.name} = ${value}`];
    });
    return `${commandRequestClass(command)}(${args.join(', ')})`;
}

function conditionExpression(processor, sourceElement, sourceParameter = 'todo') {
    const conditions = Object.entries(processor.metadata ?? {})
        .filter(([key, value]) => /^condition\d*$/.test(key) && value)
        .map(([, value]) => String(value));
    if (!conditions.length) return 'true';
    const fields = new Map((sourceElement.fields ?? []).map(field => [field.name, field]));
    const render = expression => {
        const deadline = expression.match(/^([A-Za-z_]\w*)\s*<=\s*nowUtc$/);
        if (deadline && sourceParameter === 'todo' && fields.get(deadline[1])?.type === 'DateTime') {
            return `todo.${deadline[1]}?.let { !it.isAfter(java.time.LocalDateTime.now(java.time.ZoneOffset.UTC)) } == true`;
        }
        return expression.replace(/"(?:\\.|[^"\\])*"|\b[A-Za-z_]\w*\b/g, (token, offset) => {
            if (token.startsWith('"')) return token.replaceAll('$', '\\$');
            if (['true', 'false', 'null'].includes(token)) return token;
            const field = fields.get(token);
            if (field) {
                const enumField = findValueType(field.type)?.kind === 'enum';
                const suffix = field.type?.endsWith('.State') || enumField ? '?.name' : '';
                return `${sourceParameter}.${token}${suffix}`;
            }
            if (/^[A-Z][A-Z0-9_]*$/.test(token) && /(?:==|!=)\s*$/.test(expression.slice(0, offset))) return `"${token}"`;
            throw new Error(`Automation ${processor.name}: unknown condition field ${sourceElement.name}.${token}`);
        });
    };
    return conditions.length === 1 ? render(conditions[0]) : conditions.map(c => `(${render(c)})`).join(' && ');
}

function todoCondition(processor, readmodel) {
    const fields = new Map(readmodel.fields.filter(isCriteriaField).map((field) => [field.name, field]));
    return conditionExpression(processor, readmodel).replace(
        /\btodo\.([A-Za-z_]\w*)\s*(==|!=|<=|>=|<|>)\s*(-?\d+)(?![.\w])/g,
        (match, name, operator, literal) => {
            const field = fields.get(name);
            if (!field) return match;
            const type = criteriaFilterType(field);
            if (!['IntegerFilter', 'LongFilter'].includes(type)) return match;
            const comparison = `todo.${name} ${operator} ${literal}${type === 'LongFilter' ? 'L' : ''}`;
            return ['==', '!='].includes(operator) ? comparison : `(todo.${name} != null && ${comparison})`;
        },
    );
}

function todoCriteria(readmodel, expression, requiredPredicates) {
    const fields = new Map(readmodel.fields.filter(isCriteriaField).map((field) => [field.name, field]));
    const comparisons = String(expression ?? '');
    const terms = /[()|]/.test(comparisons) ? [] : comparisons.split('&&');
    terms.push(...requiredPredicates.map((predicate) => predicate.replace(/^todo\./, '')));
    const criteria = new Map();
    for (const term of terms) {
        const match = term.trim().match(/^([A-Za-z_]\w*)\s*(==|!=|<=|>=|<|>)\s*(null|true|false|nowUtc|[A-Z][A-Z0-9_]*|-?\d+)$/);
        if (!match) continue;
        const [, name, operator, literal] = match;
        const field = fields.get(name);
        if (!field) continue;
        const type = criteriaFilterType(field);
        let assignment;
        if (literal === 'nowUtc' && operator === '<=' && field.type === 'DateTime') {
            assignment = 'lessThanOrEqual = java.time.LocalDateTime.now(java.time.ZoneOffset.UTC)';
        } else if (literal === 'null' && (operator === '==' || operator === '!=')) {
            assignment = `specified = ${operator === '!='}`;
        } else if (operator === '==' && type === 'BooleanFilter' && /^(true|false)$/.test(literal)) {
            assignment = `equals = ${literal}`;
        } else if (operator === '==' && type === 'StringFilter' && /^[A-Z]/.test(literal) && !fields.has(literal)) {
            assignment = `equals = "${literal}"`;
        } else if (['IntegerFilter', 'LongFilter'].includes(type) && /^-?\d+$/.test(literal) && operator !== '!=') {
            const property = {'==': 'equals', '<': 'lessThan', '<=': 'lessThanOrEqual', '>': 'greaterThan', '>=': 'greaterThanOrEqual'}[operator];
            const value = Number(literal);
            if (!Number.isSafeInteger(value) || (type === 'IntegerFilter' && (value < -2147483648 || value > 2147483647))) continue;
            assignment = `${property} = ${value}${type === 'LongFilter' ? 'L' : ''}`;
        }
        if (!assignment) continue;
        if (!criteria.has(name)) criteria.set(name, {type, assignments: new Map()});
        criteria.get(name).assignments.set(assignment.split(' ')[0], assignment);
    }
    return [...criteria].map(([name, {type, assignments}]) =>
        `            ${name} = ${type}().apply {\n                ${[...assignments.values()].join('\n                ')}\n            }`);
}

function defaultToastPolicy(severity) {
    const normalized = String(severity ?? '').toUpperCase();
    if (normalized === 'ERROR' || normalized === 'WARNING') return 'IMPORTANT';
    if (normalized === 'SUCCESS') return 'DEFAULT';
    return 'NONE';
}

function humanFallbackTitle(messageKey, eventName) {
    const key = String(messageKey ?? '').trim();
    if (key) {
        return key
            .split(/[._-]+/)
            .filter(Boolean)
            .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
            .join(' ');
    }
    return String(eventName ?? 'Notification')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .trim() || 'Notification';
}

function notificationMessageKey(eventName) {
    return `notifications.${lowerCamel(eventName)}`;
}

function inferNotificationCategory(eventRef, model) {
    const text = `${eventRef.slice.context} ${eventRef.slice.name} ${eventRef.event.name}`.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const category = (model.valueTypes ?? []).find((type) =>
        type.context === 'SystemNotification' && type.name === 'NotificationCategory');
    return (category?.values ?? []).find((value) => value !== 'SYSTEM'
        && text.includes(String(value).replace(/[^a-z0-9]/gi, '').toLowerCase())) ?? 'SYSTEM';
}

function inferNotificationSeverity(eventName) {
    const name = String(eventName ?? '');
    if (/(Failed|Failure|Rejected|Canceled|Cancelled|Error)$/i.test(name) || /(Failed|Failure|Rejected|Canceled|Cancelled|Error)/i.test(name)) return 'ERROR';
    if (/(Alert|Raised|Warning|Detected)$/i.test(name) || /(Alert|Warning|Detected)/i.test(name)) return 'WARNING';
    if (/(Completed|Succeeded|Success|Approved|Activated|Published|Created)$/i.test(name) || /(Completed|Succeeded|Success|Approved|Activated|Published|Created)/i.test(name)) return 'SUCCESS';
    return 'INFO';
}

function notificationTargetIdField(event) {
    return (event.fields ?? []).find((field) => field.id)
        ?? (event.fields ?? []).find((field) => /Id$/.test(field.name));
}

function importLines(values) {
    return uniqueBy(values.flatMap((value) => String(value ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.startsWith('import ') ? line : `import ${line}`)), (value) => value);
}

function fieldsCompatible(target, source) {
    return mappedType(target, false).replace(/\?$/, '') === mappedType(source, false).replace(/\?$/, '');
}

function commandRequestClass(command) {
    return `${_commandTitle(command.title)}Request`;
}

const processorWriterMethods = {
    _writeProcessors(slice) {
        this._writeSystemNotificationProcessors();
        for (const processor of slice.processors ?? []) {
            this._writeProcessor(slice, processor);
        }
    },

    _writeSystemNotificationProcessors() {
        if (!hasBuiltinCapability(this.model, 'SystemNotification')) return;
        if (this._systemNotificationProcessorsWritten) {
            return;
        }
        this._systemNotificationProcessorsWritten = true;
        const notifiableEvents = allSlices(this)
            .flatMap((slice) => (slice.events ?? [])
                .filter((event) => event.notifiable)
                .map((event) => ({slice, event})));
        if (notifiableEvents.length === 0) return;

        const publishCommandRef = findCommandByName(this, 'PublishSystemNotification');
        if (publishCommandRef?.slice.context !== 'SystemNotification') return;

        const localContextNames = new Set((this.model.contexts ?? []).map((context) => context.name));
        const commandClass = _commandTitle(publishCommandRef.command.title);
        const commandImport = `${this.model.rootPackage}.${contextPackage(publishCommandRef.slice.context)}.${_sliceTitle(publishCommandRef.slice.title)}.${commandClass}`;
        const categoryImport = valueTypeImport('NotificationCategory', publishCommandRef.slice.context);
        const severityImport = valueTypeImport('NotificationSeverity', publishCommandRef.slice.context);
        const toastImport = valueTypeImport('NotificationToastPolicy', publishCommandRef.slice.context);

        notifiableEvents.forEach((eventRef, index) => {
            if (!localContextNames.has(eventRef.slice.context)) return;
            if (!localContextNames.has(publishCommandRef.slice.context)) return;
            this._writeSystemNotificationProcessor(index, eventRef, commandImport, commandClass, [categoryImport, severityImport, toastImport].filter(Boolean));
        });
    },

    _writeSystemNotificationProcessor(index, eventRef, commandImport, commandClass, typeImports) {
        const context = contextPackage(eventRef.slice.context);
        const slicePackage = _sliceTitle(eventRef.slice.title);
        const packageName = `${this.model.rootPackage}.${context}.${slicePackage}`;
        const eventClass = _eventTitle(eventRef.event.title);
        const eventImport = `${this.model.rootPackage}.${contextPackage(eventRef.slice.context)}.events.${eventClass}`;
        const className = `${eventClass}SystemNotification${index + 1}Processor`;
        const eventFields = new Set((eventRef.event.fields ?? []).map((field) => field.name));
        const argsEntries = (eventRef.event.fields ?? [])
            .map((field) => field.name)
            .filter((arg) => eventFields.has(arg))
            .map((arg) => `"${escapeKotlin(arg)}" to event.${arg}`)
            .join(', ');
        const messageArgs = argsEntries
            ? `objectMapper.writeValueAsString(mapOf(${argsEntries}))`
            : 'null';
        const targetKey = notificationTargetIdField(eventRef.event)?.name ?? null;
        const targetId = targetKey && eventFields.has(targetKey)
            ? `event.${targetKey}.toString()`
            : 'null';
        const category = safeIdentifier(inferNotificationCategory(eventRef, this.model));
        const severity = safeIdentifier(inferNotificationSeverity(eventRef.event.name));
        const toastPolicy = safeIdentifier(defaultToastPolicy(severity));
        const messageKey = notificationMessageKey(eventRef.event.name);
        const fallbackTitle = humanFallbackTitle(messageKey, eventRef.event.name);
        const imports = importLines([
            eventImport,
            commandImport,
            ...typeImports
        ]).join('\n');

        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${className}.kt`), `package ${packageName}

${imports}
import com.fasterxml.jackson.databind.ObjectMapper
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.core.annotation.Namespace
import org.springframework.stereotype.Component
import java.time.LocalDateTime
import java.util.UUID

@Namespace("system-notification-${kebab(eventRef.slice.context)}-${kebab(eventRef.slice.name)}")
@Component
class ${className}(
    private val commandGateway: CommandGateway,
    private val objectMapper: ObjectMapper
) {
    @EventHandler
    fun on(event: ${eventClass}${this.model.tenancy ? ', message: org.axonframework.messaging.eventhandling.EventMessage' : ''}): java.util.concurrent.CompletableFuture<*> {
        return commandGateway.send(
            ${commandClass}(
                notificationId = UUID.randomUUID(),
                recipientUserId = "GLOBAL",
                recipientRole = null,
                category = NotificationCategory.${category},
                severity = NotificationSeverity.${severity},
                messageKey = "${escapeKotlin(messageKey)}",
                messageArgsJson = ${messageArgs},
                fallbackTitle = "${escapeKotlin(fallbackTitle)}",
                fallbackBody = null,
                targetType = "${escapeKotlin(eventRef.slice.name)}",
                targetId = ${targetId},
                targetRoute = null,
                toastPolicy = NotificationToastPolicy.${toastPolicy},
                publishedAt = LocalDateTime.now(),
                status = "UNREAD"
            )${this.model.tenancy ? ', message.metadata()' : ''}
        ).resultMessage
    }
}
`);
    },

    _writeProcessor(slice, processor) {
        if (isDataExportExecutionAutomation(processor)) {
            return;
        }
        if (processor.metadata?.onKind === 'todo') {
            this._writeTodoProcessor(slice, processor);
            return;
        }
        const triggers = (processor.dependencies ?? []).filter(d => d.direction === 'INBOUND' && d.elementType === 'EVENT');
        if (triggers.length > 1) {
            for (const trigger of triggers) {
                const ref = findEvent(this, trigger.id);
                if (!ref) continue;
                this._writeProcessor(slice, {...processor,
                    name: triggerProcessorName(processor, ref),
                    dependencies: processor.dependencies.filter(d => !triggers.includes(d) || d === trigger)});
            }
            return;
        }
        const route = processorRoute(this, processor, triggers[0]);
        if (!route) return;
        const {eventRef, commandRef, targetDeployment} = route;
        const context = contextPackage(slice.context);
        const slicePackage = _sliceTitle(slice.title);
        const packageName = `${this.model.rootPackage}.${context}.${slicePackage}`;
        const processorClass = `${pascal(processor.name)}Processor`;
        const eventClass = _eventTitle(eventRef.event.title);
        const eventImport = `${this.model.rootPackage}.${contextPackage(eventRef.slice.context)}.events.${eventClass}`;

        if (!targetDeployment) {
            this._writeLocalCommandProcessor(packageName, context, slicePackage, processorClass, eventImport, commandRef, eventRef, processor, slice);
        } else {
            const clientClass = this._integrationClientClass(targetDeployment.name);
            this._writeIntegrationClient(targetDeployment);
            this._writeRemoteCommandProcessor(packageName, context, slicePackage, processorClass, eventImport, clientClass, commandRef, eventRef, slice);
        }
    },

    _writeTodoProcessor(slice, processor) {
        const inbound = dependency(processor, 'INBOUND', 'READMODEL');
        const outbound = dependency(processor, 'OUTBOUND', 'COMMAND');
        if (!inbound || !outbound) return;
        const readmodelRef = findReadModel(this, inbound.id);
        const commandRef = findCommand(this, outbound.id);
        if (!readmodelRef || !commandRef) return;

        const localContextNames = new Set((this.model.contexts ?? []).map((context) => context.name));
        if (!localContextNames.has(readmodelRef.slice.context)) return;
        if (!localContextNames.has(commandRef.slice.context)) return;

        const context = contextPackage(slice.context);
        const slicePackage = _sliceTitle(slice.title);
        const packageName = `${this.model.rootPackage}.${context}.${slicePackage}`;
        const processorClass = `${pascal(processor.name)}Processor`;
        const readmodelClass = _readmodelTitle(readmodelRef.readmodel.title);
        const readmodelPackage = `${this.model.rootPackage}.${contextPackage(readmodelRef.slice.context)}.${_sliceTitle(readmodelRef.slice.title)}`;
        const command = commandRef.command;
        const selection = selectionFor(commandRef.slice, this.model);
        const commandClass = _commandTitle(command.title);
        const commandImport = `${this.model.rootPackage}.${contextPackage(commandRef.slice.context)}.${_sliceTitle(commandRef.slice.title)}.${commandClass}`;
        const commandFields = commandFieldsWithSelection(command, selection);
        const fieldImports = kotlinFieldImports(commandFields, this.model.rootPackage);
        const defaults = fileUpload.scheduledArguments(this.model, commandRef.slice, command);
        const requiredPredicates = requiredSourcePredicates({
            ...command, fields: command.fields.filter(field => !Object.hasOwn(defaults, field.name))
        }, readmodelRef.readmodel, 'todo', selection, true);
        const condition = [`(${todoCondition(processor, readmodelRef.readmodel)})`, ...requiredPredicates].join(' && ');
        const criteria = todoCriteria(readmodelRef.readmodel, processor.metadata?.condition, requiredPredicates);
        const ids = readmodelRef.readmodel.fields.filter((field) => field.idAttribute);
        const sortFields = (ids.length > 0 ? ids : readmodelRef.readmodel.fields.slice(0, 1))
            .map((field) => `"${escapeKotlin(field.name)}"`).join(', ');
        const imports = importLines([
            `${readmodelPackage}.${readmodelClass}Repository`,
            criteria.length ? `${readmodelPackage}.${readmodelClass}Criteria` : '',
            criteria.length ? 'tech.jhipster.service.filter.*' : '',
            commandImport,
            fieldImports
        ]).join('\n');
        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${processorClass}.kt`), `package ${packageName}

${imports}
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.springframework.data.domain.PageRequest
import org.springframework.data.domain.Sort
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Component

@Component
class ${processorClass}(
    private val repository: ${readmodelClass}Repository,
    private val commandGateway: CommandGateway${tenantScoped(this.model, readmodelRef.slice.context) ? `,\n    private val tenants: ${this.model.rootPackage}.shared.application.tenancy.TenantBackgroundRunner` : ''}
) {
    @Scheduled(fixedDelayString = "\\${'${'}automation.${kebab(processor.name)}.fixed-delay-ms:5000}")
    fun processTodo() {
${tenantScoped(this.model, readmodelRef.slice.context) ? '        tenants.forEachTenant {\n' : ''}
        val criteria = ${criteria.length ? `${readmodelClass}Criteria().apply {
${criteria.join('\n')}
        }` : 'null'}
        var pageable = PageRequest.of(0, 100${sortFields ? `, Sort.by(${sortFields})` : ''})
        val commands = mutableListOf<${commandClass}>()
        do {
            val page = repository.findAllByCriteria(criteria, pageable)
            page.content.asSequence()
                .filter { todo -> ${condition} }
                .mapTo(commands) { todo -> ${commandExpression(command, readmodelRef.readmodel, 'todo', selection, true, null, defaults)} }
            pageable = pageable.next()
        } while (page.hasNext())
        commands.forEach { commandGateway.send(it) }
${tenantScoped(this.model, readmodelRef.slice.context) ? '        }' : ''}
    }
}
`);
    },

    _writeLocalCommandProcessor(packageName, context, slicePackage, processorClass, eventImport, commandRef, eventRef, processor, slice) {
        const metadataArgument = this.model.tenancy ? ', message.metadata()' : '';
        const command = commandRef.command;
        const selection = selectionFor(commandRef.slice, this.model);
        const commandClass = _commandTitle(command.title);
        const commandImport = `${this.model.rootPackage}.${contextPackage(commandRef.slice.context)}.${_sliceTitle(commandRef.slice.title)}.${commandClass}`;
        const commandFields = commandFieldsWithSelection(command, selection);
        const fieldImports = kotlinFieldImports(commandFields, this.model.rootPackage);
        const condition = conditionExpression(processor, eventRef.event, 'event');
        const fanOutSource = fanOutSourceExpression(processor, eventRef.event, 'event');
        const fanOutAlias = processor.metadata?.fanOutAlias ? safeIdentifier(processor.metadata.fanOutAlias) : null;
        const eventSelection = selectionFor(eventRef.slice, this.model);
        const sourceEvent = {
            ...eventRef.event,
            fields: eventFieldsWithTags(eventRef.event.fields ?? [], eventTagFieldsFor(eventRef.slice, eventRef.event, eventSelection, true))
        };
        const commandSend = fanOutSource && fanOutAlias
            ? `        java.util.concurrent.CompletableFuture.allOf(*${fanOutSource}.map { ${fanOutAlias} ->
            commandGateway.send(${commandExpression(command, sourceEvent, 'event', selection, false, {alias: fanOutAlias, itemParameter: fanOutAlias})}${metadataArgument}).resultMessage
        }.toTypedArray())`
            : `        commandGateway.send(${commandExpression(command, sourceEvent, 'event', selection)}${metadataArgument}).resultMessage`;
        const body = condition === 'true'
            ? commandSend
            : `        if (${condition}) {
${commandSend.replace(/^        /gm, '            ')}
        } else {
            java.util.concurrent.CompletableFuture.completedFuture(null)
        }`;
        const imports = importLines([
            eventImport,
            commandImport,
            fieldImports
        ]).join('\n');
        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${processorClass}.kt`), `package ${packageName}

${imports}
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.core.annotation.Namespace
import org.springframework.stereotype.Component

@Namespace("${automationProcessingGroup(slice)}")
${(require('./model-inference-writer').enabled(this.model, slice) || (slice.context === 'ModelStreamingInference' && require('./model-streaming-inference-writer').enabled(this.model))) ? '@org.axonframework.messaging.eventhandling.replay.annotation.DisallowReplay\n' : ''}@Component
class ${processorClass}(private val commandGateway: CommandGateway) {
    @EventHandler
    fun on(event: ${eventClassName(eventImport)}${this.model.tenancy ? ', message: org.axonframework.messaging.eventhandling.EventMessage' : ''}): java.util.concurrent.CompletableFuture<*> =
${body}
}
`);
    },

    _writeRemoteCommandProcessor(packageName, context, slicePackage, processorClass, eventImport, clientClass, commandRef, eventRef, slice) {
        const scoped = tenantScoped(this.model, commandRef.slice.context);
        const requestClass = commandRequestClass(commandRef.command);
        const selection = selectionFor(commandRef.slice, this.model);
        const eventSelection = selectionFor(eventRef.slice, this.model);
        const sourceEvent = {
            ...eventRef.event,
            fields: eventFieldsWithTags(eventRef.event.fields ?? [], eventTagFieldsFor(eventRef.slice, eventRef.event, eventSelection, true))
        };
        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${processorClass}.kt`), `package ${packageName}

import ${eventImport}
import ${this.model.rootPackage}.integration.${clientClass}
import ${this.model.rootPackage}.integration.${requestClass}
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.core.annotation.Namespace
import org.springframework.stereotype.Component

@Namespace("${integrationProcessingGroup(slice)}")
@Component
class ${processorClass}(private val client: ${clientClass}) {
    @EventHandler
    fun on(event: ${eventClassName(eventImport)}${scoped ? ', message: org.axonframework.messaging.eventhandling.EventMessage' : ''}) {
${scoped ? `        ${this.model.rootPackage}.shared.application.tenancy.TenantScope.withIdentity(
            ${this.model.rootPackage}.shared.application.tenancy.TenantIdentity(requireNotNull(message.metadata()["tenantId"]), requireNotNull(message.metadata()["userId"]))
        ) {\n` : ''}
        client.${lowerCamel(commandRef.command.name)}(${payloadExpression(commandRef.command, sourceEvent)})
${scoped ? '        }' : ''}
    }
}
`);
    },

    _integrationClientClass(deploymentName) {
        return `${pascal(deploymentName)}IntegrationClient`;
    },

    _writeIntegrationClient(deployment) {
        const clientClass = this._integrationClientClass(deployment.name);
        const configKey = kebab(deployment.name);
        const targetContexts = new Set((deployment.contexts ?? []).map((context) => context.name));
        const commandRefs = uniqueBy((this.model.slices ?? [])
            .flatMap((slice) => slice.processors ?? [])
            .map((processor) => dependency(processor, 'OUTBOUND', 'COMMAND'))
            .filter(Boolean)
            .map((outbound) => findCommand(this, outbound.id))
            .filter(Boolean)
            .filter(({slice}) => targetContexts.has(slice.context)), ({command}) => command.id);
        const fields = commandRefs.flatMap(({command}) => commandFieldsWithSelection(command, {fields: []}));
        const fieldImports = kotlinFieldImports(fields, this.model.rootPackage);
        const requestTypes = commandRefs.map(({command}) => {
            const requestClass = commandRequestClass(command);
            const properties = commandFieldsWithSelection(command, {fields: []})
                .map((field) => `    val ${field.name}: ${mappedType(field, field.optional)}`)
                .join(',\n');
            return `data class ${requestClass}(\n${properties}\n)`;
        }).join('\n\n');
        const methods = commandRefs.map(({slice, command}) => {
            const conceptRoute = httpRoute(slice.concepts?.[0] ?? slice.name);
            const commandRoute = httpRoute(command.title);
            const requestClass = commandRequestClass(command);
            return `    @PostMapping("/${conceptRoute}/${commandRoute}")
    fun ${lowerCamel(command.name)}(@RequestBody payload: ${requestClass}): Any?`;
        }).join('\n\n');
        this.fs.write(this._kotlinPath(`integration/${clientClass}.kt`), `package ${this.model.rootPackage}.integration

${fieldImports ? `${fieldImports}\n` : ''}
import org.springframework.cloud.openfeign.FeignClient
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import ${this.model.rootPackage}.shared.security.MedolFeignSecurityConfiguration

${requestTypes}

@FeignClient(
    name = "${configKey}",
    url = "\\${'${'}integration.${configKey}.endpoint:}",
    configuration = [MedolFeignSecurityConfiguration::class]
)
interface ${clientClass} {
${methods}
}
`);
    }
};

function eventClassName(importPath) {
    return importPath.split('.').pop();
}

module.exports = {processorWriterMethods, processorRoute, triggerProcessorName};
