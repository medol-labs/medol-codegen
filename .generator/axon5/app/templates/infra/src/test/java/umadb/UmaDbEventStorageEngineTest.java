package <%= rootPackage %>.infra.umadb;

import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import org.axonframework.eventsourcing.eventstore.AppendCondition;
import org.axonframework.eventsourcing.eventstore.AppendEventsTransactionRejectedException;
import org.axonframework.eventsourcing.eventstore.ConsistencyMarker;
import org.axonframework.eventsourcing.eventstore.EventStorageEngine.AppendTransaction;
import org.axonframework.eventsourcing.eventstore.GlobalIndexConsistencyMarker;
import org.axonframework.eventsourcing.eventstore.SourcingCondition;
import org.axonframework.eventsourcing.eventstore.TaggedEventMessage;
import org.axonframework.messaging.core.MessageType;
import org.axonframework.messaging.eventhandling.EventMessage;
import org.axonframework.messaging.eventhandling.GenericEventMessage;
import org.axonframework.messaging.eventhandling.processing.streaming.token.GlobalSequenceTrackingToken;
import org.axonframework.messaging.eventhandling.processing.streaming.token.TrackingToken;
import org.axonframework.messaging.eventstreaming.EventCriteria;
import org.axonframework.messaging.eventstreaming.StreamingCondition;
import org.axonframework.messaging.eventstreaming.Tag;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

class UmaDbEventStorageEngineTest {
    private static final Instant NOW = Instant.parse("2026-07-14T00:00:00Z");

    @Test
    void appendPassesDcbConditionAndTagsToUmaDb() {
        var client = new RecordingUmaDbClient();
        var engine = engine(client);
        var condition = AppendCondition
                .withCriteria(EventCriteria.havingTags(Tag.of("Order", "order-1")))
                .withMarker(new GlobalIndexConsistencyMarker(3));

        var marker = commit(engine.appendEvents(condition, null, List.of(tagged("created", "OrderCreated", "Order", "order-1"))).join());

        assertEquals(2L, client.appendRequest.condition().after());
        assertEquals(List.of("Order=order-1"), client.appendRequest.condition().failIfEventsMatch().getFirst().tags());
        assertEquals(1L, GlobalIndexConsistencyMarker.position(marker));
        var appended = client.appendRequest.events().getFirst();
        assertEquals(List.of(new StoredEventTag("Order", "order-1")), appended.tags());
        assertFalse(appended.metadata().containsKey("axon_aggregate_id"));
        assertFalse(appended.metadata().containsKey("axon_aggregate_type"));
        assertFalse(appended.metadata().containsKey("axon_aggregate_sequence"));
    }

    @Test
    void appendPassesZeroConsistencyMarkerToUmaDb() {
        var client = new RecordingUmaDbClient();
        var engine = engine(client);
        var condition = AppendCondition
                .withCriteria(EventCriteria.havingTags(Tag.of("Order", "order-1")))
                .withMarker(new GlobalIndexConsistencyMarker(0));

        commit(engine.appendEvents(condition, null, List.of(tagged("created", "OrderCreated", "Order", "order-1"))).join());

        assertEquals(0L, client.appendRequest.condition().after());
        assertEquals(List.of("Order=order-1"), client.appendRequest.condition().failIfEventsMatch().getFirst().tags());
    }

    @Test
    void appendAllowsMultipleDcbTagsPerEvent() {
        var client = new RecordingUmaDbClient();
        var engine = engine(client);

        commit(engine.appendEvents(
                AppendCondition.none(),
                null,
                List.of(tagged(
                        "dictionary-registered",
                        "DictionaryRegistered",
                        Set.of(Tag.of("dictionaryId", "dict-1"), Tag.of("dictionaryCode", "RUNTIME_CONNECTIVITY_MODE"))
                ))
        ).join());

        var storedTags = client.appendRequest.events().getFirst().tags().stream()
                .map(tag -> tag.key() + "=" + tag.value())
                .sorted()
                .toList();
        assertEquals(List.of("dictionaryCode=RUNTIME_CONNECTIVITY_MODE", "dictionaryId=dict-1"), storedTags);
    }

