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
    ];
    const slice = {
        name: 'ProcessItem', title: 'Process Item', context: 'Operations',
        commands: [{id: 'process-command', name: 'ProcessItem', title: 'Process Item', fields: [fields[0]]}],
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

    assert.match(writes[0], /Sort\.by\("itemId"\)/);
    assert.match(writes[0], /equals = "READY"/);
    assert.match(writes[0], /lessThan = 3/);
    assert.match(writes[0], /todo\.retryCount != null && todo\.retryCount < 3/);
    assert.match(writes[0], /pageable = pageable\.next\(\)\s+} while \(page\.hasNext\(\)\)/);
    assert.match(writes[0], /commands\.forEach \{ commandGateway\.send\(it\) \}/);

    writer._writeTodoProcessor(slice, {
        name: 'ProcessWaitingItems', dependencies, metadata: {condition: 'status == READY || status == WAITING'},
    });
    assert.doesNotMatch(writes[1], /equals = "(READY|WAITING)"/);
    assert.match(writes[1], /todo\.status == "READY" \|\| todo\.status == "WAITING"/);
});
