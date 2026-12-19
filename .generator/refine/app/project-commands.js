const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');

// Select before frontend projection so processors in other contexts still count.
function projectCommandArgs(model, {commandSelection = 'all', excludeActors = []} = {}) {
    const slices = model.slices ?? [];
    if (!Array.isArray(excludeActors) || excludeActors.some(name => typeof name !== 'string' || !name.trim())) {
        throw new Error('Expected refine.excludeActors to be an array of actor names');
    }
    if (commandSelection === 'all' && !excludeActors.length) return ['--all-commands'];
    if (commandSelection !== 'declared') throw new Error('Expected refine.commandSelection: declared or all (excludeActors requires declared)');
    const actors = new Set(slices.flatMap(s => (s.actors ?? []).map(a => a.name)));
    for (const name of excludeActors) {
        if (!actors.has(name)) throw new Error('Unknown refine.excludeActors actor: ' + name);
    }

    const automated = new Set();
    const emitted = new Set();
    for (const slice of slices) {
        for (const processor of [...(slice.processors ?? []), ...(slice.automations ?? [])]) {
            const outputs = (processor.dependencies ?? []).filter(d =>
                (d.direction ?? d.type) === 'OUTBOUND' && d.elementType === 'COMMAND' && d.id);
            for (const output of outputs) automated.add(output.id);
            if (!outputs.length && processor.metadata?.emits) {
                const target = processor.metadata.emits;
                emitted.add(target.includes('.') ? target : slice.context + '.' + target);
            }
        }
    }
    const ids = new Set();
    const selected = [];
    for (const slice of slices) {
        const builtin = hasBuiltinCapability(model, slice.context);
        const visible = slice.screens?.length && slice.actors?.some(actor => actor.name);
        const excluded = slice.actors?.some(actor => excludeActors.includes(actor.name));
        for (const command of slice.commands ?? []) {
            const id = command.id;
            if (typeof id !== 'string' || !id || /[,\s]/.test(id) || ids.has(id)) {
                throw new Error('Invalid or duplicate Refine command ID: ' + id);
            }
            ids.add(id);
            // Imported capabilities retain their own Refine command filters.
            if (excluded) continue;
            if (!builtin) {
                if (!visible || automated.has(id) || emitted.has(slice.context + '.' + command.name)) continue;
                if (command.dependencies?.some(d =>
                    (d.direction ?? d.type) === 'INBOUND' && d.elementType === 'PROCESSOR')) continue;
            }
            selected.push(id);
        }
    }
    return ['--commands=' + selected.join(',')];
}

module.exports = {projectCommandArgs};
