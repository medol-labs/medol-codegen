const {hasBuiltinCapability} = require('../core/builtin-capabilities');
const IAM_CONTEXT = 'IdentityAccessManagement';
const PROFILE_EVENTS = ['UserAccountProfileUpdated', 'UserAccountPasswordChanged'];

function hasIamProfile(model) {
    if (!hasBuiltinCapability(model, IAM_CONTEXT)) return false;
    const events = new Set((model.slices ?? [])
        .filter((slice) => slice.context === IAM_CONTEXT)
        .flatMap((slice) => (slice.events ?? []).map((event) => event.name)));
    return PROFILE_EVENTS.every((name) => events.has(name));
}

module.exports = {hasIamProfile};
