# medol-codegen

## Local project CLI

Build the tool images below first. From an empty project directory, use the
generator image to bootstrap the launcher and a local model. No running MEDOL
service, SQLite workspace, host Node.js or global CLI install is needed.

```sh
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PWD:/workspace" medol-codegen:p3.3 gen init Orders
./medol status
./medol studio
# After editing the model:
./medol sync
./medol check
```

Alternatively run `sh /path/to/es-code-generator/.generator/common/templates/workspace/medol.tpl init Orders`.
Only `init` targets the caller's working directory. It creates a domain and
an empty context, preserving existing files. For an existing source run
`gen init` (or `./medol init`) **without** a name and follow the adoption
instructions before generating over existing applications. Locked projects
cannot be reinitialized. The legacy container command `init` without the
`gen` prefix remains the service-based workflow.

| Project command | Behavior |
| --- | --- |
| `./medol status` | Show source/export/lock presence, pending reviews and active vs configured images. Does not run containers or check drift. |
| `./medol context [ContextName.SliceName]` | Read-only coding brief. Start without a selector, then pass a context, qualified slice or ID. Add `--json` for tools, `--diff` for impact against HEAD or `--base previous.json` for a project-relative export. |
| `./medol studio --diff` | Compare the current export with Git HEAD and mount the temporary report read-only in the editor. Re-export and restart to update it. Plain studio does not load a report. |
| `./medol sync` | Export then generate all enabled targets. Refuses pending reviews or changed pinned image references. |
| `./medol check` | Validate the model, then verify the generation baseline. Both steps mount the project read-only. |
| `./medol upgrade --prepare` | Export with candidate tools and start a locked upgrade review. Inspect before running `./medol upgrade --apply`. |

The coding brief requires a current export, but does not require a generation
lock. Slice briefs list direct neighbors, contracts, Axon5 and Refine paths
from the last file baselines, and existing or proposed Kotlin extension
directories. Model/config matches do not certify file contents: use
`./medol ownership FILE` and `./medol check` for drift. New workspaces include
agent guidance; merge changes to existing project instructions manually.

After building the local tool images, run `node --test test/project-smoke.docker.js`
from this repository. It uses a disposable workspace to exercise the launcher,
standalone backend and frontend generation, model evolution, extension
preservation and drift detection. It does not compile or start applications.

These commands stop at the first failure. A successful export (including
translation synchronization) remains if a later step fails. For preview use
`./medol export`, `./medol diff` and `./medol generate --dry-run` separately.
Refresh older launchers before using the new commands. Run `./medol help`
for the individual steps.

## Locked project workflow

New workspaces include an executable `./medol`. For an existing project copy
`.generator/common/templates/workspace/medol.tpl` to `medol` at its root,
run `chmod +x medol` and add the toolchain block below. Build the local
generator with `docker build -f Dockerfile.codegen -t medol-codegen:p3.3 .`
and build the MEDOL project and exporter images as documented in MEDOL.
Use plain, unquoted image references, preferably registry digests for CI.
Local development tags are mutable and cannot reproduce an overwritten image.

```yaml
toolchain:
  editorImage: medol-project:p3.3
  exporterImage: medol-export:p1.2
  generatorImage: medol-codegen:p3.3
```

From the trusted project root run `./medol validate` then `./medol export`.
Use `./medol adopt` for existing files (review below), or `./medol generate`
for new projects. The launcher accepts the same generator arguments as
`gen` below. Normal commands prefer the lock. To upgrade on a clean branch,
edit the configured references, run `./medol export --upgrade` (writes the
candidate export), then use the review flow below. A preview does not roll
back configuration changes or a prior export.

### Review model impact

After editing the project model, export it first. The diff command is read-only
and verifies the current export's local source and import hashes. The default
baseline is the last **committed export** (Git HEAD), not the index or generation
lock. To compare against another release or without Git, supply its exported
model as a project-relative file.

```sh
./medol export
./medol diff
./medol diff --json
./medol diff --base .medol/previous.json
# With a refreshed launcher and candidate generator while the lock is older:
./medol diff --upgrade --json
# Directly inside the generator container:
gen diff --base .medol/previous.json --json
```

Compare exports produced by the same exporter when isolating a model edit.
Tool changes are flagged but not subtracted. Stable IDs match elements; an ID
change appears as removal and addition. Array position alone does not identify
a slice. Changes are separate from potential downstream impact. Each affected
element includes one shortest ID path in its indicated version, including old
consumers of removed nodes. Deployments, frontends and journeys are candidates
by context, not evidence of a runtime call.

JSON `review` lists logical command/query contracts (not HTTP routes), projections,
specification IDs for matching generated case drafts via `sourceSpecificationId`,
and compatibility review candidates. These are review hints, not a compatibility
proof or a list of all manual tests. The graph uses exported links, value type
references and unambiguous projection lookups. Check unresolved references,
project-wide changes and hand-written integrations separately. Differences exit
successfully; invalid or stale inputs fail the command.

### Review a locked upgrade

Use the release workflow below for launcher changes. For an already exported
candidate, start review directly with `./medol upgrade --review`.
Normal commands still use the previously locked images until apply.

```sh
./medol upgrade --review
# Read .medol/upgrade/review.json and the relative diff/*.patch files.
# Edit only conflicts[].decision, then:
./medol upgrade --apply
./medol ownership backend/pom.xml
./medol verify
```

Review every target's changed inputs, automatic creates, updates, removals and
conflicts. A conflict's `replace` accepts the candidate (including deletion),
`keep` retains local content until either side changes, and `custom` releases
the path to manual maintenance. If an entire target is retired its baseline
is removed; use explicit ownership rules for permanent exclusions. Scaffold
files are create-once. The ownership command shows policy, target and recorded
kind separately. Paths are project-relative. Local secrets and Kotlin extension
directories keep their protection even under broad managed overrides.

Apply re-renders all targets and rejects stale inputs, baselines, tool changes
or changed candidate snapshots. Use `./medol upgrade --refresh` to discard
decisions and review afresh. A pending review blocks normal writes and verify.
Commit the resulting `.medol/upgrade.json` receipt with the lock and baselines;
keep the local review directory private. An apply error rolls back file writes
within that project, not exports, external builds or other projects.

### Release a toolchain and coordinate upgrades

Use Node 24, Git, tar and Docker Buildx. The builder archives an allowlist of
committed inputs from `../medol` and this repository. Both default to HEAD.
Select checkouts with `--medol PATH` and `--generator PATH`, and pin commits
with `--medol-ref REF` and `--generator-ref REF`. Commit release changes first.
Uncommitted edits and untracked files never enter the build contexts.
The generator revision must support release manifest v2.

```sh
node scripts/toolchain.mjs release dev-001 local.json --dry-run
node scripts/toolchain.mjs release dev-001 local.json
node scripts/toolchain.mjs release v2.0.1 release.json --registry registry.example/team --push --platform linux/amd64,linux/arm64
```

A dry run resolves sources and prints build commands without contacting the
registry. Local development builds load versioned tags for one platform
(defaults to the host architecture). Use fresh tags to avoid replacing local
images. Registry candidates require Docker credentials and a unique version.
The builder checks all three tags before pushing, records the Buildx digest
of each image and checks requested platforms in multi-platform indexes.
Enforce immutable tags in the registry to prevent races between publishers.

Manifest v2 records channel, distribution, platforms, source commits,
exporter and generator fingerprints, model/lock/baseline contracts, launcher
version, minimum compatible version and SHA-256, plus the three image
references and their combined checksum. Checksums detect drift. They do
not authenticate a publisher. Use trusted manifests and images only.

The final file appears only after all builds and checks pass. Existing files
block reuse. On failure inspect the adjacent `.partial` journal and registry
before retrying with a fresh version. Already pushed images remain published.

```sh
# From medol-codegen, using the complete artifact from a trusted candidate run
node scripts/toolchain.mjs stage ../medical-imaging candidate.json --gate gate.json --dry-run
node scripts/toolchain.mjs stage ../medical-imaging candidate.json --gate gate.json
(cd ../medical-imaging && ./medol upgrade --prepare)
# Inspect .medol/upgrade/review.json and .medol/upgrade/diff/ and decide each conflict.
node scripts/toolchain.mjs apply-upgrade ../medical-imaging candidate.json --gate gate.json
# To repeat verification before committing
node scripts/toolchain.mjs verify-upgrade ../medical-imaging candidate.json --gate gate.json
```

Stage updates the three references in the canonical two-space-indented
`toolchain` block and stores v2 metadata as an inline `toolchainRelease`
mapping in `.medol/medol.yml`. The lock and launcher stay unchanged until apply. Prepare refreshes the
export and starts a review. Projects with a v2 release reject legacy manifests. Digest-locked
images cannot revert to tags.

The first v2 upgrade recognizes the original v1 launcher by its exact hash
or accepts an already matching candidate. Investigate local edits or version
incompatibility before staging. A changed launcher requires an explicit
`replace` decision in the review. Apply checks the candidate against the
exporter, generator and launcher fingerprints, installs the executable and
records the release in the lock and upgrade receipt. Commit the reviewed
launcher and configuration with the resulting project changes.

### Toolchain CI and candidate admission

The MEDOL repository runs its TypeScript tests and editor build on pushes
and pull requests. The release workflow lives in medol-codegen under
`.github/workflows/project-upgrades.yml`. It tests the generator checkout
and the exact MEDOL and downstream revisions in `scripts/ci-pins.json`.
Update those pins by reviewed changes after the commits are available on
GitHub. A passing MEDOL build alone does not change an existing candidate.

| Trigger | Checks and outputs |
| --- | --- |
| Pull request or branch push | Install locked generator dependencies and run repository-local tests without private checkouts. |
| Main push | Also run the complete generator suite including the Federation Learning engine import contract, MEDOL tests and production build. Build dual-platform indexes in a disposable registry and exercise both downstream projects. The rehearsal artifact refers to a registry that disappears with the runner. |
| Manual dispatch on main | Supply a unique candidate version. Run the same gates using GHCR. Only a successful run produces the candidate artifact. |

For private sibling repositories, set `MEDOL_READ_TOKEN` with read access to
the three pinned repositories. Restrict both `toolchain-ci` and
`toolchain-candidate` environments to main. Configure required reviewers and
the `MEDOL_REGISTRY_USER` and `MEDOL_REGISTRY_TOKEN` secrets for GHCR package
access **only** on `toolchain-candidate`. Use immutable version tags.
Keep generated registry credentials out of the project workspaces.

The gate probes all three images on linux/amd64 and linux/arm64 and checks
their revision labels. The native runner executes downstream checks by index
digest. The other architecture runs a smoke check by the child digest from
that same index. Each regression starts from a temporary Git archive.
The only automated conflict resolution is the exact launcher transition
pinned in the inventory. Unexpected additions, removals and updates outside
generation records block admission. The project lock must match the candidate.

