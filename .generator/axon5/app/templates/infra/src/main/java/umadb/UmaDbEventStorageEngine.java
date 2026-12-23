package <%= rootPackage %>.infra.umadb;

import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import org.axonframework.common.Registration;
import org.axonframework.common.infra.ComponentDescriptor;
import org.axonframework.eventsourcing.eventstore.AppendCondition;
import org.axonframework.eventsourcing.eventstore.AppendEventsTransactionRejectedException;
import org.axonframework.eventsourcing.eventstore.ConsistencyMarker;
import org.axonframework.eventsourcing.eventstore.ContinuousMessageStream;
import org.axonframework.eventsourcing.eventstore.EventStorageEngine;
import org.axonframework.eventsourcing.eventstore.EventStorageEngine.AppendTransaction;
import org.axonframework.eventsourcing.eventstore.GlobalIndexConsistencyMarker;
import org.axonframework.eventsourcing.eventstore.GlobalIndexPosition;
import org.axonframework.eventsourcing.eventstore.SourcingCondition;
import org.axonframework.eventsourcing.eventstore.SourcingStrategy;
import org.axonframework.eventsourcing.eventstore.TaggedEventMessage;
import org.axonframework.eventsourcing.eventstore.TerminalEventMessage;
import org.axonframework.messaging.core.Context;
import org.axonframework.messaging.core.MessageStream;
import org.axonframework.messaging.core.MessageType;
import org.axonframework.messaging.core.QualifiedName;
import org.axonframework.messaging.core.SimpleEntry;
import org.axonframework.messaging.core.unitofwork.ProcessingContext;
import org.axonframework.messaging.eventhandling.EventMessage;
import org.axonframework.messaging.eventhandling.GenericEventMessage;
import org.axonframework.messaging.eventhandling.processing.streaming.token.GlobalSequenceTrackingToken;
import org.axonframework.messaging.eventhandling.processing.streaming.token.TrackingToken;
import org.axonframework.messaging.eventstreaming.EventCriterion;
import org.axonframework.messaging.eventstreaming.EventsCondition;
import org.axonframework.messaging.eventstreaming.StreamingCondition;
import org.axonframework.messaging.eventstreaming.Tag;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import java.util.Set;
import java.util.stream.Collectors;

public final class UmaDbEventStorageEngine implements EventStorageEngine {
    public static final Context.ResourceKey<Set<Tag>> STORED_TAGS = Context.ResourceKey.withLabel("umadb.storedTags");
    private static final Logger logger = LoggerFactory.getLogger(UmaDbEventStorageEngine.class);
    private static final String AXON_EVENT_VERSION = "axon_event_version";
    private static final String AXON_PAYLOAD_TYPE = "axon_payload_type";

    private final UmaDbEventStorageProperties properties;
    private final UmaDbClient client;

    public UmaDbEventStorageEngine(UmaDbEventStorageProperties properties) {
        this(properties, new GrpcUmaDbClient(properties));
    }

    public UmaDbEventStorageEngine(UmaDbEventStorageProperties properties, UmaDbClient client) {
        this.properties = properties;
        this.client = client;
    }

    @Override
    public CompletableFuture<AppendTransaction<?>> appendEvents(
            AppendCondition appendCondition,
            ProcessingContext processingContext,
            List<TaggedEventMessage<?>> events
    ) {
        var storedEvents = events.stream()
                .map(UmaDbEventStorageEngine::toStoredEvent)
                .toList();
        var request = new UmaDbClient.AppendRequest(
                storedEvents,
                appendCondition(appendCondition)
        );
        if (logger.isDebugEnabled()) {
            logger.debug(
                    "Preparing UmaDB append. eventCount={}, eventTypes={}, eventTags={}, failIfEventsMatch={}, after={}",
                    storedEvents.size(),
                    storedEvents.stream().map(StoredEvent::eventType).toList(),
                    storedEvents.stream().map(UmaDbEventStorageEngine::storedEventTags).toList(),
                    request.condition() == null ? List.of() : request.condition().failIfEventsMatch(),
                    request.condition() == null ? null : request.condition().after()
            );
        }
        return CompletableFuture.completedFuture(new UmaDbAppendTransaction(client, request, appendCondition));
    }

