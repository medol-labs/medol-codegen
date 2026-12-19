const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { loadMedolWorkspace, generatorOutputRoot } = require('./medol-workspace');
const { generatorHash, sha256, validateModelSource } = require('./generation-provenance');
const { adoption, candidateHash } = require('./adoption');

const lockPath = '.medol/medol.lock';
const inputs = ['.medol/medol.yml', '.medol/source.medol', '.medol/codegen-model.json'];

function safe(root, name) {
    if (!name || path.isAbsolute(name) || name.includes('\\') || name.split('/').some(p => !p || p === '..' || p === '.' || p === '.git')) {
        throw new Error('Invalid project path: ' + name);
    }
    let file = root;
    for (const part of name.split('/')) {
        file = path.join(file, part);
        if (fs.lstatSync(file, {throwIfNoEntry: false})?.isSymbolicLink()) throw new Error('Symlink: ' + name);
    }
    return file;
}

function ownership(name, overrides) {
    if (/\.(private|local)\.(json|ya?ml)$/.test(name)) return 'custom';
    if (/(^|\/)(\.env(\..*)?|custom|manual|node_modules|\.git)(\/|$)/.test(name)) return 'custom';
    if (/\.custom\.[^/]+$/.test(name)) return 'scaffold';
    for (const [prefix, kind] of overrides) {
        if (name === prefix || name.startsWith(prefix + '/')) return kind;
    }
    if (/(^|\/)(domain|infrastructure)\//.test(name) && name.includes('/kotlin/') && !name.includes('/context/') && !name.includes('shared-kernel/')) return 'scaffold';
    if (/(^|\/)cases\/generated\/model-(drafts|scenarios|journeys)\.json$/.test(name)) return 'generated';
    if (/(^|\/)(AGENTS\.md|application-infrastructure\.ya?ml|\.gitkeep)$/.test(name) || /(^|\/)simulation\/(cases|data|pipelines)\//.test(name)) return 'scaffold';
    if (/(^|\/)(pom\.xml|package\.json|.*\.ya?ml|README\.md)$/.test(name)) return 'managed';
    return 'generated';
}

function ownershipRules(root, workspace) {
    const rules = Object.entries(workspace.config.ownership ?? {}).sort(([a], [b]) => b.length - a.length);
    for (const [prefix, kind] of rules) {
        safe(root, prefix);
        if (!['custom', 'scaffold', 'managed', 'generated'].includes(kind)) throw new Error('Invalid ownership: ' + kind);
    }
    return rules;
}

function explainOwnership(root, name) {
    const local = snapshot(safe(root, name));
    const rules = ownershipRules(root, loadMedolWorkspace(root, {medolConfig: inputs[0]}));
    const policy = ownership(name, rules);
    const lock = safe(root, lockPath);
    const targets = fs.existsSync(lock) ? JSON.parse(fs.readFileSync(lock)).targets : [];
    for (const target of targets) {
        if (!allowed.includes(target)) throw new Error('Unknown baseline target');
        const record = JSON.parse(fs.readFileSync(safe(root, baselinePath(target))));
        if (!Object.hasOwn(record.files, name)) continue;
        const entry = record.files[name];
        return {name, target, policy, baseline: entry.kind, modified: local !== entry.sha256};
    }
    return {name, policy, baseline: null, target: null};
}

function files(root, prefix = '') {
    return fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).sort((a,b) => a.name.localeCompare(b.name)).flatMap(entry => {
        const name = prefix + entry.name;
        if (entry.isSymbolicLink()) throw new Error('Unexpected staged symlink: ' + name);
        if (['node_modules', '.git', 'target', '.pnpm-store'].includes(entry.name)) return [];
        return entry.isDirectory() ? files(root, name + '/') : [name];
    });
}

function snapshot(file) {
    return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
}

function plan(root, stage, previous, ignored = inputs, overrides = [], revisit) {
    const manifest = Object.create(null);
    const changes = [];
    const names = new Set([...files(stage), ...Object.keys(previous)]);
    for (const name of [...names].sort()) {
        if (ignored.includes(name) || name === lockPath) continue;
        const kind = ownership(name, overrides);
        if (kind === 'custom') continue;
        const source = safe(stage, name);
        const dest = safe(root, name);
        if (previous[name]?.kind === 'custom') {
            manifest[name] = previous[name];
            continue;
        }
        const current = snapshot(dest);
        const before = previous[name]?.sha256;
        let next = snapshot(source);
        if (previous[name]?.kind === 'keep' && current !== next) {
            // A reviewed release record may have been copied from a separate preview.
            // Match the candidate without its per-run timestamp before reinstating ownership.
            if (current && next && current !== before && /(^|\/)\.medol\/generation\/[^/]+\.json$/.test(name)
                && candidateHash(name, dest) === candidateHash(name, source)) {
                manifest[name] = {kind, sha256: current};
                continue;
            }
            manifest[name] = previous[name];
            if (revisit?.has(name) || current !== before || (next ? candidateHash(name, source) : null) !== previous[name].generated) {
                changes.push({name, action: 'conflict', kind: 'keep', owner: kind, current});
            }
            continue;
        }
        if (kind === 'scaffold' && (current || before)) {
            if (before) manifest[name] = {kind, sha256: before};
            continue;
        }
        // A timestamp alone must not invalidate an otherwise identical release record.
        if (current && current === before && next && current !== next && name.endsWith('.json')) {
            const old = JSON.parse(fs.readFileSync(dest));
            const fresh = JSON.parse(fs.readFileSync(source));
            if (typeof fresh?.generatedAt === 'string' && typeof old?.generatedAt === 'string') {
                fresh.generatedAt = old.generatedAt;
                if (JSON.stringify(old) === JSON.stringify(fresh)) next = current;
            }
        }
        if (next) manifest[name] = {kind, sha256: next};
        if (current === next) continue;
        let action = !current ? 'create' : next ? 'update' : 'delete';
        if (current !== (before ?? null) || (!next && kind !== 'generated')) action = 'conflict';
        changes.push({name, action, kind, current});
    }
    return {manifest, changes};
}

function replace(file, bytes, mode) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const tmp = file + '.' + randomUUID();
    try {
        fs.writeFileSync(tmp, bytes, {flag: 'wx', mode});
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, {force: true});
    }
}

