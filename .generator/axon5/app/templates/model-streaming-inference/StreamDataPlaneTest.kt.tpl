package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import <%= rootPackage %>.modelstreaminginference.failstreamingsession.FailStreamingSessionCommand
import <%= rootPackage %>.modelstreaminginference.recordstreamcheckpoint.RecordStreamCheckpointCommand
import <%= rootPackage %>.modelstreaminginference.recordstreamingmetrics.RecordStreamingMetricsCommand
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamAllocationStateEnum
import <%= rootPackage %>.modelstreaminginference.renewstreamlease.RenewStreamLeaseCommand
import <%= rootPackage %>.modelstreaminginference.streamallocation.StreamAllocationState
import org.axonframework.eventsourcing.eventstore.AppendEventsTransactionRejectedException
import org.junit.jupiter.api.Assertions.*
import java.util.concurrent.CompletionException
import java.util.concurrent.TimeUnit
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.time.*
import java.util.UUID
import java.util.concurrent.CompletableFuture

class StreamDataPlaneTest {
    private val id = UUID.randomUUID()
    private val caller = UUID.randomUUID()
    private val worker = UUID.randomUUID()
    private val grant = UUID.randomUUID()
    private val execution = StreamExecutionIdentity(grant,worker,1,1)
    private val origin = StreamSourceIdentity(UUID.randomUUID(),1,UUID.randomUUID())
    private var allowed: StreamSourceIdentity? = origin
    private val rules = StreamSupervision(listOf(StreamingSourceAuthorizer { _,_,_,_ -> allowed }),emptyList())
    private val base = StreamPolicy(50,2,80,150,StreamBackpressurePolicy.LATEST_ONLY,StreamRecoveryMode.RESTART,
        StreamTimeoutPolicy(30,30,30,30,30,60,5),StreamResourceRequirement("gpu","pool",1),0,10,5)
    private val session = StreamingInferenceSessionState().apply {
        sessionId = id
        bindingId = UUID.randomUUID()
        callerScope = caller
        capabilityId = UUID.randomUUID()
        streamId = origin.streamId
        sourceIdentity = origin
        allocationId = grant
        execution = this@StreamDataPlaneTest.execution
        streamEpoch = 1
        controlRevision = 5
        streamPolicy = base
        currentState = Running
        stateEnteredAt = LocalDateTime.now(ZoneOffset.UTC)
        modelVersion = "v1"
        schemaDigest = "schema"
        routeDigest = "route"
        inputFormat = "image"
        outputFormat = "mask"
        providerKey = "local"
        executionMode = StreamingExecutionMode.NATIVE_STREAM
        correlationMode = StreamCorrelationMode.PER_FRAME
        maxInFlightFrames = 2
        allowsFrameSkipping = true
        continuity = StreamContinuityRequirement.INDEPENDENT
    }
    private val lease = SessionLease()
        .evolve(StreamAllocationRequestedEvent(grant,id,base.resources,id,caller))
        .evolve(StreamAllocationGrantedEvent(grant,id,caller,worker,1,"pool",StreamResourceGrant(id,id,"gpu",1),
            LocalDateTime.now(ZoneOffset.UTC).plusHours(1),1))
        .evolve(StreamAllocationActivatedEvent(grant,id,caller,worker,1))
    private val control = StreamControl(session,lease,StreamingCatalog())
    private val commands = mutableListOf<Any>()
    private val inputs = mutableListOf<StreamFrameEnvelope>()
    private val jobs = mutableListOf<CompletableFuture<StreamFrameReply>>()
    private var time = Instant.now()
    private val clock = object : Clock() {
        override fun getZone() = ZoneOffset.UTC
        override fun withZone(zone: ZoneId) = Clock.fixed(time,zone)
        override fun instant() = time
    }
    private var closes = 0
    private val channel = object : StreamFrameChannel {
        override fun submit(frame: StreamFrameEnvelope): CompletableFuture<StreamFrameReply> {
            inputs.add(frame)
            return CompletableFuture<StreamFrameReply>().also { jobs.add(it) }
        }
        override fun close() { closes++ }
    }
    private val proof = StreamExecutionEvidence("v1","schema","route",true,null)
    private fun plane(probe: () -> StreamExecutionEvidence): StreamDataPlane {
        val provider = object : StreamFrameProvider {
            override fun supports(providerKey: String, mode: StreamingExecutionMode) = providerKey == "local"
            override fun open(control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits) =
                error("Must reuse prepared channel")
            override fun prepare(control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits) =
                PreparedStreamChannel(channel,probe())
        }
        return StreamDataPlane(rules,StreamTelemetry(emptyList()),listOf(provider),
            org.mockito.Mockito.mock(org.axonframework.messaging.commandhandling.gateway.CommandGateway::class.java))
    }

