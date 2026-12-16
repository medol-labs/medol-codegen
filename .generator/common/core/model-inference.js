const {hasBuiltinCapability} = require('./builtin-capabilities');

const internalCommands = new Set([
    'StartInferenceAttempt', 'DispatchInference', 'DispatchCancellation', 'ObserveDueInferences',
    'RecordAcceptance', 'MarkSubmissionUnknown', 'MarkCancellationUnknown', 'RecordInferenceProgress',
    'CompleteInference', 'FailInference', 'ConfirmCancellation', 'RecordCancellationDenied'
]);

function inferenceSlice(model, slice) {
    return slice?.context === 'ModelInference' && hasBuiltinCapability(model, 'ModelInference');
}

const streamingWorkers = new Set([
    'RequestSessionAllocation', 'ConfirmSessionReady', 'ConfirmStreamingSessionStarted',
    'ConfirmStreamingSessionPaused', 'ConfirmStreamingSessionResumed', 'BeginStreamReconnection',
    'ConfirmStreamReconnected', 'ConfirmStreamingSessionStopped', 'FailStreamingSession', 'ConfirmSessionReleased'
]);

function internalInferenceCommand(model, slice, command) {
    if (slice?.context === 'ModelStreamingInference' && hasBuiltinCapability(model, slice.context)) {
        return streamingWorkers.has(command.name);
    }
    return inferenceSlice(model, slice) && internalCommands.has(command.name);
}

module.exports = {inferenceSlice, internalInferenceCommand};
