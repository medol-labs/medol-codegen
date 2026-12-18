const assert = require('node:assert/strict');
const test = require('node:test');
const {processorWriterMethods} = require('../processor-writer');
const {configureValueTypes} = require('../../../common/util/value-types');

for (const tenantEnabled of [false, true]) for (const businessCategory of [true, false]) test(`writes system notification processors with tenant mode ${tenantEnabled}, business category ${businessCategory}`, () => {
    const model = {
        rootPackage: 'tech.medo',
        capabilityImports: [{name: 'SystemNotification'}],
        contexts: [
            {name: 'TrainingOperations'},
            {name: 'SystemNotification'}
        ],
        valueTypes: [
            {name: 'NotificationCategory', context: 'SystemNotification', kind: 'enum', baseType: 'String', values: businessCategory ? ['SYSTEM', 'TRAINING'] : ['SYSTEM', 'DATA_EXCHANGE', 'SECURITY']},
            {name: 'NotificationSeverity', context: 'SystemNotification', kind: 'enum', baseType: 'String', values: ['INFO', 'SUCCESS', 'ERROR']},
            {name: 'NotificationToastPolicy', context: 'SystemNotification', kind: 'enum', baseType: 'String', values: ['NONE', 'DEFAULT', 'IMPORTANT']}
        ],
        slices: [
            {
                id: 'slice-training',
                name: 'CompleteTrainingJob',
                title: 'Complete Training Job',
                context: 'TrainingOperations',
                commands: [],
                events: [{
                    id: 'event-training-completed',
                    name: 'TrainingJobCompleted',
                    title: 'Training Job Completed',
                    notifiable: {capability: 'PlatformNotification'},
                    fields: [
                        {name: 'trainingJobId', type: 'UUID', cardinality: 'Single', optional: false, id: true},
                        {name: 'trainingJobObjective', type: 'String', cardinality: 'Single', optional: false}
                    ]
                }],
                readmodels: [],
                processors: []
            },
            {
                id: 'slice-notification',
                name: 'PublishSystemNotification',
                title: 'Publish System Notification',
                context: 'SystemNotification',
                commands: [{
                    id: 'command-publish-notification',
                    name: 'PublishSystemNotification',
                    title: 'Publish System Notification',
                    fields: []
                }],
                events: [],
                readmodels: [],
                processors: []
            }
        ]
    };
    if (tenantEnabled) model.tenancy = {enabled: true};
    configureValueTypes(model.valueTypes, model.rootPackage, []);
    const writes = new Map();
    const writer = {
        ...processorWriterMethods,
        model,
        fullModel: model,
        fs: {write: (path, content) => writes.set(path, content)},
        _kotlinPath: (path) => `kotlin/${path}`
    };

    writer._writeProcessors(model.slices[0]);

    const processor = writes.get('kotlin/trainingoperations/completetrainingjob/TrainingJobCompletedEventSystemNotification1Processor.kt');
    assert.match(processor, /class TrainingJobCompletedEventSystemNotification1Processor/);
    assert.match(processor, /return commandGateway.send\(/);
    assert.match(processor, /\): java.util.concurrent.CompletableFuture<\*>/);
    if (tenantEnabled) {
        assert.match(processor, /fun on\(event: TrainingJobCompletedEvent, message: org.axonframework.messaging.eventhandling.EventMessage\)/);
        assert.match(processor, /\), message.metadata\(\)\s*\).resultMessage/);
    } else {
        assert.match(processor, /fun on\(event: TrainingJobCompletedEvent\)/);
        assert.doesNotMatch(processor, /message.metadata\(\)/);
    }
    assert.match(processor, /PublishSystemNotificationCommand/);
    assert(processor.includes(`category = NotificationCategory.${businessCategory ? 'TRAINING' : 'SYSTEM'}`));
    assert.match(processor, /severity = NotificationSeverity\.SUCCESS/);
    assert.match(processor, /messageKey = "notifications.trainingJobCompleted"/);
    assert.match(processor, /objectMapper\.writeValueAsString\(mapOf\("trainingJobId" to event\.trainingJobId, "trainingJobObjective" to event\.trainingJobObjective\)\)/);
    assert.match(processor, /targetType = "CompleteTrainingJob"/);
    assert.match(processor, /targetId = event\.trainingJobId\.toString\(\)/);
    assert.match(processor, /toastPolicy = NotificationToastPolicy\.DEFAULT/);
});

