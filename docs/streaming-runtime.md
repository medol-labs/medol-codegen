# Managed streaming runtime for Axon 5

The generator emits these in-process contracts for managed ModelStreamingInference deployments. ModelIntegration is optional. Supply candidate discovery, source authorization and model-specific readiness probes through handwritten adapters. Derive the caller UUID from an authenticated principal or a trusted ownership record. Never accept a viewer-supplied caller ID as proof of ownership.

## Runtime dependency and upgrade

The generated module depends on `tech.medo:medol-ai-runtime-core:0.2.1` even when it only imports ModelStreamingInference. Run `./scripts/verify.sh` in medol-ai-runtime before building locally. CI and container builds also need that Maven version and its parent and API artifacts. Regenerate the application POM, modelstreaminginference/runtime, shared InferenceJson alias and any ModelIntegration adapters together. Keep existing MEDOL events and snapshots.

StreamDataPlane and StreamPreview are Kotlin adapters. The runtime owns the preview loop, immutable frame buffers, bounded retention, JSON unary channel, preparation checks and serialized progress writes. The generated StreamMapping converts API types, copies bytes at mutable boundaries and propagates cancellation to the provider future. StreamGeometry, StreamBufferLimits, FrameAdmission and InferenceJson are Kotlin type aliases. Recompile extensions and update Java or reflective references to the corresponding runtime classes.

Closing a channel can fail. A failed preview close leaves the session slot occupied and subsequent close attempts report failure. Quarantine the worker resources and reconcile remote termination independently. Never acknowledge release based on the local closed flag alone.

Run `./mvnw -Dtest=StreamDataPlaneTest,StreamLeasesTest,StreamSupervisionTest,StreamingCatalogTest test` in a managed deployment. Add ModelStreamingRoutesTest and StreamingBindingFlowTest when generated for a directory deployment.

## Recovering control decisions

Use StreamingInspection outside a command handler, after the command transaction has completed. It reads tagged entities through the local command gateway without appending events or invoking the timeout supervisor. No HTTP routes are added.

| Read | Result |
| --- | --- |
| `request(caller, requestId)` | Original creation event for that caller, including the assigned session ID and frozen binding. Compare stream and capability before accepting a retry. |
| `session(caller, sessionId)` | Creation event, latest transition, reconnect count, last successful running confirmation and retained failure reason. |
| `revision(caller, sessionId, revision)` | Exact committed transition at a positive control revision. Execution identity, evidence and failure describe only fields recorded by that event. |

Missing records and foreign ownership both return null. A failed read propagates an error. Do not create a replacement session on a transient lookup failure. During reconnection, the new stream epoch and the previous execution's epoch can differ. A historical confirmation never authorizes new frame delivery.

## Worker integration

Managed deployments also depend on `tech.medo:medol-ai-runtime-worker:0.2.1`. Install it alongside core. The generator emits StreamWorkerPool for reservation and release verification, StreamWorkerBridge for converting authoritative allocation snapshots into revision-bound commands, and StreamWorkerExecution for channel preparation and handoff. It does not start a worker automatically.

Construct one StreamWorkerPool with the shared DataSource and WorkerSettings. Supply WorkerHost with authorized candidates, a recovery lock, and a fresh ReadWorkerAllocation plus matching StreamingInspection session for each poll. Pass the generated bridge to StreamWorker. Use WorkerExecutions with the generated execution control to withdraw stale feeds and transfer a confirmed preview. Stop the loop and drain jobs before closing the pool. Keep application evidence, access checks, and telemetry export in the host. The worker module initializes JDBC tables on pool construction. Configure the original table prefix, worker ID, lock directory and fence authority when upgrading an existing pool.

## Worker lifecycle

1. Claim the allocation and activate the lease through normal platform commands. After the start, resume or reconnect request commits, call `registry.watch(caller, sessionId)` once per local session and call `refresh()` off the frame thread.
2. Keep refreshing on a separate control task, including during long warmup. A successful refresh loads a detached session, lease, revocation status and, when integrated, only the frozen service and model revisions. The default lifetime is two seconds, configurable up to five seconds, measured from the start of the read. Choose a refresh interval shorter than both the lifetime and the lease renewal margin.
3. Call `plane.prepare(sessionId, execution, caller, window, registerExecution = tracker)`. The provider opens one channel and supplies observed evidence. Integrated providers require exactly one matching ModelStreamReadiness bean. Its probe must check the actual deployment, perform required warmup and verify restoration on the same channel. Bound network calls by the remaining control timeout. A missing or ambiguous probe fails preparation. Custom providers own cleanup until they return PreparedStreamChannel.
4. Inside `prepared.use { ... }`, submit the matching confirmation command with its session ID, expected revision, execution and evidence. On an uncertain reply, read the next revision and compare the transition, execution and evidence before proceeding. Do not treat a later Running state as this confirmation.
5. Refresh after confirmation. Call `plane.open(prepared)` only for the matching Running revision. The preview takes ownership of the channel exactly once. The existing ID-based open overload is for workers attaching to an already confirmed execution. Close the preview, stop refreshing and close the window on handoff or shutdown.