    @Override
    public MessageStream<EventMessage> source(SourcingCondition condition) {
        var start = sourceStart(condition);
        var request = new UmaDbClient.ReadRequest(start, null, properties.batchSize(), queryItems(condition));
        var history = client.history(request);
        try {
            logger.debug("Reading UmaDB history. start={}, head={}, criteria={}", start, history.head(), request.queryItems().size());
            return MessageStream.<UmaDbClient.SequencedStoredEvent, EventMessage>fromStream(
                    history.events().filter(event -> matches(event, condition)),
                    event -> toEventMessage(event.event()), UmaDbEventStorageEngine::trackedContext)
                    .concatWith(terminalStream(history.head())).onClose(history::close);
        } catch (RuntimeException failure) {
            history.close();
            throw failure;
        }
    }

    @Override
    public MessageStream<EventMessage> stream(StreamingCondition condition) {
        var reader = new SubscriptionReader(condition);
        return new ContinuousMessageStream<>(
                reader::drain, UmaDbEventStorageEngine::trackedEntry,
                (stream, callback) -> reader.start(callback)
        );
    }

    @Override
    public CompletableFuture<TrackingToken> firstToken() {
        var request = new UmaDbClient.ReadRequest(0, 1, 1, List.of());
        return client.read(request)
                .thenApply(result -> result.events().stream()
                        .findFirst()
                        .map(event -> (TrackingToken) new GlobalSequenceTrackingToken(event.position()))
                        .orElseGet(() -> new GlobalSequenceTrackingToken(-1)));
    }

    @Override
    public CompletableFuture<TrackingToken> latestToken() {
        return client.head().thenApply(result -> new GlobalSequenceTrackingToken(result.position() < 0 ? -1 : result.position() + 1));
    }

    @Override
    public CompletableFuture<TrackingToken> tokenAt(Instant instant) {
        return readTokenAt(instant, 0);
    }

    @Override
    public void describeTo(ComponentDescriptor descriptor) {
        descriptor.describeProperty("type", "UmaDbEventStorageEngine");
        descriptor.describeProperty("protocol", "grpc");
        descriptor.describeProperty("target", properties.target());
        descriptor.describeProperty("plaintext", properties.plaintext());
        descriptor.describeProperty("batchSize", properties.batchSize());
        descriptor.describeProperty("subscriptionCapacity", properties.subscriptionCapacity());
    }

    private static StoredEvent toStoredEvent(TaggedEventMessage<?> tagged) {
        var event = tagged.event();
        var tags = tagged.tags().stream()
                .map(tag -> new StoredEventTag(tag.key(), tag.value()))
                .toList();
        var metadata = new HashMap<String, Object>(event.metadata());
        metadata.putIfAbsent(AXON_EVENT_VERSION, event.type().version());
        metadata.putIfAbsent(AXON_PAYLOAD_TYPE, event.payloadType().getName());
        return new StoredEvent(
                event.identifier(),
                event.type().name(),
                event.timestamp(),
                metadata,
                event.payload(),
                tags
        );
    }

    private MessageStream<EventMessage> terminalStream(long head) {
        var markerPosition = Math.max(-1, head) + 1;
        return MessageStream.just(
                TerminalEventMessage.INSTANCE,
                ignored -> Context.with(ConsistencyMarker.RESOURCE_KEY, new GlobalIndexConsistencyMarker(markerPosition))
        );
    }

