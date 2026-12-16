<!-- Generated from config.json by the refine generator. -->

# Frontend Extension Manifest

This document is generated for **<%= appTitle %>** (`<%= appName %>`). It is the
contract between MEDOL/codegen output and hand-written frontend customizations.

Generated files under `src/contexts/**`, `src/contexts/resources.tsx`, and
`src/contexts/routes.tsx` are fallback implementations and may be
overwritten by regeneration. Business customizations should live under
`src/domain/**`.

## Composition Model

```text
           MEDOL / Codegen Model
                    |
          Generator / Build time
                    |
      +-------------+-------------+
      |             |             |
  Blueprint     Extension      Override
      |             |             |
      +-------------+-------------+
                    |
            Static Composition
                    |
                 React App
```

- **Blueprint** describes planned typed composition units such as a resource page
  blueprint, toolbar blueprint, row-action blueprint, or field-renderer
  blueprint.
- **Extension** changes application behavior around generated defaults, such as
  filtering backend modules, selecting resources, resolving backend base URLs,
  adding route guards, and adding header actions.
- **Override** replaces a specific generated fallback, such as a resource page,
  menu icon, resource metadata entry, row action, or field renderer.

## Stable Hand-Written Locations

| Area | Stable path | Notes |
| --- | --- | --- |
| App extensions | `src/domain/app-extensions.tsx` | Provider, route guard, backend/module/resource filtering, header actions, access decisions |
| Page overrides | `src/domain/page-overrides.tsx` | Replace generated list/show/command pages by override key |
| Standalone pages | `src/domain/custom-pages.tsx` | Register a path, label, permission resource and element. Pages are route-only unless `menuParent` names a menu group. Use `activeMenuKey` to highlight an existing entry on a detail page or tab. This file is created only once. |
| Resource metadata overrides | `src/domain/resource-overrides.tsx` | Refine resource metadata overrides |
| Menu icons | `src/domain/menu-icons.tsx` | Dashboard/chapter/resource icon resolver |
| Custom composition | `src/app/composition/composition.custom.ts` | Typed extension, override, and blueprint registrations |
| Resolved composition | `src/app/composition/composition.resolved.ts` | Final generated + custom composition consumed by runtime code |
| Domain extensions | `src/domain/extensions/**` | Business-owned additive UI and behavior extensions |
| Domain overrides | `src/domain/overrides/**` | Business-owned replacement components and pages |
| Future blueprints | `src/domain/blueprints/**` | Planned typed resource/page/toolbar/field composition |
| Future override registry | `src/domain/overrides/**` | Planned typed override registry for static composition |

## Appearance

Each frontend owns three files created only when missing.

- `src/domain/styles/theme.css` overrides variables from `src/App.css`. Use
  `:root:not(.dark)` and `:root.dark` for separate palettes. Set foreground
  and background pairs together, including sidebar and chart tokens as needed.
- `src/domain/styles/custom.css` loads last. Target stable selectors such as
  `[data-slot="button"]`, `[data-slot="card"]` and `[data-slot="table-head"]`.
  Keep page-specific CSS Modules alongside hand-written pages.
- `src/domain/branding.ts` sets optional title, logo, favicon, themeColor and
  defaultTheme. A fixed title takes precedence over translated frontend titles.
  Omitted icons use the generated domain initials. Put files in `public/brand/`
  and use paths like `brand/logo.svg` relative to the Vite base URL.
  Stored user preferences take precedence over the initial theme.

Commit these files, any assets and both `.medol/generated-app-*.sha256` files when present. Skeleton
updates the base stylesheet when it matches the recorded template. For a local
stylesheet, migrate your differences to the two extension files, then remove
the old App.css and regenerate to restore the base.