const allowed = ['axon5', 'refine', 'operations', 'simulation', 'docs'];
const encode = value => JSON.stringify(value, null, 2) + '\n';
const baselinePath = target => '.medol/baselines/' + target + '.json';

function checkSources(root, raw, required) {
    const sources = raw.metadata.dependencies;
    if (!sources || sources[inputs[1]] !== raw.metadata.source.sha256) {
        throw new Error('Missing project dependency manifest; run MEDOL project export');
    }
    for (const [name, digest] of Object.entries(sources)) {
        if (name.startsWith('<builtin:')) continue;
        required?.(name);
        if (snapshot(safe(root, name)) !== digest) throw new Error('Re-export changed model dependency: ' + name);
    }
}

function projectModel(root) {
    const bytes = fs.readFileSync(safe(root, inputs[2]));
    const model = JSON.parse(bytes);
    if (!require('./generation-provenance').modelMetadata(model)) throw Error('Expected project export with model metadata');
    checkSources(root, model);
    return {model, hash: sha256(bytes)};
}

function compareExport(root, base, {model, hash}) {
    const {modelMetadata} = require('./generation-provenance');
    const {impact} = require('./model-impact');
    const prior = fs.readFileSync(base === '-' ? 0 : safe(root, base), 'utf8');
    if (!prior.trim()) throw Error('Missing baseline; use diff --base <previous-export.json>');
    const before = JSON.parse(prior);
    if (!modelMetadata(before)) throw Error('Expected baseline with model metadata');
    return {...impact(before, model), afterExport: hash};
}

function diff(root, base, json) {
    const report = compareExport(root, base, projectModel(root));
    return json ? JSON.stringify(report, null, 2) : require('./model-impact').formatImpact(report);
}