    private final class SubscriptionReader {
        private final StreamingCondition condition;
        private final List<UmaDbClient.QueryItem> query;
        private final int capacity = properties.subscriptionCapacity();
        private final int batch = Math.min(capacity, properties.batchSize());
        private final ArrayDeque<UmaDbClient.SequencedStoredEvent> queue = new ArrayDeque<>();
        private final ReentrantLock lock = new ReentrantLock();
        private final Condition space = lock.newCondition();
        private final AtomicReference<UmaDbClient.Subscription> active = new AtomicReference<>();
        private volatile boolean closed;
        private volatile RuntimeException error;
        // Only the reader advances this in-memory cursor. Axon owns the durable token.
        private long after;

        private SubscriptionReader(StreamingCondition condition) {
            this.condition = condition;
            query = queryItems(condition);
            after = condition.position().position().orElse(-1L) - 1;
        }

        private Registration start(Runnable callback) {
            var reader = Thread.ofVirtual().name("umadb-event-stream-reader")
                    .inheritInheritableThreadLocals(false).start(() -> run(callback));
            return () -> {
                closed = true;
                reader.interrupt();
                closeActive();
                lock.lock();
                try {
                    queue.clear();
                } finally {
                    lock.unlock();
                }
                return true;
            };
        }

        private void closeActive() {
            var subscription = active.getAndSet(null);
            if (subscription != null) subscription.close();
        }

        private List<UmaDbClient.SequencedStoredEvent> drain() {
            lock.lock();
            try {
                // Deliver already accepted events before propagating a terminal transport error.
                if (queue.isEmpty() && error != null) throw error;
                if (queue.isEmpty()) return List.of();
                int size = Math.min(queue.size(), batch);
                var result = new ArrayList<UmaDbClient.SequencedStoredEvent>(size);
                for (int i = 0; i < size; i++) result.add(queue.removeFirst());
                space.signal();
                return result;
            } finally {
                lock.unlock();
            }
        }

        private void awaitSpace(int required) throws InterruptedException {
            lock.lockInterruptibly();
            try {
                while (!closed && capacity - queue.size() < required) space.await();
                if (closed) throw new InterruptedException();
            } finally {
                lock.unlock();
            }
        }

        private void run(Runnable callback) {
            try {
                while (!closed) {
                    awaitSpace(batch);
                    try {
                        active.set(client.openSubscription(new UmaDbClient.SubscribeRequest(after, batch, query)));
                        while (!closed) {
                            awaitSpace(batch);
                            var subscription = active.get();
                            if (subscription == null) return;
                            var events = subscription.nextBatch().events();
                            if (events.isEmpty()) break;
                            publish(events, callback);
                        }
                    } catch (RuntimeException failure) {
                        if (!isDeadlineExceeded(failure)) throw failure;
                    } finally {
                        closeActive();
                    }
                    // An empty stream or expired deadline may race a commit. Refill from the
                    // last accepted position, even when the consumer still has a backlog.
                    awaitSpace(batch);
                    var start = Math.max(0, after + 1);
                    if (client instanceof UmaDbClient.StreamingHistory streaming) {
                        var snapshot = streaming.openSnapshot(new UmaDbClient.ReadRequest(start, null, batch, query));
                        if (snapshot.isPresent()) {
                            catchUp(snapshot.get(), callback);
                            continue;
                        }
                    }
                    var events = client.readCatchUp(new UmaDbClient.ReadRequest(start, batch, batch, query)).events();
                    if (events.isEmpty()) Thread.sleep(25);
                    else publish(events, callback);
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                if (!closed) fail(new IllegalStateException("UmaDB subscription interrupted", interrupted), callback);
            } catch (RuntimeException failure) {
                if (!closed) fail(failure, callback);
            }
        }

        private void catchUp(UmaDbClient.History history, Runnable callback) throws InterruptedException {
            long before = after;
            long count = 0;
            try (history) {
                var cursor = history.events().iterator();
                var page = new ArrayList<UmaDbClient.SequencedStoredEvent>(batch);
                while (!closed) {
                    awaitSpace(batch);
                    page.clear();
                    while (page.size() < batch && cursor.hasNext()) page.add(cursor.next());
                    publish(page, callback);
                    count += page.size();
                    if (page.size() < batch) {
                        // EOF proves even a sparse tail was scanned. Never synthesize a durable Token.
                        after = Math.max(after, history.head());
                        break;
                    }
                }
            } catch (RuntimeException failure) {
                // A slow consumer may outlive this call. Reconnect only after the last accepted event.
                if (!isDeadlineExceeded(failure)) throw failure;
            }
            logger.debug("UmaDB catch-up from={}, events={}, after={}", before, count, after);
            if (count == 0) Thread.sleep(25);
        }

        private void fail(RuntimeException failure, Runnable callback) {
            error = failure;
            callback.run();
        }

        private void publish(List<UmaDbClient.SequencedStoredEvent> events, Runnable callback)
                throws InterruptedException {
            int offset = 0;
            while (offset < events.size()) {
                // Some servers may exceed the requested batch. Signal each chunk before waiting.
                awaitSpace(1);
                boolean notify;
                lock.lockInterruptibly();
                try {
                    if (closed) return;
                    int previous = queue.size();
                    while (offset < events.size() && queue.size() < capacity) {
                        var event = events.get(offset++);
                        if (event.position() <= after) continue;
                        if (matches(event, condition)) queue.addLast(event);
                        after = event.position();
                    }
                    notify = previous == 0 && !queue.isEmpty();
                } finally {
                    lock.unlock();
                }
                if (notify && !closed) callback.run();
            }
        }
    }