    @Test fun statefulExecutionCannotBypassPreparationOrStartWithoutCheckpointSupport() {
        session.processingMode = StreamProcessingMode.STATEFUL
        session.streamPolicy = base.copy(recoveryMode = StreamRecoveryMode.RESUME)
        val source = StreamControlSource { control }
        val plane = plane { proof }
        assertThrows<IllegalArgumentException> { plane.open(id,execution,caller,source) }
        session.currentState = Starting
        assertThrows<IllegalArgumentException> { plane.prepare(id,execution,caller,source) }
        assertEquals(1,closes)
        session.currentState = Resuming
        assertThrows<IllegalArgumentException> { plane.prepare(id,execution,caller,source) }
        assertEquals(1,closes)
    }

    @Test fun prepareBeforeConfirmationAndTransferOnce() {
        val plane = plane { proof }
        session.currentState = Starting
        session.controlRevision = 4
        session.warmupRequired = true
        val ready = plane.prepare(id,execution,caller,StreamControlSource { control })
        assertEquals(4L,ready.expectedRevision)
        assertEquals(proof,ready.evidence)
        assertTrue(inputs.isEmpty())
        session.currentState = Running
        session.controlRevision = 5
        session.evidence = proof
        val preview = plane.open(ready)
        ready.close()
        assertEquals(0,closes)
        preview.close()
        assertThrows<IllegalStateException> { plane.open(ready) }
        assertEquals(1,closes)
    }

    @Test fun failClosedDuringAndAfterWarmup() {
        val source = StreamControlSource { control }
        session.currentState = Resuming
        session.warmupRequired = true
        assertThrows<IllegalArgumentException> {
            plane { proof.copy(warmupCompleted = false) }.prepare(id,execution,caller,source)
        }
        assertThrows<IllegalArgumentException> {
            plane { proof.copy(actualModelVersion = "wrong") }.prepare(id,execution,caller,source)
        }
        assertThrows<IllegalArgumentException> {
            plane { allowed = null; proof }.prepare(id,execution,caller,source)
        }
        allowed = origin
        session.currentState = Reconnecting
        val plane = plane { proof }
        val ready = plane.prepare(id,execution,caller,source)
        session.currentState = Running
        session.controlRevision = ready.expectedRevision + 2
        session.evidence = proof
        assertThrows<IllegalArgumentException> { plane.open(ready) }
        ready.close()
        assertEquals(4,closes)
    }

    @Test fun localCancellationIsNotRemoteTermination() {
        val handle = UnaryStreamExecution(7)
        val started = java.util.concurrent.CountDownLatch(1)
        val finish = java.util.concurrent.CountDownLatch(1)
        val work = java.util.concurrent.CompletableFuture.runAsync {
            handle.invoke { started.countDown(); finish.await() }
        }
        try {
            assertTrue(started.await(3,java.util.concurrent.TimeUnit.SECONDS))
            assertEquals(StreamTerminationStatus.PENDING, handle.drain())
            assertEquals(StreamTerminationStatus.PENDING, handle.terminate())
            assertThrows<IllegalStateException> { handle.invoke { error("unreachable") } }
        } finally { finish.countDown() }
        work.join()
        assertEquals(StreamTerminationStatus.DRAINED, handle.inspectTermination())
        val lost = UnaryStreamExecution(8)
        assertThrows<java.io.IOException> { lost.invoke { throw java.io.IOException() } }
        assertEquals(StreamTerminationStatus.UNKNOWN, lost.drain())
        assertEquals(StreamTerminationStatus.UNKNOWN, lost.terminate())
    }