function context(root, selector, options = {}) {
    const current = projectModel(root);
    const workspace = loadMedolWorkspace(root, {medolConfig: inputs[0]});
    const lock = safe(root, lockPath);
    const locked = fs.existsSync(lock) ? JSON.parse(fs.readFileSync(lock)) : null;
    if (locked && (locked.version !== 2 || !Array.isArray(locked.targets))) throw Error('Unsupported generation lock');
    const targets = [];
    const files = [];
    const enabled = allowed.filter(key => workspace.config.generators?.[key] && workspace.config.generators[key].enabled !== false);
    for (const target of new Set([...enabled, ...(locked?.targets ?? [])])) {
        if (!allowed.includes(target)) throw Error('Unknown generation target');
        const output = generatorOutputRoot(workspace, target);
        if (output !== '.') safe(root, output);
        let state = 'not generated';
        if (locked?.targets.includes(target)) {
            const record = JSON.parse(fs.readFileSync(safe(root, baselinePath(target))));
            if (record.target !== target || record.version !== 1) throw Error('Invalid baseline: ' + target);
            state = !enabled.includes(target) ? 'disabled' : record.inputs[inputs[2]] !== current.hash ||
                record.inputs[inputs[0]] !== snapshot(safe(root, inputs[0])) ? 'model/config changed' : 'model/config match';
            if (selector) for (const [name, entry] of Object.entries(record.files)) {
                if (name.includes('/src/') || name.startsWith('src/')) files.push({target, name, kind: entry.kind});
            }
        }
        targets.push({target, output, state});
    }
    const {describe, format} = require('./coding-context');
    const report = describe(current.model, selector, targets, files, name => safe(root, name),
        options.base && compareExport(root, options.base, current));
    return options.json ? JSON.stringify(report, null, 2) : format(report);
}

function dependencies(root, workspace, target, raw) {
    const paths = new Set(inputs);
    const required = name => {
        if (!name) return;
        if (!fs.statSync(safe(root, name)).isFile()) throw new Error('Expected input file: ' + name);
        paths.add(name);
    };
    const optional = name => {
        if (!fs.existsSync(safe(root, name))) return false;
        required(name);
        return true;
    };
    for (const entry of workspace.config.skipTranslations ? [] : fs.readdirSync(safe(root, '.medol'))) {
        if (/^(translations|model-translations(\..+)?)\.json$/.test(entry)) required('.medol/' + entry);
    }
    checkSources(root, raw, required);
    const settings = workspace.config.generators[target] ?? {};
    const environment = settings.environment ?? 'dev';
    if (!/^[a-z][a-z0-9-]*$/.test(environment)) throw new Error('Invalid environment');
    const declaration = path.resolve(__dirname, '../../', target, 'app/project-inputs.js');
    const readJson = name => {
        required(name);
        return JSON.parse(fs.readFileSync(safe(root, name), 'utf8'));
    };
    if (fs.existsSync(declaration)) require(declaration)({settings, environment, required, optional, readJson});
    if (!workspace.config.skipTranslations) required(workspace.config.translations || workspace.config.translationsPath);
    const hashes = Object.fromEntries([...paths].sort().map(name => [name, snapshot(safe(root, name))]));
    return {hashes, environment};
}

function initialize(root, domain) {
    const {renderInitialWorkspace} = require('./workspace-templates');
    if (domain !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(domain)) throw Error('Expected a domain identifier');
    for (const name of [lockPath, '.medol/adoption/review.json', '.medol/upgrade/review.json']) {
        if (fs.existsSync(safe(root, name))) throw Error('Cannot initialize with existing ' + name);
    }
    const writes = [];
    const exists = name => {
        const file = safe(root, name);
        if (!fs.existsSync(file)) return false;
        if (!fs.statSync(file).isFile()) throw Error('Expected file: ' + name);
        return true;
    };
    if (exists(inputs[1])) {
        if (domain !== undefined) throw Error('Existing source.medol: run init without a domain to preserve it');
    } else {
        if (!domain) throw Error('Use init <DomainName> or supply .medol/source.medol');
        const content = 'domain ' + domain + ' {\n  context ' + domain + 'Context {\n  }\n}\n';
        writes.push({name: inputs[1], current: null, content});
    }
    renderInitialWorkspace({title: domain}, (name, content) => {
        if (!exists(name)) writes.push({name, current: null, content, mode: name === 'medol' ? 0o755 : 0o644});
    });
    fs.mkdirSync(safe(root, '.medol'), {recursive: true});
    apply(root, writes);
    console.log('Initialized local project. Run ./medol studio or ./medol validate.');
}

