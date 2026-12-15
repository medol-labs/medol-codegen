const {hasBuiltinCapability} = require('./builtin-capabilities');

const internalCommands = new Set([
    'StartInferenceAttempt', 'DispatchInference', 'DispatchCancellation', 'ObserveDueInferences',
    'RecordAcceptance', 'MarkSubmissionUnknown', 'MarkCancellationUnknown', 'RecordInferenceProgress',
    'CompleteInference', 'FailInference', 'ConfirmCancellation', 'RecordCancellationDenied'
]);

function inferenceSlice(model, slice) {
    return slice?.context === 'ModelInference' && hasBuiltinCapability(model, 'ModelInference');
}

function internalInferenceCommand(model, slice, command) {
    return inferenceSlice(model, slice) && internalCommands.has(command.name);
}

module.exports = {inferenceSlice, internalInferenceCommand};
