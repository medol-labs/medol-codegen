const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');

function local(model) {
    if (!hasBuiltinCapability(model, 'ModelIntegration') || !model.slices?.some(s => s.context === 'ModelIntegration')) return;
    const name = model.deployment ?? model.deployments?.[0]?.name;
    return model.modelIntegration?.deployments.find(d => d.name === name);
}

function supportsStreaming(model) {
    return !!local(model) && model.slices.some(s => s.context === 'ModelIntegration' &&
        s.events?.some(e => e.name === 'ModelServiceRevisionDefined' && e.fields?.some(f => f.name === 'streamingTransport')));
}

function writeRuntime(g) {
    const contract = local(g.model);
    const streamTypes = supportsStreaming(g.model);
    const streaming = contract?.streaming;
    if (streaming && (!streamTypes || !hasBuiltinCapability(g.model, 'ModelStreamingInference') ||
        !g.model.slices.some(s => s.context === 'ModelStreamingInference' && s.commands?.some(c => c.name === streaming.command)))) {
        throw new Error('ModelIntegration: streaming requires a local streaming binding and transport contract.');
    }
    const options = {rootPackage:g.model.rootPackage, ai:contract?.ai, inference:contract?.inference, streamTypes, streaming, managed:require('./model-streaming-inference-writer').managed(g.model), supervised:require('./model-streaming-inference-writer').supervised(g.model), streamingCatalog:require('./model-streaming-inference-writer').enabled(g.model)};
    for (const [file, enabled] of Object.entries({
        ModelDirectory:contract, ModelTransport:contract, IntegratedAiExecutor:options.ai,
        IntegratedInferenceProvider:options.inference, ModelDirectoryTest:contract,
        ModelStreamingRoutes:streamTypes, ModelStreamingRoutesTest:streamTypes,
        IntegratedStreamingProvider:streaming, IntegratedStreamFrames:streaming && options.managed
    })) {
        const path = 'modelintegration/runtime/' + file + '.kt';
        const dest = file.endsWith('Test') ? g._testKotlinPath(path) : g._kotlinPath(path);
        if (enabled) g.fs.copyTpl(g.templatePath('model-integration/' + file + '.kt.tpl'),dest,options);
        else if (g.fs.exists?.(dest)) g.fs.delete(dest);
    }
}

function aiPort(model, slice, command) {
    return slice.aiPort && local(model)?.ai?.ports.some(p =>
        p.context === slice.context && p.command === command.name && p.operation === slice.aiPort.operation);
}

function needsDirectory(model, slice, command) {
    const contract = local(model);
    return contract && ((contract.streaming && slice.context === 'ModelStreamingInference' && ['ActivateStreamingBinding','SwitchStreamingBinding','CreateStreamingInferenceSession'].includes(command.name)) ||
        slice.context === 'ModelIntegration' || aiPort(model,slice,command) ||
        (contract.inference && slice.context === 'ModelInference' && ['ActivateBinding','CreateInferenceTask'].includes(command.name)));
}

function commandProperty(model,slice,command) {
    return needsDirectory(model,slice,command)
        ? '    @get:com.fasterxml.jackson.annotation.JsonIgnore\n    val modelDirectoryKey: String get() = "directory"\n' : '';
}

function snapshot(model,slice,event) {
    const contract = local(model);
    if (slice.context === 'ModelStreamingInference' && contract?.streaming?.snapshotEvents.includes(event.name)) {
        return contract.streaming.snapshotType;
    }
    if (slice.context === 'ModelInference' && contract?.inference?.snapshotEvents.includes(event.name)) return 'ModelRouteSnapshot';
}

function eventProperty(model,slice,event) {
    const type = snapshot(model,slice,event);
    if (type) return ',\n    val modelRoute: ' + model.rootPackage + '.modelintegration.domain.types.' + type + '? = null';
    return slice.context === 'ModelIntegration' && local(model) && /Revision(Defined|Published|Retired)$/.test(event.name)
        ? ',\n    @EventTag(key = "modelDirectory")\n    val modelDirectory: String = "directory"' : '';
}