    @Test
    void appendConditionRejectionBecomesAxonConflict() {
        var client = new RecordingUmaDbClient();
        client.appendFailure = new UmaDbAppendConditionRejectedException(new RuntimeException("conflict"));
        var engine = engine(client);
        var condition = AppendCondition.withCriteria(EventCriteria.havingTags(Tag.of("Order", "order-1")));

        var thrown = assertThrowsCompletion(() ->
                engine.appendEvents(condition, null, List.of(tagged("created", "OrderCreated", "Order", "order-1"))).join().commit().join()
        );

        assertInstanceOf(AppendEventsTransactionRejectedException.class, thrown);
    }

    @Test
    void appendInfinityConsistencyMarkerChecksAfterMaximumPosition() {
        var client = new RecordingUmaDbClient();
        var engine = engine(client);
        var condition = AppendCondition.withCriteria(EventCriteria.havingTags(Tag.of("Order", "order-1")))
                .withMarker(ConsistencyMarker.INFINITY);

        commit(engine.appendEvents(condition, null, List.of(tagged("created", "OrderCreated", "Order", "order-1"))).join());

        assertEquals(Long.MAX_VALUE, client.appendRequest.condition().after());
    }

    @Test
    void appendWritesOnlyWhenTransactionCommits() {
        var client = new RecordingUmaDbClient();
        var engine = engine(client);

        var rolledBack = engine.appendEvents(
                AppendCondition.none(),
                null,
                List.of(tagged("rolled-back", "OrderCreated", "Order", "order-1"))
        ).join();
        assertNull(client.appendRequest);

        rolledBack.rollback();
        assertNull(client.appendRequest);

        var committed = engine.appendEvents(
                AppendCondition.none(),
                null,
                List.of(tagged("committed", "OrderCreated", "Order", "order-1"))
        ).join();
        commit(committed);

        assertEquals("committed", client.appendRequest.events().getFirst().eventIdentifier());
    }

    @Test
    void sourceAddsTrackingContextFromUmaDbPosition() {
        var client = new RecordingUmaDbClient();
        client.events.add(new UmaDbClient.SequencedStoredEvent(
                7,
                stored("stored", "OrderCreated", Map.of(), "Order", "order-1")
        ));
        client.events.add(new UmaDbClient.SequencedStoredEvent(
                9,
                stored("unrelated", "OrderCreated", Map.of(), "Order", "order-2")
        ));
        var stream = engine(client).source(SourcingCondition.conditionFor(EventCriteria.havingTags(Tag.of("Order", "order-1"))));

        var entry = stream.next().orElseThrow();
        var token = TrackingToken.fromContext(entry).orElseThrow();
        var terminal = stream.next().orElseThrow();
        var marker = terminal.getResource(ConsistencyMarker.RESOURCE_KEY);

        assertNull(client.readRequest.limit());
        assertEquals(16, client.readRequest.batchSize());
        assertEquals("stored", entry.message().identifier());
        assertEquals(8L, token.position().orElseThrow());
        assertFalse(entry.containsResource(ConsistencyMarker.RESOURCE_KEY));
        assertEquals(10L, GlobalIndexConsistencyMarker.position(marker));
    }

    private static umadb.v1.Umadb.ReadResponse response(long head, long... positions) {
        var result = umadb.v1.Umadb.ReadResponse.newBuilder().setHead(head);
        for (long pos : positions) {
            result.addEvents(umadb.v1.Umadb.SequencedEvent.newBuilder().setPosition(pos)
                    .setEvent(umadb.v1.Umadb.Event.newBuilder().setUuid("id-" + pos)
                            .setEventType("java.lang.String").addTags("Order=order-1")
                            .setData(com.google.protobuf.ByteString.copyFromUtf8("\"test\""))));
        }
        return result.build();
    }

    private static void withServer(umadb.v1.DCBGrpc.DCBImplBase service,
                                   java.util.function.Consumer<UmaDbEventStorageEngine> check) throws Exception {
        var server = io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder
                .forAddress(new java.net.InetSocketAddress("127.0.0.1", 0)).addService(service).build().start();
        var properties = new UmaDbEventStorageProperties("127.0.0.1:" + server.getPort(), true, "", 2,
                Duration.ofSeconds(10), 2);
        try (var client = new GrpcUmaDbClient(properties)) {
            check.accept(new UmaDbEventStorageEngine(properties, client));
        } finally {
            server.shutdownNow();
        }
    }

