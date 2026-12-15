const contracts = {
    AgentAssistance: 'agentAssistance',
    Archiving: 'archiving',
    BusinessCalendar: 'businessCalendar',
    DataAccess: 'dataAccess',
    DocumentGeneration: 'documentGeneration',
    ModelIntegration: 'modelIntegration',
    Numbering: 'numbering',
    OperationAudit: 'operationAudit',
    OrganizationManagement: 'organizationManagement',
    Reporting: 'reporting',
    Scheduling: 'scheduling',
    SystemConfiguration: 'systemConfiguration',
    TenantManagement: 'tenancy'
};

function hasBuiltinCapability(model, name) {
    return (model?.capabilityImports ?? []).some((entry) => entry.name === name);
}

function builtinCapabilityFields(model) {
    return {
        capabilityImports: model.capabilityImports ?? [],
        ...Object.fromEntries(Object.entries(contracts)
            .filter(([name, key]) => hasBuiltinCapability(model, name) && model[key] !== undefined)
            .map(([, key]) => [key, model[key]]))
    };
}

// Gate imported runtime contracts before either generator interprets them.
function withImportedBuiltinCapabilities(model) {
    const result = {...model, ...builtinCapabilityFields(model)};
    for (const [name, key] of Object.entries(contracts)) {
        if (!hasBuiltinCapability(model, name)) delete result[key];
    }
    const dictionary = hasBuiltinCapability(model, 'DictionaryMaintenance');
    const notifications = hasBuiltinCapability(model, 'SystemNotification');
    if ((!dictionary || !notifications) && Array.isArray(result.slices)) {
        result.slices = result.slices.map((slice) => ({
            ...slice,
            readmodels: (slice.readmodels ?? []).map((readmodel) => {
                const effective = {...readmodel};
                if (!dictionary) {
                    delete effective.dictionaryProvider;
                    if (effective.capabilityProviders) {
                        effective.capabilityProviders = effective.capabilityProviders.filter(
                            (provider) => provider.capability !== 'DictionaryMaintenance'
                        );
                    }
                }
                if (!notifications && effective.projectionExtension?.capability === 'system-notification') {
                    delete effective.projectionExtension;
                }
                return effective;
            })
        }));
    }
    return result;
}

module.exports = {hasBuiltinCapability, builtinCapabilityFields, withImportedBuiltinCapabilities};
