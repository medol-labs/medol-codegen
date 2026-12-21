package <%= rootPackage %>.infra.umadb;

import java.util.List;
import java.util.concurrent.CompletableFuture;

public interface UmaDbClient {
    CompletableFuture<AppendResult> append(AppendRequest request);

    CompletableFuture<ReadResult> read(ReadRequest request);

    // Called by the virtual reader. Cancellation must also unblock a catch-up in progress.
    default ReadResult readCatchUp(ReadRequest request) throws InterruptedException {
        var pending = read(request);
        try {
            return pending.get();
        } catch (InterruptedException interrupted) {
            pending.cancel(true);
            throw interrupted;
        } catch (java.util.concurrent.ExecutionException failure) {
            throw new java.util.concurrent.CompletionException(failure.getCause());
        }
    }

    default CompletableFuture<ReadResult> subscribe(SubscribeRequest request) {
        return CompletableFuture.supplyAsync(() -> {
            try (var subscription = openSubscription(request)) {
                return subscription.nextBatch();
            }
        }, task -> Thread.ofVirtual().name("umadb-one-shot-reader").start(task));
    }

    Subscription openSubscription(SubscribeRequest request);

    CompletableFuture<HeadResult> head();

    record AppendRequest(
            List<StoredEvent> events,
            AppendCondition condition
    ) {
        public AppendRequest {
            events = List.copyOf(events);
        }
    }

    record AppendCondition(
            List<QueryItem> failIfEventsMatch,
            Long after
    ) {
        public AppendCondition {
            failIfEventsMatch = List.copyOf(failIfEventsMatch);
        }
    }

    record AppendResult(long position) {
    }

    record ReadRequest(
            long start,
            Integer limit,
            int batchSize,
            List<QueryItem> queryItems
    ) {
        public ReadRequest {
            queryItems = List.copyOf(queryItems);
        }
    }

    record QueryItem(
            List<String> types,
            List<String> tags
    ) {
        public QueryItem {
            types = List.copyOf(types);
            tags = List.copyOf(tags);
        }
    }

    record ReadResult(
            List<SequencedStoredEvent> events
    ) {
        public ReadResult {
            events = List.copyOf(events);
        }
    }

    record SequencedStoredEvent(
            long position,
            StoredEvent event
    ) {
    }

    record HeadResult(long position) {
    }

    record SubscribeRequest(
            long after,
            int batchSize,
            List<QueryItem> queryItems
    ) {
        public SubscribeRequest {
            queryItems = List.copyOf(queryItems);
        }
    }

    interface Subscription extends AutoCloseable {
        ReadResult nextBatch();

        @Override
        void close();
    }
}
