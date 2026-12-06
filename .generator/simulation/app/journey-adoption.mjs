import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, relative, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkApproval, checkCases, checkCaseEnvironment} from './case-design.mjs';
import {validateBaselineManifest} from './data-plan-runtime.mjs';
import {compileJourneyCases, journeyInputsFingerprint, validateJourneyInputs, validateJourneyPreparationResult} from './journey-compiler.mjs';
import {executeJourneyPhase, journeyRunFingerprint, readJourneyRun} from './journey-run-record.mjs';
import {resolveInputs} from './flow-values.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = /^[a-f0-9]{64}$/;
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const empty = () => ({schemaVersion: 1, active: [], history: []});
const serialize = value => JSON.stringify(value, null, 2) + '\n';
const catalogFile = 'catalog.json';
const parameterKey = entry => `${entry.caseId}@${entry.caseVersion}/${entry.id}@${entry.version}`;

export function readJourneyCatalog(root) {
    const file = resolve(root, catalogFile);
    if (!existsSync(file)) return empty();
    const catalog = read(file);
    if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.active) || !Array.isArray(catalog.history)) {
        throw new Error('Invalid journey catalog');
    }
    for (const entry of [...catalog.active, ...catalog.history]) {
        if (typeof entry?.id !== 'string' || !Number.isSafeInteger(entry.version) || !digest.test(entry.fingerprint)) {
            throw new Error('Invalid journey catalog entry');
        }
    }
    const entryKey = entry => `${entry.id}@${entry.version}:${entry.fingerprint}`;
    const history = new Set(catalog.history.map(entryKey));
    if (history.size !== catalog.history.length || new Set(catalog.active.map(item => item.id)).size !== catalog.active.length
        || catalog.active.some(item => !history.has(entryKey(item)))) throw new Error('Inconsistent journey catalog');
    const sets = catalog.parameterSets ?? [];
    if (!Array.isArray(sets) || sets.some(set => !set || typeof set.id !== 'string'
        || !Number.isSafeInteger(set.version) || !catalog.history.some(entry => entry.id === set.caseId && entry.version === set.caseVersion)
        || !digest.test(set.caseApproval) || !set.values || typeof set.values !== 'object' || Array.isArray(set.values)
        || set.fingerprint !== journeyInputsFingerprint(set.values))
        || new Set(sets.map(parameterKey)).size !== sets.length) throw new Error('Invalid adopted parameter sets');
    return catalog;
}

export function loadJourneyUpdate(config, cwd, codegenModel) {
    const configModel = config.model;
    if (codegenModel === undefined && !configModel) throw new Error('Journey configuration requires a model path');
    if (typeof config.bundle !== 'string' || !Array.isArray(config.contracts) || !config.contracts.length) {
        throw new Error('Journey configuration requires a bundle and at least one application contract');
    }
    const bundle = read(resolve(cwd, config.bundle));
    return compileJourneyCases(
        bundle,
        codegenModel ?? read(resolve(cwd, configModel)),
        config.contracts.map(file => read(resolve(cwd, file))),
        config,
        config.preparation ? read(resolve(cwd, config.preparation)) : undefined
    ).map(entry => {
        if (!entry.plan) return entry;
        const caseApproval = entry.plan.cases[0].journey.approval.fingerprint;
        const parameterSets = (bundle.parameterSets ?? []).filter(set => set.caseId === entry.id && set.caseVersion === entry.version)
            .map(set => ({...set, caseApproval, fingerprint: journeyInputsFingerprint(set.values)}));
        return {...entry, parameterSets};
    });
}

