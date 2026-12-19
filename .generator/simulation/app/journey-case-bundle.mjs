import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const sha256 = /^[a-f0-9]{64}$/;
const identifier = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const isId = value => typeof value === 'string' && identifier.test(value);
const isHash = value => typeof value === 'string' && sha256.test(value);
const isScalar = value => value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value);
const isVersion = value => Number.isSafeInteger(value) && value > 0;
const isField = value => isId(value) && !['__proto__', 'constructor', 'prototype'].includes(value);

function requireValue(condition, at, message) {
    if (!condition) throw new Error(`${at}: ${message}`);
}

function jsonObject(value, at, allow, required = allow) {
    requireValue(isObject(value), at, 'expected an object');
    for (const key of Object.keys(value)) requireValue(allow.includes(key), at, `unknown property ${key}`);
    for (const key of required) requireValue(Object.hasOwn(value, key), at, `missing property ${key}`);
}

function canonicalJson(value) {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    if (!isObject(value)) return JSON.stringify(value);
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

// Content integrity is separate from verification of the reviewer's identity.
export function journeyCaseFingerprint(model, {approval, ...item}) {
    return createHash('sha256').update(canonicalJson({model, case: item})).digest('hex');
}

function validateValue(value, context, at) {
    requireValue(isObject(value), at, 'expected a value binding');
    const keys = Object.keys(value);
    requireValue(keys.length === 1, at, 'expected one binding source');
    if (Object.hasOwn(value, 'literal')) {
        requireValue(isScalar(value.literal), at, 'expected a scalar literal');
    } else if (Object.hasOwn(value, 'parameter')) {
        requireValue(context.parameters.has(value.parameter), at, 'unknown parameter');
    } else if (Object.hasOwn(value, 'output')) {
        jsonObject(value.output, at, ['step', 'path']);
        requireValue(context.outputs.has(value.output.step), at, 'unknown or later step');
        requireValue(Array.isArray(value.output.path) && value.output.path.every(isField), at, 'invalid output path');
    } else if (Object.hasOwn(value, 'item')) {
        requireValue(context.foreach && Array.isArray(value.item) && value.item.every(isField), at, 'invalid collection member binding');
    } else {
        throw new Error(`${at}: unsupported binding source`);
    }
}

function validateRows(rows, phase, context, at) {
    requireValue(Array.isArray(rows), at, 'expected rows');
    for (const [index, row] of rows.entries()) {
        const where = `${at}[${index}]`;
        requireValue(isObject(row) && isId(row.id) && !context.ids.has(row.id), where, 'missing or duplicate row id');
        if ((phase === 'given' && row.kind === 'prepare') || (phase !== 'then' && row.kind === 'command')) {
            const key = row.kind === 'prepare' ? 'flow' : 'elementId';
            const fields = ['id', 'kind', key, 'inputs'];
            jsonObject(row, where, row.kind === 'command' ? [...fields, 'target'] : fields, fields);
            if (Object.hasOwn(row, 'target')) validateValue(row.target, context, `${where}.target`);
            requireValue(isId(row[key]), where, `invalid ${key}`);
            requireValue(isObject(row.inputs), where, 'expected named inputs');
            for (const [name, value] of Object.entries(row.inputs)) {
                requireValue(isField(name), where, 'invalid input name');
                validateValue(value, context, `${where}.${name}`);
            }
            context.outputs.add(row.id);
        } else if (phase !== 'when' && row.kind === 'observe') {
            jsonObject(row, where, ['id', 'kind', 'elementId', 'match', 'count', 'fields', 'nonNullFields', 'target', 'timeoutMs'], ['id', 'kind', 'elementId', 'match', 'count']);
            requireValue(isId(row.elementId), where, 'invalid read model id');
            requireValue(Array.isArray(row.match) && row.match.length > 0, where, 'expected lookup conditions');
            const fields = new Set();
            for (const match of row.match) {
                jsonObject(match, where, ['field', 'operator', 'value'], ['field', 'value']);
                requireValue(!Object.hasOwn(match, 'operator') || ['equals', 'specified'].includes(match.operator), where, 'unsupported lookup operator');
                requireValue(isField(match.field) && !fields.has(match.field), where, 'invalid or duplicate lookup field');
                fields.add(match.field);
                validateValue(match.value, context, where);
            }
            validateValue(row.count, context, `${where}.count`);
            if (Object.hasOwn(row, 'fields')) {
                requireValue(isObject(row.fields), where, 'expected field assertions');
                for (const [field, value] of Object.entries(row.fields)) {
                    requireValue(isField(field), where, 'invalid assertion field');
                    validateValue(value, context, `${where}.${field}`);
                }
            }
            if (Object.hasOwn(row, 'nonNullFields')) {
                requireValue(Array.isArray(row.nonNullFields) && row.nonNullFields.every(isField)
                    && new Set(row.nonNullFields).size === row.nonNullFields.length, where, 'invalid non-null fields');
            }
            if (Object.hasOwn(row, 'target')) validateValue(row.target, context, `${where}.target`);
            if (Object.hasOwn(row, 'timeoutMs')) requireValue(isVersion(row.timeoutMs), where, 'invalid observation timeout');
            context.outputs.add(row.id);
        } else if (phase === 'then' && row.kind === 'compare') {
            jsonObject(row, where, ['id', 'kind', 'left', 'right', 'operator', 'nonNull']);
            requireValue(row.operator === 'equals' && typeof row.nonNull === 'boolean', where, 'invalid comparison');
            validateValue(row.left, context, `${where}.left`);
            validateValue(row.right, context, `${where}.right`);
        } else if (phase === 'then' && row.kind === 'foreach' && !context.foreach) {
            jsonObject(row, where, ['id', 'kind', 'items', 'rows']);
            validateValue(row.items, context, `${where}.items`);
            requireValue(Array.isArray(row.rows) && row.rows.length > 0, where, 'expected collection checks');
            context.ids.add(row.id);
            validateRows(row.rows, phase, {...context, outputs: new Set(context.outputs), foreach: true}, where);
        } else {
            throw new Error(`${where}: unsupported ${phase} operation`);
        }
        context.ids.add(row.id);
    }
}

function validateCase(item, model, at, draft) {
    const approval = draft ? [] : ['approval'];
    jsonObject(item, at, ['id', 'version', 'title', 'intent', 'parameters', 'given', 'when', 'then', ...approval],
        ['id', 'version', 'title', 'parameters', 'given', 'when', 'then', ...approval]);
    requireValue(isId(item.id) && isVersion(item.version) && isText(item.title), at, 'invalid case identity');
    requireValue(!Object.hasOwn(item, 'intent') || typeof item.intent === 'string', at, 'invalid intent');
    requireValue(isObject(item.parameters), at, 'expected parameter declarations');
    for (const [name, parameter] of Object.entries(item.parameters)) {
        jsonObject(parameter, `${at}.${name}`, ['type', 'minimum', 'maximum'], ['type']);
        requireValue(isField(name) && ['String', 'Int', 'Boolean', 'UUID'].includes(parameter.type), at, 'invalid parameter declaration');
        for (const bound of ['minimum', 'maximum']) {
            if (Object.hasOwn(parameter, bound)) requireValue(parameter.type === 'Int' && matchesParameter(parameter[bound], 'Int'), at, `invalid ${bound}`);
        }
        requireValue(!(parameter.minimum > parameter.maximum), at, 'minimum exceeds maximum');
    }
    const context = {parameters: new Set(Object.keys(item.parameters)), ids: new Set(), outputs: new Set()};
    for (const phase of ['given', 'when', 'then']) validateRows(item[phase], phase, context, `${at}.${phase}`);
    requireValue(item.when.length && item.then.length, at, 'an approved journey requires actions and expectations');
    if (draft) return;
    jsonObject(item.approval, `${at}.approval`, ['reviewer', 'reviewedAt', 'fingerprint']);
    requireValue(isText(item.approval.reviewer) && isText(item.approval.reviewedAt) && Number.isFinite(Date.parse(item.approval.reviewedAt))
        && item.approval.fingerprint === journeyCaseFingerprint(model, item), at, 'missing or stale approval');
}

function matchesParameter(value, type) {
    if (type === 'Int') return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
    if (type === 'Boolean') return typeof value === 'boolean';
    if (type === 'UUID') return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
    return typeof value === 'string';
}

export function validateJourneyBundle(bundle) {
    return validateBundle(bundle, false);
}

function validateBundle(bundle, draft) {
    jsonObject(bundle, 'bundle', ['schemaVersion', 'model', 'cases', 'parameterSets'], ['schemaVersion', 'model', 'cases']);
    requireValue(bundle.schemaVersion === 1, 'bundle', 'unsupported schemaVersion');
    jsonObject(bundle.model, 'model', ['sourceSha256', 'workspaceId', 'versionId']);
    requireValue(isHash(bundle.model.sourceSha256) && isText(bundle.model.workspaceId) && isText(bundle.model.versionId), 'model', 'expected saved model provenance');
    requireValue(Array.isArray(bundle.cases) && bundle.cases.length > 0, 'bundle', 'expected approved cases');
    const unique = new Map();
    for (const [index, item] of bundle.cases.entries()) {
        validateCase(item, bundle.model, `cases[${index}]`, draft);
        const key = `${item.id}@${item.version}`;
        requireValue(!unique.has(key), 'cases', `duplicate ${key}`);
        unique.set(key, item);
    }
    const sets = Object.hasOwn(bundle, 'parameterSets') ? bundle.parameterSets : [];
    requireValue(Array.isArray(sets), 'parameterSets', 'expected parameter sets');
    const setKeys = new Set();
    for (const [index, set] of sets.entries()) {
        const at = `parameterSets[${index}]`;
        jsonObject(set, at, ['id', 'version', 'caseId', 'caseVersion', 'values']);
        requireValue(isId(set.id) && isVersion(set.version) && isId(set.caseId) && isVersion(set.caseVersion), at, 'invalid parameter set identity');
        const parent = `${set.caseId}@${set.caseVersion}`;
        const item = unique.get(parent);
        const key = `${parent}/${set.id}@${set.version}`;
        requireValue(item && !setKeys.has(key), at, 'unknown case version or duplicate parameter set');
        setKeys.add(key);
        jsonObject(set.values, at, Object.keys(item.parameters));
        for (const [name, {type, minimum, maximum}] of Object.entries(item.parameters)) {
            const value = set.values[name];
            requireValue(matchesParameter(value, type), `${at}.${name}`, `expected ${type}`);
            requireValue(!(value < minimum) && !(value > maximum), `${at}.${name}`, 'value outside the approved bounds');
        }
    }
    return bundle;
}

export function projectJourneyModel(codegenModel) {
    const {source, dependencies = {}} = codegenModel.metadata ?? {};
    requireValue(isHash(source?.sha256), 'model', 'missing model source SHA-256');
    const digest = createHash('sha256').update(canonicalJson({sourceSha256: source.sha256, dependencies})).digest('hex');
    return {workspaceId: 'project:' + codegenModel.domain, versionId: 'project:' + digest, sourceSha256: source.sha256};
}

export function verifyJourneyModelPair(bundle, codegenModel) {
    validateJourneyBundle(bundle);
    if (bundle.model.versionId.startsWith('project:')) {
        requireValue(canonicalJson(bundle.model) === canonicalJson(projectJourneyModel(codegenModel)), 'model', 'project model or dependencies changed');
    }
    const source = codegenModel?.metadata?.source;
    requireValue(isHash(source?.sha256) && source.sha256 === bundle.model.sourceSha256, 'model', 'source SHA-256 missing or does not match');
    if (source.workspaceId === bundle.model.workspaceId && source.versionId !== undefined) {
        requireValue(source.versionId === bundle.model.versionId, 'model', 'workspace snapshot version does not match');
    }
    return bundle;
}

// Optional check against the named application's generated contracts. The app-side
// compiler will additionally resolve types, output paths and deployment roles.
export function verifyJourneyInterfaces(bundle, contracts) {
    validateJourneyBundle(bundle);
    return checkInterfaces(bundle, contracts);
}

export function verifyJourneyDraft(bundle, codegenModel, contracts) {
    validateBundle(bundle, true);
    requireValue(canonicalJson(bundle.model) === canonicalJson(projectJourneyModel(codegenModel)), 'model', 'project model or dependencies changed');
    requireValue(bundle.cases.length === 1, 'draft', 'review one case version at a time');
    const item = bundle.cases[0];
    const observes = rows => rows.some(row => row.kind === 'observe' || (row.kind === 'foreach' && observes(row.rows)));
    requireValue(observes(item.then), 'then', 'expected an observation of business state');
    const commands = new Set(codegenModel.slices.flatMap(slice => (slice.commands ?? []).map(command => command.id)));
    const queries = new Set(codegenModel.slices.flatMap(slice => (slice.readmodels ?? []).map(view => view.id)));
    function check(rows) {
        for (const row of rows) {
            if (row.kind === 'foreach') check(row.rows);
            if (row.kind === 'compare') requireValue([row.left, row.right].some(value => value.output || value.item),
                row.id, 'compare a step output or collection item');
            if (row.elementId) requireValue((row.kind === 'command' ? commands : queries).has(row.elementId), row.id, 'unknown model element ' + row.elementId);
        }
    }
    check([...item.given, ...item.when, ...item.then]);
    checkInterfaces(bundle, contracts);
}

function checkInterfaces(bundle, contracts) {
    const operations = new Map();
    for (const contract of contracts) {
        requireValue(isObject(contract), 'interface', 'invalid contract');
        const {fingerprint, ...body} = contract;
        const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
        requireValue(contract.schemaVersion === 1 && fingerprint === digest && Array.isArray(contract.operations),
            'interface', 'invalid schema or fingerprint');
        requireValue(contract.model?.sha256 === bundle.model.sourceSha256, 'interface', 'model source SHA-256 does not match');
        for (const op of contract.operations) {
            requireValue(isObject(op) && isId(op.elementId), 'interface', 'invalid operation identity');
            const matches = operations.get(op.elementId) ?? [];
            matches.push(op);
            operations.set(op.elementId, matches);
        }
    }
    function check(rows, name) {
        for (const row of rows) {
            if (row.kind === 'foreach') check(row.rows, name);
            if (!row.elementId) continue;
            const at = `${name}/${row.id}`;
            const matches = operations.get(row.elementId) ?? [];
            const kind = row.kind === 'observe' ? 'query' : 'command';
            requireValue(matches.length === 1 && matches[0].kind === kind, at, `expected one ${kind} for ${row.elementId}`);
            const op = matches[0];
            if (kind === 'command') {
                const fields = op.request.fields;
                for (const key of Object.keys(row.inputs)) {
                    requireValue(fields.some(field => field.name === key), at, `unknown request field ${key}`);
                }
                for (const field of fields) {
                    requireValue(!field.required || Object.hasOwn(row.inputs, field.name), at, `missing required request field ${field.name}`);
                }
            } else {
                for (const {field, operator = 'equals'} of row.match) {
                    requireValue(op.request.filters.some(filter => filter.field === field && filter.operator === operator), at, `unsupported lookup ${field}.${operator}`);
                }
                for (const name of [...Object.keys(row.fields ?? {}), ...(row.nonNullFields ?? [])]) {
                    requireValue(op.response.fields.some(field => field.name === name), at, `unknown observed field ${name}`);
                }
            }
        }
    }
    for (const item of bundle.cases) check([...item.given, ...item.when, ...item.then], `${item.id}@${item.version}`);
    return bundle;
}


if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const [, , bundlePath, modelPath, ...contractPaths] = process.argv;
        if (!bundlePath || !modelPath) throw new Error('Usage: node journey-case-bundle.mjs <journey-cases.json> <codegen-model.json> [journey-interface.json ...]');
        const read = file => JSON.parse(readFileSync(file, 'utf8'));
        const bundle = verifyJourneyModelPair(read(bundlePath), read(modelPath));
        if (contractPaths.length > 0) verifyJourneyInterfaces(bundle, contractPaths.map(read));
        console.log(`Validated ${bundle.cases.length} journey case version(s) for model ${bundle.model.versionId}.`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