- Medical Imaging runs its baseline check, repeat export and business contracts.
- Federation Learning repeats the project export, verifies all targets,
  runs dictionary initialization tests and checks both the packaged dictionary
  and the expected active seed against the generation baseline. A recorded
  `keep` is preserved and reported. The legacy consistency command compares
  non-project exports and assumes the packaged seed is always generated.

The success artifact pairs `candidate.json` with `gate.json`, which records
the manifest SHA-256, source commits, platforms and downstream targets.
Only the manual candidate artifact is suitable for review before staging.
A registry tag can exist even when a later check fails. Inspect the job log
and any incomplete build journal, then retry with a fresh version.
This workflow does not promote stable releases or deploy projects.

To rehearse with sibling checkouts at the pinned commits and a clean
committed generator revision, run the following from medol-codegen.
Use new paths for each run. Local mode checks one platform and cannot
produce a registry admission report.

```sh
node scripts/toolchain.mjs release dev-002 local.json
node scripts/ci-gate.mjs local local.json local-report.json
```

### Compatibility and downstream admission

`scripts/compatibility.json` defines the supported MEDOL and generator version
pairs, manifest and gate formats, CodegenModel, lock and baseline versions,
launcher transitions, registry platforms and target sets per downstream project.
Treat release tags as opaque identifiers. CI tests exact commits and image
digests. Reusing a locked version for different content fails admission.
Changing the matrix requires a fresh report. Keep the policy and original
artifact available with the upgrade commit for recovery.

Registry staging requires the original candidate file and a passing v2 gate
report from a trusted release run. Report hashes detect drift and do not prove
publisher identity. Keep both files outside the downstream checkout. A local
report can exercise the same commands with a local development build. Local
development staging without a report remains available. Rehearsal reports
cannot authorize registry upgrades.

1. Start at the downstream Git root on the exact clean commit tested by CI.
   Stage checks the manifest bytes, matrix fingerprint, both project results,
   revisions, platform coverage, launcher and baseline. A newer project
   commit requires updated CI pins and another run.
2. Prepare using the project launcher and review locally. Only accept the
   launcher replacement if its diff is expected. Stop on unexpected changes.
   The host `apply-upgrade` command compares the prepared project and decisions
   with CI before invoking the launcher. Direct launcher commands do not
   enforce host admission policy.
3. Apply runs verification against the tested result, including the lock,
   receipt, generation records and baselines, then runs `./medol check`.
   Generation timestamps may vary. File bytes must still match their own
   baseline. If post-apply verification fails, leave the changes uncommitted
   and inspect the diff. Commit only the verified toolchain changes together
   in a dedicated single-parent commit. Retain its full ID and the gate artifact.

### Roll back a committed upgrade

Use the same manifest and gate as the upgrade. The first command is read-only
in the project. Inspect the changed paths and previous revision in the last
JSON line, then pass its `plan` hash to authorize that exact inverse patch.

```sh
node scripts/toolchain.mjs rollback ../medical-imaging candidate.json --gate gate.json --commit "$UPGRADE_SHA"
node scripts/toolchain.mjs rollback ../medical-imaging candidate.json --gate gate.json --commit "$UPGRADE_SHA" --apply "$PLAN"
git -C ../medical-imaging diff --cached --stat
```

Both runs require a clean checkout, an ancestor upgrade whose parent was
tested, and an intact installed state. The command checks that only toolchain
paths changed, applies the inverse patch to a temporary archive of current
HEAD, compares the restored baseline and previous tools, and runs the old
`./medol check` there. Retain access to the old images, including original
legacy tags. A failed check or a stale plan blocks writes. A successful
apply stages a reverse patch for review and a new commit. Later unrelated
business commits stay in place. No history is rewritten. This restores
project files only. Database migrations, live services and published images
require separate operational recovery.

### Coordinate multiple workspaces

For multiple **trusted** workspaces, use a local inventory; directories are
relative to the inventory, and each project's executable ./medol runs there.

```json
{"schemaVersion":1,"projects":[{"id":"medical-imaging","directory":"../medical-imaging"},{"id":"federation-learning","directory":"../federation-learning"}]}
```

```sh
node scripts/projects.mjs inventory.json doctor --report before.json
node scripts/projects.mjs inventory.json stage --release candidate.json --gate gate.json
node scripts/projects.mjs inventory.json export
node scripts/projects.mjs inventory.json review
# Review each project's files separately; apply only approved projects.
node scripts/projects.mjs inventory.json apply-upgrade --project medical-imaging --release candidate.json --gate gate.json
node scripts/projects.mjs inventory.json verify --project medical-imaging --report after.json
```

Omitting --project selects all entries; repeat it to select several. Use
preview for dry-run upgrades or refresh to reset reviews. Each invocation is
independent: stop and inspect failures before moving to the next step.
Reports require a new filename and contain IDs and exit codes, not child logs.
Any failure exits nonzero after checking the other selected projects.

### CI for business projects

On a clean checkout with the pinned images available, run `./medol validate`
and `./medol verify` before compilation/tests. Both mount the workspace read-only.
Doctor checks hashes only; verify additionally renders into temporary storage
and fails if the result would change the project. Do not export or upgrade in
this check. Keep normal application tests separate from generation checks.

Before the first CI run, check that Git includes all generated files tracked
by the baselines. Older repositories may ignore paths such as
`docs/generated/`. Use `git check-ignore -v <path>` and narrow the ignore
rule before committing. Verify again from a clean checkout. A retained file
can pass hash checks and still be incompatible with a newer consumer: compile
all applications and test the reviewed cases against their model and interface
snapshots. When the model changes, review and version the case fixtures again;
do not disable model digest or interface fingerprint checks.

### Optional project deliverables

Enable either target under the existing `generators` key in `.medol/medol.yml`.
The launcher and the generator use the same exported model; neither needs a
running studio or a SQLite workspace. Keep reviewed artifacts with the project.

```yaml
generators:
  docs:
    enabled: true
    mode: requirements
    language: zh-CN
    output: .
  simulation:
    enabled: true
    mode: drafts
    output: simulation
```

When adding targets to an existing lock, follow the full upgrade procedure
above. Review all proposed changes, especially when narrowing a previous
full target. After that, refresh independently with
`./medol generate --target docs` or `./medol generate --target simulation`.

