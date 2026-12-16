const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const context = 'ModelStreamingInference';

function enabled(model) {
    return hasBuiltinCapability(model, context) && model.slices.some(s => s.context === context &&
        s.commands?.some(c => c.name === 'DefineStreamingCapability'));
}

function writeRuntime(g) {
    const catalog = enabled(g.model);
    const sessions = catalog && g.model.slices.some(s => s.context === context && s.name === 'CreateStreamingInferenceSession');
    const options = {sessions, rootPackage:g.model.rootPackage, integrated:!!require('./model-integration-writer').local(g.model)?.streaming};
    const flow = options.integrated && g.model.slices.every(s => [context,'ModelIntegration'].includes(s.context));
    for (const [name, emit] of Object.entries({
        StreamingCatalog:catalog, StreamingCatalogTest:catalog, StreamingBindingFlowTest:catalog && flow,
        StreamingSessions:sessions
    })) {
        const path = 'modelstreaminginference/runtime/' + name + '.kt';
        const dest = name.endsWith('Test') ? g._testKotlinPath(path) : g._kotlinPath(path);
        if (emit) g.fs.copyTpl(g.templatePath('model-streaming-inference/' + name + '.kt.tpl'), dest, options);
        else if (g.fs.exists?.(dest)) g.fs.delete(dest);
    }
}

function commandProperty(model, slice) {
    return slice.context === context && enabled(model)
        ? '    @get:com.fasterxml.jackson.annotation.JsonIgnore\n    val streamingCatalogKey: String get() = "catalog"\n' : '';
}

function eventProperty(model, slice, event) {
    if (slice.context === context && enabled(model) && event.name === 'StreamingInferenceSessionCreated') {
        return ',\n    @EventTag(key = "streamingRequest")\n    val streamingRequest: UUID = requestId';
    }
    return slice.context === context && enabled(model) && /^Streaming(Capability|Binding)(Defined|Enabled|Activated|Disabled)$/.test(event.name)
        ? ',\n    @EventTag(key = "streamingCatalog")\n    val streamingCatalog: String = "catalog"' : '';
}

function hooks(model, slice, command) {
    if (slice.context !== context || !enabled(model)) return {};
    const runtime = model.rootPackage + '.modelstreaminginference.runtime';
    const create = command.name === 'CreateStreamingInferenceSession';
    if (create || ['StartStreamingSession','PauseStreamingSession','ResumeStreamingSession','StopStreamingSession'].includes(command.name)) {
        const params = ['message: org.axonframework.messaging.commandhandling.CommandMessage'];
        let guards = '        val caller = java.util.UUID.fromString(requireNotNull(message.metadata()["userId"]))\n';
        if (!create) return {params, guards:guards + '        require(state.callerScope == caller) { "Streaming session owner mismatch" }\n'};
        const entity = (key, param, type) => params.push(`@org.axonframework.modelling.annotation.InjectEntity(idProperty = "${key}") ${param}: ${type}`);
        entity('requestId', 'requests', runtime + '.StreamingRequests');
        entity('sessionId', 'existing', model.rootPackage + '.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState');
        entity('streamingCatalogKey', 'catalog', runtime + '.StreamingCatalog');
        guards += '        requests.previous(caller, command)?.let { return it }\n' +
            '        require(existing.sessionId == null) { "Session ID already used" }\n' +
            '        val selectedBinding = catalog.resolve(command.capabilityId)\n';
        return {params, guards, echo:true,
            properties:',\n    val caller: java.util.UUID,\n    val selectedBinding: ' + model.rootPackage +
                '.modelstreaminginference.events.StreamingBindingActivatedEvent,\n    val contract: ' + model.rootPackage +
                '.modelstreaminginference.events.StreamingCapabilityDefinedEvent',
            args:', caller = caller, selectedBinding = selectedBinding, contract = catalog.capability(command.capabilityId)'};
    }
    if (command.name === 'RequestSessionAllocation') {
        return {guards:'        if (state.currentState?.name != "Created") return\n'};
    }
    const guard = {
        DefineStreamingCapability: 'catalog.newCapability(command.capabilityId)',
        DefineStreamingBinding: 'catalog.checkDefinition(command)',
        ActivateStreamingBinding: 'catalog.checkActivation(state)',
        DisableStreamingBinding: 'catalog.checkDeactivation(state)'
    }[command.name];
    if (!guard) return {};
    const result = {
        params:['@org.axonframework.modelling.annotation.InjectEntity(idProperty = "streamingCatalogKey") catalog: ' + runtime + '.StreamingCatalog'],
        guards:'        ' + guard + '\n'
    };
    if (command.name === 'DefineStreamingBinding') {
        result.mapEvents = '.onEach { if (it is ' + model.rootPackage + '.modelstreaminginference.events.StreamingBindingDefinedEvent) catalog.checkManual(it) }';
    }
    return result;
}

module.exports = {enabled,writeRuntime,commandProperty,eventProperty,hooks};
