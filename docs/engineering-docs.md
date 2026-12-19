# Generate Engineering Documents

## Project documentation

Configure the project in `.medol/medol.yml`. This mode reads the standard
export and model translations. It does not load operations private settings,
contact a studio server, parse DSL or require a workspace database.

```yaml
generators:
  docs:
    enabled: true
    output: .
    mode: documentation
    language: zh-CN
    kinds: [prd, software-design, test-outline]
```

Omit `kinds` for all nine. English (`en`, `en-US`) and `zh-CN` are supported.
Mode `all` retains its earlier meaning of engineering plus requirements.
Use `documentation` for this set. Files are written under `<output>/docs/generated/`.

| Kind | Content |
| --- | --- |
| prd | Context scope, actor actions, inputs, specification branches, open questions |
| software-design | Objects, lifecycle transitions, commands, events, ports, integrations |
| database-design | Logical projections, fields, mappings, source events, value types |
| process | Automation triggers, conditions, fan-out and outcome views |
| test-outline | Given/when/then, errors, rejections and specification gaps |
| user-journey | Declared stages, conditional transitions and a separate actor action list |
| diagrams | Mermaid journey and context event-flow diagrams |
| installation-manual | Deployment inventory, frontend bindings, verification and recovery checklist |
| user-manual | Modeled roles, screens, inputs, possible results and query reference |

Use a project export that includes relationships and journeys. On a clean branch,
follow the [locked upgrade procedure](../README.md#locked-project-workflow)
when changing tools or adding the target. Once installed:

```sh
./medol export
./medol generate --target docs --dry-run
./medol generate --target docs
./medol doctor --target docs
```

Review deletions when narrowing the selection. Files in `docs/generated` are
managed; keep reviewed edits and additional text in `docs/manual`. Commit the
selected documents, export, configuration and target baseline with the project.
`documentation.json` maps Markdown section markers to exported IDs and records
the source SHA-256. The PRD adds `prd-use-cases.json` (`medol.use-cases/v2`),
not an in-place replacement for legacy SQLite workspace IDs or FNV hashes.
No AI review, GB/T profile, Word conversion or test execution is implied.

## Engineering inventory

Run the standalone `docs` generator from the project root after backend and frontend generation. It writes `docs/generated/engineering-design.json` and `engineering-design.md` without running operations generation or changing any deployment files. Missing manifests and storage details are reported as unverified. For a host installation, use `node /path/to/es-code-generator/gen.sh` in place of `gen`.

```sh
gen --generator docs --environment dev --language zh-CN \
  --docs-input docs/engineering-input.json --medol-docs docs/medol-bundle.json
```

Both JSON inputs are optional. `--medol-docs` consumes the `title` and `contexts` of a Medol documentation bundle (match context names; put the desired display label in `title` on a context entry). It does not read Word or parse Markdown headings. `--docs-input` holds project-owned labels and reviewed storage facts:

```json
{
  "unitTitles": { "example-service": "示例服务" },
  "storage": [
    { "unit": "example-service", "technology": "PostgreSQL", "objects": "业务查询表", "evidence": "数据库设计 4.3.1" }
  ]
}
```

`unit` is a deployment name from the generator. The report includes storage selected by configuration, but does not assume it is deployed, infer what each database actually stores, or emit environment variables, registry addresses, or gateway URLs. Keep manually supplied labels and facts free of deployment secrets. English and Chinese headings are built in; other languages can override document labels using the input's `labels` map.

For Word, place a standalone `{{docs.storage}}` paragraph where the storage inventory belongs in a project-owned DOCX template. The project owns headings, captions, and numbering; the renderer fills only the requested markers. Other section IDs are `software-units` and `technology-stack`.

```sh
gen --generator docs --language zh-CN --docs-input docs/engineering-input.json \
  --word-template docs/templates/software-design.docx --word-sections storage \
  --word-output software-design-review.docx
```

Word output requires Python 3 (available in the generator image, or choose a host executable with `--python`). The result is written under `docs/generated/`; the template and any existing Word output are not overwritten. Missing or duplicate selected markers fail without writing an output. Project-specific delivery templates and diagram generation are outside this target.
