# Business AI ports (Axon5)

`port via BusinessAi "ExtractDocumentFields@v1" using extractionRequest` generates a typed port that uses the shared Kotlin `AiIntegrationAdapter`. Bare ports keep handwritten adapter routing. The adapter runs **inside the calling backend** and directly selects the model or external Agent protocol. No execution service or chatbot is needed.

## Configure the operation

Set `MEDOL_AI_OPERATIONS` to a JSON object keyed by capability and contract version. Use one configuration per environment. Credentials are resolved from the environment variable named by `tokenEnv` and are not part of the model.

Direct model configuration:

```json
{
  "ExtractDocumentFields@v1": {
    "kind": "model",
    "endpoint": "https://model.example.com/v1/chat/completions",
    "tokenEnv": "MEDOL_AI_MODEL_TOKEN",
    "model": "your-model",
    "instructions": "Return a JSON object containing the documentNumber field."
  }
}
```

External Agent configuration for **the same port and result contract**:

```json
{
  "ExtractDocumentFields@v1": {
    "kind": "externalAgent",
    "endpoint": "https://agent.example.com",
    "tokenEnv": "MEDOL_AI_AGENT_TOKEN"
  }
}
```

The model endpoint must accept Chat Completions JSON-object mode; the adapter sends no tools. An external Agent implements `POST /executions` with `operation`, `invocationId`, and `input`; it echoes `invocationId` and returns `status` and, for a nonterminal task, `executionId`. The adapter observes a known task at `GET /executions/{executionId}`; the reply must echo `executionId`. Completed responses return object-valued `output`; an explicit failure returns `failed` or `rejected`. This is a narrow task contract, not a vendor-specific protocol. Only delegate narrowly scoped, read-only tasks. Both routes use bearer authentication and HTTPS except on loopback.

## Task recovery

Run the generated Flyway migration in each calling backend. The migration is included in both skeleton and bound-slice generation. A durable database record is claimed before dispatch, outside the command transaction. Use a different command ID for each independent invocation, and the same ID and input when resuming. A recorded Agent ID survives restarts; a repeat invocation queries that task rather than dispatching again. Cached completed outputs are validated against the typed port result before use.

Pending and uncertain outcomes return normally as `pending` and `unknown` without appending business events. Repeat the same authorized command to resume a known task; no event processor is required to fail or retry to make progress. The scope of the automatic binding is one explicitly modeled completion event selected by an existing When/Then specification; terminal failures return a non-success result, not an inferred business event. For a modeled multi-outcome workflow, use a bare port. The Axon handler commits the completion events and a technical invocation marker in one append and returns `alreadyApplied` on a repeated command. A lost receipt with no known remote ID cannot be automatically recovered; no automatic resend, polling or operator reconciliation UI is provided. Apply business data retention and access controls to execution records. Automatic bindings do not support tenant-scoped execution.

If upgrading from the earlier preview, stop using its standalone service and replace `MEDOL_AI_ENDPOINT` / `MEDOL_AI_TOKEN` with operation configuration and upstream credentials. Existing preview SQLite execution records are not migrated; reconcile all outstanding tasks before switching. An old generated `ai-execution-service/` directory is no longer used and is not automatically deleted.

## Smoke test

Export `.generator/axon5/app/test/ai-port-smoke.medol` through Medol and generate
and compile it with Axon5. Run `node --test .generator/axon5/app/test/ai-adapter-smoke.test.mjs`
with `AI_ADAPTER_SMOKE_CLASSPATH` containing the compiled business and shared
kernel classes, their runtime dependencies, and H2; set
`AI_ADAPTER_SMOKE_MIGRATION` to the generated migration file. The test calls
two loopback upstream fixtures through the same generated port and resumes a task
in a second JVM using a file-backed H2 database in PostgreSQL mode.

For the Axon command-to-event check, include
`.generator/axon5/app/test/AiPortAxonSmokeTest.kt` in the generated Business
module's test sources. Run it as a Spring Boot test. It dispatches the generated
command through Axon, checks that Agent acceptance returns without an event,
then observes completion and reads the event store to verify that repeated
commands append only one business event and one technical marker.
