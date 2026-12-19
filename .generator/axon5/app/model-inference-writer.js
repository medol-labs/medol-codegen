const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const {tenantScoped} = require('./tenant-support');

const context = 'ModelInference';
const {inferenceSlice: enabled, internalInferenceCommand} = require('../../common/core/model-inference');
const localInference = g => hasBuiltinCapability(g.model, context) && g.model.slices.some(s => s.context === context);
const catalogCommands = new Set(['DefineCapability','EnableCapability','DisableCapability','DefineBinding','ActivateBinding','DisableBinding']);
const ownerCommands = new Set(['RetryInference','CancelInference','CancelCreatedInference']);
const needsCatalog = name => ['CreateInferenceTask','ActivateBinding','DefineBinding','CompleteInference'].includes(name);
const internal = (model, slice) => slice.commands.length > 0 && slice.commands.every(c => internalInferenceCommand(model, slice, c));

function writeRuntime(g) {
    const files = ['InferenceCatalog', 'InferencePorts', 'InferenceProvider', 'InferenceQueue', 'InferenceWorker'];
    const path = file => g._kotlinPath(`modelinference/runtime/${file}.kt`);
    // Both capability catalogs validate the same self-contained schema dialect.
    const json = path('InferenceJson');
    if (localInference(g) || require('./model-streaming-inference-writer').enabled(g.model)) {
        g.fs.copyTpl(g.templatePath('model-inference/InferenceJson.kt.tpl'), json, {rootPackage:g.model.rootPackage, inferenceRuntime:localInference(g)});
    } else if (g.fs.exists?.(json)) g.fs.delete(json);
    if (!localInference(g)) {
        if (g.fs.exists?.(path(files[0]))) {
            for (const file of files) g.fs.delete(path(file));
            for (const test of ['InferenceFlowTest', 'InferenceRuntimeTest']) {
                g.fs.delete(g._testKotlinPath(`modelinference/runtime/${test}.kt`));
            }
        }
        return;
    }
    if (tenantScoped(g.model, context)) throw new Error('ModelInference currently requires a shared deployment with user UUID scope.');
    const serviceClasses = g.model.slices.some(s => enabled(g.model, s) &&
        s.events?.some(e => e.name === 'InferenceTaskCreated' && e.fields?.some(f => f.name === 'serviceClass' && f.type === 'InferenceServiceClass')));
    const options = {rootPackage: g.model.rootPackage, serviceClasses, streamTypes: require('./model-integration-writer').supportsStreaming(g.model), integrated: !!require('./model-integration-writer').local(g.model)?.inference};
    for (const file of files) {
        g.fs.copyTpl(g.templatePath(`model-inference/${file}.kt.tpl`), path(file), options);
    }
    if (g.model.slices.every(slice => slice.context === context || (options.integrated && slice.context === 'ModelIntegration'))) {
        g.fs.copyTpl(g.templatePath('model-inference/InferenceFlowTest.kt.tpl'),
            g._testKotlinPath('modelinference/runtime/InferenceFlowTest.kt'), options);
    } else g.fs.delete(g._testKotlinPath('modelinference/runtime/InferenceFlowTest.kt'));
    if (serviceClasses) {
        for (const migration of ['V2026121601__inference_service_class.sql', 'V2026121602__inference_admission.sql', 'V2026121603__inference_observation.sql']) {
            g.fs.copy(g.templatePath('model-inference/' + migration), g._destPath('src/main/resources/db/migration/' + migration));
        }
    }
    const migration = 'V2026121501__inference_queue.sql';
    g.fs.copy(g.templatePath('model-inference/' + migration), g._destPath('src/main/resources/db/migration/' + migration));
    g.fs.copyTpl(g.templatePath('model-inference/InferenceRuntimeTest.kt.tpl'),
        g._testKotlinPath('modelinference/runtime/InferenceRuntimeTest.kt'), options);
}

function commandProperty(model, slice, command) {
    return enabled(model, slice) && needsCatalog(command.name)
        ? '    @get:com.fasterxml.jackson.annotation.JsonIgnore\n    val inferenceCatalogKey: String get() = "catalog"\n' : '';
}