    @Test
    void historyUsesOneSnapshotAndCancelsEarlyClose() throws Exception {
        var reads = new AtomicInteger();
        var cancelled = new CountDownLatch(1);
        withServer(new umadb.v1.DCBGrpc.DCBImplBase() {
            public void read(umadb.v1.Umadb.ReadRequest request,
                             io.grpc.stub.StreamObserver<umadb.v1.Umadb.ReadResponse> out) {
                if (request.hasLimit() || !request.hasQuery()) {
                    out.onError(Status.INVALID_ARGUMENT.asRuntimeException());
                    return;
                }
                boolean partial = reads.incrementAndGet() == 2;
                if (partial) ((io.grpc.stub.ServerCallStreamObserver<?>) out).setOnCancelHandler(cancelled::countDown);
                out.onNext(response(15, 2, 5));
                if (partial) return;
                out.onNext(response(15, 8));
                out.onCompleted();
            }
        }, engine -> {
            var condition = SourcingCondition.conditionFor(EventCriteria.havingTags(Tag.of("Order", "order-1")));
            var stream = engine.source(condition);
            try {
                for (long pos : List.of(2L, 5L, 8L)) {
                    assertEquals("id-" + pos, stream.next().orElseThrow().message().identifier());
                }
                assertEquals(16, GlobalIndexConsistencyMarker.position(
                        stream.next().orElseThrow().getResource(ConsistencyMarker.RESOURCE_KEY)));
            } finally { stream.close(); }
            var partial = engine.source(condition);
            try { assertEquals("id-2", partial.next().orElseThrow().message().identifier()); }
            finally { partial.close(); }
        });
        assertEquals(2, reads.get());
        assertTrue(cancelled.await(3, TimeUnit.SECONDS));
    }

    @Test
    void sparseCatchUpUsesOneReadAndOnlyAdvancesReconnectCursorOnEof() throws Exception {
        checkCatchUp(false);
        checkCatchUp(true);
    }

    private void checkCatchUp(boolean interrupted) throws Exception {
        var reads = new AtomicInteger();
        var subscriptions = new CopyOnWriteArrayList<Long>();
        withServer(new umadb.v1.DCBGrpc.DCBImplBase() {
            public void subscribe(umadb.v1.Umadb.SubscribeRequest request,
                                  io.grpc.stub.StreamObserver<umadb.v1.Umadb.SubscribeResponse> out) {
                subscriptions.add(request.getAfter());
                if (subscriptions.size() == 1) out.onCompleted();
            }
            public void read(umadb.v1.Umadb.ReadRequest request,
                             io.grpc.stub.StreamObserver<umadb.v1.Umadb.ReadResponse> out) {
                reads.incrementAndGet();
                out.onNext(response(50, 4, 6));
                out.onNext(response(50, 13, 17));
                out.onNext(response(50, 25));
                if (interrupted) out.onError(Status.DEADLINE_EXCEEDED.asRuntimeException());
                else out.onCompleted();
            }
        }, engine -> {
            var stream = engine.stream(StreamingCondition.conditionFor(new GlobalSequenceTrackingToken(4),
                    EventCriteria.havingTags(Tag.of("Order", "order-1"))));
            try {
                for (long pos : interrupted ? List.of(4L, 6L, 13L, 17L) : List.of(4L, 6L, 13L, 17L, 25L)) {
                    var event = awaitNext(stream);
                    assertEquals("id-" + pos, event.message().identifier());
                    assertEquals(pos + 1, TrackingToken.fromContext(event).orElseThrow().position().orElseThrow());
                }
                long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
                while (subscriptions.size() < 2 && System.nanoTime() < until) {
                    java.util.concurrent.locks.LockSupport.parkNanos(10000000);
                }
                assertTrue(stream.next().isEmpty());
                assertEquals(List.of(3L, interrupted ? 17L : 50L), subscriptions);
                assertEquals(1, reads.get());
            } finally { stream.close(); }
        });
    }

    @Test
    void inconsistentSnapshotNeverYieldsTerminalMarker() throws Exception {
        withServer(new umadb.v1.DCBGrpc.DCBImplBase() {
            public void read(umadb.v1.Umadb.ReadRequest request,
                             io.grpc.stub.StreamObserver<umadb.v1.Umadb.ReadResponse> out) {
                out.onNext(response(15, 2, 5));
                out.onNext(response(16, 8));
                out.onCompleted();
            }
        }, engine -> {
            var stream = engine.source(SourcingCondition.conditionFor(EventCriteria.havingTags(Tag.of("Order", "order-1"))));
            try {
                var failure = org.junit.jupiter.api.Assertions.assertThrows(RuntimeException.class, () -> {
                    var next = stream.next();
                    while (next.isPresent()) {
                        assertFalse(next.get().containsResource(ConsistencyMarker.RESOURCE_KEY));
                        next = stream.next();
                    }
                    stream.error().ifPresent(error -> { throw new IllegalStateException(error); });
                });
                assertTrue(failure.toString().contains("history head changed"));
            } finally { stream.close(); }
        });
    }

