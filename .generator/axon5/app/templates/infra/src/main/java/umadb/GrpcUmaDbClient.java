package <%= rootPackage %>.infra.umadb;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.protobuf.ByteString;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import io.grpc.Metadata;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.stub.MetadataUtils;
import io.grpc.stub.ClientCallStreamObserver;
import io.grpc.stub.ClientResponseObserver;
import umadb.v1.DCBGrpc;
import umadb.v1.Umadb;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

public final class GrpcUmaDbClient implements UmaDbClient, UmaDbClient.StreamingHistory, AutoCloseable {
    private static final Metadata.Key<String> AUTHORIZATION =
            Metadata.Key.of("authorization", Metadata.ASCII_STRING_MARSHALLER);
    private static final String AXON_TIMESTAMP = "axon_timestamp";
    private static final String AXON_PAYLOAD_TYPE = "axon_payload_type";
    private static final int TRANSIENT_READ_ATTEMPTS = 50;
    private static final long TRANSIENT_READ_BACKOFF_MILLIS = 500L;

    private final ManagedChannel channel;
    private final DCBGrpc.DCBFutureStub stub;
    private final DCBGrpc.DCBBlockingStub blockingStub;
    private final UmaDbEventStorageProperties properties;
    private final ObjectMapper objectMapper;

    public GrpcUmaDbClient(UmaDbEventStorageProperties properties) {
        this(properties, new ObjectMapper().findAndRegisterModules());
    }

    public GrpcUmaDbClient(UmaDbEventStorageProperties properties, ObjectMapper objectMapper) {
        this.properties = properties;
        // Conflict trailers can include matching events. Bound them separately from message bodies.
        var channelBuilder = ManagedChannelBuilder.forTarget(properties.target())
                .maxInboundMetadataSize(128 * 1024);
        if (properties.plaintext()) {
            channelBuilder.usePlaintext();
        }
        this.channel = channelBuilder.build();
        var futureStub = DCBGrpc.newFutureStub(channel);
        var blockingStub = DCBGrpc.newBlockingStub(channel);
        if (!properties.apiKey().isBlank()) {
            var headers = new Metadata();
            headers.put(AUTHORIZATION, "Bearer " + properties.apiKey());
            var interceptor = MetadataUtils.newAttachHeadersInterceptor(headers);
            futureStub = futureStub.withInterceptors(interceptor);
            blockingStub = blockingStub.withInterceptors(interceptor);
        }
        this.stub = futureStub;
        this.blockingStub = blockingStub;
        this.objectMapper = objectMapper;
    }

    @Override
    public CompletableFuture<UmaDbClient.AppendResult> append(UmaDbClient.AppendRequest request) {
        var builder = Umadb.AppendRequest.newBuilder();
        for (StoredEvent event : request.events()) {
            builder.addEvents(toUmaDbEvent(event));
        }
        if (request.condition() != null) {
            builder.setCondition(toAppendCondition(request.condition()));
        }
        return toCompletableFuture(deadlineStub().append(builder.build()))
                .thenApply(response -> new UmaDbClient.AppendResult(response.getPosition()));
    }

    @Override
    public CompletableFuture<UmaDbClient.ReadResult> read(UmaDbClient.ReadRequest request) {
        return CompletableFuture.supplyAsync(() -> readCatchUp(request));
    }

    @Override
    public History history(ReadRequest request) {
        // Older servers may not advertise a snapshot. Fence BEFORE rereading, never after.
        return openSnapshot(request).orElseGet(() -> UmaDbClient.super.history(request));
    }

    @Override
    public java.util.Optional<History> openSnapshot(ReadRequest request) {
        if (request.limit() != null) throw new IllegalArgumentException("History requires an unlimited query");
        return java.util.Optional.ofNullable(retryTransientRead(() -> openHistory(request)));
    }

