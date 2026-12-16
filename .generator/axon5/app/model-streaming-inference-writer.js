const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const context = 'ModelStreamingInference';

function enabled(model) {
    return hasBuiltinCapability(model, context) && model.slices.some(s => s.context === context &&
        s.commands?.some(c => c.name === 'DefineStreamingCapability'));
}

function writeRuntime(g) {
    const catalog = enabled(g.model);
    const options = {rootPackage:g.model.rootPackage, integrated:!!require('./model-integration-writer').local(g.model)?.streaming};
    const flow = options.integrated && g.model.slices.every(s => [context,'ModelIntegration'].includes(s.context));
    for (const name of ['StreamingCatalog', 'StreamingCatalogTest', 'StreamingBindingFlowTest']) {
        const path = 'modelstreaminginference/runtime/' + name + '.kt';
        const dest = name.endsWith('Test') ? g._testKotlinPath(path) : g._kotlinPath(path);
        if (catalog && (name !== 'StreamingBindingFlowTest' || flow)) g.fs.copyTpl(g.templatePath('model-streaming-inference/' + name + '.kt.tpl'), dest, options);
        else if (g.fs.exists?.(dest)) g.fs.delete(dest);
    }
}

function commandProperty(model, slice) {
    return slice.context === context && enabled(model)
        ? '    @get:com.fasterxml.jackson.annotation.JsonIgnore\n    val streamingCatalogKey: String get() = "catalog"\n' : '';
}

function eventProperty(model, slice, event) {
    return slice.context === context && enabled(model) && /^Streaming(Capability|Binding)(Defined|Enabled|Activated|Disabled)$/.test(event.name)
        ? ',\n    @EventTag(key = "streamingCatalog")\n    val streamingCatalog: String = "catalog"' : '';
}

function hooks(model, slice, command) {
    if (slice.context !== context || !enabled(model)) return {};
    const runtime = model.rootPackage + '.modelstreaminginference.runtime';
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