    @Test
    void legacyHistoryFencesConcurrentAppends() {
        RecordingUmaDbClient client = new RecordingUmaDbClient() {
            public CompletableFuture<HeadResult> head() {
                return CompletableFuture.completedFuture(new HeadResult(4));
            }
        };
        client.events.add(new UmaDbClient.SequencedStoredEvent(4, stored("before", "A", Map.of(), "Order", "1")));
        client.events.add(new UmaDbClient.SequencedStoredEvent(5, stored("after", "A", Map.of(), "Order", "1")));
        var stream = engine(client).source(SourcingCondition.conditionFor(EventCriteria.havingTags(Tag.of("Order", "1"))));
        try {
            assertEquals("before", stream.next().orElseThrow().message().identifier());
            assertEquals(5, GlobalIndexConsistencyMarker.position(
                    stream.next().orElseThrow().getResource(ConsistencyMarker.RESOURCE_KEY)));
            assertTrue(stream.next().isEmpty());
        } finally { stream.close(); }
    }

    @Test
    void closingIdleStreamCancelsGrpcBeforeDeadline() throws Exception {
        var subscribed = new CountDownLatch(1);
        var cancelled = new CountDownLatch(1);
        var service = new umadb.v1.DCBGrpc.DCBImplBase() {
            @Override
            public void subscribe(umadb.v1.Umadb.SubscribeRequest request,
                                  io.grpc.stub.StreamObserver<umadb.v1.Umadb.SubscribeResponse> observer) {
                var response = (io.grpc.stub.ServerCallStreamObserver<umadb.v1.Umadb.SubscribeResponse>) observer;
                response.setOnCancelHandler(cancelled::countDown);
                subscribed.countDown();
            }
        };
        var server = io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder
                .forAddress(new java.net.InetSocketAddress("127.0.0.1", 0)).addService(service).build().start();
        var properties = new UmaDbEventStorageProperties("127.0.0.1:" + server.getPort(), true, "", 8,
                Duration.ofSeconds(30), 2);
        try (var transport = new GrpcUmaDbClient(properties)) {
            var stream = new UmaDbEventStorageEngine(properties, transport).stream(StreamingCondition.conditionFor(
                    new GlobalSequenceTrackingToken(4), EventCriteria.havingTags(Tag.of("Order", "order-1"))));
            try {
                assertTrue(stream.next().isEmpty());
                assertTrue(subscribed.await(5, TimeUnit.SECONDS));
            } finally {
                stream.close();
            }
            assertTrue(cancelled.await(3, TimeUnit.SECONDS));
        } finally {
            server.shutdownNow();
        }
    }