const routeSources = {
    ActivateBinding:['BindingActivated','state.modelRoute'],
    DisableBinding:['BindingDisabled','state.modelRoute'],
    CompleteInference:['InferenceCompleted','state.modelRoute'],
    CreateInferenceTask:['InferenceTaskCreated','selectedRoute']
};

function decorate(model,slice,command,base) {
    const name = command.name;
    if (slice.context === 'ModelInference' && local(model)?.inference && routeSources[name]) {
        const [event,route] = routeSources[name];
        base.mapEvents = `.map { if (it is ${model.rootPackage}.modelinference.events.${event}Event) it.copy(modelRoute = ${route}) else it }`;
    }
    if (slice.context === 'ModelStreamingInference' && local(model)?.streaming?.command === name) {
        base.properties = ',\n    val modelRoute: ' + model.rootPackage + '.modelintegration.domain.types.ModelStreamingRouteSnapshot? = null';
        base.guards = (base.guards ?? '') + '        require(!command.providerKey.startsWith("mi_stream_")) { "Use the directory binding entry" }\n';
    }
    if (slice.context === 'ModelStreamingInference' && local(model)?.streaming &&
        ['ActivateStreamingBinding','DisableStreamingBinding','SwitchStreamingBinding','RetireStreamingBinding','RevokeStreamingBinding'].includes(name)) {
        const event = {ActivateStreamingBinding:'StreamingBindingActivated', DisableStreamingBinding:'StreamingBindingDisabled',
            SwitchStreamingBinding:'StreamingBindingSwitched', RetireStreamingBinding:'StreamingBindingRetired',
            RevokeStreamingBinding:'StreamingBindingRevoked'}[name];
        base.mapEvents = `.map { if (it is ${model.rootPackage}.modelstreaminginference.events.${event}Event) it.copy(modelRoute = state.modelRoute) else it }` + (base.mapEvents ?? '');
    }
    if (slice.context === 'ModelStreamingInference' && local(model)?.streaming && name === 'CreateStreamingInferenceSession') {
        base.mapEvents = `.map { if (it is ${model.rootPackage}.modelstreaminginference.events.StreamingInferenceSessionCreatedEvent) it.copy(modelRoute = selectedBinding.modelRoute) else it }`;
    }
    if (!needsDirectory(model,slice,command)) return base;
    const runtime = model.rootPackage + '.modelintegration.runtime';
    const type = runtime + '.ModelDirectory';
    base.params = [...(base.params ?? []), '@org.axonframework.modelling.annotation.InjectEntity(idProperty = "modelDirectoryKey") directory: ' + type];
    if (slice.context === 'ModelIntegration' || aiPort(model,slice,command)) {
        base.properties = ',\n    val directory: ' + type;
        base.args = ', directory = directory';
    }
    const guard = slice.context === 'ModelIntegration' ? {
        DefineModelServiceRevision:'directory.newService(command.serviceRevisionId)',
        DefineRemoteModelRevision:'directory.newModel(command.modelRevisionId)',
        PublishModelServiceRevision:'routes.validate(directory.service(command.serviceRevisionId, false))',
        PublishRemoteModelRevision:'routes.resolve(directory, command.modelRevisionId, publishing = true)'
    }[name] : slice.context === 'ModelInference' ? {
        ActivateBinding:'state.modelRoute?.let { routes.active(directory, it) }',
        CreateInferenceTask:'val selectedRoute = catalog.route(command.operation)?.also { routes.active(directory, it) }'
    }[name] : slice.context === 'ModelStreamingInference' ? {
        SwitchStreamingBinding:'replacement.modelRoute?.let { routes.active(directory, it) }',
        ActivateStreamingBinding:'state.modelRoute?.let { routes.active(directory, it) }',
        CreateStreamingInferenceSession:'selectedBinding.modelRoute?.let { routes.active(directory, it) }'
    }[name] : null;
    if (guard) {
        if (guard.includes('routes.')) base.constructorParam = (base.constructorParam ?? '') + ',\n    private val routes: ' + runtime + '.ModelRouteResolver';
        base.guards = (base.guards ?? '') + '        ' + guard + '\n';
    }
    return base;
}
module.exports = {local,supportsStreaming,writeRuntime,aiPort,commandProperty,eventProperty,snapshot,decorate};
