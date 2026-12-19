/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const {
    outboundEvents,
    commandStartsLifecycle,
    kotlinFieldImports,
    mappedType,
    pascal,
    primaryConcept,
    relatedEventsForSlice,
    safeIdentifier,
    uniqueBy,
    uniqueFields
} = require('./model-helpers');
const {contextPackage} = require('../../common/util/value-types');
const {_sliceTitle} = require('../../common/util/naming');
const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');

function writeAiIntegrationAdapter(writer) {
    writer.fs.copyTpl(writer.templatePath('AiIntegrationAdapter.kt.tpl'),
        writer._sharedKernelKotlinPath('shared/infrastructure/ai/AiIntegrationAdapter.kt'),
        {rootPackage: writer.model.rootPackage});
    const migration = 'V20261130_01__ai_invocations.sql';
    writer.fs.copy(writer.templatePath(migration), writer._destPath(`src/main/resources/db/migration/${migration}`));
}

function aiInvocationKey(slice, command, expression) {
    return `"${slice.context}.${command.name}:" + ${expression}.${slice.aiPort.invocationId}.toString()`;
}

function lowerCamel(value) {
    const name = pascal(value);
    return safeIdentifier(name.charAt(0).toLowerCase() + name.slice(1));
}

function importLines(values) {
    return uniqueBy(values.flatMap((value) => String(value ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.startsWith('import ') ? line : `import ${line}`)), (value) => value);
}

function commandOutputEvents(command, events) {
    return outboundEvents(command, events);
}

function isFailureOutcome(event) {
    const name = `${event.name ?? ''} ${event.title ?? ''}`.toLowerCase();
    return name.includes('fail') || name.includes('failure') || name.includes('reject') || name.includes('block');
}

function portCapability(slice, command) {
    const name = pascal(command.name ?? command.title ?? '');
    const sliceName = pascal(slice.name ?? slice.title ?? name);
    const patterns = [
        {prefix: 'Verify', nounSuffix: 'Verification', method: 'verify'},
        {prefix: 'Authorize', nounSuffix: 'Authorization', method: 'authorize'},
        {prefix: 'Inspect', nounSuffix: 'Inspection', method: 'inspect'},
        {prefix: 'Evaluate', nounSuffix: 'Evaluation', method: 'evaluate'}
    ];
    const pattern = patterns.find((candidate) => name.startsWith(candidate.prefix));
    if (!pattern) {
        return {
            portName: `${sliceName}Service`,
            inputName: `${name}Input`,
            resultName: `${name}Result`,
            methodName: 'execute'
        };
    }
    const subject = name.slice(pattern.prefix.length);
    return {
        portName: `${sliceName}Service`,
        inputName: `${subject}${pattern.nounSuffix}Input`,
        resultName: `${subject}${pattern.nounSuffix}`,
        methodName: pattern.method
    };
}

function isInfrastructurePortCommand(command, events) {
    if (!command?.port) return false;
    const outputs = commandOutputEvents(command, events);
    return outputs.length > 0;
}

function isPortOutputField(field) {
    if (field.portOutput) return true;
    if ([
        'verificationPassed',
        'authorizationPassed',
        'inspectionPassed',
        'evaluationPassed',
        'verifiedAt',
        'authorizedAt',
        'inspectedAt',
        'evaluatedAt',
        'failedAt',
        'verificationSummary',
        'authorizationSummary',
        'inspectionSummary',
        'evaluationSummary',
        'failureReason',
        'remediationHint'
    ].includes(field.name)) return true;
    return Boolean(field.name?.match(/^(can|is).*(Allowed|Passed|Valid|Ready)$/));
}

function portInputFields(command) {
    return (command.fields ?? []).filter((field) => !isPortOutputField(field));
}

function stateEventsForSlice(model, slice, events) {
    const concept = primaryConcept(slice);
    if (!concept) return events;
    return uniqueBy((model.slices ?? [])
        .filter((candidate) => candidate.context === slice.context && primaryConcept(candidate) === concept)
        .flatMap((candidate) => relatedEventsForSlice(model, candidate)), (event) => event.id ?? event.name);
}