    @Test fun servingFenceRejectsReplacementEvenOnTheSameWorker() {
        val original = StreamServingIdentity(worker, UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID())
        var current = original
        fun watch(identity: StreamServingIdentity) = StreamControlWindow(id,caller,rules,Duration.ofSeconds(1),
            { control }, serving = StreamServingFence(identity) { it == current })
        val old = watch(original)
        assertTrue(old.refresh())
        current = original.copy(executionGeneration = UUID.randomUUID())
        assertNull(old.current(id))
        assertFalse(old.refresh())
        assertTrue(watch(current).refresh())
        current = original.copy(servingWorkerId = UUID.randomUUID())
        assertFalse(watch(current).refresh())
    }

    @Test fun localWindowFencesExpiredAndSupersededLoads() {
        var now = 0L
        var loads = 0
        var race = false
        lateinit var view: StreamControlWindow
        view = StreamControlWindow(id,caller,rules,Duration.ofSeconds(1),{
            loads++
            if (race) view.invalidate()
            else view.advance(requireNotNull(session.controlRevision))
            control
        },ticks = { now })
        assertTrue(view.refresh())
        repeat(50) { assertSame(control,view.current(id)) }
        assertEquals(1,loads)
        assertNull(view.current(worker))
        now += 1_000_000_000L
        assertNull(view.current(id))
        race = true
        assertFalse(view.refresh())
        race = false
        assertTrue(view.refresh())
        allowed = null
        assertNull(view.current(id))
        allowed = origin
        assertNull(view.current(id))
        view.advance(6)
        assertFalse(view.refresh())
        session.controlRevision = 6
        assertTrue(view.refresh())
        view.revoke(requireNotNull(session.bindingId))
        assertNull(view.current(id))
        view.close()
        assertFalse(view.refresh())
    }

    private fun open(limits: StreamBufferLimits = StreamBufferLimits()) =
        StreamPreview(control,StreamControlSource { control },channel,rules,StreamTelemetry(emptyList()),limits,clock,
            { commands.add(it); CompletableFuture.completedFuture(Unit) },{})
    private fun frame(seq: Long) = StreamFrameEnvelope(
        StreamFrameKey(id,origin,execution,seq,"frame-$seq",time,640,480),"image",byteArrayOf(seq.toByte()))
    private fun reply(i: Int) = StreamFrameReply(inputs[i].key,"v1","mask",
        StreamGeometry(320,240,2.0,0.0,0.0,0.0,2.0,0.0),inputs[i].payload)
    private fun tick(p: StreamPreview, ms: Long = 0) {
        time = time.plusMillis(ms)
        p.advance()
    }

    private fun display(p: StreamPreview, sequence: Long): StreamFrameKey {
        val model = frame(sequence)
        val raw = model.copy(format = "raw", payload = byteArrayOf(42,sequence.toByte()))
        assertEquals(FrameAdmission.ACCEPTED,p.offer(model,raw))
        raw.payload.fill(0)
        tick(p,20)
        val i = jobs.lastIndex
        val mask = byteArrayOf(77,sequence.toByte())
        jobs[i].complete(reply(i).copy(payload = mask))
        tick(p)
        mask.fill(0)
        assertNull(p.pin(caller,model.key))
        val shown = requireNotNull(p.take(caller,model.key))
        shown.reply.payload.fill(0)
        return model.key
    }