test('scheduled processors filter candidates and advance beyond the first page', () => {
    const fields = [
        {name: 'itemId', type: 'UUID', cardinality: 'Single', idAttribute: true},
        {name: 'status', type: 'String', cardinality: 'Single'},
        {name: 'retryCount', type: 'Int', cardinality: 'Single'},
        {name: 'attemptId', type: 'UUID', cardinality: 'Single', optional: true},
    ];
    const slice = {
        name: 'ProcessItem', title: 'Process Item', context: 'Operations',
        commands: [{id: 'process-command', name: 'ProcessItem', title: 'Process Item', fields: [fields[0],
            {name: 'attemptId', type: 'UUID', cardinality: 'Single', generated: true}]}],
        events: [],
        readmodels: [{id: 'items', name: 'Items', title: 'Items', fields}],
    };
    const model = {rootPackage: 'tech.medo', contexts: [{name: 'Operations'}], slices: [slice]};
    configureValueTypes([], model.rootPackage, []);
    const writes = [];
    const writer = {
        ...processorWriterMethods,
        model,
        fs: {write: (_, content) => writes.push(content)},
        _kotlinPath: (path) => path,
    };
    const dependencies = [
        {direction: 'INBOUND', elementType: 'READMODEL', id: 'items'},
        {direction: 'OUTBOUND', elementType: 'COMMAND', id: 'process-command'},
    ];
    writer._writeTodoProcessor(slice, {
        name: 'ProcessReadyItems', dependencies, metadata: {condition: 'status == READY && retryCount < 3'},
    });

    assert.doesNotMatch(writes[0], /attemptId/, 'Never filter on or reuse the last generated ID');
    slice.commands[0].fields[1].source = {from: ['Items.attemptId']};
    assert.match(writes[0], /Sort\.by\("itemId"\)/);
    assert.match(writes[0], /equals = "READY"/);
    assert.match(writes[0], /lessThan = 3/);
    assert.match(writes[0], /todo\.retryCount != null && todo\.retryCount < 3/);
    assert.match(writes[0], /pageable = pageable\.next\(\)\s+} while \(page\.hasNext\(\)\)/);
    assert.match(writes[0], /commands\.forEach \{ commandGateway\.send\(it\) \}/);

    writer._writeTodoProcessor(slice, {
        name: 'ProcessWaitingItems', dependencies, metadata: {condition: 'status == READY || status == WAITING'},
    });
    assert.match(writes[1], /attemptId = todo\.attemptId!!/, 'Keep explicit source mappings');
    assert.doesNotMatch(writes[1], /equals = "(READY|WAITING)"/);
    assert.match(writes[1], /todo\.status == "READY" \|\| todo\.status == "WAITING"/);
});

test('local automation resolves nested fields, optional parents and leaf name collisions', () => {
    const single = (name, type, optional = false) => ({name, type, optional, cardinality: 'Single'});
    configureValueTypes([
        {name: 'Delivery', kind: 'object', fields: [single('address', 'Address', true)]},
        {name: 'Address', kind: 'object', fields: [single('city', 'String')]}
    ]);
    const event = {name: 'Sent', fields: [single('delivery', 'Delivery'), single('city', 'String')]};
    const command = {title: 'Receive', fields: [
        {...single('destination', 'String', true), source: {from: ['Sent.delivery.address.city']}},
        {...single('city', 'String'), source: {from: ['Sent.delivery.missing.city']}}
    ]};
    const slice = {name: 'Receive', tags: [], concepts: [], title: 'Receive', context: 'Shipping', readmodels: [], commands: [command], events: []};
    let output;
    const writer = {model: {rootPackage: 'example'}, fs: {write: (_, text) => { output = text; }}, _kotlinPath: x => x};
    processorWriterMethods._writeLocalCommandProcessor.call(writer, 'example', 'shipping', 'receive', 'Processor',
        'example.Sent', {command, slice}, {event, slice}, {}, slice);
    assert.match(output, /destination = event\.delivery\.address\?\.city/);
    assert.match(output, /TODO: provide city/);
    assert.doesNotMatch(output, /city = event\.city/);
});

test('retention uses only available due files and supplies a new reason', () => {
    const field = (name, type) => ({name, type, cardinality: 'Single'});
    const key = {...field('fileId', 'UUID'), idAttribute: true};
    const reason = field('expirationReason', 'String');
    const slice = {
        context: 'FileUpload', name: 'ExpireFile', title: 'Expire File',
        readmodels: [{id: 'catalog', name: 'Catalog', title: 'Catalog',
            fields: [key, field('state', 'File.State'), field('expiresAt', 'DateTime'), reason]}],
        commands: [{id: 'expire', name: 'ExpireFile', title: 'Expire File',
            fields: [key, {...field('expiredAt', 'DateTime'), source: {from: ['Catalog.expiresAt']}}, reason]}],
    };
    const model = {rootPackage: 'tech.medo', contexts: [{name: slice.context}], slices: [slice],
        capabilityImports: [{name: 'FileUpload'}]};
    const dependencies = [
        {direction: 'INBOUND', elementType: 'READMODEL', id: 'catalog'},
        {direction: 'OUTBOUND', elementType: 'COMMAND', id: 'expire'},
    ];
    let code;
    const writer = {...processorWriterMethods, model, _kotlinPath: p => p, fs: {write: (_, value) => { code = value; }}};
    const generate = metadata => writer._writeTodoProcessor(slice, {name: 'Retention', dependencies, metadata});
    generate({condition: 'expiresAt <= nowUtc', condition2: 'state == "Available"'});
    assert.match(code, /lessThanOrEqual = java.time.LocalDateTime.now/);
    assert.match(code, /todo\.state\?\.name == "Available"/);
    assert.match(code, /expiredAt = todo\.expiresAt!!, expirationReason = "Retention window elapsed\."/);
    assert.doesNotMatch(code, /todo\.expirationReason|expirationReason = StringFilter|TODO|if \(false\)/);
    assert.throws(() => generate({condition: 'fileExpired == true'}), /Retention.*Catalog.fileExpired/);
});