function stateFieldsBeforeCommand(command, events, slice, model) {
    const outputIds = new Set(commandOutputEvents(command, events).map((event) => event.id));
    return uniqueFields(stateEventsForSlice(model, slice, events)
        .filter((event) => !outputIds.has(event.id))
        .flatMap((event) => event.fields ?? []));
}

function stateFieldForEventField(field, stateFields) {
    if ((stateFields ?? []).some((candidate) => candidate.name === field.name)) return true;
    return Boolean(field.source?.from?.some((name) => {
        const sourceName = String(name).split('.').pop();
        return (stateFields ?? []).some((candidate) => candidate.name === sourceName);
    }));
}

function isStateResolvableResultField(field, stateFields) {
    return Boolean((field.idAttribute || field.source?.from?.length || field.source?.rule)
        && stateFieldForEventField(field, stateFields));
}

function resultFieldsForEvent(event, command = null, stateFields = []) {
    if (!event) return [];
    const commandFieldNames = new Set((command?.fields ?? []).map((field) => field.name));
    return (event.fields ?? []).filter((field) =>
        (!commandFieldNames.has(field.name) || isPortOutputField(field))
        && !field.source?.calculation
        && !isStateResolvableResultField(field, stateFields)
        && !(field.idAttribute && field.generated)
    );
}

function commandResultFields(command) {
    return command?.resultFields ?? [];
}

function constructorArgsFromCommand(fields) {
    return fields.map((field) => `${field.name} = command.${field.name}`).join(', ');
}

function resultVariant(name, properties, resultName) {
    if (!String(properties ?? '').trim()) {
        return `    class ${name} : ${resultName}`;
    }
    return `    data class ${name}(
${properties}
    ) : ${resultName}`;
}

function infrastructureConceptPackage(slice) {
    return _sliceTitle(slice.concepts?.[0] ?? slice.name);
}

function slicePortPackage(rootPackage, slice) {
    return `${rootPackage}.${contextPackage(slice.context)}.${_sliceTitle(slice.title)}`;
}

function slicePortPath(slice) {
    return `${contextPackage(slice.context)}/${_sliceTitle(slice.title)}`;
}

function secondaryPortPackage(rootPackage, slice) {
    return `${rootPackage}.${contextPackage(slice.context)}.infrastructure.secondary.${infrastructureConceptPackage(slice)}.routing`;
}

function secondaryPortPath(slice) {
    return `${contextPackage(slice.context)}/infrastructure/secondary/${infrastructureConceptPackage(slice)}/routing`;
}

function manualInfrastructurePortPath(slice, port) {
    return `secondary/${contextPackage(slice.context)}/${infrastructureConceptPackage(slice)}/${manualInfrastructurePortDirectory(port.capability.portName)}`;
}

function manualInfrastructurePortPathForCommand(slice, command) {
    if (!command?.port || slice.aiPort) return null;
    return `secondary/${contextPackage(slice.context)}/${infrastructureConceptPackage(slice)}/${manualInfrastructurePortDirectory(portCapability(slice, command).portName)}`;
}

function manualInfrastructurePortDirectory(portName) {
    return _sliceTitle(String(portName ?? '').replace(/Service$/, ''));
}

function infrastructurePortForCommand(command, events, slice, model) {
    if (!isInfrastructurePortCommand(command, events)) return null;
    const outputs = commandOutputEvents(command, events);
    const successEvent = slice.aiPort
        ? outputs.find(event => event.name === slice.aiPort.completionEvent)
        : outputs.find((event) => !isFailureOutcome(event)) ?? outputs[0];
    if (!successEvent || (slice.aiPort && outputs.some(event => event.id !== successEvent.id))) {
        throw new Error(`AI port ${slice.name} requires one explicitly modeled command completion event.`);
    }
    const failureEvent = slice.aiPort ? undefined : outputs.find((event) => event.id !== successEvent.id && isFailureOutcome(event));
    return {
        capability: portCapability(slice, command),
        inputFields: portInputFields(command),
        successEvent,
        ...(failureEvent ? {failureEvent} : {}),
        packageName: slicePortPackage(model.rootPackage, slice),
        pathPrefix: slicePortPath(slice),
        secondaryPackageName: secondaryPortPackage(model.rootPackage, slice),
        secondaryPathPrefix: secondaryPortPath(slice)
    };
}