    @Test fun freezeDeliveredFrameAfterAnotherDisplayAndReadImmutablePair() {
        val p = open()
        val first = display(p,1)
        val second = display(p,2)
        assertNull(p.pin(caller,first.copy(sourceFrameId = second.sourceFrameId)))
        assertNull(p.pin(caller,first.copy(execution = execution.copy(streamEpoch = 2))))
        val pin = requireNotNull(p.pin(caller,first))
        tick(p,2200)
        assertEquals(pin,p.pin(caller,first))
        assertNull(p.pin(caller,second))
        assertNull(p.readPinned(caller,pin.copy(selectionId = UUID.randomUUID())))
        val pair = requireNotNull(p.readPinned(caller,pin))
        assertEquals(first,pair.result.reply.key)
        assertEquals("raw",pair.original.format)
        assertEquals("v1",pair.result.reply.actualModelVersion)
        assertEquals("route",pair.result.routeDigest)
        assertEquals(2.0,pair.result.reply.geometry.xx)
        assertArrayEquals(byteArrayOf(42,1),pair.original.payload)
        assertArrayEquals(byteArrayOf(77,1),pair.result.reply.payload)
        pair.original.payload.fill(0)
        pair.result.reply.payload.fill(0)
        val retry = requireNotNull(p.readPinned(caller,pin))
        assertArrayEquals(byteArrayOf(42,1),retry.original.payload)
        assertArrayEquals(byteArrayOf(77,1),retry.result.reply.payload)
        repeat(2) { p.release(caller,pin) }
        assertNull(p.readPinned(caller,pin))
        assertNull(p.pin(caller,first))
        assertTrue(commands.isEmpty())
    }