A false refresh or a null current view means no delivery. A thrown refresh error also clears the affected view. Discard stale work and reconcile with the authoritative session. Control events fence lower revisions. Binding revocation, loss of a lease and explicit invalidation discard in-flight reads. The registry is process-local and event delivery is asynchronous. For immediate suspension, invalidate the worker window directly and revoke the local source identity before acknowledging the change. Propagate invalidation to each worker that can serve the session. Close a window to prevent any future refresh.

Frame admission and delivery perform local checks. StreamingSourceAuthorizer.resolveServing must use a current, bounded local identity lookup on this path. It defaults to resolve for single-node adapters. Override it when resolve reads a shared control store. For distributed workers pass a StreamServingFence to watch. Pin the worker, boot, authorization and execution UUIDs to the window and compare them against the local grant on every check. A window cannot follow a replacement grant. Retire old windows and recheck the allocation before preparing another channel. Never replay a stream, query a database or call a remote authorization service per frame. Treat returned controls as read-only. Frames, model payloads and channel handles stay out of control events.

## Remote execution lifecycle

Integrated adapters construct a local RemoteStreamFrameChannel with one immutable StreamExecutionHandle. Open must not start remote work. The runtime verifies the allocation epoch and invokes the worker registration callback before readiness probes. Registration must durably associate the execution reference with the exact reservation, session, worker, stream epoch and route. Missing registration fails closed. When using the direct open overload, supply the callback in StreamControl.

Keep the handle even when preparation fails. Stop local admission, call drain, then poll inspectTermination and request terminate when appropriate. Operations must be non-blocking and idempotent. DRAINED and TERMINATED are the only terminal acknowledgements. Retain capacity on PENDING, UNKNOWN, transport errors or missing proof. UnaryStreamExecution tracks synchronous responses only. Wrap every remote invocation including warmup in invoke and verify its response correlation before returning. Use a provider-specific handle for asynchronous jobs, native sessions or explicit server cancellation.

Implement StreamReleaseVerifier for managed deployments. Seal the exact reservation against new executions before confirming release or reclaim. Both command handlers require a single verifier to attest the allocation, session, worker, epoch and reservation. Preserve unresolved records across process restart.

## Waiting for preview results

A delivery adapter can sample `preview.awaitResultChange(caller, -1, 0)` before reading the latest result. If there is nothing to send, call it again with that revision and a bounded wait of up to 1000 ms. Completion and close wake all observers. Multiple completions can coalesce. Recheck ownership, visibility, closure and expiry on each wake, including timeouts. The revision is a notification only. It conveys no frame data or authority. One adapter can take the exact available key and share its bounded latest display pair among authorized readers. Keep encoding and network I/O outside the preview monitor.

## Stateful preparation and recovery

Use prepare followed by open(prepared) for stateful execution. A RESUME binding requires a RecoverableStreamChannel. A native remote channel also implements RemoteStreamFrameChannel and retains the usual execution registration and release obligations. Readiness observes the actual version, schema, route and warmup with a null restoredStateDigest. The runtime calls restore on that same channel after readiness on both resume and reconnect.

* snapshot publishes immutable provider state before returning its opaque reference and digest. Bind the provider execution ID, session, source, binding, allocation, epoch, version and exact progress. The supplied progress has no recovery reference. No inputs may be pending. Delivery means take() by the preview consumer.
* invalidate must durably prevent recovery before further admission or delivery. Implement bounded operations and fail on storage uncertainty. An unclean stop after invalidation cannot roll back to that snapshot.
* restore must validate and load the exact previous epoch. Return the identity observed from the loaded state. Exactly one StreamRestorationVerifier must independently confirm that identity for the new session execution during preparation and command confirmation. Make this proof available wherever those checks run and revoke it with the channel.
* sealForReconnect stops admission and preview delivery while accepted work drains. Wait for closure and confirm the session is still running before requesting reconnection. Unplanned disconnects and pauses require a valid committed boundary. RESUME never implicitly switches to RESTART.

### Worker discovery

Managed streaming projects generate Spring wiring in `StreamWorkerPool.kt`.
Set `medol.ai.worker.directory-enabled=true` to share the JDBC directory. An entry-only
application supplies no `WorkerSettings` and no internal endpoint. On an executor,
publish one `WorkerSettings` bean and inject the generated `WorkerProcess` bean into
the pool constructor and the host authorization adapter. Set
`medol.ai.worker.internal-endpoint` to the instance's internal HTTP(S) origin.
The heartbeat defaults to 2000 ms and must be shorter than the 6000 ms TTL
(`medol.ai.worker.heartbeat-ms` and `medol.ai.worker.ttl-ms`).
Register the pool as a Spring bean so application readiness and context shutdown
drive the runtime lifecycle. Discovery alone does not forward requests.

### Execution ownership and channel readiness

Managed streaming projects wire a `StreamRouteResolver` and generate
`StreamRouteInspection.scope` in the worker adapter. The inspection reads the
session, lease and catalog from the control plane, checks the execution and
required warmup evidence, and calls the shared source authorization port.
The host supplies the business request, caller and current serving fence.
Only the executing process can confirm a live channel. Its delivery window
continues to enforce local source authorization. A control-only node needs
an authenticated `StreamChannelProbe` implementation to confirm remote
channels. The generator does not supply a network transport.