function eventProperty(model, slice, event) {
    if (!enabled(model, slice)) return '';
    if (event.name === 'InferenceTaskCreated') return ',\n    @EventTag(key = "inferenceRequest")\n    val inferenceRequest: UUID = requestId';
    return catalogCommands.has(slice.commands?.[0]?.name)
        ? ',\n    @EventTag(key = "inferenceCatalog")\n    val inferenceCatalog: String = "catalog"' : '';
}

// Supply trusted Axon state to ports without exposing it on HTTP commands.
function hooks(model, slice, command) {
    return require('./model-integration-writer').decorate(model,slice,command,inferenceHooks(model,slice,command));
}

function inferenceHooks(model, slice, command) {
    if (!enabled(model, slice)) return require('./model-streaming-inference-writer').hooks(model, slice, command);
    const name = command.name;
    const runtime = model.rootPackage + '.modelinference.runtime';
    const params = [];
    const guards = [];
    const inputs = [];
    const entity = (key, param, type) => params.push(`@org.axonframework.modelling.annotation.InjectEntity(idProperty = "${key}") ${param}: ${type}`);
    if (needsCatalog(name)) entity('inferenceCatalogKey', 'catalog', runtime + '.InferenceCatalog');
    if (ownerCommands.has(name) || name === 'CreateInferenceTask') {
        params.push('message: org.axonframework.messaging.commandhandling.CommandMessage');
        guards.push('val caller = java.util.UUID.fromString(requireNotNull(message.metadata()["userId"]))');
        if (ownerCommands.has(name)) guards.push('require(state.callerScope == caller) { "Inference owner mismatch" }');
    }
    if (name === 'CreateInferenceTask') {
        entity('requestId', 'requests', runtime + '.InferenceRequests');
        entity('taskId', 'existing', model.rootPackage + '.modelinference.inferencetask.InferenceTaskState');
        guards.push('requests.previous(caller, command)?.let { return it }', 'require(existing.taskId == null) { "Task ID already used" }');
        inputs.push(['caller', 'java.util.UUID', 'caller'], ['catalog', runtime + '.InferenceCatalog', 'catalog']);
    }
    if (name === 'DefineCapability' || name === 'DefineBinding') {
        const concept = name === 'DefineCapability' ? 'InferenceCapability' : 'InferenceBinding';
        const id = name === 'DefineCapability' ? 'capabilityId' : 'bindingId';
        entity(id, 'existing', model.rootPackage + '.modelinference.' + concept.toLowerCase() + '.' + concept + 'State');
        guards.push('require(existing.currentState == null) { "ID already used" }');
    }
    if (name === 'DefineBinding') guards.push('catalog.checkBinding(command)');
    if (name === 'ActivateBinding') guards.push('catalog.checkActivation(state)');
    if (name === 'CompleteInference') guards.push('catalog.checkOutput(state, command)');
    if (name === 'StartInferenceAttempt' || name === 'RetryInference') inputs.push(['timeoutSeconds', 'Long', 'requireNotNull(state.timeoutSeconds)']);
    if (name === 'ObserveDueInferences') guards.push('if (state.occurrenceId != null) return');
    if (name === 'StartInferenceAttempt') guards.push('if (state.currentState?.name != "Created") return');
    if (name === 'DispatchInference' || name === 'DispatchCancellation') {
        guards.push(`if (state.attemptId != command.attemptId || state.currentState?.name != "${name === 'DispatchInference' ? 'Submitting' : 'Cancelling'}") return`);
    }
    return {
        params, guards: guards.map(line => '        ' + line + '\n').join(''),
        properties: inputs.map(([field,type]) => ',\n    val ' + field + ': ' + type).join(''),
        args: inputs.map(([field,,value]) => ', ' + field + ' = ' + value).join(''),
        echo: name === 'CreateInferenceTask'
    };
}
module.exports = {localInference, writeRuntime, enabled, internal, hooks, commandProperty, eventProperty};
