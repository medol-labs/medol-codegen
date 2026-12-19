# Journey Acceptance

Run from the project root with Simulation in `runtime` or `all` mode. The
authoring tool reads the exported model, not the editor database. In `drafts`
and `all` modes, read `cases/generated/model-journeys.json` for stages, edges,
commands and possible observations. A stage is not an executable command.
Related observations are suggestions, not assertions.

## Author

Use a project-owned directory separate from generated candidates and the
adoption store. Paths in the following example are relative to the project root.

```sh
j=simulation/src/journey-acceptance.mjs
m=.medol/codegen-model.json
d=simulation/cases/manual/records
node "$j" catalog "$m"
node "$j" draft "$m" create-record "$d/v1.json"
```

Edit the single case in the new draft. Substitute real exported element IDs
and request fields. The actual command/query contract determines which fields
can be sent, filtered and observed. Example case body:

```json
{
  "id": "create-record", "version": 1, "title": "Record appears in the directory",
  "parameters": {"key": {"type": "String"}},
  "given": [],
  "when": [{"id":"create","kind":"command","elementId":"submit-record",
            "inputs":{"recordId":{"parameter":"key"}}}],
  "then": [{"id":"read","kind":"observe","elementId":"catalog",
            "match":[{"field":"recordId","value":{"parameter":"key"}}],
            "count":{"literal":1},"timeoutMs":10000}]
}
```

Given supports registered preparation flows first, then commands or queries.
When sends commands. Then must observe business state, optionally with
comparisons and collection checks. Use `{"output":{"step":"read","path":["recordId"]}}`
to bind a field of a single observed record. Use nonnegative Int bounds for
count parameters. Store non-secret test values in the top-level `parameterSets`
array with `id`, `version`, `caseId`, `caseVersion` and `values`, or supply
inputs at run time. Never store credentials in a draft or review.

## Review

Create `$d/config.json` using your actual application contracts and deployment
roles. Use a separate file from the optional generation-time
`simulation.config.json` so unapproved work does not block generation.

```json
{
  "model": ".medol/codegen-model.json",
  "contracts": ["backend/src/main/resources/META-INF/medol/journey-interface.json"],
  "endpoints": {"Platform":{"alias":"platform","repeated":false}},
  "select": [{"id":"create-record","version":1}],
  "bundle": "simulation/cases/manual/records/v1.approved.json"
}
```

Set `preparation` to a registry JSON path when using preparation flows.
For repeated roles set `repeated: true` and supply an integer target binding
on each corresponding command or observation.

```sh
node "$j" check "$d/config.json" "$d/v1.json"
node "$j" submit "$d/config.json" "$d/v1.json" "$d/v1.review.json"
# Inspect the snapshot and set REVIEW_TOKEN to the submit result.
node "$j" approve "$d/config.json" "$d/v1.json" "$d/v1.review.json" "$REVIEW_TOKEN" "$REVIEWER"
```

Submit records the source, bindings, interface fingerprints and compiled
preview, without authorizing execution. Approval checks the reviewed inputs
again and exclusively creates the configured v1 bundle. For changes during
review submit to a new snapshot path. For changes after approval create a
new draft and update both select and bundle paths in a new configuration:

```sh
node "$j" draft "$m" create-record "$d/v2.json" "$d/v1.approved.json"
```

This also works with a legacy approved v1 export containing one matching
version. Revisions intentionally drop approval and parameter sets. Store
drafts, snapshots, approved bundles and adoption history in project Git.
Review names and content hashes are not authentication; enforce reviewer
identity and permissions through protected branches or CI.

## Adopt and run

```sh
a=simulation/src/journey-adoption.mjs
s=simulation/cases/journeys
node "$a" preview "$s" "$d/config.json"
# Set ADOPTION_TOKEN to the preview result, not the review token.
node "$a" adopt "$s" "$d/config.json" "$ADOPTION_TOKEN"
node "$a" plan "$s" create-record plan.json
node "$a" preflight "$s" create-record options.json
node "$a" prepare "$s" create-record data.json options.json
node simulation/src/execute-cases.mjs plan.json deployment.json data.json http.json report.json
```

Example options: `{"runId":"run-01","environment":"deployment.json","executor":"http.json","inputs":{"key":"example-01"}}`.
Use a fresh run ID and output files for each new run. Keep deployment,
executor and preparation settings consistent. Toolkit actions `journeys`
and `adoption` forward the same arguments when the required files are present.
