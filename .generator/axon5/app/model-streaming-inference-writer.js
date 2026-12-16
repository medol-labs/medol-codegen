const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const context = 'ModelStreamingInference';

function enabled(model) {
    return hasBuiltinCapability(model, context) && model.slices.some(s => s.context === context &&
        s.commands?.some(c => c.name === 'DefineStreamingCapability'));
}

function allocations(model) {
    return enabled(model) && model.slices.some(s => s.context === context && s.name === 'RequestStreamAllocation');
}

function writeRuntime(g) {
    const catalog = enabled(g.model);
    const sessions = catalog && g.model.slices.some(s => s.context === context && s.name === 'CreateStreamingInferenceSession');
    const options = {sessions, allocations:allocations(g.model), rootPackage:g.model.rootPackage, integrated:!!require('./model-integration-writer').local(g.model)?.streaming};
    const flow = options.integrated && g.model.slices.every(s => [context,'ModelIntegration'].includes(s.context));
    for (const [name, emit] of Object.entries({
        StreamingCatalog:catalog, StreamingCatalogTest:catalog, StreamingBindingFlowTest:catalog && flow,
        StreamingSessions:sessions, StreamLeases:options.allocations, StreamLeasesTest:options.allocations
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
    if (slice.context === context && allocations(model) && slice.concepts?.includes('StreamAllocation')) {
        return ',\n    @EventTag(key = "leaseSession")\n    val leaseSession: UUID = sessionId';
    }
    if (slice.context === context && enabled(model) && event.name === 'StreamingInferenceSessionCreated') {
        return ',\n    @EventTag(key = "streamingRequest")\n    val streamingRequest: UUID = requestId';
    }
    return slice.context === context && enabled(model) && /^Streaming(Capability|Binding)(Defined|Enabled|Activated|Disabled)$/.test(event.name)
        ? ',\n    @EventTag(key = "streamingCatalog")\n    val streamingCatalog: String = "catalog"' : '';
}

function sessionHooks(model, slice, command) {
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

function hooks(model, slice, command) {
    const base = sessionHooks(model, slice, command);
    if (slice.context !== context || !allocations(model)) return base;
    const root = model.rootPackage + '.modelstreaminginference';
    const runtime = root + '.runtime';
    const params = base.params ?? [];
    const inject = (key, param, type) => params.push(`@org.axonframework.modelling.annotation.InjectEntity(idProperty = "${key}") ${param}: ${type}`);
    const name = command.name;
    if (slice.concepts?.includes('StreamAllocation')) {
        inject('sessionId', 'session', root + '.streaminginferencesession.StreamingInferenceSessionState');
        const check = runtime + '.StreamLeaseRules';
        if (name === 'RequestStreamAllocation') {
            inject('allocationId', 'existing', root + '.streamallocation.StreamAllocationState');
            return {params, guards:`        if (session.currentState?.name != "Allocating" || existing.allocationId != null) return
        require(session.allocationId == command.allocationId && session.callerScope == command.callerScope)
`};
        }
        const validate = {
            GrantStreamAllocation:'grant(session, command.resourcePoolKey, command.leaseExpiresAt)',
            RejectStreamAllocation:'reject(session)',
            ActivateStreamAllocation:'activate(session, state)',
            RenewStreamLease:'renew(session, state, command.leaseExpiresAt)',
            RecordStreamCheckpoint:'checkpoint(session, state, command.checkpoint)',
            RecordStreamingMetrics:'metrics(session, state, command.metrics)',
            ReleaseStreamAllocation:'release(session, state)',
            ConfirmStreamAllocationReleased:'live(state)',
            ExpireStreamAllocation:'expired(state)',
            ReclaimStreamAllocation:'expired(state)'
        }[name];
        if (!validate) throw new Error('Missing stream allocation guard for ' + name);
        const guards = `        require(session.allocationId == command.allocationId && session.callerScope == state.callerScope && state.sessionId == command.sessionId)
        ${check}.${validate}
`;
        const failure = {RejectStreamAllocation:'ALLOCATION_REJECTED', ExpireStreamAllocation:'LEASE_EXPIRED'}[name];
        const mapEvents = failure ? ` + ${check}.failure(session, ${root}.domain.types.StreamingFailureReason.${failure})` : '';
        return {params, guards, mapEvents};
    }
    const needsLive = ['ConfirmSessionReady','StartStreamingSession','ConfirmStreamingSessionStarted',
        'PauseStreamingSession','ConfirmStreamingSessionPaused','ResumeStreamingSession','ConfirmStreamingSessionResumed',
        'BeginStreamReconnection','ConfirmStreamReconnected'].includes(name);
    if (needsLive || name === 'ConfirmSessionReleased') {
        inject('sessionId','lease',runtime + '.SessionLease');
        base.params = params;
        base.guards = (base.guards ?? '') + (needsLive ? '        lease.requireActive(state.allocationId)\n'
            : '        lease.requireCleared(state.allocationId)\n');
    }
    return base;
}

module.exports = {enabled,writeRuntime,commandProperty,eventProperty,hooks};