function apply(root, writes) {
    const guard = safe(root, '.medol/generating');
    fs.mkdirSync(guard);
    const undo = [];
    try {
        for (const {name, current, source, content, mode} of writes) {
            const dest = safe(root, name);
            if (snapshot(dest) !== current) throw new Error('Concurrent modification: ' + name);
            const backup = current && {bytes: fs.readFileSync(dest), mode: fs.statSync(dest).mode};
            if (source) replace(dest, fs.readFileSync(source), fs.statSync(source).mode);
            else if (content !== undefined) replace(dest, content, mode ?? 0o644);
            else fs.unlinkSync(dest);
            undo.push(() => backup ? replace(dest, backup.bytes, backup.mode) : fs.unlinkSync(dest));
        }
    } catch (error) {
        const errors = [error];
        for (const restore of undo.reverse()) {
            try { restore(); } catch (failure) { errors.push(failure); }
        }
        if (errors.length > 1) throw new AggregateError(errors, 'Rollback incomplete; inspect Git status');
        throw error;
    } finally {
        fs.rmdirSync(guard);
    }
}

function run(root, action, dry, cli, only, revisit) {
    const lock = safe(root, lockPath);
    const prior = snapshot(lock);
    const old = prior ? JSON.parse(fs.readFileSync(lock)) : undefined;
    const adopting = action.startsWith('adopt');
    const upgrading = action === 'upgrade' || action.startsWith('upgrade-');
    const reviewing = action.startsWith('upgrade-');
    if (reviewing && (!old || only)) throw new Error('Upgrade review requires a locked project and all targets');
    if ((action === 'verify' || (!dry && ['upgrade', 'generate'].includes(action))) && snapshot(safe(root, '.medol/upgrade/review.json'))) {
        throw new Error('Upgrade review in progress: use gen upgrade --apply or --refresh');
    }
    if (adopting && (old || only)) throw new Error('Adoption requires an unlocked project and all targets');
    if (!old && !adopting && fs.existsSync(safe(root, '.medol/adoption/review.json'))) {
        throw new Error('Adoption review in progress: use gen adopt --apply');
    }
    if (old && (old.version !== 2 || !old.tools || !Array.isArray(old.targets))) {
        throw new Error('Unsupported medol.lock; archive the legacy baseline and review a fresh generation preview');
    }
    const model = safe(root, inputs[2]);
    const raw = JSON.parse(fs.readFileSync(model));
    const meta = validateModelSource(raw, model);
    if (!meta || !/^[a-f0-9]{64}$/.test(raw.metadata.exporterSha256)) throw new Error('Run MEDOL project export first');
    const workspace = loadMedolWorkspace(root, {medolConfig: inputs[0]});
    const images = workspace.config.toolchain;
    if (images) {
        for (const key of ['editorImage', 'exporterImage', 'generatorImage']) {
            const image = images[key];
            if (typeof image !== 'string' || !/^[a-z0-9][\w./:-]*(?:@sha256:[a-f0-9]{64}|:[\w.-]+)$/.test(image) || image.endsWith(':latest')) {
                throw new Error('Expected an explicit non-latest image tag or digest for toolchain.' + key);
            }
        }
    }
    const tools = {medol: meta.medolVersion, exporter: raw.metadata.exporterSha256,
        ...(images ? {images: {editorImage: images.editorImage, exporterImage: images.exporterImage, generatorImage: images.generatorImage}} : {}),
        schema: meta.schemaVersion, generator: require('../../package.json').version,
        sha256: sha256(generatorHash() + sha256(fs.readFileSync(cli)))};
    const launcher = require('./toolchain-release').bindRelease(root, workspace.config, old, tools, safe);
    if (launcher && !reviewing && !adopting && !(dry && upgrading)) throw Error('Launcher replacement requires adopt or upgrade --review');
    if (old && tools.release && action === 'upgrade' && !dry) throw Error('Use upgrade --review and --apply for releases');
    const changed = old && JSON.stringify(old.tools) !== JSON.stringify(tools);
    const review = adopting || reviewing ? adoption(root, action, tools, safe, prior, revisit) : null;
    console.log(JSON.stringify({tools, previous: old?.tools, locked: !!old, changed: !!changed}));
    if (changed && !upgrading) throw new Error('Toolchain changed. Preview gen upgrade --dry-run first.');
    const overrides = ownershipRules(root, workspace);
    const enabled = Object.keys(workspace.config.generators ?? {}).filter(t => workspace.config.generators[t]?.enabled !== false).sort();
    if (!enabled.length || enabled.some(t => !allowed.includes(t)) || (only && !enabled.includes(only))) throw new Error('Invalid or missing generator target');
    if (old?.targets.some(t => !enabled.includes(t)) && !upgrading) throw new Error('Removing targets requires upgrade');
    if (only && (!old || changed || JSON.stringify(enabled) !== JSON.stringify(old.targets))) throw new Error('Full generation required for tool or target changes');
    const records = new Map();
    const owners = new Map();
    for (const target of old?.targets ?? []) {
        if (!allowed.includes(target)) throw new Error('Unknown baseline target');
        const file = safe(root, baselinePath(target));
        const record = JSON.parse(fs.readFileSync(file));
        if (record.target !== target || record.version !== 1 || !record.files) throw new Error('Invalid baseline: ' + target);
        records.set(target, {record, hash: snapshot(file)});
        for (const name of Object.keys(record.files)) owners.set(name, target);
    }
    if (!old && ['doctor', 'verify'].includes(action)) throw new Error('No generation baseline');
    const targets = only ? [only] : [...new Set([...enabled, ...records.keys()])];
    const writes = [];
    const checks = [];
    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'medol-stage-'));
    try {
        if (launcher && !review) console.log('review launcher medol');
        if (launcher && review) {
            // Include the executable in the same review, stale checks and rollback as the lock.
            const name = 'medol';
            const change = {name, kind: 'launcher', action: 'conflict', current: launcher.current};
            fs.writeFileSync(path.join(stageRoot, name), launcher.candidate);
            review.inspect('launcher', stageRoot, {}, {medol: {kind: 'launcher'}}, [change], null, true);
            if (review.applying) writes.push({...change, content: launcher.candidate, mode: 0o755});
        }
        for (const target of targets) {
            const existing = records.get(target);
            const record = existing?.record;
            const active = enabled.includes(target);
            const baseline = baselinePath(target);
            if (!existing && snapshot(safe(root, baseline))) throw new Error('Untracked baseline: ' + baseline);
            const {hashes, environment} = active ? dependencies(root, workspace, target, raw) : {hashes: {}};
            if (action === 'doctor' || action === 'verify') {
                if (!record || JSON.stringify(hashes) !== JSON.stringify(record.inputs)) throw new Error('Inputs changed: ' + target);
                for (const [name, file] of Object.entries(record.files)) {
                    if (!['scaffold', 'custom'].includes(file.kind) && snapshot(safe(root, name)) !== file.sha256) throw new Error('Drift: ' + name);
                }
                if (action === 'doctor') continue;
            }
            const stage = path.join(stageRoot, target);
            fs.mkdirSync(stage);
            if (active) {
                const output = generatorOutputRoot(workspace, target);
                if (output !== '.') safe(stage, output);
                for (const name of Object.keys(hashes)) {
                    const dest = safe(stage, name);
                    fs.mkdirSync(path.dirname(dest), {recursive: true});
                    fs.copyFileSync(safe(root, name), dest);
                }
                checks.push(() => {
                    const current = dependencies(root, workspace, target, raw).hashes;
                    if (JSON.stringify(current) !== JSON.stringify(hashes)) throw new Error('Inputs changed during generation');
                });
                const env = {...process.env, MEDOL_CONFIG_PATH: inputs[0], CODEGEN_MODEL_PATH: inputs[2]};
                for (const key of ['CODEGEN_FRONTEND_APP', 'CODEGEN_TRANSLATIONS_PATH', 'CODEGEN_UI_I18N', 'CODEGEN_UI_LOCALE']) delete env[key];
                const args = [cli, '--generator', target, '--generator-type', 'all', '--skip-workspace-files', '--force', '--environment', environment];
                const frontend = workspace.config.generators[target]?.frontendApp;
                // Each project render starts in an empty stage, even during upgrades.
                if (target === 'refine') {
                    const {projectCommandArgs} = require('../../refine/app/project-commands');
                    args.push(...projectCommandArgs(raw, workspace.config.generators.refine), '--with-skeleton', '--frontend-app', frontend || '__all__');
                }
                if (workspace.config.skipTranslations) args.push('--skip-translations');
                execFileSync(process.execPath, args, {cwd: stage, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, env});
                if (!files(stage).some(name => !Object.hasOwn(hashes, name))) throw new Error('No output from generator: ' + target);
                for (const [name, hash] of Object.entries(hashes)) {
                    if (snapshot(safe(stage, name)) !== hash) throw new Error('Generator modified input: ' + name);
                }
            }
            const {manifest, changes} = plan(root, stage, record?.files ?? {}, [...inputs, ...Object.keys(hashes)], overrides, review?.revisit);
            for (const name of Object.keys(manifest)) {
                if (name === 'medol' || /^\.medol\/(baselines\/|adoption[/.]|upgrade[/.])/.test(name) || (owners.has(name) && owners.get(name) !== target)) throw new Error('Overlapping target: ' + name);
                owners.set(name, target);
            }
            review?.inspect(target, stage, hashes, manifest, changes, existing, active);
            for (const change of changes) {
                if (change.action === 'preserve' || (review && !review.applying)) continue;
                console.log(change.action, target, change.kind, change.name);
                writes.push({...change, source: change.action === 'delete' ? undefined : safe(stage, change.name)});
            }
            const content = active ? encode({version: 1, target, inputs: hashes, files: manifest}) : undefined;
            if (!active || sha256(content) !== existing?.hash) writes.push({name: baseline, current: existing?.hash ?? null, content});
        }
        if (action === 'doctor') return;
        if (review) {
            for (const check of checks) check();
            review.finish(dry, apply);
            if (!review.applying) return;
            const receipt = reviewing ? '.medol/upgrade.json' : '.medol/adoption.json';
            const current = snapshot(safe(root, receipt));
            if (!reviewing && current) throw new Error('Existing adoption receipt: ' + receipt);
            writes.push({name: receipt, current, content: encode({version: 1, tools, decisions: review.approved,
                ...(reviewing && {previous: old.tools, targets: review.report.targets})})});
            if (reviewing) writes.push({name: review.reviewFile, current: review.reviewHash});
        }
        if (writes.some(c => c.action === 'conflict')) throw new Error('Conflicts found; no project files changed');
        const content = encode({version: 2, tools, targets: enabled});
        if (sha256(content) !== prior) writes.push({name: lockPath, current: prior, content});
        if (action === 'verify' && writes.length) throw new Error('Regeneration differs: ' + writes[0].name);
        if (dry || !writes.length) return;
        if (snapshot(lock) !== prior) throw new Error('Project changed during generation');
        for (const check of checks) check();
        apply(root, writes);
    } finally {
        fs.rmSync(stageRoot, {recursive: true, force: true});
    }
}

module.exports = {plan, run, apply, explainOwnership, diff, initialize, context};