export function previewJourneyUpdate(root, entries) {
    const catalog = readJourneyCatalog(root);
    const registered = new Map((catalog.parameterSets ?? []).map(set => [parameterKey(set), set]));
    const changes = entries.map(({id, version, plan, error, parameterSets = []}) => {
        const current = catalog.active.find(entry => entry.id === id);
        const fingerprint = plan && hash(plan);
        const changedVersion = version === current?.version ? 'rebound' : version < (current?.version ?? 0) ? 'older' : 'upgrade';
        const result = error ? 'blocked' : !current ? 'new' : current.fingerprint === fingerprint ? 'unchanged' : changedVersion;
        const prior = catalog.history.find(entry => entry.id === id && entry.version === version);
        if (prior && plan && resolveJourneyPlan(root, id, version, prior.fingerprint).cases[0].journey.approval.fingerprint
            !== plan.cases[0].journey.approval.fingerprint) {
            return {id, version, result: 'blocked', error: 'Source content changed without a new case version', current};
        }
        const conflict = parameterSets.find(set => {
            const saved = registered.get(parameterKey(set));
            return saved && (saved.fingerprint !== set.fingerprint || saved.caseApproval !== set.caseApproval);
        });
        if (conflict) return {id, version, result: 'blocked', error: `Parameter set ${conflict.id}@${conflict.version} changed; export a new version`, current};
        return {id, version, result, ...(parameterSets.length && {parameterSets: parameterSets.map(set => ({
            id: set.id, version: set.version, fingerprint: set.fingerprint,
            result: registered.has(parameterKey(set)) ? 'unchanged' : 'new'
        }))}), ...(current && {current}), ...(fingerprint && {fingerprint}), ...(error && {error})};
    });
    return {changes, token: hash({catalog, changes})};
}

export function journeyUpdateArtifacts(root, entries, preview) {
    const blocked = preview.changes.filter(change => change.result === 'blocked');
    if (blocked.length) throw new Error(blocked.map(change => `${change.id}@${change.version}: ${change.error}`).join('\n'));
    const current = readJourneyCatalog(root);
    const active = new Map(current.active.map(entry => [entry.id, entry]));
    const history = [...current.history];
    const sets = new Map((current.parameterSets ?? []).map(set => [parameterKey(set), set]));
    const artifacts = new Map();
    for (const {id, version, plan, parameterSets = []} of entries) {
        for (const set of parameterSets) if (!sets.has(parameterKey(set))) sets.set(parameterKey(set), set);
        const fingerprint = hash(plan);
        const record = {id, version, fingerprint};
        const file = `plans/${fingerprint}.json`;
        const onDisk = resolve(root, file);
        if (existsSync(onDisk) && hash(read(onDisk)) !== fingerprint) throw new Error('Immutable journey plan was modified');
        if (!existsSync(onDisk)) artifacts.set(file, plan);
        if (!history.some(entry => entry.fingerprint === fingerprint)) history.push(record);
        active.set(id, record);
    }
    const catalog = {schemaVersion: 1, active: [...active.values()], history, ...(sets.size && {parameterSets: [...sets.values()]})};
    if (hash(current) !== hash(catalog)) artifacts.set(catalogFile, catalog);
    return artifacts;
}

export function adoptJourneyUpdate(root, entries, token) {
    mkdirSync(root, {recursive: true});
    const lock = resolve(root, '.adopt-lock');
    try {
        mkdirSync(lock);
    } catch (error) {
        if (error.code === 'EEXIST') throw new Error('Another journey adoption is active. Retry after it finishes.');
        throw error;
    }
    try {
        const preview = previewJourneyUpdate(root, entries);
        if (preview.token !== token) throw new Error('Journey import preview has changed. Preview again before adopting.');
        for (const [file, content] of journeyUpdateArtifacts(root, entries, preview)) {
            const target = resolve(root, file);
            mkdirSync(dirname(target), {recursive: true});
            const temp = `${target}.${randomUUID()}.tmp`;
            try {
                writeFileSync(temp, serialize(content), {flag: 'wx'});
                renameSync(temp, target);
            } finally {
                rmSync(temp, {force: true});
            }
        }
        return preview;
    } finally {
        rmSync(lock, {recursive: true});
    }
}

export function resolveJourneyPlan(root, id, version, fingerprint) {
    const catalog = readJourneyCatalog(root);
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) throw new Error('Invalid journey version');
    if (version === undefined && fingerprint) throw new Error('Select a version when choosing a plan fingerprint');
    const matches = version
        ? catalog.history.filter(entry => entry.id === id && entry.version === version && (!fingerprint || entry.fingerprint === fingerprint))
        : catalog.active.filter(entry => entry.id === id);
    if (matches.length !== 1) throw new Error(`Select exactly one recorded plan for ${id}; specify a fingerprint if versions share multiple plans`);
    const selected = matches[0];
    const plan = read(resolve(root, 'plans', `${selected.fingerprint}.json`));
    if (hash(plan) !== selected.fingerprint) throw new Error('Immutable journey plan fingerprint mismatch');
    checkCases(plan);
    checkApproval(plan);
    if (plan.cases.length !== 1 || plan.cases[0].id !== selected.id || plan.cases[0].journey?.version !== selected.version) {
        throw new Error('Journey plan does not match the catalog entry');
    }
    return plan;
}

