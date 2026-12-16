const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');

// Only the retention scheduler can issue this internal command. The reason
// describes the new expiry, so it must never be read from a prior projection.
function internal(model, slice) {
    return hasBuiltinCapability(model, 'FileUpload') && slice.context === 'FileUpload' && slice.name === 'ExpireFile';
}

function scheduledArguments(model, slice, command) {
    return internal(model, slice) && command.name === slice.name ? {expirationReason: '"Retention window elapsed."'} : {};
}

module.exports = {internal, scheduledArguments};
