package <%= rootPackage %>.shared.infrastructure.execution

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.boot.test.context.runner.ApplicationContextRunner
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Import
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.jdbc.datasource.DriverManagerDataSource
import org.springframework.transaction.annotation.EnableTransactionManagement
import org.springframework.transaction.support.TransactionTemplate
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ExecutionRuntimeTest {
    @Configuration(proxyBeanMethods = false)
    @EnableTransactionManagement
    @EnableConfigurationProperties(ExecutionProperties::class)
    @Import(ExecutionRuntime::class)
    class Fixture

    private val context = ApplicationContextRunner().withUserConfiguration(Fixture::class.java)
        .withPropertyValues("medol.execution.profiles.fast.dispatch=IMMEDIATE",
            "medol.execution.profiles.fast.concurrency=2")

    @Test fun batchMetadataSeparatesInlineClaimsAndClearsAfterFailure() {
        val scans = mutableListOf<ExecutionScan>()
        val hint = WorkAvailable("example", WakeOrigin.REMOTE, java.util.UUID.randomUUID())
        val lane = ExecutionLane<Int>(setOf("example"), "fast", 100, {
            scans.add(requireNotNull(ExecutionScan.current()))
            if (scans.size == 3) error("failed claim")
            1
        }, { assertNull(ExecutionScan.current()) }, { _, ex -> throw ex }, batchSize = 2)
        assertTrue(lane.drain(ExecutionTrigger.SIGNAL, hint))
        assertThrows(IllegalStateException::class.java) { lane.drain(ExecutionTrigger.POLL) }
        assertNull(ExecutionScan.current())
        assertEquals(listOf(1, 2, 1), scans.map { it.ordinal })
        assertEquals(scans[0].batch, scans[1].batch)
        assertNotEquals(scans[0].batch, scans[2].batch)
        assertSame(hint, scans[0].hint)
        assertNull(scans[2].hint)
    }

    @Test fun singleItemBatchesContinueWithoutInlineClaims() {
        val scans = ConcurrentLinkedQueue<ExecutionScan>()
        val done = CountDownLatch(1)
        val lane = ExecutionLane<Int>(setOf("one"), "single", 60000, {
            scans.add(requireNotNull(ExecutionScan.current()))
            if (scans.size <= 3) 1 else { done.countDown(); null }
        }, {}, { _, ex -> throw ex }, batchSize = 1)
        val properties = ExecutionProperties(mapOf("single" to ExecutionProfile(DispatchMode.IMMEDIATE)))
        val runtime = ExecutionRuntime(properties, listOf(ExecutionSource { listOf(lane) }))
        try {
            runtime.start()
            assertTrue(done.await(3, TimeUnit.SECONDS))
        } finally { runtime.stop() }
        assertEquals(4, scans.map { it.batch }.distinct().size)
        assertTrue(scans.all { it.ordinal == 1 })
        assertEquals(listOf(ExecutionTrigger.POLL) + List(3) { ExecutionTrigger.CONTINUATION }, scans.map { it.trigger })
    }

    @Test fun idleAndInvalidRegistrations() {
        context.run { assertTrue(it.getBean(ExecutionRuntime::class.java).isRunning) }
        fun lane(name: String) = ExecutionLane<Int>(setOf("test"), name, 1000, { null }, {}, { _, _ -> })
        assertThrows(IllegalArgumentException::class.java) {
            ExecutionRuntime(ExecutionProperties(), listOf(ExecutionSource { listOf(lane("missing")) })).start()
        }
        assertThrows(IllegalArgumentException::class.java) {
            ExecutionRuntime(ExecutionProperties(), listOf(ExecutionSource { listOf(lane("default"), lane("default")) })).start()
        }
        context.withPropertyValues("medol.execution.profiles.fast.concurrency=0").run {
            assertNotNull(it.startupFailure)
        }
    }

    @Test fun onlyCommittedHintsWakeAndBurstsRespectCapacity() {
        val initialScans = CountDownLatch(3)
        val ready = ConcurrentLinkedQueue<Int>()
        val entered = CountDownLatch(2)
        val release = CountDownLatch(1)
        val done = CountDownLatch(40)
        val processed = AtomicInteger()
        val queued = AtomicInteger()
        val source = ExecutionSource {
            listOf(
                ExecutionLane(setOf("fast"), "fast", 60000, {
                    ready.poll().also { if (it == null) initialScans.countDown() }
                }, {
                    processed.incrementAndGet()
                    entered.countDown()
                    release.await(5, TimeUnit.SECONDS)
                    done.countDown()
                }, { _, e -> throw e }),
                ExecutionLane<Int>(setOf("slow"), "default", 60000, {
                    queued.incrementAndGet()
                    initialScans.countDown()
                    null
                }, {}, { _, e -> throw e })
            )
        }
        context.withBean(ExecutionSource::class.java, java.util.function.Supplier { source }).run { app ->
            assertTrue(initialScans.await(3, TimeUnit.SECONDS))
            val tx = TransactionTemplate(DataSourceTransactionManager(DriverManagerDataSource("jdbc:h2:mem:hints", "sa", "")))
            ready.addAll(1..40)
            tx.executeWithoutResult {
                app.publishEvent(WorkAvailable("fast"))
                it.setRollbackOnly()
            }
            tx.executeWithoutResult {
                repeat(10) { app.publishEvent(WorkAvailable("fast")) }
                assertFalse(entered.await(150, TimeUnit.MILLISECONDS))
                assertEquals(0, processed.get())
            }
            try {
                assertTrue(entered.await(3, TimeUnit.SECONDS))
                assertEquals(2, processed.get())
                app.publishEvent(WorkAvailable("slow"))
            } finally {
                release.countDown()
            }
            assertTrue(done.await(3, TimeUnit.SECONDS))
            assertEquals(40, processed.get())
            assertEquals(1, queued.get())
        }
    }

    @Test fun earlierDeadlinePreemptsWithoutLosingLaterWork() {
        val due = java.util.concurrent.PriorityBlockingQueue<Long>()
        val finished = CountDownLatch(2)
        val scanned = CountDownLatch(1)
        val source = ExecutionSource {
            listOf(ExecutionLane<Long>(setOf("timed"), "timed", 60000, {
                due.peek()?.takeIf { it <= System.currentTimeMillis() }?.let { due.poll() }
            }, { finished.countDown() }, { _, e -> throw e }, nextDueMs = {
                due.peek().also { scanned.countDown() }
            }))
        }
        val runtime = ExecutionRuntime(ExecutionProperties(mapOf("timed" to ExecutionProfile(DispatchMode.IMMEDIATE))), listOf(source))
        try {
            due.add(System.currentTimeMillis() + 1200)
            runtime.start()
            assertTrue(scanned.await(2, TimeUnit.SECONDS))
            due.add(System.currentTimeMillis() + 30)
            runtime.onAvailable(WorkAvailable("timed"))
            val until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(800)
            while (finished.count == 2L && System.nanoTime() < until) Thread.sleep(10)
            assertEquals(1L, finished.count)
            assertTrue(finished.await(3, TimeUnit.SECONDS))
        } finally { runtime.stop() }
    }

    @Test fun blockedSubmissionDoesNotBlockControl() {
        val busy = CountDownLatch(1)
        val release = CountDownLatch(1)
        val recovered = CountDownLatch(1)
        val source = ExecutionSource {
            listOf(
                ExecutionLane(setOf("submit"), "default", 60000, { if (busy.count == 1L) 1 else null },
                    { busy.countDown(); release.await(5, TimeUnit.SECONDS) }, { _, e -> throw e }),
                ExecutionLane(setOf("control"), "fast", 20, { if (busy.count == 0L && recovered.count == 1L) 1 else null },
                    { recovered.countDown() }, { _, e -> throw e }, batchSize = 1)
            )
        }
        context.withBean(ExecutionSource::class.java, java.util.function.Supplier { source }).run {
            try {
                assertTrue(busy.await(3, TimeUnit.SECONDS))
                assertTrue(recovered.await(3, TimeUnit.SECONDS))
            } finally {
                release.countDown()
            }
        }
    }

    @Test fun scanRecoversWithoutHintsAndDefersFailedWork() {
        val scans = AtomicInteger()
        val deferred = CountDownLatch(1)
        val source = ExecutionSource {
            listOf(ExecutionLane(setOf("test"), "default", 20, {
                when (scans.incrementAndGet()) {
                    1 -> error("transient store failure")
                    2 -> 42
                    else -> null
                }
            }, { error("provider failed") }, { work, _ -> if (work == 42) deferred.countDown() }))
        }
        context.withBean(ExecutionSource::class.java, java.util.function.Supplier { source }).run {
            assertTrue(deferred.await(3, TimeUnit.SECONDS))
        }
    }
}
