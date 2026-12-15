const assert = require('node:assert/strict');
const test = require('node:test');
const {fromCodegenModel, fromConfig, toGeneratorConfig} = require('../core/codegen-model');
const {hasBuiltinCapability, withImportedBuiltinCapabilities} = require('../core/builtin-capabilities');

const featureContracts = {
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

test('both input formats and Axon honor the import list before reading feature contracts', () => {
    const transforms = [withImportedBuiltinCapabilities, fromCodegenModel, source => toGeneratorConfig(fromConfig(source), source)];
    for (const [name, key] of Object.entries(featureContracts)) {
        const model = {[key]: {context: name}};
        for (const transform of transforms) {
            assert.equal(transform(model)[key], undefined, key);
            assert.equal(transform({...model, capabilityImports: []})[key], undefined, key);
            const imported = transform({...model, capabilityImports: [{name, alias: 'Alias'}]});
            assert.equal(hasBuiltinCapability(imported, name), true);
            assert.deepEqual(imported[key], model[key]);
            assert.deepEqual(imported.capabilityImports, [{name, alias: 'Alias'}]);
        }
    }
});

test('unimported capabilities leave business read models and omit built-in integrations', () => {
    const readmodel = {
        name: 'BusinessCatalog',
        capabilityProviders: [{capability: 'DictionaryMaintenance'}, {capability: 'Custom'}],
        projectionExtension: {capability: 'system-notification', role: 'summary'}
    };
    const model = {slices: [{context: 'SystemNotification', readmodels: [readmodel]}]};
    assert.deepEqual(withImportedBuiltinCapabilities(model).slices[0].readmodels, [
        {name: 'BusinessCatalog', capabilityProviders: [{capability: 'Custom'}]}
    ]);
    const imported = {...model, capabilityImports: [{name: 'DictionaryMaintenance'}, {name: 'SystemNotification'}]};
    assert.deepEqual(withImportedBuiltinCapabilities(imported).slices[0].readmodels, [readmodel]);
});