    private History openHistory(ReadRequest request) {
        var context = io.grpc.Context.current().withCancellation();
        var previous = context.attach();
        try {
            var responses = deadlineBlockingStub().read(toReadRequest(request));
            if (!responses.hasNext()) {
                context.close();
                return null;
            }
            var first = responses.next();
            if (!first.hasHead()) {
                context.close();
                return null;
            }
            long fence = first.getHead();
            if (fence < 0 || fence == Long.MAX_VALUE) throw new IllegalStateException("Invalid UmaDB history head");
            // Hold at most the current response and gRPC's bounded lookahead. Do not retry an
            // already exposed stream: the caller must discard partial state on any later failure.
            var cursor = new java.util.Spliterators.AbstractSpliterator<SequencedStoredEvent>(
                    Long.MAX_VALUE, java.util.Spliterator.ORDERED | java.util.Spliterator.NONNULL) {
                private java.util.Iterator<Umadb.SequencedEvent> batch = first.getEventsList().iterator();
                private long last = Math.max(0L, request.start()) - 1;
                @Override
                public boolean tryAdvance(java.util.function.Consumer<? super SequencedStoredEvent> action) {
                    try {
                        while (!batch.hasNext()) {
                            if (!responses.hasNext()) {
                                context.close();
                                return false;
                            }
                            var next = responses.next();
                            if (!next.hasHead() || next.getHead() != fence) {
                                throw new IllegalStateException("UmaDB history head changed during read");
                            }
                            batch = next.getEventsList().iterator();
                        }
                        var raw = batch.next();
                        if (raw.getPosition() <= last || raw.getPosition() > fence) {
                            throw new IllegalStateException("UmaDB history outside snapshot or out of order");
                        }
                        last = raw.getPosition();
                        action.accept(toSequencedStoredEvent(raw));
                        return true;
                    } catch (RuntimeException failure) {
                        context.close();
                        throw failure;
                    }
                }
            };
            return new History(fence, java.util.stream.StreamSupport.stream(cursor, false).onClose(context::close));
        } catch (RuntimeException failure) {
            context.close();
            throw failure;
        } finally {
            context.detach(previous);
        }
    }

    @Override
    public UmaDbClient.ReadResult readCatchUp(ReadRequest request) {
        return retryTransientRead(() -> {
            var responseIterator = deadlineBlockingStub().read(toReadRequest(request));
            var events = new ArrayList<UmaDbClient.SequencedStoredEvent>();
            while (responseIterator.hasNext()) {
                var response = responseIterator.next();
                for (Umadb.SequencedEvent event : response.getEventsList()) {
                    events.add(toSequencedStoredEvent(event));
                }
            }
            return new UmaDbClient.ReadResult(events);
        });
    }

    @Override
    public UmaDbClient.Subscription openSubscription(UmaDbClient.SubscribeRequest request) {
        var subscription = new GrpcSubscription();
        // Reuse the intercepted channel, including the API key, for the asynchronous stub.
        DCBGrpc.newStub(blockingStub.getChannel())
                .withDeadlineAfter(properties.requestTimeout().toMillis(), TimeUnit.MILLISECONDS)
                .subscribe(toSubscribeRequest(request), subscription);
        return subscription;
    }

    @Override
    public CompletableFuture<UmaDbClient.HeadResult> head() {
        return CompletableFuture.supplyAsync(() -> retryTransientRead(() -> {
            try {
                var response = deadlineBlockingStub().head(Umadb.HeadRequest.newBuilder().build());
                return new UmaDbClient.HeadResult(response.hasPosition() ? response.getPosition() : -1L);
            } catch (RuntimeException ex) {
                throw ex;
            }
        }));
    }

    @Override
    public void close() {
        channel.shutdown();
    }

    private DCBGrpc.DCBFutureStub deadlineStub() {
        return stub.withDeadlineAfter(properties.requestTimeout().toMillis(), TimeUnit.MILLISECONDS);
    }

    private DCBGrpc.DCBBlockingStub deadlineBlockingStub() {
        return blockingStub.withDeadlineAfter(properties.requestTimeout().toMillis(), TimeUnit.MILLISECONDS);
    }

    private static <T> T retryTransientRead(TransientOperation<T> operation) {
        RuntimeException lastFailure = null;
        for (int attempt = 1; attempt <= TRANSIENT_READ_ATTEMPTS; attempt++) {
            try {
                return operation.execute();
            } catch (RuntimeException ex) {
                if (!isTransientGrpcFailure(ex)) {
                    throw ex;
                }
                lastFailure = ex;
                if (attempt == TRANSIENT_READ_ATTEMPTS) {
                    break;
                }
                sleepBeforeRetry();
            }
        }
        throw lastFailure;
    }