- Docs: `documentation` generates [nine selectable Markdown documents](docs/engineering-docs.md#project-documentation)
  and a section index. `requirements` generates `docs/generated/requirements.md` and JSON
  with slice IDs, actors, commands, event alternatives, queries, automation
  and explicit acceptance specifications. `engineering` (legacy default)
  generates the engineering design. `all` generates both. Write additional
  content outside the generated directory.
- Simulation: `drafts` writes `cases/generated/model-drafts.json`,
  `cases/generated/model-scenarios.json` and the project journey catalog
  `cases/generated/model-journeys.json` under the output directory. `runtime`
  retains the previous generator behavior. `all` also generates drafts and
  uses the runtime's `simulation-model.json` as their scenario source.
  In draft-enabled modes the flow limit does not truncate explicit specs.
  Check sourceSpecificationId against the requirements. Flow candidates are
  inferred, not acceptance criteria. Copy candidates for review; never edit
  the generated files. Resolve review issues and approve separately before
  adding cases to the project's approved catalog. Generation does not run tests.

### Application targets

Export the project's `.medol/source.medol` using MEDOL project export. Set up
`.medol/medol.yml` in the business repository, for example:

```yaml
generators:
  axon5:
    output: backend
  refine:
    output: console
  simulation:
    output: simulation
ownership:
  console/src/extensions: custom
  simulation/pipelines: scaffold
  backend/pom.xml: managed
  backend/src/main/kotlin/org/example/orders/domain: generated
  backend/src/main/kotlin/org/example/shared/infrastructure/configuration/AxonEventProcessorConfiguration.kt: generated
```

To restrict the Refine command pages in project mode, configure the target in
`.medol/medol.yml`. Use actor names from the source model.

```yaml
generators:
  refine:
    output: console
    frontendApp: OrdersConsole
    commandSelection: declared
    excludeActors: [Device]
```

The default `all` keeps the existing Refine filters. With `declared`, business
slices need both a screen and an actor. A matching excluded actor suppresses the
whole slice even if it also names a human actor. Imported capabilities retain
their internal filters. Actor exclusions also apply to those capabilities.
Omit `excludeActors` if no actor needs exclusion. Unknown actor names and invalid
modes stop generation. Processor outputs are identified across the full model
before Refine scopes the result to the selected application. An empty selection
produces no command pages. The Refine generation record contains the selected
command IDs. UI filtering does not enforce backend authorization.

Run in the generator container with the trusted project mounted at /workspace:

```sh
gen generate --dry-run
gen generate
gen doctor
# After initial generation, refresh one configured target:
gen generate --target refine
gen doctor --target refine
# After intentionally changing exporter or generator builds:
gen upgrade --dry-run
gen upgrade --review
# Resolve conflicts before applying.
gen upgrade --apply
gen verify
```

Use a clean Git branch. Commit the source, configuration, export, generated changes,
`.medol/medol.lock` (v2) and `.medol/baselines/<target>.json` together.
Legacy v1 locks have no target attribution: archive them outside the project and review
a first-generation preview. Existing release provenance under `.medol/generation/` is separate.
The lock detects tool changes by version and content digest;
it does not download tooling. Keep the matching images available.
Each selected target renders in its own temporary directory. Tool upgrades and
target-set changes require a full run. A partial refresh does not advance other
baselines: run full doctor before release. Use Node 24 locally or the codegen image.
Project export must include the import graph. Re-export after editing imported files.
Each generator can declare additional required and optional files in
`app/project-inputs.js`. Input paths are relative to the project root.
Set `environment` under operations or docs (default dev) and `frontendApp` under
refine (default all). Stale translation bundles are rejected unless you explicitly
opt out of translations with top-level `skipTranslations: true`.

### Adopting an existing project

Start on a clean branch without a lock. Export the current local model first. Use
the same generator build and settings throughout the review. All configured targets
are reviewed together; this is not a partial update.

```sh
gen adopt --dry-run       # counts only, writes nothing
gen adopt                 # create the local review, or check an existing review
# Inspect .medol/adoption/review.json and its relative diff/*.patch files.
# Edit only the decision field on each conflict.
gen adopt --apply --dry-run
gen adopt --apply
gen doctor
```

Identical outputs join the baseline without a rewrite. Missing outputs appear in
each target's create list. Existing scaffolds, configured custom paths and unrelated
project files are left alone. No existing file is deleted during adoption. A patch
shows local content on the left and the proposed generator output on the right.
Review binary changes in a separate clean generation. Do not commit or distribute
the local review directory: patches may contain private source. It has its own
ignore file.

| Decision | At adoption | Subsequent generation |
| --- | --- | --- |
| `null` | Blocks application | No baseline written |
| `replace` | Install the reviewed output | Normal generated or managed file |
| `keep` | Preserve the local file and track both hashes | Block if either side changes; matching versions rejoin normal tracking |
| `custom` | Preserve the local file | Project owns it, no overwrite or drift check |

Use `keep` for a reviewed divergence, not as an automatic choice for all files.
If a retained version breaks a build, run
`./medol upgrade --review --revisit path/to/file other/file` to request new
decisions on specific divergent keep files, even without further input changes.
This also includes ordinary conflicts. Use --refresh instead of --review to
replace a pending review. No paths or force flag are needed at --apply.
To resolve a later keep conflict, align the versions through the model or template,
move custom logic into an extension, or assign the specific path to custom ownership
in medol.yml. There is no implicit merge or bulk force option.

Application re-renders every target and checks the toolchain, inputs, candidate
snapshot, current files and conflict list. A stale plan blocks writes. After
intentional changes, run `gen adopt --refresh` to start a fresh review; this resets
decisions. Commit the audit receipt `.medol/adoption.json`, lock, baselines and
reviewed project changes together. The receipt records choices and hashes, not
full source. It is a local decision log, not a signed approval.

### Ownership

Equal files are adopted on first generation. Different existing files block writing.
Longest matching project-relative ownership prefix wins. Custom paths are untouched,
scaffolds are created once, managed files update only from an unchanged baseline and
require review for removal. Other generated files are removed when obsolete and unmodified.
Explicit `generated`, `managed`, `scaffold` and `custom` prefixes take precedence
over Kotlin domain and infrastructure scaffold defaults. Use narrow paths for
regenerated value types and configuration. Keep decision overrides and adapters
outside these prefixes. Prefixes match complete path segments, without globs.
Private/local JSON and YAML files, environment files, custom/manual directories,
Git metadata and node_modules remain protected. Files with a `.custom.*` suffix
remain create-once. Review policy changes with `./medol ownership FILE` and a
dry run. Switching to scaffold preserves the last generated hash so that a later
switch back detects local edits.

No automatic three-way merges. Conflicts stop the plan before applying it. Writes are
atomic per file; caught write errors restore prior file contents in reverse order.
The in-memory rollback does not survive process termination. Avoid concurrent edits.
If a process crashes, inspect Git status and verify no writer is active before removing
the empty `.medol/generating` directory. Legacy init, update writes and partial gen
invocations are blocked in locked projects.

`medol-codegen` is the custom Yeoman-based generator used by the MEDOL
pipeline. It generates Axon/Axon 5 Kotlin/Spring Boot backends, Refine
frontends, operations assets, and simulation artifacts from MEDOL's
`CodegenModel`.

See [Generation and Delivery Traceability](RELEASE-TRACEABILITY.md) for model/source
hash checks, stable package and four-part image versions, the shared release runtime
API, manifest/ledger contracts, and focused support-only sync commands.

The project ships a standalone Docker image built from the official Node slim base image. The image bakes `.generator` into `/opt/codegen/.generator` and exposes a small local `gen` runner that executes the bundled generator directly.

See [Interaction](docs/interaction.md) for authenticated read model refresh and bounded result waits in Axon5 and Refine, including global, per-resource and per-call settings.

See [Axon5 Execution](docs/axon5-execution.md) for post-commit dispatch, shared execution profiles, and durable ModelInference work.

## Image Layout

Inside the container:

```text
/opt/codegen/.generator    custom generator bundled in the image
/workspace                 mounted project workspace
```

Running `gen` with no arguments is equivalent to:

```bash
gen /opt/codegen/.generator/app/
```

The container default command is `/bin/bash`; enter the container first, then run `gen` manually. Running `gen` with a generator path executes that generator through the local Yeoman runner:

```bash
gen /opt/codegen/.generator/app/ --generator axon5 --generator-type Skeleton
```

## Build Image

Build the custom image from this repository:

```bash
docker build -f Dockerfile.codegen -t medol-codegen .
```

The image build:

- starts from `node:22-bookworm-slim`
- sets `HOME=/tmp/yo-home`
- copies `.generator` to `/opt/codegen/.generator`
- runs `npm ci --omit=dev` inside `/opt/codegen/.generator`
- installs the local `gen` runner at `/usr/local/bin/gen`
- starts an interactive bash shell by default

## Run Container

From the project directory that contains `codegen-model.json`:

```bash
docker run -it \
  -p 3001:3000 \
  -v $PWD:/workspace \
  --name codegen \
  --rm \
  medol-codegen
```

This opens a bash shell in the container. The mounted `/workspace` is where generated files are written.

## Generate Code

Inside the container:

```bash
gen
```

Then select:

- `Skeleton` to generate the base Kotlin/Spring Boot project structure
- `slices` to generate slice-level commands, events, read models, REST resources, processors, and specifications
- concept-root state generation is derived from Medol `concept` references and slice identity fields

For Axon 5 slice generation, choosing `slices` opens a context filter, a keyword
filter, and then a multi-select slice list. The same selection can be scripted:

```bash
gen /opt/codegen/.generator/app/ --generator axon5 --generator-type slices --slice-filter RuntimeAgent
gen /opt/codegen/.generator/app/ --generator axon5 --generator-type slices --context RuntimeOnboarding --slices VerifyRuntimeInfrastructure,DeployRuntimeAgent
gen /opt/codegen/.generator/app/ --generator axon5 --generator-type slices --all-slices
```

The top-level generator supports four targets:

- `axon5` for the Axon Framework 5 backend generated directly from CodegenModel
- `refine` for the React refine frontend foundation
- `operations` for Docker Compose, APISIX, Kubernetes, K3s, and Harbor operations artifacts
- `simulation` for deterministic business-flow simulation artifacts

## Initialize A Generated System Workspace

Run `init` from a system root to create the standard `.medol` workspace, fetch
the latest CodegenModel plus the MEDOL source snapshot, and create root `README.md`, `AGENTS.md`, and
`.gitignore` templates:

```bash
cd federation-learning
init --workspace-id <medol-workspace-id> --language zh-CN
```

`init` writes the fetched model to `.medol/codegen-model.json`, writes the MEDOL
source to `.medol/source.medol`, and creates `.medol/medol.yml` when it is missing. It keeps existing template files unless
`--force` is passed. The default language is `zh-CN`, so this is equivalent:

```bash
init <medol-workspace-id>
```

To refresh only the model and MEDOL source later:

```bash
update --workspace-id <medol-workspace-id>
```

`update` also defaults to `.medol/codegen-model.json` and `.medol/source.medol`;
use `--output` or `--source-output` only when you intentionally want a different
path. Pass `--no-source` to refresh only the CodegenModel JSON.

When `codegen-model.json` contains lifecycle `transitions`, the Axon 5 generator
uses them to generate command state guards for transitions with an inferred
`from` state. Read-model fields such as `canSubmit`, `canPause`,
`availableActions`, and `blockedReason` are preserved by the Refine generator as
resource action-control metadata and row command buttons are disabled when a
matching `canXxx` field is false.

MEDOL provides a built-in Identity Access Management (IAM) model. Business
models normally only define actors; import the built-in IAM model from MEDOL
when the generated system should include IAM command/read-model slices. The
Axon 5 generator consumes the resulting `codegen-model.json` and derives actor
roles plus command/read-model permissions from the combined model.

Import IAM at the top of the MEDOL source and choose the deployment module:

```medol
import identity-access-management as Iam deploy FederationLearningSupport
```

Then export the CodegenModel normally:

```bash
cd ../medol
npm --silent run medol:to-codegen-model -- examples/fl/federation-learning.medol > examples/fl/codegen-model.json
```

Embedded IAM writes its login resource and authorization bootstrap into the
selected deployment module while shared JWT/current-user runtime code remains in
`shared-kernel`. If the IAM import is omitted, the generator does not add the
IAM domain model.

Generated services can switch authentication with `MEDOL_SECURITY_PROVIDER`.
`local` validates tokens issued by the generated `/api/auth/login` resource.
`supabase` validates Supabase JWTs through the configured issuer or JWK set.
When embedded IAM is present, the generated login and current-user resolver use
the `AuthIdentityRepository` port. The default
`BuiltinReadModelAuthIdentityRepository` maps that port to the IAM read model
repositories generated from the embedded IAM model, and is guarded with
`@ConditionalOnMissingBean` so projects can provide their own repository
implementation for an existing account store, read model, or external identity
service without renaming MEDOL fields or adopting the default storage tables.

Admin bootstrap is explicit and disabled by default:

```bash
MEDOL_SECURITY_ADMIN_BOOTSTRAP_ENABLED=true
MEDOL_SECURITY_ADMIN_BOOTSTRAP_SETUP_TOKEN=change-me
```

Give the first administrator the console's direct `/setup/admin` URL and
share the setup token separately through a secure channel. The administrator
enters the token in the form. With `local` auth, they choose their username and
password. With `supabase`, create or invite the account in Supabase first and
use that account to complete setup. The login page does not discover setup.

For automation, use `POST /api/auth/setup-admin` with `setupToken`, `username`,
and `password`, or `POST /api/auth/setup-supabase-admin` with a Supabase bearer
token and `setupToken`. Both endpoints seed model-derived permissions, roles,
and grants, then dispatch IAM commands to register and bind the administrator.
The IAM database records completion and rejects repeated setup. Disable
bootstrap and remove the token after the administrator can sign in.

For the frontend target, run `gen`, choose `refine`, then choose:

- `Skeleton` to copy the React refine/shadcn frontend foundation into the current workspace
- `all` to generate these config-driven files:
- `src/providers/resources.tsx`
- `src/providers/app-router.tsx`
- `src/pages/<screen>/list.tsx`
- `src/pages/<screen>/create.tsx`
- `src/pages/<screen>/edit.tsx`
- `src/pages/<screen>/show.tsx`
- command pages for outbound screen commands

The refine generator derives navigation resources from `slices[].readmodels` where `listElement` is `true`. Commands never create menu resources; event dependencies attach selected commands to the matching list as create, edit, delete, or row actions.

Frontend application boundaries are modeled separately from backend
deployments. A backend deployment describes where context APIs run; a frontend
application describes which contexts or slices are visible in one generated
console. For example:

```medol
frontend FederationLearningConsole {
  includes FederationManagement from FederationLearningPlatform
  includes TrainingOrchestration from FederationLearningPlatform
  includes IdentityAccessManagement from FederationLearningSupport
}

frontend FederationLearningParticipantConsole {
  includes RuntimeAgentOperations from FederationLearningRuntimeAgent
  includes IdentityAccessManagement from FederationLearningRuntimeAgent
}
```

Generate a single console with:

```bash
gen /opt/codegen/.generator/app/ --generator refine --generator-type all --frontend-app FederationLearningParticipantConsole
```

or:

```bash
CODEGEN_FRONTEND_APP=FederationLearningParticipantConsole gen /opt/codegen/.generator/app/ --generator refine --generator-type all
```

When a frontend application is selected, generated resources, routes, pages,
i18n, and TypeScript command/value-type models are projected to that frontend
application. Each projected resource still uses the backend data provider
declared by `from <BackendDeployment>` when present, and otherwise falls back
to the context's backend deployment. When no `--output` is supplied, the refine
generator writes the selected frontend application into a project directory
derived from its name, for example `FederationLearningParticipantConsole`
becomes `federation-learning-participant-console`. Pass `--output` to override
that directory explicitly. This keeps frontend granularity and
backend service granularity intentionally independent.

The refine generator is template-based, mirroring the Axon generator layout:

- `templates/src/providers/resources.tsx.tpl`
- `templates/src/providers/app-router.tsx.tpl`
- `templates/src/pages/list.tsx.tpl`
- `templates/src/pages/form.tsx.tpl`
- `templates/src/pages/command-form.tsx.tpl`
- `templates/src/pages/show.tsx.tpl`
- `templates/src/pages/index.ts.tpl`

Create/edit/delete capabilities are generated only when matching event-modeling commands exist. Commands marked with `startsLifecycle` generate the resource create form with `useCommandForm`; item commands generate command routes and `CommandButton` actions.

When generating `all`, `resources`, `router`, or `pages`, the refine generator prompts for the commands to generate. Unselected commands are omitted from resource metadata, routes, list action buttons, and command form pages.

### Generated Frontend Branding

Refine skeletons derive the application title and green, white-letter SVG icon
from the initials of the modeled domain (for example, `FederationLearningPlatform`
becomes `FLP`). The selected frontend application's `domain` takes precedence in
multi-domain models. Sidebar/login branding, browser title and favicon use the
same identity; frontend names and output directory names remain unchanged.

Regenerate `Skeleton` to update these root files in an existing frontend, then
run the usual resources/pages generation. Resource-only generation does not
rewrite `src/App.tsx` or `index.html`. The previous fixed image assets are no
longer copied into new skeletons; existing unused assets are not deleted.

### Frontend extension, override, and blueprint model

Generated Refine projects use generated pages as fallback implementations and
keep business customization in stable hand-written extension points. This is
intentionally close to Backstage's extension/override style without requiring a
large runtime plugin system up front.

```text
             Medol
               |
      Generator / Build time
               |
    +----------+----------+
    |          |          |
Blueprint  Extension  Override
    |          |          |
    +----------+----------+
               |
       Static Composition
               |
            React App
```

- **Blueprint** is the planned typed composition unit for resource pages,
  toolbars, row actions, field renderers, and static override registration.
- **Extension** is app-level behavior such as provider wrapping, backend module
  filtering, resource filtering, backend URL resolution, header actions, route
  guards, and additional access decisions.
- **Override** is a targeted replacement for generated fallback behavior, such
  as a page, command page, resource metadata entry, or menu icon.

The current lightweight extension points are:

- `src/domain/app-extensions.tsx`
- `src/domain/page-overrides.tsx`
- `src/domain/resource-overrides.tsx`
- `src/domain/menu-icons.tsx`

The generator also writes `EXTENSIONS.md` for each frontend application. This
manifest lists backend modules, resources, commands, fields, override keys,
default fallback files, type signatures, and stable hand-written paths. Treat it
as the local contract for what business code can customize without editing
generated `src/contexts/**` pages.

Constrained values should be modeled explicitly in Medol with `enum` or scalar `oneOf` value types. The Refine generator renders those static fields as `Select` controls and emits matching Zod schemas. For runtime-maintained option sets, mark a string field with `dictionary "DICTIONARY_CODE"` and provide a standard `DictionaryValueCatalog` read model with `dictionaryCode`, `valueCode`, `displayName`, optional `displayOrder`, and either `state` or `active`. The generated form submits the selected `valueCode` and queries the catalog by `dictionaryCode`. `.generator/common/core/field-options.js` only preserves compatibility with explicit option metadata in the codegen model; it no longer carries business-specific field-name dictionaries.

Command forms also understand Medol derived lookup fields as display snapshots. When a command has an id field plus a derived field such as `selectedCustomerName: String? display derived from CustomerCatalog.customerName by customerId`, the generated form renders only the `customerId` selector. Selecting a customer submits both `customerId` and the hidden `selectedCustomerName` snapshot, copied from `CustomerCatalog.customerName`. Multiple snapshot fields may point at the same selector key with the same `by customerId` lookup; the form copies each snapshot from the selected read-model record. These snapshot values are for display/audit payloads only and should not be used for authorization or business invariants.

You can invoke the bundled generator explicitly:

```bash
gen /opt/codegen/.generator/app/ --generator refine --generator-type all
```

## Generate operations artifacts

### Observability

### Browser Origins

Declare actual browser-facing origins in `operations/config/<environment>.yml`:

```yaml
environments:
  local:
    browserOrigins:
      - https://console.example.com
```

Generated Axon5 backends accept any browser Origin and support credentialed CORS
requests. Existing `MEDOL_SECURITY_ALLOWED_ORIGINS` environment variables and
`medol.security.allowed-origins` settings no longer restrict these backends.
Operations retains `browserOrigins` configuration for compatibility with older
generated applications. Authentication and permission checks continue to apply.

### Telemetry Configuration

Operations owns observability deployment configuration, not application business logic
or deployment execution. Axon5 applications export OTLP HTTP/protobuf through
Micrometer/OpenTelemetry; no SkyWalking/Elastic-specific SDK is generated.

Configure an environment in `operations/config/local.yml`, then regenerate both
Axon5 and operations (and rebuild application images):

```yaml
environments:
  local:
    observability:
      mode: managed
      samplingProbability: 0.1
      storageSize: 10Gi
```

- `disabled` (default): no managed backend and no application export.
- `managed`: pinned `grafana/otel-lgtm:0.41.0`, limited to local/dev/test. Includes
  Collector, metrics, logs, traces and Grafana. Compose binds Grafana to loopback;
  Kubernetes uses ClusterIP/PVC. This reference image is not production HA.
- `external`: set `observability.endpoint` to an existing OTLP HTTP base URL.
  Use this for production or centralized collection across deployment sites.

Generated instructions live in `operations/observability/<environment>/README.md`.
An independent component reference is also generated under
`operations/observability/<environment>/reference/`: a Compose stack with pinned
Collector, Prometheus, Loki, Tempo and Grafana images, explicit signal pipelines,
persistent volumes, provisioned data sources, an ingestion dashboard and a scrape
failure alert rule. It does not use Mimir. Set a private Grafana password using
`.env-example`; its default host ports are 13000 (Grafana) and 14318 (OTLP HTTP),
both loopback-only. Follow its README for startup and application connectivity.
To use it instead of managed LGTM, configure `external` with a Collector address
reachable from the application. This standalone reference is opt-in and is not
included in managed image packaging or simulation service selection. Its
`images.json` lists the images needed for separate/offline deployment.

The backend is part of generated deployment manifests, so existing deployment
tools can apply it. Simulation service allowlists must include `medol-observability`
when managed mode is used. It is not an application startup dependency.
Operations image delivery includes the managed image as a dependency.

For native JVM development export `MEDOL_OBSERVABILITY_ENABLED=true` and
`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`; Compose service DNS only works
inside its network. Host process environment is not populated by Compose `.env`.
Never expose the reference stack's unauthenticated OTLP port publicly.
Provide external collector authentication through private Spring OTLP header
configuration or Secrets, not endpoint URLs. Payload/metadata dumps are disabled
unless `MEDOL_AXON_LOG_PAYLOAD_ENABLED=true`; diagnostic opt-in can expose secrets.

This baseline does not implement Axon token-lag metrics, full asynchronous Axon
trace propagation, a model execution UI, Python/browser instrumentation or alert
delivery. Those are separate extensions, not capabilities implied by installing LGTM.

When `networkTopology.sites` is configured, Compose also follows those deployment
boundaries: `operations/docker-compose/<environment>/sites/<site>/` contains one
self-contained project, local gateway configuration and site-specific database
initialization files. The environment root is an index, not a combined release.
Each site's remote service URLs must be configured through its private `.env`.
With no modeled sites, the conventional combined Compose output remains available.

The `operations` generator reads the same `codegen-model.json` and derives an intermediate `OperationsModel` before rendering platform files. The model keeps application topology, infrastructure, gateway routes, images, ports, health checks, environment defaults, and per-environment overrides separate from renderer-specific details.

Run generators from the generated system root. By default the generator reads
`.medol/codegen-model.json` and `.medol/medol.yml` in the current directory. Operations
deployment settings are loaded separately from `operations/config/`. Legacy
`codegen-model.json` at the current directory root is still accepted for
compatibility.

Example system workspace:

```text
federation-learning/
  .medol/
    codegen-model.json
    medol.yml
  federation-learning-platform/
  federation-learning-console/
  federation-learning-participant-console/
  federation-learning-runtime-engine/  # hand-written business runtime, not generated by the simulation generator
  operations/
```

Use `.medol/medol.yml` to route generator output:

```yaml
name: Federation Learning
generators:
  axon5:
    output: federation-learning-platform
  refine:
    output: federation-learning-console
  operations:
    output: .
```

Add dependencies for hand-written backend extensions directly to the
application module's `pom.xml`, after the `MEDOL generated dependencies: end`
comment inside the top-level `<dependencies>` element. Axon 5 refreshes the
marked block and preserves application declarations outside it. A dependency
declared in both blocks stops generation with the module and Maven coordinates.

On the first regeneration of an unmarked POM, a declaration matching the
template is adopted into the generated block. Additional direct dependencies
are kept. If a legacy declaration shares the template's coordinates but
differs in version, scope, or other fields, resolve the conflict in the POM
before regenerating. This preservation applies to direct dependencies in
application modules.

When the model declares multiple `frontend` applications, generate each frontend
into its own project directory before packaging:

```bash
gen /opt/codegen/.generator/app/ --generator refine --generator-type all \
  --frontend-app FederationLearningConsole

gen /opt/codegen/.generator/app/ --generator refine --generator-type all \
  --frontend-app FederationLearningParticipantConsole
```

Keep deployment configuration under `operations/config/`: `common.yml` is
shared, `<environment>.yml` is committed environment configuration, and
`<environment>.private.yml` is an ignored machine-specific override. The selected
`--environment` determines which pair is loaded.

Environment overrides may contain YAML lists, including per-application
`environmentVariables`. Put non-secret values in `<environment>.yml` and
reference Kubernetes Secrets for credentials; do not put credentials in a
committed ConfigMap override. For example:

```yaml
environments:
  test:
    applicationOverrides:
      backend-service:
        environmentVariables:
          - name: MEDOL_SECURITY_ALLOWED_ORIGINS
            value: https://console.example.test
```

Kubernetes environment overlays share a base namespace and resource names.
Deploy separate environments to separate clusters unless the application has
its own isolation overlay.

For a local development registry, use `operations/config/dev.private.yml`:

```yaml
registry:
  host: registry.internal:5000
  scheme: http
  namespace: team
  insecure: true
```

After changing a private registry address, prepare the local overlays and K3s
node registry config without regenerating the operations project:

```bash
bash operations/scripts/prepare-registry.sh dev
```

This generated shell script uses Bash and awk only. It reads simple scalar
registry values and does not call Node or Python.

With this layout, run from the system root:

```bash
cd federation-learning
gen /opt/codegen/.generator/app/ --generator operations --generator-type all --environment dev
```

`simulation` is a separate generator target. Configure it only when the system
needs generated simulation artifacts, for example `output: simulation-service`.
Do not point it at a hand-written runtime or engine project.

The top-level generator also creates system-level `README.md`, `AGENTS.md`,
and `.gitignore` in the current directory when they do not already exist. Use
`--skip-workspace-files` to skip those files, or `workspaceFiles.overwrite:
true` in `.medol/medol.yml` when you intentionally want to regenerate them.
Those workspace file contents live under
`.generator/common/templates/workspace/` and are rendered by
`.generator/common/core/workspace-templates.js`.

Supported operations targets are:

- `all`: operations model, APISIX, Docker Compose, Kubernetes, K3s, Harbor, zot, and enabled Rancher assets
- `model`: operations model and shared operations/document-support files
- `apisix`: APISIX standalone/declarative configuration
- `docker-compose`: Docker Compose operations files
- `kubernetes`: Kubernetes base manifests plus the selected environment kustomization
- `k3s`: K3s-flavored manifests rendered from the same Kubernetes renderer
- `harbor`: optional Harbor registry operations assets
- `zot`: optional lightweight OCI registry operations assets with ARM64-friendly container deployment
- `rancher`: opt-in shared management deployment; Helm for cloud environments or Docker/k3d for local tests

Rancher is disabled unless explicitly enabled in `operations/config/common.yml` or an environment override. It is management infrastructure, outside application/site manifests, and is generated once under `operations/rancher/<environment>/`. No business MEDOL syntax is required.

```yaml
rancher:
  enabled: true
  version: v2.13.1
  hostname: rancher.example.com
  privateCA: true
  tlsTermination: external # or ingress with a supplied TLS Secret
  # site: cloud          # optional; must name an existing networkTopology site

environments:
  local:
    rancher:
      mode: docker
      hostname: rancher.k3d.test
      httpsPort: 24443
      apiPort: 26443
```

Generate with `--generator operations --generator-type rancher --environment prod` (also included in `all`, `k3s`, `kubernetes`, and `docker-compose` when enabled). Generated `rancher.mjs` requires an explicit management context for installation, accepts runtime TLS file references, and supports non-mutating `--dry-run`. Docker preparation creates credentials only at runtime in ignored `.work/`; its single-node k3d configuration preserves the default kubeconfig context. Participants register their independent K3s clusters using runtime credentials from Rancher.

The Docker compatibility profile for **v2.13.1 only** preserves Turtles-managed CAPI or disables duplicate CAPI provisioning in Turtles before installing standalone CAPI. It includes the matching CRDs and narrowly scoped API-extension CA Secret watch permission. Other versions do not silently reuse these patches. Admission policies and TLS verification are never disabled by the generated helpers. Review the generated README and vendor compatibility before deploying a new Rancher version.

The dedicated `rancher` target writes only its management directory and generation provenance; it does not refresh business models, images scripts or monitoring examples. Other operations targets also write `docs/document-support/` with an engineering-facts collector. Run the collector after backend and frontend generation to read technology versions from their `pom.xml` and `package.json` files; operations generation alone does not create the final project documents.

For an independent document target, see [Generate Engineering Documents](docs/engineering-docs.md).

Generated operations files are grouped by component, then environment:

```text
federation-learning/
  .medol/codegen-model.json
  .medol/medol.yml
  operations/
    model/dev/
      operations-model.json
      README.md
      network-topology.md
    images/dev/
      images.mjs
      image-config.mjs
    apisix/dev/
      config.yaml
      apisix.yaml
    docker-compose/dev/
      docker-compose.yml
      .env-example
      infrastructure/postgres/init/
    kubernetes/
      base/
      environments/dev/
        sites/<site>/
    k3s/
      base/
      environments/dev/
        sites/<site>/
      cluster/
      scripts/
    harbor/dev/
    zot/dev/
```

`dev` is the selected environment, not a fixed operations root. Select another
environment with `--environment local`, `--environment test`, or
`--environment prod`; the component
directories remain the same and only their environment-specific children change.
Kubernetes and K3s keep common manifests in `base/` and environment-specific
configuration in `environments/<environment>/`. Regeneration does not remove
files left by an older directory layout; review and migrate those separately.

`network-topology.md` contains a Mermaid diagram of configured entry points,
gateway routes, service ports, and active application dependencies for the
selected environment. It is generated from the resolved operations model and
does not claim to describe physical hosts, firewall policy, or observed traffic.

Generating `all` or `docker-compose` for `local` also emits `operations/local/`.
This host-development module contains infrastructure-only Compose, database
initialization, `.env-example`, and instructions. Application code runs directly
on the host; the full application-container topology remains under
`operations/docker-compose/local/`. Project-specific launchers and training
configuration belong in project-owned files alongside the generated module.

To represent applications deployed in separate locations, declare
`operations.networkTopology.sites` in `.medol/medol.yml`. Each named site lists
its applications and local infrastructure instances. When the gateway is
enabled, one or more sites may own an independent gateway; each generated site
entry contains only routes for applications assigned to that site. Optional
`connections` describe directed inter-site API calls. The YAML configuration
uses named mappings rather than lists:

```yaml
operations:
  networkTopology:
    sites:
      central:
        gateway: true
        applications:
          console: true
          backend: true
        infrastructure:
          postgres: true
          umadb: true
      remote:
        gateway: true
        applications:
          agent: true
        infrastructure:
          postgres: true
          umadb: true
    connections:
      dispatch:
        from: backend
        to: agent
        protocol: HTTP
```

The diagram marks cross-site routes and connections as dashed links. Kubernetes
and K3s generation also emits a complete
`environments/<environment>/sites/<site>/` entry point for every site. Each
entry contains only that site's applications, infrastructure, database
initialization, ConfigMaps, Secret example, and optional gateway. The parent
environment remains a combined compatibility overlay; physically separated
deployments must use the site entry points. Cross-site endpoint values and
network reachability remain deployment-specific configuration.

Each `operations/images/<environment>` directory includes `images.mjs`, a monorepo-level image
orchestrator for backend, frontend, and infrastructure images. With multiple
frontend applications, operations creates one frontend application, image,
archive, gateway route, Compose service, and Kubernetes deployment per modeled
frontend. The first frontend is mounted at `/`; later frontends default to
`/<frontend-service-name>`.

```bash
node operations/images/dev/images.mjs list
node operations/images/dev/images.mjs all --platform linux/amd64
node operations/images/dev/images.mjs build --exclude-service <service>
node operations/images/dev/images.mjs build --service <backend-module>
node operations/images/dev/images.mjs build --service <frontend-service>
node operations/images/dev/images.mjs push --prefix registry.example.com/team
node operations/images/dev/images.mjs push-dependencies --prefix registry.example.com/team
node operations/images/dev/images.mjs import
```

Use `--service` to process only selected application services, or
`--exclude-service` / `--skip-service` to skip selected services during
development.

APISIX is generated in standalone mode with declarative YAML and Admin API disabled. Docker Compose is the primary runnable target and includes generated backend services, generated frontend consoles, runtime dependencies such as PostgreSQL and UMA DB, optional/profiled Axon Server, optional Redis, volumes, networks, environment placeholders, health checks, and service startup dependencies.

Operations configuration belongs in `operations/config/common.yml`, with
environment overrides in `operations/config/<environment>.yml`. A local file
of the same environment ending in `.private.yml` overrides both. `local` is a
separate deployable environment (`--environment local`), not a private-file
suffix. Legacy
`.medol/medol.yml` `operations` keys and root `operations.config.json` are
accepted only when no dedicated configuration exists for the selected environment:

```json
{
  "operations": {
    "registry": {
      "host": "registry.internal:5000",
      "scheme": "http",
      "namespace": "team",
      "insecure": true
    },
    "imageTag": "2026.08.25",
    "eventStorage": "umadb",
    "gateway": {
      "routes": {
        "federation-service": {
          "path": "/api/federations"
        }
      }
    },
    "infrastructure": {
      "redis": { "enabled": true },
      "axonServer": { "enabled": false }
    },
    "environments": {
      "prod": {
        "variables": { "GATEWAY_PORT": "80" },
        "applicationOverrides": {
          "federation-service": { "replicas": 3 }
        }
      }
    }
  }
}
```

When `operations.registry` is omitted, generated image names keep the default
`medol/<service>:<tag>` format. When it is present, the generator derives
`imagePrefix` as `<host>/<namespace>`, emits a Kubernetes/K3s
`environments/<environment>-registry` overlay for application image overrides,
and emits a K3s `cluster/registries.yaml` file for HTTP/insecure registry
access. The default `environments/<environment>` overlay continues to use
`medol/<service>:<tag>` so deployments can still run without a registry by
importing local images. When deployment sites are configured, matching
`environments/<environment>-registry/sites/<site>/` overlays are generated as
well.

The generated files use placeholder environment references only. Real passwords, tokens, certificates, and Kubernetes Secret objects must be supplied by the operations environment.

## Generate Simulation Service

Use [Journey Acceptance](.generator/simulation/app/JOURNEYS.md) to author,
review and adopt versioned cases in the business repository. See the
[design boundaries](docs/simulation-journey-design.md) for legacy imports.

### Seven-Step Workflow

Simulation orchestrates the complete validation lifecycle, not only business-flow replay:

| Step | Responsibility |
| --- | --- |
| 1. Environment preparation | Create or connect infrastructure; verify architecture, network and storage |
| 2. Build and publish | Compile, test, build images and push to a registry; retain image manifests and digests |
| 3. Service deployment | Deploy from verified image information and check service readiness |
| 4. Case design | Generate, supplement, review and approve cases |
| 5. Data preparation | Create baseline business data and case-specific fixtures |
| 6. Test execution | Execute actions and verify assertions |
| 7. Result collection | Collect reports, logs, artifacts and failure evidence |

Step 2 has two selectable CLI stages, `build` and `publish`, so seven workflow steps
map to eight stage names. Baseline data preparation depends on a ready deployment;
case-specific data also depends on reviewed cases. Test execution requires both data
and approved cases. Case design may happen offline. Data preparation and test execution
can reuse existing deployments and do not require rebuilding infrastructure.

Operations supplies configuration/assets; Simulation runs configured commands and adapters.
Infrastructure-specific execution, external service builds and business rules remain extension
responsibilities. Generated candidates are not automatically complete test cases. Logs and
artifacts require explicit collectors; unsupported checks must not be reported as successful.

Detailed responsibilities, prerequisites, reuse rules and safety precautions are maintained
in [the workflow template](.generator/simulation/app/workflow-guide.md), emitted as
`simulation/WORKFLOW.md` in generated projects. The workflow is infrastructure-neutral and
contains no application-specific registration or scheduling policy.

Data preparation is independently executable as baseline initialization and case-specific
fixtures. Baseline plans need only a ready deployment. Case plans consume reviewed cases
and may require a ready baseline manifest using `requiresBaseline: true`. They can reference
its exported IDs without rerunning initialization. The generated data-plan CLI accepts a
baseline manifest as its fifth argument (or `MEDOL_BASELINE_DATA_MANIFEST`), validates
deployment identity, and records the baseline fingerprint in case-data evidence.

### Generate And Run

The `simulation` generator reads the same `codegen-model.json` and derives a renderer-neutral `SimulationModel` before writing an executable service. The service calls a running business system through its public command APIs and executes DSL-derived business flows in order.

Run from the project workspace containing the model. Simulation defaults to a dedicated
`simulation/` directory, protecting the project's root package and README. Configure
`generators.simulation.output` or pass `--output-root` to override it; an explicit
`.` still opts into root generation.

```bash
gen /opt/codegen/.generator/app/ --generator simulation --generator-type all
```

Supported simulation targets are:

- `all`: service project, simulation model, runtime, deterministic data generator, and scenario JSON files
- `model`: only `simulation-model.json`
- `service`: runnable HTTP service and CLI
- `runtime`: compatibility alias for `service`
- `scenarios`: one JSON file per discovered scenario

Generated files are written under `simulation/` by default:

```text
package.json
Dockerfile
.env-example
README.md
simulation-model.json
scenarios/<scenario-id>.json
src/
  server.js
  cli.js
  runtime/
    business-client.js
    context.js
    data-generator.js
    event-observer.js
    model-loader.js
    runner.js
```

Pass `--output-root <relative-path>` when you explicitly want this structure rendered into a subdirectory.

Start the service from the generated Simulation directory and point it at the business system:

```bash
cd simulation
BUSINESS_BASE_URL=http://localhost:8080 npm start
```

Run a scenario through HTTP:

```bash
curl -sS -X POST http://localhost:3199/simulations/<scenario-id>/run \
  -H 'content-type: application/json' \
  -d '{"seed":1001}'
```

Or run it directly as a CLI:

```bash
npm run simulate -- <scenario-id> --seed 1001
```

For Axon 5 generated backends, command endpoints are derived from the generated resources:

```text
/<concept-route>/<command-route>
```

For example, `Register Organization` on concept `Organization` becomes:

```text
POST /organization/registerorganization
```

If contexts are hosted by different backend services, configure per-context base URLs:

```bash
CONTEXT_BASE_URLS='{"OrganizationManagement":"http://localhost:8081","TrainingOrchestration":"http://localhost:8082"}' npm start
```

Automatic steps are not called directly. They wait for the events that the business system should produce. The generated service can receive events via webhook:

```bash
curl -sS -X POST http://localhost:3199/events \
  -H 'content-type: application/json' \
  -d '{"eventName":"OrganizationRegistered","payload":{"organizationId":"..."}}'
```

Set `STRICT_EVENTS=true` when missing expected events should fail the simulation. Set `WAIT_FOR_EVENTS=true` when a non-strict run should still wait for webhook or observer events before moving on. Without either flag, the service executes command steps against the business system and records event observation as skipped immediately when no observer is connected.

Simulation behavior can be tuned with `simulation.config.json` or `simulation/simulation.config.json` in the workspace:

```json
{
  "simulation": {
    "seed": 1001,
    "maxDepth": 8,
    "maxScenarios": 80
  }
}
```

Scenario discovery starts from lifecycle-starting commands and walks the graph from command to expected event, then event to downstream command through automations, policies, processors, and direct dependencies. `COMMAND` steps call the business system; `AUTOMATIC` steps do not resend the command and instead wait for the automation/policy/processor-produced target event.

The first phase records specification `given` state as unsupported preparation metadata. It does not insert historical events, seed databases, run Playwright, or call an LLM.

## Delivery Pipelines And Data Preparation

Simulation also emits a location-aware launcher. From the project root run
`node simulation/src/run.mjs --mode local|remote [--plan] [--pipeline path]`.
Local mode selects `simulation/pipelines/pipeline.json` and rejects declared SSH
steps. Remote mode selects `simulation/pipelines/remote.json` and requires an SSH
step; hostless build steps remain local. These actual pipeline configs are
project-owned and must be supplied, not inferred by the generator. Execution mode
is independent of the selected Operations environment. Commands are trusted code;
mode validation is not a sandbox for arbitrary shell scripts.

Simulation emits `src/pipeline.mjs`; Operations emits deployment configuration and
`operations/model/services.json`, not the pipeline executor. The catalog distinguishes generated applications
from external infrastructure images. Project-specific services belong in the
hand-maintained `services` array in `simulation/pipelines/pipeline.json`; duplicate names fail
validation rather than overriding generated entries. No business-specific service
is built into this mechanism.

Start from `simulation/pipelines/pipeline.json-example`. Only the example and generated catalog
are overwritten; the actual pipeline, environment files and custom scripts remain
project-owned. The example contains image build/publish steps, not a complete
validated deployment. Add the project's test, deployment and verification commands.

```bash
node simulation/src/pipeline.mjs plan simulation/pipelines/pipeline.json
node simulation/src/pipeline.mjs run simulation/pipelines/pipeline.json
```

Run these commands from the project root; replace `simulation` with the configured
Simulation output directory. The working directory is the explicit project root for
catalog lookup, step working directories and reports. Previously generated
`operations/scripts/pipeline.mjs` is obsolete and should no longer be invoked.

Steps execute sequentially in phase order:
`validate`, `test`, `build`, `publish`, `deploy`, `ready`, `seed`, `verify`.
Each step has a unique `id`, `phase`, argv-array `command`, optional project-relative
`cwd`, `timeoutMs`, and service reference. Commands inherit environment credentials;
do not put tokens into argv or committed configuration. Nonzero exits stop the run.
Reports are written to ignored `simulation/reports/<run-id>/report.json`.
The same CLI can be called by CI without a separate orchestration implementation.
Pipeline configuration is trusted executable project configuration; review AI-created
plans before executing them. There is no production approval or automatic rollback.

`hosts` and `placements` describe environment topology independently of simulation
population size. A placement references a service and host. Currently these references
are validated, not translated into remote deployment commands. Simulation executes
project deployment wrappers for SSH/k3d/kubectl using Operations configuration.
SSH hosts are supported using `{"transport":"ssh","target":"ssh-config-alias","workDir":"/absolute/remote/path"}`.
Steps bound to such a host execute remotely with batch authentication and shell-quoted
arguments. Other steps remain local. Provision remote files and credentials separately;
local environment variables are not forwarded, except the pipeline run ID. SSH timeout
does not guarantee remote process termination. No remote retry or cleanup is automatic.
Operations describes networking, mounts and service configuration; Simulation owns
cluster creation, deployment execution and readiness orchestration.
Image digest promotion, remote resource tracking and resume require further work.

Simulation also emits generic `src/task.mjs` and `src/worker.mjs` entries. Project
tasks declare trusted extension exports, JSON inputs (including existing-manifest
environment overrides) and create-only outputs in a project-owned tasks.json.
Worker configuration declares SSH location, sync inputs and evidence filenames.
Sync never deletes remote state; repeated collection preserves existing evidence.
See generated `EXTENSIONS.md` for the contracts. Keep domain registration, node
label policy, authentication policy and business assertions in project extensions.

```sh
node simulation/src/worker.mjs sync simulation/pipelines/worker.json
MEDOL_PIPELINE_RUN_ID=run-001 node simulation/src/task.mjs simulation/pipelines/tasks.json initialize
MEDOL_PIPELINE_RUN_ID=run-001 node simulation/src/worker.mjs collect simulation/pipelines/worker.json
```

The task names and configuration files above are project-authored, not inferred
business behavior. Local execution calls task.mjs directly without worker transfer.

Simulation emits a generic `src/prepare-data.mjs` entry with independent `baseline`
and `case` modes (`npm run data:baseline -- ...` / `npm run data:case -- ...`).
It validates deployment and baseline manifests, case approval fingerprints, explicit
requirement mappings and readiness waits. Plans declare HTTP commands/queries or
named operations from a trusted project adapter. Business fixtures, credentials and
project-specific orchestration stay outside the generator. See generated
`DATA-PREPARATION.md` and `pipelines/data-preparation.json-example`.

Simulation also emits the lower-level `src/data-plan.mjs`, independently of the existing discovered
flow scenarios. Keep custom data plans outside generated `scenarios/<discovered-id>.json`,
for example under `fixtures/`. Invoke it with `npm run seed -- fixtures/seed.json environments/test.json`.

Example data plan (replace example endpoints with actual business APIs):

```json
{
  "seed": 1001,
  "count": 20,
  "steps": [
    {
      "id": "create", "kind": "command", "endpoint": "api", "path": "/entity/create",
      "body": { "entityId": { "$uuid": "entity" }, "name": "Test entity" }
    },
    {
      "id": "ready", "kind": "wait", "endpoint": "api", "path": "/entity/status",
      "expect": { "path": "ready", "equals": true }, "timeoutMs": 30000
    }
  ]
}
```

Environment: `{"endpoints":{"api":"http://localhost:8080"}}`.
`{"$ref":"steps.create.request.entityId"}` references prior request data;
`steps.create.response` references the response. `index`, `seed`, and `variables`
are also available through `$ref`. `$uuid` is deterministic for seed/index/key.
This does not imply idempotent business commands: repeated runs can still conflict.
Commands are never automatically retried. Wait steps poll GET responses and check an
explicit JSON field path for equality; HTTP failures fail the run. Configure query
paths explicitly; this is not a generic model-derived query planner.
`BUSINESS_HEADERS` provides JSON authentication headers. Plans and fixtures can be
authored by humans or AI, but execution does not require an AI service.

This increment provides local execution and extension points, not a preconfigured
multi-machine training scenario, CI-provider workflow, or production release system.

## Configuration

The preferred generator input is the `CodegenModel` exported by Event Modeling Toolkit:

```text
/workspace/codegen-model.json
```

When the Medol app is running, it exposes the current workspace as CodegenModel JSON:

```bash
GET /api/modeling/codegen-model?workspaceId=<workspace-id>
```

If `workspaceId` is omitted, Medol exports the current workspace. The endpoint also accepts `locale` or `language` to include stored model translations.

Inside the code generator container, update that JSON in the mounted workspace:

```bash
update
update <workspace-id>
update --workspace-id <workspace-id>
```

The same command also downloads the MEDOL source document that produced the
CodegenModel and writes it next to the model:

```text
/workspace/.medol/codegen-model.json
/workspace/.medol/source.medol
```

Use `--source-output <path>` to choose a different MEDOL source path, or
`--no-source` when only the JSON should be refreshed.

By default, `update` downloads every translation language available for the selected
MEDOL workspace and model version. It stores the inputs separately:

- `.medol/codegen-model.json` contains the structural model.
- `.medol/model-translations.json` contains synchronized translations and the model source hash.
- `.medol/translations.json` may contain project-owned overrides and the preferred default language. Update leaves that file in place.

The first two paths follow the model output directory when using `--output`.
Update requires a MEDOL server that supports the separate translation bundle.
If a previously populated language in the refresh scope is missing or empty in the
server response, update stops before writing any files. Check the selected workspace
and version rather than replacing the local translations with an empty bundle.
An older server response is rejected before changing files.

`update --locale zh-CN` refreshes one language. It keeps other synchronized
languages when the model source is unchanged. When the source changes, run
`update` to refresh all languages together. The option does not set the
application's default language. `--language` is an alias. `--translations <path>`
optionally overlays a local bundle onto the synchronized translations for that update.
Keep persistent hand-edited translations in `.medol/translations.json`.

Select the languages to include when generating or rebuilding a console for
deployment. For example, in `.medol/medol.yml`:

```yaml
generators:
  refine:
    i18n:
      locale: zh-CN
```

This emits only the selected language catalog and hides the language menu.
Set `enabled: false` instead to emit no translation messages and render the
source/default copy. With neither setting, generation includes all available
languages and English. Use `defaultLocale` under `i18n` to set the default
independently. Missing translations fall back to the source copy.
For a one-off build, pass `CODEGEN_UI_LOCALE=zh-CN` or `CODEGEN_UI_I18N=off`
to the generator process. These choices are applied before building the
frontend image.

The default Medol base URL from the container is `http://host.docker.internal:5172`. Override it when needed:

```bash
MEDOL_BASE_URL=http://host.docker.internal:5187 update <workspace-id>
```

To inspect available workspace ids from inside the container:

```bash
update --list-workspaces
```

The example test script exposes the same Docker-based update step:

```bash
cd example
./test-codegen-model.sh update
./test-codegen-model.sh update <workspace-id>
```

Set `CODEGEN_MODEL_LOCALE` or `MEDOL_WORKSPACE_ID` for translated or environment-driven exports:

```bash
CODEGEN_MODEL_LOCALE=zh-CN ./test-codegen-model.sh update
MEDOL_WORKSPACE_ID=<workspace-id> ./test-codegen-model.sh update
```

As a compatibility fallback, model translations may also be provided as a
separate optional input next to the model:

```text
/workspace/translations.json
```

The expected shape matches the MEDOL translation download:

```json
{
  "locales": ["zh-CN"],
  "defaultLocale": "zh-CN",
  "translations": {
    "zh-CN": {
      "Submit": "提交"
    }
  }
}
```

For compatibility, the generator still falls back to:

```text
/workspace/config.json
```

To test non-interactive Docker generation with `example/codegen-model.json`:

```bash
docker build -f Dockerfile.codegen -t medol-codegen .
cd example
./test-codegen-model.sh
```

This generates Axon 4, Axon 5, Refine, operations, and Simulation artifacts without opening generator prompts.

Generated files are separated by target:

```text
example/generated/axon5
example/generated/refine
example/generated/operations/model/dev
example/generated/operations/images/dev
example/generated/operations/docker-compose/dev
example/generated/operations/k3s/environments/dev
example/generated/simulation-service
```

Skeleton generation also writes a runtime-neutral agent kit into the generated
project:

```text
.agent/
  README.md
  ralph.sh
  ralph-codex.js
  ralph-claude.js
  ralph-opencode.js
  sync-planned-slices.js
  tasks.json
  lib/
    ralph-runtime.js
  skills/
    medol-generated-code/
    load-medol-context/
    sync-planned-slices/
    run-codegen/
    build-slice/
    axon5-backend/
      build-state-change/
      build-read-model/
      build-automation/
    refine-frontend/
    build-refine-resource/
    fix-generation-error/
    update-task-status/
```

These files are modeled after the Eventmodelers build-kit pattern of shipping
project-local agent guidance plus a small Ralph task loop, but they are not tied
to Claude Code. Codex, Claude Code, OpenCode, or another programming agent can
read `.agent/skills` before extending the generated code.

Add queued tasks to `.agent/tasks.json`, then run one iteration:

```bash
node .agent/ralph-codex.js
```

Or run the local loop:

```bash
bash .agent/ralph.sh
```

Set `RALPH_RUNTIME=claude` or `RALPH_RUNTIME=opencode`, or provide
`AGENT_COMMAND` to connect a different local programming agent. For OpenCode,
use `AGENT_COMMAND` because command-line flags vary by installation. If no
runtime is available, Ralph writes the prepared prompt into `.agent/out/` and
marks the task as `needs-runtime`.

To consume slice implementation status stored by MEDOL, sync planned slices into
Ralph tasks:

```bash
MEDOL_WORKSPACE_ID=<workspace-id> node .agent/sync-planned-slices.js
```

Or sync before each Ralph loop iteration:

```bash
RALPH_SYNC_PLANNED=1 MEDOL_WORKSPACE_ID=<workspace-id> bash .agent/ralph.sh
```

To jump directly into a target:

```bash
./test-codegen-model.sh axon5
./test-codegen-model.sh refine
./test-codegen-model.sh operations
./test-codegen-model.sh simulation
```

To test Refine generation with a separate translation bundle:

```bash
CODEGEN_TRANSLATIONS_PATH=/path/to/model-translations.zh-CN.json ./test-codegen-model.sh refine
```

To open an interactive generator container shell:

```bash
./test-codegen-model.sh shell
```

Expected `codeGen` fields include:

```json
{
  "codeGen": {
    "application": "Quiz",
    "rootPackage": "tech.medo.quiz"
  }
}
```

If only `config.json` exists and these fields are present, the generator uses them as defaults and only asks what should be generated.

## Core Codegen Model

MEDOL exports built-in imports in `capabilityImports`. The generators use this
list to enable built-ins and retain each capability's own contract and deployment
rules. Re-export existing models before regenerating with this version so the
generators can resolve their imports.

The generator now uses the Event Modeling Toolkit `CodegenModel` as its core input:

```text
codegen-model.json -> common/core CodegenModel -> axon5/refine/operations/simulation generators
```

Legacy `config.json` is converted into the same core model only as a fallback.

The core layer lives in:

```text
.generator/common/core/
```

It covers:

- `config-loader.js`: reads `/workspace/codegen-model.json` first, falls back to `/workspace/config.json`, optionally overlays `/workspace/translations.json`, and returns the normalized `CodegenModel`.
- `codegen-model.js`: normalizes Event Modeling Toolkit `CodegenModel` input and can convert Martin-style `config.json` into the same shape for compatibility.

The `CodegenModel` keeps the domain model shape stable for code generation:

- `domain`: business domain from the toolkit model
- `rootPackage`: package root from the toolkit model
- `contexts`: bounded contexts from the toolkit model
- `aggregates`: legacy compatibility field; new Medol models use context-level slices and `concept` references instead
- `slices`: commands, events, read models, screens, processors, specifications, actors, hotspots, and state changes
- `dependencies`: normalized inbound/outbound element links while preserving the legacy `type` field for compatibility
- `fields`: normalized field metadata, including id/generated/technical/query flags and source mapping metadata

Axon5, Refine, Operations, and Simulation consume the normalized `CodegenModel` directly for generation.

## Updating The Generator

Because `.generator` is copied into the image, changes to generator code require rebuilding the image:

```bash
docker build -f Dockerfile.codegen -t medol-codegen .
```

You do not need to run `npm install` manually on the host. Generator dependencies are installed during image build.
# Axon Framework 5 generator

The `axon5` generator consumes Medol's `codegen-model.json` directly. It does not read or create the legacy `config.json` compatibility model.

It generates Axon Framework 5.1.1 code using event-sourced entities, `EventAppender`, explicit event tags, composite `EventCriteria` derived from Medol slice tags, and JPA read-model projectors updated by inbound events. Concept states and Medol enum value types generate Kotlin enums, and fields such as `TrainingJob.State` are mapped to `TrainingJobState` with assignments derived from `stateChange`. Medol expressions such as `normalize(code)` become computed tag values on commands and events.

```bash
cd example
./test-codegen-model.sh axon5
```

Generated code is written to `example/generated/axon5` and uses Axon Framework 5 entity, command, event-tagging, and `EventAppender` APIs.

Within each generated backend module, the Spring Boot `Application.kt` entrypoint stays in the root package while generated bounded-context code is written under `src/main/kotlin/<root-package>/context` and context tests under `src/test/kotlin/<root-package>/context`. The skeleton also creates sibling `src/main/kotlin/<root-package>/infrastructure` and `src/test/kotlin/<root-package>/infrastructure` directories for hand-written adapters. For every modeled command with `port`, it creates matching adapter placeholder directories such as `infrastructure/secondary/<context>/<concept>/<port>` using package-safe lowercase names without a trailing `service` suffix. The generator only creates directories there, so adapter implementations can be maintained without being overwritten by subsequent slice generation.

When generating slices for a multi-module backend, contexts assigned to another deployment are removed from the old module's generated `src/main/kotlin/<root-package>/context` and `src/test/kotlin/<root-package>/context` directories. Shared contexts remain in every deployment that includes them. Hand-written `domain` and `infrastructure` extensions are preserved and must be migrated separately when a context moves. Run Maven `clean` after relocating a context to remove its old compiled classes.

The Axon 5 skeleton includes Maven Wrapper, Docker Compose PostgreSQL, Flyway, Actuator, application configuration, a baseline migration, and a Spring context test. Generated read-model list endpoints use Spring Data `Pageable` and return `Page<T>` by default; the Refine command data provider sends `page`, `size`, and `sort` query parameters and unwraps Spring Page responses.

### Axon 5 identity modeling

The generator supports two Axon 5 identity styles:

- Independent event-sourced entity: model the relationship or entity as its own `concept`, mark every identity field with `id`, and use explicit `tags` when the identity is composite.
- Concept-root state: place slices at context level and reference them from the same `concept` block. Slices in the same concept share one generated Axon selection and state class, so command handlers load the same concept-root state.

The federation-learning sample currently uses the concept-root style for membership management. This keeps all participant commands on the `Federation` concept and generates a `FederationState` that tracks child membership status by organization:

```medol
slice InviteParticipant {
  command InviteParticipant {
    federationId: UUID id technical
    organizationId: UUID
    invitationNote: String
  }

  event ParticipantInvited {
    federationId: UUID id technical
    organizationId: UUID
    invitationNote: String
  }

  state Invited
}

slice ApproveParticipant {
  command ApproveParticipant {
    federationId: UUID id technical
    organizationId: UUID
    approvalNote: String?
  }

  event ParticipantJoined {
    federationId: UUID id technical
    organizationId: UUID
    approvalNote: String?
  }

  state Active
}

concept Federation {
  state Draft
  state Active

  slice InviteParticipant
  slice ApproveParticipant
}
```

This generates `FederationSelection` and `FederationState`, with all concept slices resolving criteria from the concept identity. When concept events include `organizationId` and the slice declares `state`, the concept state maintains membership status in a generated `members: MutableMap<UUID, String>`.

Use this style when the concept state is expected to hold and validate the child collection in memory. For large collections or high write concurrency, prefer the independent entity style plus read models, policies, or quota/counter concepts for cross-membership constraints.

For the independent entity style, model the relationship as its own concept and use composite tags:

```medol
slice InviteParticipant {
  tags {
    federationId
    organizationId
  }

  command InviteParticipant {
    federationId: UUID id technical
    organizationId: UUID id technical
    invitationNote: String
  }

  event ParticipantInvited {
    federationId: UUID id technical
    organizationId: UUID id technical
    invitationNote: String
  }
}

concept FederationMembership {
  state Invited
  state Active

  slice InviteParticipant
  slice ApproveParticipant
}
```

This generates a composite Axon entity selection and matching event tags. If a slice does not declare `tags`, the Axon 5 generator now falls back to all command fields marked `id`; if there are no `id` fields, it falls back to the first command field.


## Projection null handling (Axon 5)

Generated event projectors keep the current business field value when an optional
event field is null. A missing event field never clears the projection. This also
applies to failure reasons and timestamps after a successful transition.
Non-null values, including false, zero, empty strings and empty lists, still apply.
To allow a specific event to clear a value, declare its source and policy:

```medol
note: String? from RecordUpdated.note { missing policy clear }
```

An explicit null then writes null for scalar fields or an empty list for
non-null projection collections. Other events cannot update this mapped field.

## Operation audit (Axon 5)

Import `operation-audit` into each backend deployment that should collect operations. MEDOL exports an explicit `operationAudit` contract. Refine generates a read-only catalog; the backend generates a single `AuditTrailProjection` and operation capture interceptors. A same-named user context does not enable this infrastructure.

Command/query completion and HTTP boundaries publish `OperationExecutionRecorded` to Axon's `EventStore`, independently of the business ProcessingContext and transaction. Publication uses `REQUIRES_NEW` and deliberately passes a null processing context, so rejected commands do not roll back their audit events. Persistent storage must be configured for restart durability; `inmemory` remains a development-only store. Event publication failure is logged without changing the original operation result; no durable outbox covers failure before append.

The streaming `AuditTrailProjection` consumes operation-result events and business event types declared in the deployment model into the same catalog. Operation-result events are filtered by their originating deployment; business event subscriptions are generated from the model, because Axon 5 does not treat an Any/Object handler as a wildcard. Deployment-scoped v2 processor names avoid sharing tokens with the legacy projector or other deployments. Stable IDs prevent duplicate rows on replay; projection failures propagate to Axon for retry. Audit events are not treated as additional business-event audit rows, and the projection publishes no further events. Metadata is stored, not full business payloads.

The generator removes legacy generated `AuditLogEntry`, `AuditLogRepository`, `AuditTrailProjection`, and `/audit-trail` resource sources. Historical `audit_log` data is retained, not automatically migrated. Use a clean build when regenerating so obsolete class files cannot stay registered. The new readmodel permissions replace the old endpoint permission. With tenancy enabled, the catalog and operation-result event publication use the control plane; audit access is platform-wide.

Runtime regression fixture: `.generator/axon5/app/test/fixtures/OperationAuditRuntimeTest.kt.tpl`. Generate a temporary backend importing the capability, replace `<%= rootPackage %>` with its configured package, and copy the fixture to `src/test/kotlin/<package path>/auditcheck/OperationAuditRuntimeTest.kt`. Run `mvn -Dtest=OperationAuditRuntimeTest clean test`. The fixture exercises real Axon UnitOfWork callbacks, EventStore publication and replay, H2 transactions, failed projections, and synchronous/asynchronous HTTP outcomes.

For a full Spring/Axon streaming check, export `test/fixtures/operation-audit.medol` (under the Axon5 app directory) using MEDOL, generate a backend, and render `OperationAuditSpringTest.kt.tpl` into its test sources. Run `mvn -Dtest=OperationAuditSpringTest clean test`. This starts the generated application with H2 and an in-memory Axon event store, verifies JSON serialization, and verifies that actual asynchronous handlers project both operation results and modeled business events. Persistent deployment storage is not exercised by this local fixture.

### Numbering (Axon5)

Import MEDOL `numbering`, then bind a command field with
`orderCode: String generated by Numbers rule "order"` (`Numbers` is the import alias).
The explicit `numbering` export contract enables the adapter; a same-named user context does not.
The imported model generates rule administration and allocation query resources/permissions.
Only the deployment owning that context generates the transactional allocator and its SQL migration;
other deployments use `MEDOL_NUMBERING_BASE_URL` and the existing internal-service credential.
No Redis dependency is added. Configure and activate the named rule before sending business commands.

Allocation uses database locks, stable request receipts, immutable rule revisions, final-code uniqueness
and an atomic event outbox. Single and batch requests share one counter algorithm. Business rollbacks
may leave gaps; allocated numbers are never recycled. Caller retries must preserve the business ID.
Outbox delivery is at least once with a stable event ID and requires a durable Axon event store.
The authoritative counter/receipt/occupancy tables must be backed up, not rebuilt from query projections.
See the [numbering guide](../medol/docs/builtin-contexts/numbering.md) for formats, lifecycle, scope and deployment boundaries.

Repeatable Spring/H2/Axon runtime verification (JDK/Maven and adjacent MEDOL checkout required):

```bash
cd .generator
npm run test:numbering-runtime
```

Use `MEDOL_SOURCE_ROOT` and `MAVEN_BIN` to override the adjacent checkout and Maven binary.
The fixture checks concurrent batches, idempotent retries across midnight/config changes,
state/version guards, overflow rollback, tenant scopes, outer transaction rollback, JSON override
protection, and actual command/outbox-to-projection delivery. It creates a temporary project.

### Built-in scheduling (Axon 5)

Import MEDOL `scheduling` and bind targets with `provider scheduledCommand from Context.Command`. The generator emits Axon event-sourced schedule lifecycle handlers, a typed command whitelist, durable reconciliation/delivery records, a SnailJob 2.0.2 OpenAPI adapter, and a standalone worker. See the generated `scheduling/README.md` and `scheduling/application-scheduling.yml`. Provider instances are selected per plan; `SchedulingProvider` supports adding PowerJob without changing business plans. A PowerJob adapter is not shipped. Redis is not required. Runtime verification: `node .generator/axon5/app/test/run-scheduling-runtime-smoke.mjs` (MEDOL source and Maven required).

Built-in context usage and configuration: [overview](../medol/docs/builtin-contexts/README.md), [scheduling](../medol/docs/builtin-contexts/scheduling.md), [operation audit](../medol/docs/builtin-contexts/operation-audit.md), [tenant management](../medol/docs/builtin-contexts/tenant-management.md).

### Built-in archiving (Axon 5)

Import `archiving` to generate event-backed batch and restore requests, durable execution records, a separate JDBC archive store, authenticated history APIs, and replay guards for registered business projections. Implement `ArchiveTargetAdapter` in a handwritten infrastructure package to enforce business eligibility, retention, freezing, manifest export, cleanup, and restore. The runtime never infers business eligibility from table names and never deletes Axon events. Configure the generated `archiving/application-archiving.yml`; processing is disabled until explicitly enabled. Tenant models are rejected in this first version.

See the [archiving guide](../medol/docs/builtin-contexts/archiving.md). Runtime verification: `node .generator/axon5/app/test/run-archiving-runtime-smoke.mjs`.

### Built-in document generation (Axon 5)

Import `document-generation` for versioned template management and asynchronous PDF generation. Register a handwritten `DocumentDataProvider` for typed schema, consistent business snapshots and object-level authorization. Published templates are immutable; retries reuse pinned inputs and existing artifacts. JDBC state and a durable outbox drive modeled catalog and audit events. The PDFBox layout adapter supports text, tables, pagination and configured Unicode TTF fonts. Rendering and artifact storage have replaceable interfaces. Enable the generated `document-generation/application-documents.yml` explicitly. This version rejects tenant models.

See the [template and document guide](../medol/docs/builtin-contexts/document-generation.md). Runtime verification: `node .generator/axon5/app/test/run-document-generation-runtime-smoke.mjs --postgres`. Set `DOCUMENTS_TEST_FONT_PATH` to a Unicode TTF to include the Chinese pagination test.

### Built-in organization and system configuration (Axon 5)

Import `organization-management` for administrative organization trees, reusable positions, organization positions, members and interval-based appointments. Transactional checks prevent cycles, overlapping primary appointments and deactivation with active dependencies. Transfers update both appointments atomically. No automatic IAM grants or tenant organization isolation is implied.

Import `system-configuration` and register `ConfigurationDefinitionProvider` beans to declare typed configuration groups. Generated commands create scope overrides, apply atomic patches, clear overrides and roll back through current validators. Effective snapshots layer defaults, application values and verified tenant overrides. Reads use authoritative transactions rather than an asynchronously refreshed value cache. Consumers explicitly pin snapshots for long-running tasks.

Both use authoritative JDBC records/history and a durable outbox to publish modeled Axon events for catalog projections and operation audit. See the [organization guide](../medol/docs/builtin-contexts/organization-management.md) and [configuration guide](../medol/docs/builtin-contexts/system-configuration.md). Run `node .generator/axon5/app/test/run-management-runtime-smoke.mjs --postgres`; add `--tenant` for the configuration tenancy fixture.

### Built-in business calendar (Axon 5)

Import `business-calendar` for versioned weekly working hours, holiday/makeup-date overrides, workday offsets and elapsed working-time calculations. Active calendars must be suspended before revision; new references require Active state, while pinned historical Active revisions support existing tasks. Dates outside maintained coverage and ambiguous/nonexistent DST endpoints fail explicitly. No national holidays or scheduler bindings are assumed. The runtime shares management transactions/history/outbox and adds an append-only migration for its lock. Tenant combination is currently rejected.

See the [business calendar guide](../medol/docs/builtin-contexts/business-calendar.md). Verify generated backend behavior with `node .generator/axon5/app/test/run-management-runtime-smoke.mjs --calendar --postgres`.

### Reporting

The opt-in `reporting` capability generates versioned report definitions, a typed `ReportProvider` interface, bounded queries, owner-scoped execution APIs and asynchronous CSV exports. Business joins, permission scopes, projection freshness and archive access remain provider responsibilities. Definitions and execution journals publish metadata through the transactional management outbox. Generated frontend definition details include query/export controls. See the generated `reporting/README.md` for configuration, permissions, consistency and retry semantics. Tenant combinations are currently rejected.

## Read model query permissions

For a view with MEDOL `allow` declarations, `queryGrants` contains one `{actor, actions}` entry per actor. The generators recheck command field references against the source views. They ignore cached check results when deciding grants. An explicit grant to an actor in another context includes that role in the view's deployment without importing its command permissions.

Axon5 checks `:list` for collection requests, collection updates and sync, and `:read` for details and record updates. Exportable collections retain the dedicated export authority and collection access. Refine imports the generated query permission map for list and show actions. Existing data access policies still filter records.

The IAM bootstrap seed supplies initial role permissions. Regeneration does not revoke existing database grants or override administrative assignments. Review existing roles separately when switching a view to explicit grants.