const infrastructurePortWriterMethods = {
    _writeInfrastructurePortArtifacts(slice, command, events) {
        const port = infrastructurePortForCommand(command, events, slice, this.model);
        if (slice.aiPort && !port) throw new Error(`AI port ${slice.name} has no executable port outcome.`);
        if (!port) return;

        const capability = port.capability;
        const stateFields = commandStartsLifecycle(command) ? [] : stateFieldsBeforeCommand(command, events, slice, this.model);
        const inputImports = kotlinFieldImports(port.inputFields, this.model.rootPackage);
        const successResultFields = uniqueFields([
            ...resultFieldsForEvent(port.successEvent, command, stateFields),
            ...commandResultFields(command)
        ]);
        const failureResultFields = resultFieldsForEvent(port.failureEvent, command, stateFields);
        const ai = slice.aiPort;
        if (ai) {
            if (!hasBuiltinCapability(this.model, 'AiIntegration')) {
                throw new Error('AI port bindings require the ai-integration import.');
            }
            if (this.model.tenancy?.enabled) {
                throw new Error('AI port bindings do not yet support tenant-scoped execution.');
            }
            const input = port.inputFields.find(field => field.name === ai.input);
            const invocation = port.inputFields.find(field => field.name === ai.invocationId);
            if (!input || input.optional || input.cardinality === 'Multiple' || !invocation || invocation.optional
                || invocation.cardinality === 'Multiple' || !['UUID', 'String'].includes(invocation.type)
                || !invocation.idAttribute || !/^[A-Za-z][A-Za-z0-9_.-]*@v[1-9][0-9]*$/.test(ai.operation ?? '')
                || !successResultFields.length || slice.commands.length !== 1) {
                throw new Error(`Invalid AI port binding for ${slice.context}.${slice.name}: typed input, command ID and success output required.`);
            }
            writeAiIntegrationAdapter(this);
            this.fs.copyTpl(this.templatePath('AiInvocationApplied.kt.tpl'), this._kotlinPath('ai/AiInvocationApplied.kt'),
                {rootPackage: this.model.rootPackage});
        }
        const resultImports = kotlinFieldImports(uniqueFields([
            ...successResultFields,
            ...failureResultFields
        ]), this.model.rootPackage);
        const inputProperties = port.inputFields.map((field) =>
            `    val ${field.name}: ${mappedType(field, field.optional)}`
        ).join(',\n');
        const successProperties = successResultFields.map((field) =>
            `        val ${field.name}: ${mappedType(field, field.optional)}`
        ).join(',\n');
        const failureProperties = failureResultFields.map((field) =>
            `        val ${field.name}: ${mappedType(field, field.optional)}`
        ).join(',\n');
        const unavailableProperties = [
            '        val failureReason: String',
            failureResultFields.some((field) => field.name === 'remediationHint') ? '        val remediationHint: String? = null' : undefined
        ].filter(Boolean).join(',\n');
        const successVariant = resultVariant('Succeeded', successProperties, capability.resultName);
        const rejectedVariant = port.failureEvent ? resultVariant('Rejected', failureProperties, capability.resultName) : undefined;
        const unavailableVariant = port.failureEvent ? resultVariant('Unavailable', unavailableProperties, capability.resultName) : undefined;
        const imports = importLines([
            inputImports,
            resultImports
        ]).join('\n');

        this.fs.write(this._kotlinPath(`${port.pathPrefix}/${capability.portName}.kt`), `package ${port.packageName}

${imports}

interface ${capability.portName} {
    fun supports(input: ${capability.inputName}): Boolean = true
    fun ${capability.methodName}(input: ${capability.inputName}): ${capability.resultName}
}

data class ${capability.inputName}(
${inputProperties}${require('./model-inference-writer').hooks(this.model, slice, command).properties ?? ''}
)

sealed interface ${capability.resultName} {
${successVariant}
${ai ? `    data class Deferred(val status: String) : ${capability.resultName}
    data class Failed(val status: String = "failed") : ${capability.resultName}
    data class AlreadyApplied(val status: String = "alreadyApplied") : ${capability.resultName}` : ''}
${rejectedVariant ? `\n${rejectedVariant}` : ''}
${unavailableVariant ? `\n${unavailableVariant}` : ''}
}
`);

        const routerClass = `${capability.portName}Router`;
        const integrated = require('./model-integration-writer').aiPort(this.model,slice,command);
        const aiCall = ai && `ai.execute(
                "${ai.operation}",
                ${aiInvocationKey(slice, command, 'input')},
                input.${ai.input},
                ${capability.resultName}.Succeeded::class.java,${integrated ? "\n                executor.bind(input.directory)," : ""}
            )`;
        this.fs.write(this._kotlinPath(`${port.secondaryPathPrefix}/${routerClass}.kt`), `package ${port.secondaryPackageName}

import ${port.packageName}.${capability.inputName}
import ${port.packageName}.${capability.portName}
import ${port.packageName}.${capability.resultName}
${ai ? `import ${this.model.rootPackage}.shared.infrastructure.ai.AiExecutionUnresolved
import ${this.model.rootPackage}.shared.infrastructure.ai.AiExecutionFailed
import ${this.model.rootPackage}.shared.infrastructure.ai.AiIntegrationAdapter` : 'import org.springframework.beans.factory.ObjectProvider'}
import org.springframework.context.annotation.Primary
import org.springframework.stereotype.Component

@Primary
@Component
class ${routerClass}(${ai ? 'private val ai: AiIntegrationAdapter' + (integrated ? ', private val executor: ' + this.model.rootPackage + '.modelintegration.runtime.IntegratedAiExecutor' : '') : `private val adapters: ObjectProvider<${capability.portName}>`}) : ${capability.portName} {
${ai ? `    init { ai.validateOperation("${ai.operation}", ${!!integrated}) }\n` : ''}    override fun supports(input: ${capability.inputName}): Boolean = true

    override fun ${capability.methodName}(input: ${capability.inputName}): ${capability.resultName} {
        ${ai ? `return try {
            ${aiCall}
        } catch (ex: AiExecutionUnresolved) {
            ${capability.resultName}.Deferred(ex.status)
        } catch (ex: AiExecutionFailed) {
            ${capability.resultName}.Failed(ex.status)
        }` : `val candidates = adapters.stream()
            .filter { it !== this }
            .filter { it.supports(input) }
            .toList()
        return when (candidates.size) {
            1 -> try {
                candidates.first().${capability.methodName}(input)
            } catch (ex: Exception) {
                ${port.failureEvent ? `${capability.resultName}.Unavailable(
                    failureReason = ex.message ?: "${capability.portName} is unavailable."
                )` : `throw ex`}
            }
            0 -> ${port.failureEvent ? `${capability.resultName}.Unavailable(
                failureReason = "No ${capability.portName} adapter supports the requested input."
            )` : `error("No ${capability.portName} adapter supports the requested input.")`}
            else -> ${port.failureEvent ? `${capability.resultName}.Unavailable(
                failureReason = "Multiple ${capability.portName} adapters support the requested input."
            )` : `error("Multiple ${capability.portName} adapters support the requested input.")`}
        }`}
    }
}
`);
    }
};

module.exports = {
    aiInvocationKey,
    writeAiIntegrationAdapter,
    constructorArgsFromCommand,
    commandResultFields,
    infrastructurePortForCommand,
    manualInfrastructurePortPath,
    manualInfrastructurePortPathForCommand,
    slicePortPath,
    resultFieldsForEvent,
    infrastructurePortWriterMethods
};
