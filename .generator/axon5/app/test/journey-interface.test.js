const assert = require('node:assert/strict');
const {test} = require('node:test');
const {captureJourneyInterface, contractPath, selectedContractPath} = require('../journey-interface');
const {commandWriterMethods} = require('../command-writer');
const {readModelWriterMethods} = require('../read-model-writer');

test('captures only emitted HTTP endpoints, using the controller route and serialized field rules', () => {
    const writes = new Map();
    const command = {id: 'place', name: 'PlaceOrder', title: 'Place Order', fields: [
        {name: 'id', type: 'UUID', idAttribute: true, generated: true},
        {name: 'note', type: 'String', optional: true},
        {name: 'orderNumber', type: 'String', numbering: {rule: 'ORD'}},
        {name: 'portField', type: 'String', portOutput: true}
    ]};
    const id = {name: 'id', type: 'UUID', idAttribute: true};
    const readmodel = {id: 'catalog', name: 'OrderCatalog', title: 'Order Catalog', fields: [id]};
    const slice = {id: 'orders', name: 'Order', title: 'Order', concepts: ['Orders'], context: 'Sales', commands: [command], events: [], readmodels: [readmodel]};
    const writer = {
        ...readModelWriterMethods,
        currentDeployment: {name: 'SalesBackend'}, modulePrefix: 'sales-backend',
        model: {rootPackage: 'sample', domain: 'Sales', slices: [slice, {...slice, id: 'unselected'}], metadata: {source: {sha256: 'a'.repeat(64)}}},
        fs: {write: (path, value) => writes.set(path, value)},
        _kotlinPath: path => path,
        _destPath: path => path,
        _renderUploadFileCommandEndpoint: () => '',
        _renderDataImportCommandEndpoint: () => ''
    };
    captureJourneyInterface(writer, writer.model.slices, () => {});
    const full = writes.get(contractPath);
    assert.equal(JSON.parse(full).coverage, 'full');
    captureJourneyInterface(writer, [slice], () => {
        commandWriterMethods._writeCommandResource.call(writer, 'sample', 'sales', 'order', slice, {fields: []});
        readModelWriterMethods._writeReadModelResource.call(writer, 'sample', 'sales', 'order', slice, readmodel, 'OrderCatalog', [id]);
    });
    assert.equal(writes.get(contractPath), full);
    const result = JSON.parse(writes.get(selectedContractPath));
    assert.equal(result.coverage, 'selected-slices');
    assert.equal(result.application.deployment, 'SalesBackend');
    const commandContract = result.operations.find(op => op.elementId === command.id);
    assert.equal(commandContract.path, '/orders/placeorder');
    assert.match(writes.get('sales/order/OrderResource.kt'), /@RequestMapping\("\/orders"\)[\s\S]*@PostMapping\("\/placeorder"\)/);
    assert.deepEqual(commandContract.request.fields.map(field => [field.name, field.required, field.nullable]), [['id', false, false], ['note', false, true]]);
    const query = result.operations.find(op => op.elementId === readmodel.id);
    assert.equal(query.path, '/orders/ordercatalog');
    assert.match(writes.get('sales/order/OrderCatalogResource.kt'), /@RequestMapping\("\/orders\/ordercatalog"\)/);
    assert.deepEqual(query.request.filters.map(filter => filter.parameter), ['id.equals', 'id.specified']);
    assert.equal(query.response.total, 'page.totalElements');
});