    @Test
    void oversizedBatchWaitsForDemandAndCloseReleasesFullReader() throws Exception {
        var reader = new AtomicReference<Thread>();
        var batchSize = new AtomicInteger();
        var pulls = new AtomicInteger();
        var closed = new AtomicInteger();
        var allow = new CountDownLatch(1);
        var ready = new CountDownLatch(1);
        var pulledAgain = new CountDownLatch(1);
        var client = new RecordingUmaDbClient() {
            @Override
            public Subscription openSubscription(SubscribeRequest request) {
                reader.set(Thread.currentThread());
                batchSize.set(request.batchSize());
                return new Subscription() {
                    @Override
                    public ReadResult nextBatch() {
                        if (pulls.incrementAndGet() > 1) pulledAgain.countDown();
                        try {
                            allow.await();
                        } catch (InterruptedException ex) {
                            throw new IllegalStateException(ex);
                        }
                        return new ReadResult(java.util.stream.LongStream.of(4, 5, 5, 6, 7, 8, 9, 10)
                                .mapToObj(i -> new SequencedStoredEvent(i,
                                        stored("id-" + i, "OrderCreated", Map.of(), "Order", "order-1")))
                                .toList());
                    }

                    @Override
                    public void close() {
                        closed.incrementAndGet();
                    }
                };
            }
        };
        var engine = new UmaDbEventStorageEngine(
                new UmaDbEventStorageProperties("localhost:50051", true, "", 16, Duration.ofSeconds(1), 2), client);
        var stream = engine.stream(StreamingCondition.conditionFor(new GlobalSequenceTrackingToken(4),
                EventCriteria.havingTags(Tag.of("Order", "order-1"))));
        try {
            stream.setCallback(ready::countDown);
            assertTrue(stream.next().isEmpty());
            allow.countDown();
            assertTrue(ready.await(3, TimeUnit.SECONDS));
            assertTrue(reader.get().isVirtual());
            assertEquals(2, batchSize.get());
            assertFalse(pulledAgain.await(100, TimeUnit.MILLISECONDS));
            for (long i = 4; i <= 7; i++) {
                var entry = awaitNext(stream);
                assertEquals("id-" + i, entry.message().identifier());
                assertEquals(i + 1, TrackingToken.fromContext(entry).orElseThrow().position().orElseThrow());
            }
            assertEquals(1, pulls.get());
        } finally {
            stream.close();
        }
        assertTrue(reader.get().join(Duration.ofSeconds(3)));
        assertEquals(1, closed.get());
    }

    @Test
    void catchUpResumesAfterQueuedEventsBeforeConsumerDrains() throws Exception {
        var allow = new CountDownLatch(1);
        var caughtUp = new CountDownLatch(1);
        var client = new RecordingUmaDbClient() {
            @Override
            public Subscription openSubscription(SubscribeRequest request) {
                return new Subscription() {
                    boolean first = true;
                    public ReadResult nextBatch() {
                        if (!first) throw Status.DEADLINE_EXCEEDED.asRuntimeException();
                        first = false;
                        try {
                            allow.await();
                        } catch (InterruptedException ex) {
                            throw new IllegalStateException(ex);
                        }
                        return new ReadResult(List.of(new SequencedStoredEvent(7,
                                stored("queued", "OrderCreated", Map.of(), "Order", "order-1"))));
                    }
                    public void close() {}
                };
            }

            @Override
            public CompletableFuture<ReadResult> read(ReadRequest request) {
                var result = super.read(request);
                caughtUp.countDown();
                return result;
            }
        };
        RecordingUmaDbClient recording = client;
        recording.events.add(new UmaDbClient.SequencedStoredEvent(8,
                stored("recovered", "OrderCreated", Map.of(), "Order", "order-1")));
        var engine = new UmaDbEventStorageEngine(
                new UmaDbEventStorageProperties("localhost:50051", true, "", 1, Duration.ofSeconds(1), 2), client);
        var stream = engine.stream(StreamingCondition.conditionFor(new GlobalSequenceTrackingToken(4),
                EventCriteria.havingTags(Tag.of("Order", "order-1"))));
        try {
            assertTrue(stream.next().isEmpty());
            allow.countDown();
            assertTrue(caughtUp.await(3, TimeUnit.SECONDS));
            assertEquals(8L, recording.readRequest.start());
            assertEquals(1, recording.readRequest.limit());
            assertEquals("queued", awaitNext(stream).message().identifier());
            assertEquals("recovered", awaitNext(stream).message().identifier());
        } finally {
            stream.close();
        }
    }

    @Test
    void streamUsesUmaDbSubscribeAndWakesWhenSubscribedBatchArrives() throws Exception {
        var client = new RecordingUmaDbClient();
        client.events.add(new UmaDbClient.SequencedStoredEvent(
                10,
                stored("streamed", "OrderCreated", Map.of(), "Order", "order-1")
        ));
        var stream = engine(client).stream(StreamingCondition.conditionFor(
                new GlobalSequenceTrackingToken(4),
                EventCriteria.havingTags(Tag.of("Order", "order-1"))
        ));
        try {
            var notified = new CountDownLatch(1);
            stream.setCallback(notified::countDown);
            var entry = awaitNext(stream);

            assertEquals(3L, client.subscribeRequest.after());
            assertTrue(notified.await(3, TimeUnit.SECONDS));
            assertEquals("streamed", entry.message().identifier());
            assertEquals(11L, TrackingToken.fromContext(entry).orElseThrow().position().orElseThrow());
        } finally {
            stream.close();
        }
    }