    private CompletableFuture<TrackingToken> readTokenAt(Instant instant, long start) {
        var request = new UmaDbClient.ReadRequest(start, properties.batchSize(), properties.batchSize(), List.of());
        return client.read(request).thenCompose(result -> {
            for (UmaDbClient.SequencedStoredEvent event : result.events()) {
                if (!event.event().timestamp().isBefore(instant)) {
                    return CompletableFuture.completedFuture(new GlobalSequenceTrackingToken(Math.max(-1L, event.position() - 1)));
                }
            }
            if (result.events().size() < properties.batchSize()) {
                return latestToken();
            }
            var nextStart = result.events().get(result.events().size() - 1).position() + 1;
            return readTokenAt(instant, nextStart);
        });
    }

    private long sourceStart(SourcingCondition condition) {
        if (condition.strategy() instanceof SourcingStrategy.Absolute absolute) {
            return Math.max(0, GlobalIndexPosition.toIndex(absolute.position()));
        }
        throw new UnsupportedOperationException("Unsupported UmaDB sourcing strategy: " + condition.strategy());
    }

    private static List<UmaDbClient.QueryItem> queryItems(EventsCondition condition) {
        return condition.criteria().flatten().stream()
                .map(UmaDbEventStorageEngine::queryItem)
                .toList();
    }

    private static UmaDbClient.QueryItem queryItem(EventCriterion criterion) {
        var types = criterion.types().stream()
                .map(QualifiedName::fullName)
                .toList();
        var tags = criterion.tags().stream()
                .map(tag -> tag.key() + "=" + tag.value())
                .toList();
        return new UmaDbClient.QueryItem(types, tags);
    }

    private static List<String> storedEventTags(StoredEvent event) {
        return event.tags().stream()
                .map(tag -> tag.key() + "=" + tag.value())
                .toList();
    }

    private static UmaDbClient.AppendCondition appendCondition(AppendCondition condition) {
        return new UmaDbClient.AppendCondition(
                queryItems(condition),
                conflictAfterPosition(condition.consistencyMarker())
        );
    }

    private static Long conflictAfterPosition(ConsistencyMarker marker) {
        var position = globalPosition(marker);
        if (position == null) {
            return null;
        }
        if (position == Long.MAX_VALUE) {
            return Long.MAX_VALUE;
        }
        return position <= 0 ? 0L : position - 1;
    }

