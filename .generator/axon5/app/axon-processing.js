const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const {contextPackage} = require('../../common/util/value-types');
const {kebab, pascal, safeIdentifier} = require('./model-helpers');

function auditDeploymentName(generator) {
    const singleDeployment = generator.model.deployments?.length === 1 ? generator.model.deployments[0].name : undefined;
    return kebab(generator.currentDeployment?.name || generator.model.deployment || generator.modulePrefix || singleDeployment || generator.model.name || 'application');
}
function auditProcessingGroup(generator) { return `audit-${auditDeploymentName(generator)}-trail-v2`; }
function hasLocalOperationAudit(model) {
    return !!model.operationAudit && (model.slices ?? []).some(slice => slice.context === model.operationAudit.context
        && (slice.readmodels ?? []).some(readmodel => readmodel.name === model.operationAudit.readModel));
}

function lowerCamel(value) {
    const name = pascal(value);
    return safeIdentifier(name.charAt(0).toLowerCase() + name.slice(1));
}

function readModelProcessingGroup(readmodel) {
    return `readmodel-${kebab(readmodel.name ?? readmodel.title)}`;
}

function automationProcessingGroup(slice) {
    return `automation-${kebab(slice.context ?? 'default')}-${kebab(slice.name ?? slice.title)}`;
}

function integrationProcessingGroup(slice) {
    return `integration-${kebab(slice.context ?? 'default')}-${kebab(slice.name ?? slice.title)}`;
}

function beanNameForProcessingGroup(processingGroup, usedNames = new Set()) {
    const baseName = lowerCamel(`${processingGroup} event processor definition`);
    let name = baseName;
    let counter = 2;
    while (usedNames.has(name)) {
        name = `${baseName}${counter}`;
        counter += 1;
    }
    usedNames.add(name);
    return name;
}

function deploymentName(generator) {
    return kebab(generator.currentDeployment?.name ?? generator.model.deployment ?? generator.modulePrefix ?? 'application');
}

function deploymentScopedProcessingGroup(generator, processingGroup) {
    const [kind, ...rest] = processingGroup.split('-');
    return `${kind}-${deploymentName(generator)}-${rest.join('-')}`;
}

function isDeploymentScopedDataExchangeReadModel(context, readmodel) {
    const name = kebab(readmodel.name ?? readmodel.title);
    return contextPackage(context) === 'dataexchange' && (name === 'data-export-job-catalog' || name === 'data-import-job-catalog');
}

function readModelProcessingGroupFor(generator, context, readmodel) {
    const group = readModelProcessingGroup(readmodel);
    return hasBuiltinCapability(generator.model, 'DataExchange') && isDeploymentScopedDataExchangeReadModel(context, readmodel)
        ? deploymentScopedProcessingGroup(generator, group)
        : group;
}

function isDataExchangeExecutionProcessor(processor) {
    const metadata = processor.metadata ?? {};
    const uses = String(metadata.uses ?? '').toLowerCase();
    return (metadata.on === 'DataExportRequested' || metadata.on === 'DataImportRequested')
        && (uses === 'platformdataexchange.export'
            || uses === 'platformdataexchange.import'
            || uses.endsWith('dataexchange.export')
            || uses.endsWith('dataexchange.import'));
}

module.exports = {
    isDataExchangeExecutionProcessor,
    deploymentName,
    deploymentScopedProcessingGroup,
    isDeploymentScopedDataExchangeReadModel,
    readModelProcessingGroupFor,
    auditDeploymentName,
    auditProcessingGroup,
    hasLocalOperationAudit,
    automationProcessingGroup,
    beanNameForProcessingGroup,
    integrationProcessingGroup,
    readModelProcessingGroup
};