function resolveModule(project, path) {
    const file = realpathSync(resolve(project, path));
    const rel = relative(realpathSync(project), file);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
        throw new Error('Journey preparation module must be inside the project');
    }
    return pathToFileURL(file);
}

function preparationBindings(plan, environment, inputs, {root, runId, baseline, preparation}) {
    checkCases(plan);
    checkApproval(plan);
    checkCaseEnvironment(plan, environment);
    if (plan.cases.length !== 1 || !plan.execution || !plan.cases[0].journey) throw new Error('Expected one adopted journey plan');
    if (!environment.environment || !environment.deploymentId) throw new Error('Expected an identified deployment');
    const journey = plan.cases[0].journey;
    validateJourneyInputs(inputs, journey.parameters);
    if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(runId)) {
        throw new Error('A valid run id is required for preparation');
    }
    const actions = [];
    for (const entry of journey.preparations) {
        const registered = preparation?.flows?.filter(flow => flow.id === entry.flow.id) ?? [];
        if (registered.length !== 1 || hash(registered[0]) !== hash(entry.flow)) {
            throw new Error(`Preparation registration changed for ${entry.flow.id}; recompile the plan`);
        }
        if (!entry.flow.targets?.includes(environment.target)) throw new Error(`Unsupported deployment target for ${entry.flow.id}`);
        if (entry.flow.requires?.includes('baseline')) validateBaselineManifest(baseline, environment);
        const values = resolveInputs(entry.inputs, {data: {inputs}});
        validateJourneyInputs(values, entry.flow.inputs);
        actions.push({id: entry.id, module: resolveModule(root, entry.flow.binding.module), method: entry.flow.binding.export, values, outputs: entry.flow.outputs});
    }
    return actions;
}

export function preflightJourney(plan, environment, inputs, context, executor) {
    preparationBindings(plan, environment, inputs, context);
    const at = (obj, path) => path.split('.').reduce((v, k) => v?.[k], obj);
    function inspect(steps) {
        for (const step of steps) {
            if (step.steps) inspect(step.steps);
            const req = step.request;
            if (!req) continue;
            const def = executor?.endpoints?.[req.endpoint];
            if (!def || Boolean(def.collection) !== Object.hasOwn(req, 'target')) throw new Error(`Missing or incompatible endpoint binding: ${req.endpoint}`);
            const members = def.collection ? at(environment, def.collection) : [environment.endpoints];
            if (!Array.isArray(members) || !members.length) throw new Error(`Missing deployment endpoint: ${req.endpoint}`);
            const keys = new Set();
            for (const member of members) {
                if (def.collection) {
                    const key = member?.[def.key || 'slot'];
                    if (key == null || keys.has(key)) throw new Error(`Invalid deployment member key: ${req.endpoint}`);
                    keys.add(key);
                }
                const base = def.collection ? at(member, def.urlField || 'endpoint') : member?.[def.environmentEndpoint || req.endpoint];
                const url = typeof base === 'string' && URL.canParse(base) && new URL(base);
                if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(`Invalid deployment URL: ${req.endpoint}`);
            }
        }
    }
    inspect(plan.cases[0].steps);
    return {status: 'configuration-checked', caseId: plan.cases[0].id, version: plan.cases[0].journey.version,
        deploymentId: environment.deploymentId, casePlanFingerprint: hash(plan)};
}

export function selectJourneyParameters(root, plan, selection) {
    const [item] = plan.cases;
    const journey = item?.journey;
    const set = readJourneyCatalog(root).parameterSets?.find(candidate => candidate.caseId === item?.id
        && candidate.caseVersion === journey?.version && candidate.id === selection.id && candidate.version === selection.version);
    if (!set || set.caseApproval !== journey.approval.fingerprint) {
        throw new Error('Parameter set version not adopted for the selected journey');
    }
    validateJourneyInputs(set.values, journey.parameters);
    return set;
}