    private static Long globalPosition(ConsistencyMarker marker) {
        if (marker == ConsistencyMarker.INFINITY) {
            return Long.MAX_VALUE;
        }
        try {
            return GlobalIndexConsistencyMarker.position(marker);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static boolean matches(UmaDbClient.SequencedStoredEvent sequencedEvent, EventsCondition condition) {
        var event = sequencedEvent.event();
        return condition.matches(new QualifiedName(event.eventType()), axonTags(event));
    }

    private static boolean isDeadlineExceeded(Throwable throwable) {
        var current = throwable;
        while (current != null) {
            if (current instanceof StatusRuntimeException statusException
                    && statusException.getStatus().getCode() == Status.Code.DEADLINE_EXCEEDED) {
                return true;
            }
            current = current.getCause();
        }
        return false;
    }

    private static Set<Tag> axonTags(StoredEvent event) {
        return event.tags().stream()
                .map(tag -> Tag.of(tag.key(), tag.value()))
                .collect(Collectors.toSet());
    }

    private static EventMessage toEventMessage(StoredEvent event) {
        return new GenericEventMessage(
                event.eventIdentifier(),
                new MessageType(event.eventType()),
                event.payload(),
                stringMetadata(event.metadata()),
                event.timestamp()
        );
    }

    private static Map<String, String> stringMetadata(Map<String, Object> metadata) {
        var result = new HashMap<String, String>();
        for (Map.Entry<String, Object> entry : metadata.entrySet()) {
            result.put(entry.getKey(), String.valueOf(entry.getValue()));
        }
        return result;
    }

    private static Context trackedContext(UmaDbClient.SequencedStoredEvent event) {
        var context = Context.empty();
        context = TrackingToken.addToContext(context, new GlobalSequenceTrackingToken(event.position() + 1));
        context = context.withResource(STORED_TAGS, axonTags(event.event()));
        return context;
    }

    private static SimpleEntry<EventMessage> trackedEntry(UmaDbClient.SequencedStoredEvent event) {
        return new SimpleEntry<>(toEventMessage(event.event()), trackedContext(event));
    }

    private static ConsistencyMarker afterCommitMarker(UmaDbClient.AppendResult result) {
        return new GlobalIndexConsistencyMarker(result.position() < 0 ? -1 : result.position() + 1);
    }

    private static Throwable appendException(AppendCondition condition, Throwable ex) {
        var cause = ex instanceof java.util.concurrent.CompletionException && ex.getCause() != null
                ? ex.getCause()
                : ex;
        if (cause instanceof UmaDbAppendConditionRejectedException) {
            return AppendEventsTransactionRejectedException.conflictingEventsDetected(condition.consistencyMarker());
        }
        return cause;
    }

    private record UmaDbAppendTransaction(
            UmaDbClient client,
            UmaDbClient.AppendRequest request,
            AppendCondition condition
    ) implements AppendTransaction<UmaDbClient.AppendResult> {
        @Override
        public CompletableFuture<UmaDbClient.AppendResult> commit() {
            return client.append(request)
                    .exceptionallyCompose(ex -> {
                        logger.debug(
                                "UmaDB append failed. failIfEventsMatch={}, after={}, error={}",
                                request.condition() == null ? List.of() : request.condition().failIfEventsMatch(),
                                request.condition() == null ? null : request.condition().after(),
                                ex.toString()
                        );
                        return CompletableFuture.failedFuture(appendException(condition, ex));
                    });
        }

        @Override
        public void rollback() {
            // No remote append happens before commit, so rollback has nothing to undo.
        }

        @Override
        public CompletableFuture<ConsistencyMarker> afterCommit(UmaDbClient.AppendResult result) {
            return CompletableFuture.completedFuture(afterCommitMarker(result));
        }
    }
}