Both generation modes upgrade the previous stock entry point and preserve local edits. For a custom
App.tsx, import App.css, domain/styles/theme.css and domain/styles/custom.css
in that order. Import `appBrand` and `applyBrowserBrand` from `./lib/app-branding`.
Call `useEffect(applyBrowserBrand, [])` in the app, pass `appBrand.defaultTheme`
to the root ThemeProvider and use `appBrand.title` and `appBrand.logo` with
the existing translated title and domain icon as fallbacks. After migrating customizations, remove the local App.tsx and run Skeleton to resume entry point updates.

## Dependencies and build configuration

Use `pnpm add`, `pnpm add -D` and `pnpm remove` in this frontend as usual.
Commit `package.json`, `pnpm-lock.yaml` and `.medol/generated-dependencies.json`
together. Regenerate in the same directory. The version 2 baseline records
only dependencies and scripts written by the generator. A null value tracks
a local deletion. Local additions and pins stay local even if a later template
requests the exact same version. Existing entries without ownership evidence
(including older snapshots) are treated as local, so review them on upgrades.
Skeleton reconciles all defaults. Incremental passes only reconcile the Agent
SDK dependencies needed by the generated feature.

New projects start with the template lockfile. The generator checks direct
dependency specifiers against the root importer in pnpm v9 lockfiles. For a
missing or stale lock, it runs pnpm in each affected frontend after files are
written, with lockfile-only and scripts disabled, then checks a frozen install.
With `--skip-install`, existing lockfiles are preserved and a warning identifies
the affected frontend. Run `pnpm install --lockfile-only --no-frozen-lockfile`
there before a frozen build. No generation pass installs node_modules.

Run Skeleton once to install the following entry points. The generator refreshes
`*.generated.*` defaults and creates the custom files only when missing.

- `vite.config.custom.ts` exports a Vite configuration object. Vite merges it
  after generated defaults, including plugins, aliases and server options.
- `tsconfig.custom.json` overrides application options.
- `tsconfig.node.custom.json` overrides options for the Vite configuration.
  TypeScript extends generated defaults first and custom options second.
  If overriding `paths` or `include`, repeat the entries you need, including
  `"@/*": ["./src/*"]` or `"src"` respectively.

On first migration, a modified standalone entry is saved intact as
`*.legacy.*`. The wrapper uses that file as its base and applies the custom
file last. This avoids duplicate Vite plugins. To adopt future generated
defaults, move the overrides to the custom file and switch the wrapper's
base from legacy to generated. Keep legacy files under version control while
they are in use. Existing custom wrappers, TypeScript project references and
legacy filename collisions are preserved with a warning. Review those entry
points to ensure they load the intended custom file.

## Application Extension Points

| ID | Layer | Type signature | Default | Override path |
| --- | --- | --- | --- | --- |
<% extensionPoints.forEach((point) => { -%>
| `<%= point.id %>` | <%= point.area %> | `<%- point.typeSignature.replaceAll('|', '\\|') %>` | `<%= point.defaultImplementation %>` | `<%= point.overridePath %>` |
<% }) -%>

## Backend Modules

| Module | Label | Data provider | Home route |
| --- | --- | --- | --- |
<% backendModules.forEach((module) => { -%>
| `<%= module.name %>` | <%= module.label %> | `<%= module.dataProviderName %>` | `<%= module.homeRoute %>` |
<% }) -%>

## Resource Extension Points