    @Test
    void streamReadsCatchUpAndWakesWhenUmaDbSubscribeDeadlineExpires() {
        var client = new RecordingUmaDbClient();
        client.events.add(new UmaDbClient.SequencedStoredEvent(
                10,
                stored("catch-up", "OrderCreated", Map.of(), "Order", "order-1")
        ));
        client.subscribeFailure = new StatusRuntimeException(Status.DEADLINE_EXCEEDED);
        var stream = engine(client).stream(StreamingCondition.conditionFor(
                new GlobalSequenceTrackingToken(4),
                EventCriteria.havingTags(Tag.of("Order", "order-1"))
        ));
        try {
            var entry = awaitNext(stream);

            assertEquals(3L, client.subscribeRequest.after());
            assertEquals(4L, client.readRequest.start());
            assertEquals("catch-up", entry.message().identifier());
        } finally {
            stream.close();
        }
    }

    @Test
    void streamWakesAfterEventArrivesLater() throws Exception {
        var client = new RecordingUmaDbClient();
        client.subscriptionCompletesWhenEmpty = true;
        var stream = engine(client).stream(StreamingCondition.conditionFor(
                new GlobalSequenceTrackingToken(4),
                EventCriteria.havingTags(Tag.of("Order", "order-1"))
        ));
        try {
            var notified = new CountDownLatch(1);
            stream.setCallback(notified::countDown);
            assertTrue(stream.next().isEmpty());
            assertTrue(client.reopened.await(3, TimeUnit.SECONDS));
            client.events.add(new UmaDbClient.SequencedStoredEvent(
                    10,
                    stored("later", "OrderCreated", Map.of(), "Order", "order-1")
            ));

            var entry = awaitNext(stream);

            assertTrue(notified.await(3, TimeUnit.SECONDS));
            assertEquals("later", entry.message().identifier());
        } finally {
            stream.close();
        }
    }

    @Test
    void firstAndLatestTokenUseDcbGlobalPositions() {
        var client = new RecordingUmaDbClient();
        client.events.add(new UmaDbClient.SequencedStoredEvent(
                0,
                stored("first", "OrderCreated", Map.of(), "Order", "order-1")
        ));
        client.events.add(new UmaDbClient.SequencedStoredEvent(
                5,
                stored("latest", "OrderConfirmed", Map.of(), "Order", "order-1")
        ));
        var engine = engine(client);

        assertEquals(0L, engine.firstToken().join().position().orElseThrow());
        assertEquals(6L, engine.latestToken().join().position().orElseThrow());
    }

    private static UmaDbEventStorageEngine engine(UmaDbClient client) {
        return new UmaDbEventStorageEngine(
                UmaDbEventStorageProperties.of("localhost:50051", true, "", 16, Duration.ofSeconds(1)),
                client
        );
    }

    private static TaggedEventMessage<EventMessage> tagged(String identifier, String eventType, String tagKey, String tagValue) {
        return new TestTaggedEventMessage(event(identifier, eventType), Set.of(Tag.of(tagKey, tagValue)));
    }

    private static TaggedEventMessage<EventMessage> tagged(String identifier, String eventType, Set<Tag> tags) {
        return new TestTaggedEventMessage(event(identifier, eventType), tags);
    }

    private static EventMessage event(String identifier, String eventType) {
        return new GenericEventMessage(
                identifier,
                new MessageType(eventType),
                Map.of("id", identifier),
                Map.of(),
                NOW
        );
    }

    private static StoredEvent stored(String identifier, String eventType, Map<String, Object> metadata, String tagKey, String tagValue) {
        return new StoredEvent(
                identifier,
                eventType,
                NOW,
                metadata,
                Map.of("id", identifier),
                List.of(new StoredEventTag(tagKey, tagValue))
        );
    }

    @SuppressWarnings("unchecked")
    private static ConsistencyMarker commit(AppendTransaction<?> transaction) {
        var typed = (AppendTransaction<UmaDbClient.AppendResult>) transaction;
        var result = typed.commit().join();
        return typed.afterCommit(result).join();
    }

    private static Throwable assertThrowsCompletion(Runnable runnable) {
        try {
            runnable.run();
        } catch (CompletionException ex) {
            return ex.getCause();
        }
        return fail("Expected CompletionException");
    }