export async function prepareJourneyData(plan, environment, inputs, context) {
    return materializeJourneyData(plan, environment, inputs, context, preparationBindings(plan, environment, inputs, context));
}

async function materializeJourneyData(plan, environment, inputs, context, actions) {
    for (const action of actions) {
        action.execute = (await import(action.module))[action.method];
        if (typeof action.execute !== 'function') throw new Error(`Missing preparation method for ${action.id}`);
    }
    const {root, runId, baseline} = context;
    const prepared = {};
    for (const action of actions) {
        const result = await action.execute({environment, baseline, cases: plan, inputs: action.values}, {root, runId});
        validateJourneyPreparationResult(result, action.outputs, action.id);
        prepared[action.id] = result;
    }
    return {schemaVersion: 1, status: 'ready', mode: 'case', environment: environment.environment,
        deploymentId: environment.deploymentId, deploymentFingerprint: journeyRunFingerprint(environment), runId, casePlanFingerprint: hash(plan), caseIds: plan.cases.map(item => item.id),
        inputs, ...(context.parameterSet && {parameterSet: context.parameterSet}), records: [{journey: prepared}]};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const [action, store, ...args] = process.argv.slice(2);
        if (!store) throw new Error('Usage: journey-adoption.mjs preview|adopt|plan|preflight|prepare|status <journey-store> ...');
        const root = resolve(store);
        if (action === 'preview' || action === 'adopt') {
            const [file, token] = args;
            const config = read(file);
            const entries = loadJourneyUpdate(config, process.cwd());
            const result = action === 'preview' ? previewJourneyUpdate(root, entries) : adoptJourneyUpdate(root, entries, token);
            console.log(serialize(result).trimEnd());
        } else if (action === 'status') {
            console.log(serialize(readJourneyRun(process.cwd(), args[0])).trimEnd());
        } else if (action === 'plan') {
            const [id, output, version, fingerprint] = args;
            const plan = resolveJourneyPlan(root, id, version === undefined ? undefined : Number(version), fingerprint);
            writeFileSync(output, serialize(plan), {flag: 'wx'});
        } else if (action === 'prepare' || action === 'preflight') {
            const [id, output, optionsFile, version, fingerprint] = action === 'prepare' ? args : [args[0], null, ...args.slice(1)];
            const options = read(optionsFile);
            const plan = resolveJourneyPlan(root, id, version === undefined ? undefined : Number(version), fingerprint);
            const environment = read(options.environment);
            const selected = options.parameterSet;
            if (selected && Object.hasOwn(options, 'inputs')) throw new Error('Choose a parameter set or explicit inputs');
            const parameters = selected ? selectJourneyParameters(root, plan, selected) : undefined;
            const inputs = parameters?.values ?? options.inputs;
            const context = {
                root: process.cwd(), runId: options.runId,
                ...(parameters && {parameterSet: {id: parameters.id, version: parameters.version, fingerprint: parameters.fingerprint}}),
                ...(options.preparation && {preparation: read(options.preparation)}),
                ...(options.baseline && {baseline: read(options.baseline)})
            };
            if (action === 'preflight') {
                console.log(serialize(preflightJourney(plan, environment, inputs, context, read(options.executor))).trimEnd());
            } else {
                const actions = preparationBindings(plan, environment, inputs, context);
                if (existsSync(output) && readJourneyRun(context.root, options.runId).preparation.status !== 'ready') {
                    throw new Error('Choose a new data manifest output path before preparing this run.');
                }
                const result = await executeJourneyPhase(context.root, options.runId, 'preparation', {
                    plan, environment, inputs, baseline: context.baseline, preparation: context.preparation,
                    parameterSet: context.parameterSet
                }, () => materializeJourneyData(plan, environment, inputs, context, actions));
                if (result.report.status !== 'ready') throw new Error('Preparation was started for this run; check its outcome before retrying.');
                if (existsSync(output)) {
                    if (hash(read(output)) !== hash(result.report)) throw new Error('Output path contains a different data manifest.');
                } else {
                    writeFileSync(output, serialize(result.report), {flag: 'wx', mode: 0o600});
                }
            }
        } else throw new Error(`Unknown journey action: ${action}`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