    @Test fun stageVerifiesStoredBytesBeforeRelease(@org.junit.jupiter.api.io.TempDir directory: java.nio.file.Path) {
        val p = open()
        val pin = requireNotNull(p.pin(caller,display(p,1)))
        val stage = UUID.randomUUID()
        fun stored(name: String, bytes: ByteArray): String {
            val file = java.nio.file.Files.write(directory.resolve(name),bytes)
            return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                .digest(java.nio.file.Files.readAllBytes(file)))
        }
        val sink = StreamCaptureSink { selection,pair ->
            StreamStageReceipt(selection,stage,pair.original.key,
                stored("original",pair.original.payload),stored("mask",pair.result.reply.payload))
        }
        assertThrows<IllegalArgumentException> {
            p.stagePinned(caller,pin) { selection,pair ->
                pair.result.reply.payload.fill(0)
                sink.stage(selection,pair)
            }
        }
        val saved = p.stagePinned(caller,pin,sink)
        assertEquals(pin.selectionId,saved.selectionId)
        assertEquals(saved,p.stagePinned(caller,pin,sink))
        assertArrayEquals(byteArrayOf(42,1),java.nio.file.Files.readAllBytes(directory.resolve("original")))
        assertArrayEquals(byteArrayOf(77,1),java.nio.file.Files.readAllBytes(directory.resolve("mask")))
        assertThrows<IllegalStateException> {
            p.stagePinned(caller,pin) { selection,pair ->
                p.release(caller,pin)
                sink.stage(selection,pair)
            }
        }
    }

    @Test fun pinBudgetNeverBlocksDisplayOrEvictsAnActiveSelection() {
        val p = open(StreamBufferLimits(maxRetainedBytes = 4,pinLifetimeMs = 100))
        val first = display(p,1)
        val second = display(p,2)
        assertNull(p.pin(caller,first))
        val pin = requireNotNull(p.pin(caller,second))
        assertNull(p.pin(caller,display(p,3)))
        assertNotNull(p.readPinned(caller,pin))
        tick(p,80)
        assertNull(p.readPinned(caller,pin))
        assertNotNull(p.pin(caller,display(p,4)))
        p.close()
    }

    @Test fun selectionRequiresAuthorizedOriginalAndCurrentExecution() {
        val p = open(StreamBufferLimits(maxRetainedFrames = 1))
        val a = frame(1)
        assertThrows<IllegalArgumentException> { p.offer(a,frame(2)) }
        p.offer(a)
        tick(p)
        jobs[0].complete(reply(0))
        tick(p)
        assertNotNull(p.take(caller,a.key))
        assertNull(p.pin(caller,a.key))
        val b = display(p,2)
        val c = display(p,3)
        assertNull(p.pin(caller,b))
        assertThrows<IllegalArgumentException> { p.pin(UUID.randomUUID(),c) }
        val pin = requireNotNull(p.pin(caller,c))
        assertThrows<IllegalArgumentException> { p.readPinned(UUID.randomUUID(),pin) }
        allowed = null
        assertThrows<IllegalArgumentException> { p.readPinned(caller,pin) }
        assertTrue(p.closed)
        assertNull(p.readPinned(caller,pin))
    }

    @Test fun deliverySignalCoalescesAndSurvivesConsumption() {
        val p = open()
        val initial = p.awaitResultChange(caller,-1,0)
        assertThrows<IllegalArgumentException> { p.awaitResultChange(worker,initial,1) }
        assertThrows<IllegalArgumentException> { p.awaitResultChange(caller,initial,1001) }
        val a = frame(1)
        p.offer(a)
        tick(p)
        jobs.single().complete(reply(0))
        tick(p,10)
        assertNotNull(p.take(caller,a.key))
        val changed = p.awaitResultChange(caller,initial,100)
        assertNotEquals(initial,changed)
        assertEquals(changed,p.awaitResultChange(caller,changed,1))
        p.close()
        assertNotEquals(changed,p.awaitResultChange(caller,changed,100))
    }

    @Test fun latestOnlyCopiesInputAndAlignsByAcquisition() {
        val p = open()
        val a = frame(1)
        val b = frame(2)
        p.offer(a)
        p.offer(b)
        b.payload[0] = 99
        tick(p)
        assertEquals(listOf(2L),inputs.map { it.key.sequence })
        jobs[0].complete(reply(0))
        tick(p,10)
        assertNull(p.take(caller,a.key))
        assertNull(p.take(caller,b.key.copy(sourceFrameId="other")))
        assertThrows<IllegalArgumentException> { p.take(worker,b.key) }
        val result = requireNotNull(p.take(caller,b.key))
        assertArrayEquals(byteArrayOf(2),result.reply.payload)
        assertEquals(20.0 to 40.0,result.reply.geometry.sourcePixel(10.0,20.0))
        assertFalse(result.visibleFor(a.key,time))
        assertFalse(result.visibleFor(b.key,b.key.capturedAt.plusMillis(150)))
        assertNull(p.take(caller,b.key))
        assertTrue(commands.isEmpty())
    }

    @Test fun orderedBlockingNeverConsumesARetry() {
        session.streamPolicy = base.copy(backpressurePolicy = StreamBackpressurePolicy.BLOCK)
        session.continuity = StreamContinuityRequirement.CONTIGUOUS
        session.allowsFrameSkipping = false
        session.maxInFlightFrames = 1
        val p = open()
        p.offer(frame(1))
        p.offer(frame(2))
        val third = frame(3)
        assertEquals(FrameAdmission.RETRY,p.offer(third))
        tick(p)
        assertEquals(FrameAdmission.ACCEPTED,p.offer(third))
        tick(p,20)
        assertEquals(1,jobs.size)
        jobs[0].complete(reply(0))
        tick(p)
        assertEquals(listOf(1L,2L),inputs.map { it.key.sequence })
        assertEquals(FrameAdmission.CLOSED,p.offer(frame(5)))
        assertEquals(StreamingFailureReason.CONTINUITY_LOST,(commands.single() as FailStreamingSessionCommand).failureReason)
        assertTrue(jobs[1].isCancelled)
    }

    @Test fun boundedQueuePacesDispatchAndSuppressesLateResults() {
        session.streamPolicy = base.copy(backpressurePolicy = StreamBackpressurePolicy.DROP_OLDEST)
        val p = open()
        for (seq in 1L..3L) p.offer(frame(seq))
        tick(p)
        tick(p,19)
        assertEquals(1,inputs.size)
        tick(p,1)
        assertEquals(listOf(2L,3L),inputs.map { it.key.sequence })
        jobs[1].complete(reply(1))
        tick(p,10)
        jobs[0].complete(reply(0))
        tick(p,10)
        assertNull(p.take(caller,inputs[0].key))
        assertNotNull(p.take(caller,inputs[1].key))
        assertEquals(FrameAdmission.OUT_OF_ORDER,p.offer(frame(3)))
    }

    @Test fun captureAgeAppliesBeforeDispatchAndAgainAtDelivery() {
        val p = open()
        val old = frame(1)
        p.offer(old)
        tick(p,80)
        assertTrue(inputs.isEmpty())
        assertEquals(FrameAdmission.OUT_OF_ORDER,p.offer(old))
        assertEquals(FrameAdmission.STALE,p.offer(old.copy(key=old.key.copy(sequence=2))))
        p.offer(frame(2))
        tick(p)
        jobs[0].complete(reply(0))
        tick(p,150)
        assertNull(p.take(caller,inputs[0].key))
        p.offer(frame(3))
        tick(p)
        jobs[1].complete(reply(1))
        tick(p)
        tick(p,150)
        assertNull(p.take(caller,inputs[1].key))
    }

    @Test fun staleWorkerAndSourceAreFenced() {
        val p = open()
        val f = frame(1)
        assertThrows<IllegalArgumentException> { p.offer(f.copy(key=f.key.copy(source=origin.copy(sourceRevision=2)))) }
        assertThrows<IllegalArgumentException> { p.offer(f.copy(key=f.key.copy(execution=execution.copy(streamEpoch=2)))) }
        p.offer(f)
        tick(p)
        jobs[0].complete(reply(0))
        tick(p)
        allowed = null
        assertThrows<IllegalArgumentException> { p.take(caller,f.key) }
        assertTrue(p.closed)
        p.close()
        assertEquals(1,closes)
    }

    @Test fun pauseDuringExecutionDiscardsTheResult() {
        val p = open()
        p.offer(frame(1))
        tick(p)
        session.currentState = Pausing
        jobs[0].complete(reply(0))
        assertThrows<IllegalArgumentException> { tick(p) }
        assertTrue(p.closed)
        assertTrue(commands.isEmpty())
    }

    @Test fun providerCannotChangeModelVersion() {
        val p = open()
        p.offer(frame(1))
        tick(p)
        jobs[0].complete(reply(0).copy(actualModelVersion = "v2"))
        tick(p)
        assertTrue(p.closed)
        assertEquals(StreamingFailureReason.PROVIDER_FAILURE,(commands.single() as FailStreamingSessionCommand).failureReason)
    }

    @Test fun byteBudgetAndHungProviderAreBounded() {
        val p = open(StreamBufferLimits(1,1,1,50))
        assertThrows<IllegalArgumentException> { p.offer(frame(1).copy(payload = ByteArray(2))) }
        p.offer(frame(1))
        tick(p)
        assertEquals(FrameAdmission.RETRY,p.offer(frame(2)))
        tick(p,50)
        assertTrue(jobs.single().isCancelled)
        assertTrue(p.closed)
    }

    private val allocation = StreamAllocationState().apply {
        currentState = StreamAllocationStateEnum.Active
        allocationId = this@StreamDataPlaneTest.grant
        sessionId = id
        workerId = worker
        allocationEpoch = 1
        leaseRevision = 1
        leaseExpiresAt = LocalDateTime.now(ZoneOffset.UTC).plusMinutes(1)
    }
    private val saved = StreamRecoveryCheckpoint("ref","digest","v1",1,7)
    private val cp = StreamCheckpoint(1,7,7,6,LocalDateTime.now(ZoneOffset.UTC),saved)
    private val write = RecordStreamCheckpointCommand(grant,id,worker,1,cp)
    private val renewal = RenewStreamLeaseCommand(grant,id,worker,1,1,requireNotNull(allocation.leaseExpiresAt).plusMinutes(1))
    private fun conflict() = CompletableFuture.failedFuture<Unit>(AppendEventsTransactionRejectedException("race"))

    @Test fun serializeRenewalAndCheckpointUntilReadBack() {
        val sent = CompletableFuture<Unit>()
        val release = CompletableFuture<Unit>()
        val progress = StreamProgress({ command ->
            commands.add(command)
            if (command == write) {
                allocation.checkpoint = cp
                sent.complete(Unit)
                release
            } else CompletableFuture.completedFuture(Unit)
        }) { assertEquals(listOf(write),commands); allocation }
        val pending = progress.publish(write)
        sent.get(2,TimeUnit.SECONDS)
        val next = progress.publish(renewal)
        assertFalse(next.isDone)
        release.complete(Unit)
        pending.get(2,TimeUnit.SECONDS)
        next.get(2,TimeUnit.SECONDS)
        assertEquals(listOf(write,renewal),commands)
    }

    @Test fun retryOnlyRejectedAppendsAndUseSameSnapshot() {
        val progress = StreamProgress({
            commands.add(it)
            if (commands.size == 1) conflict() else {
                allocation.checkpoint = cp
                CompletableFuture.completedFuture(Unit)
            }
        }) { allocation }
        progress.publish(write).join()
        assertEquals(2,commands.size)
        commands.forEach { assertSame(write,it) }
        allocation.checkpoint = null
        commands.clear()
        val busy = StreamProgress({ commands.add(it); conflict() }) { allocation }
        assertThrows<CompletionException> { busy.publish(write).join() }
        assertEquals(3,commands.size)
    }

    @Test fun lostReplyNeedsExactProofAndNeverBlindlyReplays() {
        val progress = StreamProgress({
            commands.add(it)
            CompletableFuture.failedFuture<Unit>(java.util.concurrent.TimeoutException())
        }) { allocation }
        allocation.checkpoint = cp
        progress.publish(write).join()
        for (other in listOf(null,cp.copy(lastDeliveredSequence = 7),cp.copy(recovery = saved.copy(stateDigest = "changed")))) {
            allocation.checkpoint = other
            assertThrows<CompletionException> { progress.publish(write).join() }
        }
        assertEquals(4,commands.size)
        val missing = StreamProgress({ CompletableFuture.completedFuture(Unit) }) { allocation }
        allocation.checkpoint = null
        assertThrows<CompletionException> { missing.publish(write).join() }
    }

    @Test fun delayedProofAndTransientReadFailureDoNotResubmit() {
        var reads = 0
        val progress = StreamProgress({
            commands.add(it)
            CompletableFuture.failedFuture<Unit>(java.util.concurrent.TimeoutException())
        }) {
            when (++reads) {
                1 -> throw java.io.IOException("read unavailable")
                3 -> allocation.checkpoint = cp
            }
            allocation
        }
        progress.publish(write).join()
        assertEquals(3,reads)
        assertEquals(listOf(write),commands)
    }

    @Test fun rejectStaleWorkerRevisionOrCursorBeforeRetry() {
        val progress = StreamProgress({ commands.add(it); conflict() }) { allocation }
        fun refused(c: Any) {
            val before = commands.size
            assertThrows<CompletionException> { progress.publish(c).join() }
            assertEquals(before+1,commands.size)
        }
        allocation.leaseRevision = 2
        refused(renewal)
        allocation.leaseExpiresAt = renewal.leaseExpiresAt
        progress.publish(renewal).join()
        allocation.checkpoint = cp.copy(checkpointAt = cp.checkpointAt.minusSeconds(1),lastDeliveredSequence = 7)
        refused(write)
        allocation.checkpoint = cp.copy(checkpointAt = cp.checkpointAt.minusSeconds(1),recovery = saved.copy(stateRef = "different"))
        refused(write)
        allocation.checkpoint = cp
        allocation.workerId = UUID.randomUUID()
        refused(write)
        allocation.workerId = worker
        allocation.allocationEpoch = 2
        refused(write)
        allocation.allocationEpoch = 1
        allocation.leaseExpiresAt = LocalDateTime.now(ZoneOffset.UTC).minusSeconds(1)
        refused(write)
    }

    @Test fun unconfirmedSnapshotCannotBeInvalidatedOrUsedToReconnect() {
        session.streamPolicy = base.copy(recoveryMode = StreamRecoveryMode.RESUME, checkpointIntervalSeconds = 1)
        val ack = CompletableFuture<Unit>()
        val provider = object : RecoverableStreamChannel, StreamFrameChannel by channel {
            override fun snapshot(progress: StreamCheckpoint) = saved.copy(processedSequence = progress.lastProcessedSequence)
            override fun restore(progress: StreamCheckpoint) = error("Unexpected restore")
            override fun invalidate(previous: StreamRecoveryCheckpoint) = error("Snapshot still pending")
        }
        val p = StreamPreview(control,StreamControlSource { control },provider,rules,StreamTelemetry(emptyList()),StreamBufferLimits(),clock,
            { commands.add(it); ack },{})
        p.offer(frame(1))
        tick(p)
        jobs.single().complete(reply(0))
        tick(p,5)
        assertNotNull(p.take(caller,inputs.single().key))
        tick(p,1000)
        assertEquals(FrameAdmission.RETRY,p.offer(frame(2)))
        p.sealForReconnect()
        tick(p)
        assertFalse(p.closed)
        ack.completeExceptionally(IllegalStateException("unconfirmed"))
        tick(p)
        assertTrue(p.closed)
        assertEquals(1,commands.filterIsInstance<RecordStreamCheckpointCommand>().size)
        assertEquals(1,commands.filterIsInstance<FailStreamingSessionCommand>().size)
    }

    @Test fun pendingFeedbackDoesNotQueueWindowsOrViolateTheCommitInterval() {
        val ack = CompletableFuture<Unit>()
        val p = StreamPreview(control,StreamControlSource { control },channel,rules,StreamTelemetry(emptyList()),StreamBufferLimits(),clock,
            { commands.add(it); ack },{})
        tick(p,5000)
        tick(p,8000)
        assertEquals(1,commands.size)
        ack.complete(Unit)
        tick(p,4999)
        assertEquals(1,commands.size)
        tick(p,1)
        assertEquals(2,commands.size)
        p.close()
    }

    @Test fun wrongFrameOrGeometryCannotBeDelivered() {
        assertThrows<IllegalArgumentException> { StreamGeometry(2,2,1.0,0.0,0.0,1.0,0.0,0.0) }
        val p = open()
        p.offer(frame(1))
        tick(p)
        jobs[0].complete(reply(0).copy(key = frame(2).key))
        tick(p)
        assertTrue(p.closed)
        assertNull(p.available(caller))
    }

    @Test fun syntheticPreviewOnlyEmitsCoarseControlMessages() {
        val p = open()
        for (i in 0 until 500) {
            val f = frame(i+1L)
            p.offer(f)
            tick(p)
            jobs[i].complete(reply(i))
            tick(p,5)
            assertEquals(f.key,p.take(caller,f.key)?.reply?.key)
            tick(p,15)
        }
        assertEquals(3,commands.size)
        val windows = commands.filterIsInstance<RecordStreamingMetricsCommand>()
        assertEquals(500L,windows.sumOf { it.metrics.deliveredFrames })
        assertTrue(windows.all { it.metrics.inferenceP95Ms == 5L && it.metrics.endToEndP95Ms == 5L })
        val cp = commands.filterIsInstance<RecordStreamCheckpointCommand>().single().checkpoint
        assertEquals(500L,cp.lastDeliveredSequence)
        p.close()
    }
}
