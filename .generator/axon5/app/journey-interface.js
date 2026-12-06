const {createHash} = require('node:crypto');

const contractPath = 'src/main/resources/META-INF/medol/journey-interface.json';
const selectedContractPath = 'src/main/resources/META-INF/medol/journey-interface.selected.json';

function captureJourneyInterface(generator, selectedSlices, write) {
    const source = generator.model.metadata?.source;
    const operations = [];
    generator.journeyOperations = operations;
    try {
        write();
        const contract = {
            schemaVersion: 1,
            generator: 'axon5',
            ...(source && {model: source}),
            application: {
                domain: generator.model.domain,
                module: generator.modulePrefix || null,
                deployment: generator.currentDeployment?.name ?? generator.model.deployment ?? null
            },
            coverage: selectedSlices.length === generator.model.slices.length ? 'full' : 'selected-slices',
            operations: operations.sort((left, right) => left.elementId.localeCompare(right.elementId))
        };
        const fingerprint = createHash('sha256').update(JSON.stringify(contract)).digest('hex');
        const output = contract.coverage === 'full' ? contractPath : selectedContractPath;
        generator.fs.write(generator._destPath(output), JSON.stringify({...contract, fingerprint}, null, 2) + '\n');
    } finally {
        delete generator.journeyOperations;
    }
}

function recordJourneyOperation(generator, slice, element, operation) {
    if (!generator.journeyOperations || !element.id) return;
    generator.journeyOperations.push({
        elementId: element.id,
        name: element.name ?? element.title,
        context: slice.context,
        sliceId: slice.id,
        ...operation
    });
}

function journeyField(field, wireType) {
    return {
        name: field.name,
        type: field.type,
        wireType,
        cardinality: field.cardinality === 'Multiple' ? 'Multiple' : 'Single'
    };
}

module.exports = {captureJourneyInterface, recordJourneyOperation, journeyField, contractPath, selectedContractPath};