    private static boolean isTransientGrpcFailure(Throwable ex) {
        var cause = ex;
        while (cause != null) {
            if (cause instanceof StatusRuntimeException statusException) {
                var code = statusException.getStatus().getCode();
                return code == Status.Code.UNAVAILABLE || code == Status.Code.DEADLINE_EXCEEDED;
            }
            cause = cause.getCause();
        }
        return false;
    }

    private static void sleepBeforeRetry() {
        try {
            Thread.sleep(TRANSIENT_READ_BACKOFF_MILLIS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Interrupted while retrying transient UmaDB read failure", interrupted);
        }
    }

    @FunctionalInterface
    private interface TransientOperation<T> {
        T execute();
    }

    private UmaDbClient.ReadResult toReadResult(Umadb.SubscribeResponse response) {
        var events = new ArrayList<UmaDbClient.SequencedStoredEvent>();
        for (Umadb.SequencedEvent event : response.getEventsList()) {
            events.add(toSequencedStoredEvent(event));
        }
        return new UmaDbClient.ReadResult(events);
    }

    private record Delivery(Umadb.SubscribeResponse response, Throwable failure) {}

    private final class GrpcSubscription implements UmaDbClient.Subscription,
            ClientResponseObserver<Umadb.SubscribeRequest, Umadb.SubscribeResponse> {
        // One requested message plus a possible terminal signal. Never block a gRPC transport thread.
        private final ArrayBlockingQueue<Delivery> deliveries = new ArrayBlockingQueue<>(2);
        private ClientCallStreamObserver<Umadb.SubscribeRequest> call;

        @Override
        public void beforeStart(ClientCallStreamObserver<Umadb.SubscribeRequest> stream) {
            stream.disableAutoRequestWithInitial(0);
            call = stream;
        }

        @Override
        public void onNext(Umadb.SubscribeResponse response) {
            deliveries.add(new Delivery(response, null));
        }

        @Override
        public void onError(Throwable failure) {
            deliveries.add(new Delivery(null, failure));
        }

        @Override
        public void onCompleted() {
            deliveries.add(new Delivery(null, null));
        }

        @Override
        public UmaDbClient.ReadResult nextBatch() {
            var delivery = deliveries.poll();
            if (delivery == null) {
                call.request(1);
                try {
                    delivery = deliveries.take();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw Status.CANCELLED.withCause(interrupted).asRuntimeException();
                }
            }
            if (delivery.failure() != null) {
                throw Status.fromThrowable(delivery.failure()).asRuntimeException();
            }
            return delivery.response() == null ? new UmaDbClient.ReadResult(List.of()) : toReadResult(delivery.response());
        }

        @Override
        public void close() {
            call.cancel("UmaDB subscription closed", null);
        }
    }

    private Umadb.AppendCondition toAppendCondition(UmaDbClient.AppendCondition condition) {
        var builder = Umadb.AppendCondition.newBuilder();
        if (!condition.failIfEventsMatch().isEmpty()) {
            builder.setFailIfEventsMatch(toQuery(condition.failIfEventsMatch()));
        }
        if (condition.after() != null && condition.after() >= 0) {
            builder.setAfter(condition.after());
        }
        return builder.build();
    }

    private Umadb.ReadRequest toReadRequest(UmaDbClient.ReadRequest request) {
        var builder = Umadb.ReadRequest.newBuilder()
                .setStart(Math.max(0, request.start()))
                .setBatchSize(request.batchSize())
                .setBackwards(false);
        if (request.limit() != null) {
            builder.setLimit(request.limit());
        }
        if (!request.queryItems().isEmpty()) {
            builder.setQuery(toQuery(request.queryItems()));
        }
        return builder.build();
    }

    private Umadb.SubscribeRequest toSubscribeRequest(UmaDbClient.SubscribeRequest request) {
        var builder = Umadb.SubscribeRequest.newBuilder()
                .setBatchSize(request.batchSize());
        if (request.after() >= 0) {
            builder.setAfter(request.after());
        }
        if (!request.queryItems().isEmpty()) {
            builder.setQuery(toQuery(request.queryItems()));
        }
        return builder.build();
    }

    private Umadb.Query toQuery(List<UmaDbClient.QueryItem> items) {
        var query = Umadb.Query.newBuilder();
        for (UmaDbClient.QueryItem item : items) {
            var queryItem = Umadb.QueryItem.newBuilder()
                    .addAllTypes(item.types())
                    .addAllTags(item.tags())
                    .build();
            query.addItems(queryItem);
        }
        return query.build();
    }

    private Umadb.Event toUmaDbEvent(StoredEvent event) {
        var builder = Umadb.Event.newBuilder()
                .setEventType(event.eventType())
                .setUuid(event.eventIdentifier())
                .setData(ByteString.copyFrom(serializePayload(event.payload())));

        for (StoredEventTag tag : event.tags()) {
            builder.addTags(tag.key() + "=" + tag.value());
        }
        var metadata = new HashMap<String, Object>(event.metadata());
        metadata.putIfAbsent(AXON_TIMESTAMP, event.timestamp().toString());
        metadata.putIfAbsent(AXON_PAYLOAD_TYPE, event.payload().getClass().getName());
        for (Map.Entry<String, Object> entry : metadata.entrySet()) {
            builder.addMetadata(metadata(entry.getKey(), String.valueOf(entry.getValue())));
        }
        return builder.build();
    }

    private UmaDbClient.SequencedStoredEvent toSequencedStoredEvent(Umadb.SequencedEvent sequencedEvent) {
        var event = sequencedEvent.getEvent();
        var metadata = new HashMap<String, Object>();
        for (Umadb.MetadataEntry entry : event.getMetadataList()) {
            metadata.put(entry.getKey(), entry.getValue());
        }
        var tags = new ArrayList<StoredEventTag>();
        for (String tag : event.getTagsList()) {
            var separator = tag.indexOf('=');
            if (separator > 0) {
                tags.add(new StoredEventTag(tag.substring(0, separator), tag.substring(separator + 1)));
            }
        }
        var timestamp = Instant.parse(String.valueOf(metadata.getOrDefault(AXON_TIMESTAMP, Instant.EPOCH.toString())));
        var payload = deserializePayload(event.getData().toByteArray(), event.getEventType(), metadata);
        var storedEvent = new StoredEvent(
                event.getUuid(),
                event.getEventType(),
                timestamp,
                metadata,
                payload,
                tags
        );
        return new UmaDbClient.SequencedStoredEvent(sequencedEvent.getPosition(), storedEvent);
    }

    private Object deserializePayload(byte[] data, String eventType, Map<String, Object> metadata) {
        var payloadType = String.valueOf(metadata.getOrDefault(AXON_PAYLOAD_TYPE, eventType));
        try {
            return objectMapper.readValue(data, Class.forName(payloadType));
        } catch (Exception ignored) {
            try {
                return objectMapper.readValue(data, Object.class);
            } catch (Exception ex) {
                throw new IllegalStateException("Unable to deserialize Axon event payload from UmaDB", ex);
            }
        }
    }

    private byte[] serializePayload(Object payload) {
        try {
            return objectMapper.writeValueAsBytes(payload);
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException("Unable to serialize Axon event payload for UmaDB", ex);
        }
    }

    private static Umadb.MetadataEntry metadata(String key, String value) {
        return Umadb.MetadataEntry.newBuilder()
                .setKey(key)
                .setValue(value)
                .build();
    }

    private static <T> CompletableFuture<T> toCompletableFuture(ListenableFuture<T> listenableFuture) {
        var completableFuture = new CompletableFuture<T>();
        listenableFuture.addListener(() -> {
            try {
                completableFuture.complete(listenableFuture.get());
            } catch (Exception ex) {
                completableFuture.completeExceptionally(mapException(ex));
            }
        }, Runnable::run);
        return completableFuture;
    }

    private static Throwable mapException(Exception ex) {
        var cause = ex.getCause() == null ? ex : ex.getCause();
        if (cause instanceof StatusRuntimeException statusException && isConditionFailure(statusException)) {
            return new UmaDbAppendConditionRejectedException(statusException);
        }
        return cause;
    }

    private static boolean isConditionFailure(StatusRuntimeException exception) {
        var code = exception.getStatus().getCode();
        return code == Status.Code.ABORTED
                || code == Status.Code.ALREADY_EXISTS
                || code == Status.Code.FAILED_PRECONDITION;
    }
}