    private static org.axonframework.messaging.core.MessageStream.Entry<EventMessage> awaitNext(
            org.axonframework.messaging.core.MessageStream<EventMessage> stream
    ) {
        var deadline = System.currentTimeMillis() + 2_000L;
        while (System.currentTimeMillis() < deadline) {
            var next = stream.next();
            if (next.isPresent()) {
                return next.get();
            }
            try {
                Thread.sleep(25L);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        return fail("Expected next event from UmaDB stream");
    }

    private record TestTaggedEventMessage(
            EventMessage event,
            Set<Tag> tags
    ) implements TaggedEventMessage<EventMessage> {
        @Override
        public TaggedEventMessage<EventMessage> updateTags(java.util.function.Function<Set<Tag>, Set<Tag>> updater) {
            return new TestTaggedEventMessage(event, updater.apply(tags));
        }
    }

    private static class RecordingUmaDbClient implements UmaDbClient {
        private final List<UmaDbClient.SequencedStoredEvent> events = new CopyOnWriteArrayList<>();
        private AppendRequest appendRequest;
        private ReadRequest readRequest;
        private SubscribeRequest subscribeRequest;
        private RuntimeException appendFailure;
        private RuntimeException readFailure;
        private RuntimeException subscribeFailure;
        private boolean subscriptionCompletesWhenEmpty;
        private final CountDownLatch reopened = new CountDownLatch(2);

        @Override
        public CompletableFuture<AppendResult> append(AppendRequest request) {
            appendRequest = request;
            if (appendFailure != null) {
                return CompletableFuture.failedFuture(appendFailure);
            }
            var position = events.isEmpty() ? -1 : events.getLast().position();
            for (StoredEvent event : request.events()) {
                events.add(new UmaDbClient.SequencedStoredEvent(++position, event));
            }
            return CompletableFuture.completedFuture(new AppendResult(position));
        }

        @Override
        public CompletableFuture<ReadResult> read(ReadRequest request) {
            if (readRequest == null) readRequest = request;
            if (readFailure != null) {
                return CompletableFuture.failedFuture(readFailure);
            }
            return CompletableFuture.completedFuture(new ReadResult(selectAfter(request.start() - 1, request.limit(), request.queryItems())));
        }

        @Override
        public Subscription openSubscription(SubscribeRequest request) {
            reopened.countDown();
            if (subscribeRequest == null) subscribeRequest = request;
            if (subscribeFailure != null) {
                throw subscribeFailure;
            }
            return new RecordingSubscription(request);
        }

        @Override
        public CompletableFuture<HeadResult> head() {
            var position = events.isEmpty() ? -1 : events.getLast().position();
            return CompletableFuture.completedFuture(new HeadResult(position));
        }

        private List<UmaDbClient.SequencedStoredEvent> selectAfter(long after, Integer limit, List<QueryItem> queryItems) {
            var max = limit == null ? Long.MAX_VALUE : limit.longValue();
            return events.stream()
                    .filter(event -> event.position() > after)
                    .filter(event -> matchesAny(event.event(), queryItems))
                    .limit(max)
                    .toList();
        }

        private static boolean matchesAny(StoredEvent event, List<QueryItem> queryItems) {
            if (queryItems.isEmpty()) {
                return true;
            }
            return queryItems.stream().anyMatch(item -> matches(event, item));
        }

        private static boolean matches(StoredEvent event, QueryItem item) {
            var typeMatches = item.types().isEmpty() || item.types().contains(event.eventType());
            var eventTags = event.tags().stream()
                    .map(tag -> tag.key() + "=" + tag.value())
                    .toList();
            var tagsMatch = item.tags().isEmpty() || eventTags.containsAll(item.tags());
            return typeMatches && tagsMatch;
        }

        private final class RecordingSubscription implements Subscription {
            private final SubscribeRequest request;
            private long after;

            private RecordingSubscription(SubscribeRequest request) {
                this.request = request;
                this.after = request.after();
            }

            @Override
            public ReadResult nextBatch() {
                var selected = selectAfter(after, request.batchSize(), request.queryItems());
                if (selected.isEmpty() && subscriptionCompletesWhenEmpty) {
                    return new ReadResult(List.of());
                }
                selected.stream()
                        .mapToLong(UmaDbClient.SequencedStoredEvent::position)
                        .max()
                        .ifPresent(position -> after = position);
                return new ReadResult(selected);
            }

            @Override
            public void close() {
            }
        }
    }
}