<% resources.forEach((resource) => { -%>
### <%= resource.label %>

| Property | Value |
| --- | --- |
| Resource name | `<%= resource.name %>` |
| Route | `/<%= resource.route %>` |
| Backend module | `<%= resource.moduleName %>` |
| Data provider | `<%= resource.dataProviderName %>` |
| Generated list page | `<%= resource.canList ? `src/contexts/${resource.listPagePath}/${resource.listFile}.tsx` : '(not generated)' %>` |
| Generated show page | `src/contexts/<%= resource.showPagePath %>/<%= resource.showFile %>.tsx` |
| Resource metadata override | `resourceOverrides[{ name: "<%= resource.name %>" }]` |
| Menu icon request | `resolveMenuIcon({ type: "resource", name: "<%= resource.name %>", parent: "<%= resource.chapter?.name ?? '' %>" })` |

#### Page Overrides

| View | Override key | Generated fallback |
| --- | --- | --- |
<% resource.pageOverrides.forEach((page) => { -%>
| `<%= page.view %>` | `<%= page.key %>` | `<%= page.path %>` |
<% }) -%>

Example:

```tsx
// src/domain/page-overrides.tsx
import { My<%= resource.component %>List } from "./pages/my-<%= resource.route %>-list";

export const pageOverrides = {
  "<%= resource.route %>:list": <My<%= resource.component %>List />,
};
```

#### Commands And Row Actions

| Command | Override key | Generated fallback | Fields |
| --- | --- | --- | --- |
<% if (resource.commandOverrides.length === 0) { -%>
| _(none)_ | | | |
<% } -%>
<% resource.commandOverrides.forEach((command) => { -%>
| `<%= command.name %>` | `<%= command.overrideKey %>` | `<%= command.pagePath %>` | <%= command.fields.map((field) => `\`${field.name}\``).join(', ') || '_(none)_' %> |
<% }) -%>

#### Field Renderers

| Field | Type | Renderer override id | Default renderer |
| --- | --- | --- | --- |
<% if (resource.fieldOverrides.length === 0) { -%>
| _(none)_ | | | |
<% } -%>
<% resource.fieldOverrides.forEach((field) => { -%>
| `<%= field.name %>` | `<%= field.tsType %>` | `<%= resource.route %>:field:<%= field.name %>` | `<%= field.defaultRenderer %>` |
<% }) -%>

<% }) -%>

## Development Rules

- Keep generated fallback files under `src/contexts/**` reproducible.
- Put business-specific UI behavior in `src/domain/**`.
- If a customization should apply to every generated frontend, change the
  generator template instead of editing a generated project.
- Prefer typed extension points and explicit override keys over path-based
  imports from generated pages.
- Treat this manifest as the local checklist for what can be safely customized.

## Interaction

Set `VITE_INTERACTION_CONFIG` to JSON at build time or container startup.
For example, use `{"default":{"refresh":{"mode":"MANUAL"}},"resources":{"Queue":{"refresh":{"mode":"POLLING","intervalMs":3000},"wait":{"timeoutMs":1000}}}}`.
Keys match the read model name or `dataProviderName.ReadModelName`.
The generated list and show pages share this policy. The legacy
`VITE_INTERACTION_ENABLED=true` sets the fallback mode to SUBSCRIBE.
A call overrides individual fields from its resource and the global default.
Use MANUAL, POLLING or SUBSCRIBE for refresh.mode. Set wait.timeoutMs for
bounded waits (default 0), wait.pollMs for checks during a wait (500),
refresh.intervalMs for polling and fallback (3000), refresh.reconcileMs for
online checks (30000). Nested fields override flat fields at the same level.
Custom pages can import `executeAndAwait`, `awaitResult` and `observeReadModel`
from `@/providers/interaction`. Pass the trusted backend list URL to
`observeReadModel(url)(refetch)` and call its returned cleanup function on unmount.
Use the current backend module and authenticated read API for snapshots.
Pass submit, read, classify, resource, optional provider and trusted listUrl
to executeAndAwait. Override mode, timeoutMs or other policy fields per call.
Pass signal to stop an observation. A zero timeout only returns the acknowledgement ID. Resume a pending ID with awaitResult without resubmitting.
Use onAccepted to save the ID immediately. Catch ObservationError after
acceptance and use error.id to resume. The original failure is error.cause.
Use onStatus for transport changes. Standalone observers accept
`observeReadModel(url, options)(refresh, {onStatus, onError, signal})`.
Throw an error with statusCode 401 or 403 to stop unauthorized reads.
Identity and tenant changes stop observations. Abort on unmount.
