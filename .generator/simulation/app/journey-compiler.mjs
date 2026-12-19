import {createHash} from 'node:crypto';
import {approveCases, selectCases} from './case-design.mjs';
import {verifyJourneyModelPair, verifyJourneyInterfaces, verifyJourneyDraft} from './journey-case-bundle.mjs';

const ref = path => ({$ref: path.join('.')});
const check = (path, operator, expected) => ({type: 'query', path, operator, ...(operator !== 'exists' && {expected})});
const segment = /^[A-Za-z][A-Za-z0-9_-]*$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function fieldType(field) {
    const type = field.type === 'UUID' ? 'UUID' : (field.wireType ?? field.type).replace(/\?$/, '');
    if (['Int', 'Long', 'Short', 'Byte'].includes(type)) return 'Int';
    if (['Decimal', 'BigDecimal', 'Double', 'Float'].includes(type)) return 'Number';
    if (['String', 'Text', 'LocalDate', 'LocalDateTime', 'Instant'].includes(type) || type.endsWith('Enum')) return 'String';
    return type;
}

function literalMatches(value, type) {
    if (type === 'UUID') return typeof value === 'string' && uuid.test(value);
    if (type === 'Int') return Number.isSafeInteger(value) && value >= -2147483648 && value <= 2147483647;
    if (type === 'Number') return typeof value === 'number' && Number.isFinite(value);
    if (type === 'Boolean') return typeof value === 'boolean';
    return type === 'String' && typeof value === 'string';
}

export function journeyInputsFingerprint(values) {
    const sorted = Object.fromEntries(Object.keys(values).sort().map(key => [key, values[key]]));
    return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

export function validateJourneyInputs(values, declarations) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Journey inputs must be an object');
    if (Object.keys(values).length !== Object.keys(declarations).length) throw new Error('Journey inputs must match the declared parameters');
    for (const [name, {type, minimum, maximum}] of Object.entries(declarations)) {
        const value = values[name];
        if (!Object.hasOwn(values, name) || !literalMatches(value, type) || value < minimum || value > maximum) {
            throw new Error(`Invalid journey parameter: ${name}`);
        }
    }
}

function fieldSpec(field, context, types) {
    const definition = types.find(entry => entry.context === context && entry.name === field.type);
    if (definition?.kind === 'enum') return {...field, type: 'String', options: definition.values};
    if (field.type.endsWith('.State')) return {...field, type: 'String'};
    if (definition?.kind === 'scalar' && definition.baseType) return {...field, type: fieldType({type: definition.baseType})};
    return {...field, type: fieldType(field)};
}

function structure(fields = [], context, types) {
    return {fields: Object.fromEntries(fields.map(field => [field.name,
        field.cardinality === 'Multiple' ? {items: fieldSpec(field, context, types)} : fieldSpec(field, context, types)
    ]))};
}

function preparationOutput(flow) {
    return {fields: Object.fromEntries(Object.entries(flow.outputs).map(([name, field]) =>
        [name, field.items ? {items: {fields: field.items}} : field]))};
}

export function validateJourneyPreparationResult(result, fields, label) {
    if (typeof result !== 'object' || result === null || Array.isArray(result)) throw new Error(`${label}: invalid preparation result`);
    for (const [name, field] of Object.entries(fields)) {
        const value = Object.hasOwn(result, name) ? result[name] : undefined;
        if (field.items && Array.isArray(value)) {
            for (const [index, item] of value.entries()) validateJourneyPreparationResult(item, field.items, `${label}.${name}[${index}]`);
        } else if (!literalMatches(value, field.type)) {
            throw new Error(`${label}: missing or invalid output ${name}`);
        }
    }
}

function compileItem(item, model, contracts, config, preparation, types = []) {
    const endpointByRole = config.endpoints ?? {};
    const operations = new Map();
    for (const contract of contracts) {
        for (const operation of contract.operations) operations.set(operation.elementId, {operation, contract});
    }
    const flows = preparation?.flows ?? [];
    const outputs = new Map();
    const preparations = [];
    const usedContracts = new Map();
    let nextStep = 0;
    let duration = 0;
    let businessStarted = false;

    function value(binding, scope, field, label) {
        if (field?.type === 'Int' && (binding.parameter || Object.hasOwn(binding, 'literal'))) {
            const bounds = binding.parameter ? item.parameters[binding.parameter] : {minimum: binding.literal, maximum: binding.literal};
            if ((bounds.minimum ?? -Infinity) < field.minimum || (bounds.maximum ?? Infinity) > field.maximum) {
                throw new Error(`${label}: value or parameter outside allowed bounds`);
            }
        }
        if (Object.hasOwn(binding, 'literal')) {
            if (field?.options && binding.literal !== null && !field.options.includes(binding.literal)) {
                throw new Error(`${label}: invalid enum value for ${field.name}`);
            }
            if (field && !(binding.literal === null ? field.nullable : literalMatches(binding.literal, field.type))) {
                throw new Error(`${label}: literal must match ${field.type}`);
            }
            return {expr: binding.literal, spec: field ?? {type: typeof binding.literal === 'number' ? 'Int' : typeof binding.literal === 'boolean' ? 'Boolean' : 'String'}};
        }
        let expr;
        let spec;
        if (binding.parameter) {
            if (!segment.test(binding.parameter)) throw new Error(`${label}: invalid parameter reference`);
            expr = ref(['data', 'inputs', binding.parameter]);
            spec = item.parameters[binding.parameter];
        } else {
            const source = binding.output ? scope.outputs.get(binding.output.step) : scope.item;
            if (!source) throw new Error(`${label}: source has no typed output`);
            const sourcePath = binding.output?.path ?? binding.item;
            spec = source.spec;
            for (const part of sourcePath) {
                if (!segment.test(part) || !Object.hasOwn(spec.fields ?? {}, part)) throw new Error(`${label}: unavailable output field ${part}`);
                spec = spec.fields[part];
            }
            expr = ref([...source.path, ...sourcePath]);
        }
        if (field && (spec.type !== field.type || spec.items || spec.fields)) {
            throw new Error(`${label}: expected ${field.type}, found ${spec.type ?? 'structured value'}`);
        }
        return {expr, spec};
    }

    function rows(source, phase, scope) {
        const steps = [];
        for (const row of source) {
            const id = `j-${++nextStep}`;
            const trace = {id, journeyRow: row.id, phase};
            const label = `${item.id}/${row.id}`;
            if (row.kind === 'prepare') {
                if (businessStarted) throw new Error(`${label}: place preparation flows before business steps`);
                if (preparation?.schemaVersion !== 1) throw new Error(`${label}: missing or unsupported preparation registry`);
                const matches = flows.filter(flow => flow.id === row.flow);
                if (matches.length !== 1) throw new Error(`${label}: preparation flow ${row.flow} must have one project binding`);
                const flow = matches[0];
                if (!flow.binding?.module || !flow.binding?.export || !Array.isArray(flow.targets) || !flow.inputs || !flow.outputs) {
                    throw new Error(`${label}: incomplete preparation binding`);
                }
                const inputs = Object.fromEntries(Object.entries(row.inputs).map(([name, binding]) => {
                    if (!Object.hasOwn(flow.inputs, name)) throw new Error(`${label}: unknown preparation input ${name}`);
                    if (!Object.hasOwn(binding, 'literal') && !binding.parameter) throw new Error(`${label}: preparation runs before business steps and accepts parameters or literals`);
                    return [name, value(binding, scope, flow.inputs[name], label).expr];
                }));
                if (Object.keys(inputs).length !== Object.keys(flow.inputs).length) throw new Error(`${label}: missing preparation input`);
                const path = ['data', 'records', '0', 'journey', id];
                preparations.push({id, flow, inputs});
                scope.outputs.set(row.id, {path, spec: preparationOutput(flow)});
                steps.push({...trace, type: 'assert', value: {prepared: ref(path)}, assertions: [check('prepared', 'exists')]});
                continue;
            }
            businessStarted = true;
            if (row.kind === 'foreach') {
                const collection = value(row.items, scope, null, label);
                if (!collection.spec.items) throw new Error(`${label}: expected a declared collection`);
                const start = duration;
                const nested = rows(row.rows, phase, {outputs: new Map(scope.outputs), item: {path: ['item'], spec: collection.spec.items}});
                const maxItems = config.maxItems ?? 100;
                duration = start + (duration - start) * maxItems;
                const runtimeField = collection.spec.items.fields?.runtimeId;
                steps.push({...trace, type: 'foreach', items: collection.expr, maxItems, steps: nested,
                    ...(runtimeField && {iterationEvidence: {runtimeId: ref(['item', 'runtimeId'])}})});
                continue;
            }
            if (row.kind === 'compare') {
                const initial = Object.hasOwn(row.left, 'literal') ? row.right : row.left;
                const {spec} = value(initial, scope, null, label);
                if (!spec.type || spec.items || spec.fields) throw new Error(`${label}: expected scalar comparison`);
                const expected = value(row.right, scope, spec, label).expr;
                const actual = value(row.left, scope, spec, label).expr;
                steps.push({...trace, type: 'assert', value: {actual, expected},
                    assertions: [...(row.nonNull ? [check('actual', 'exists'), check('expected', 'exists')] : []), check('actual', 'equals', expected)],
                    evidence: {actual, expected}});
                continue;
            }
            const {operation, contract} = operations.get(row.elementId);
            const role = contract.application?.deployment ?? contract.application?.module;
            const binding = Object.hasOwn(endpointByRole, role) ? endpointByRole[role] : undefined;
            if (typeof binding?.alias !== 'string' || !segment.test(binding.alias) || typeof binding.repeated !== 'boolean') {
                throw new Error(`${label}: configure endpoint alias and cardinality for deployment role ${role}`);
            }
            if (binding.repeated !== Object.hasOwn(row, 'target')) throw new Error(`${label}: endpoint target must match deployment role cardinality`);
            usedContracts.set(role, contract.fingerprint);
            const request = {endpoint: binding.alias, path: operation.path};
            if (binding.repeated) request.target = value(row.target, scope, {type: 'Int'}, label).expr;
            if (row.kind === 'command') {
                if (operation.method !== 'POST' || operation.request.encoding !== 'json') throw new Error(`${label}: unsupported command interface`);
                request.body = Object.fromEntries(Object.entries(row.inputs).map(([name, input]) => {
                    const field = operation.request.fields.find(field => field.name === name);
                    if (field.cardinality === 'Multiple') throw new Error(`${label}: list command inputs require an additional binding capability`);
                    return [name, value(input, scope, fieldSpec(field, operation.context, types), label).expr];
                }));
                if (operation.response.kind === 'command-echo') {
                    scope.outputs.set(row.id, {path: ['steps', id, 'body'], spec: structure(operation.response.fields, operation.context, types)});
                } else request.ignoreResponseBody = true;
                steps.push({...trace, type: 'command', command: operation.name, request});
                duration += 30000;
                continue;
            }
            if (operation.method !== 'GET' || operation.response.kind !== 'page') throw new Error(`${label}: unsupported query interface`);
            const {page, filters} = operation.request;
            const {items, total, fields} = operation.response;
            const shape = structure(fields, operation.context, types);
            const count = value(row.count, scope, {type: 'Int', minimum: 0}, label).expr;
            const single = count === 1;
            if (!single && (row.fields || row.nonNullFields)) throw new Error(`${label}: field checks require one unique record`);
            if (single) scope.outputs.set(row.id, {path: ['steps', id, 'body', ...items.split('.'), '0'], spec: shape});
            request.query = {[page.index]: page.firstIndex, [page.size]: 1};
            const lookup = {};
            for (const match of row.match) {
                const operator = match.operator ?? 'equals';
                const filter = filters.find(entry => entry.field === match.field && entry.operator === operator);
                const field = fields.find(entry => entry.name === match.field);
                if (!field) throw new Error(`${label}: lookup field ${match.field} has no declared type`);
                const expr = value(match.value, scope, operator === 'specified' ? {type: 'Boolean'} : shape.fields[field.name], label).expr;
                request.query[filter.parameter] = expr;
                lookup[match.field] = expr;
            }
            // A null lookup must not disappear from the HTTP query and match an unrelated record.
            steps.push({...trace, id: `${id}-lookup`, type: 'assert', value: lookup,
                assertions: Object.keys(lookup).map(field => check(field, 'exists'))});
            const assertions = [check(total, 'equals', count)];
            if (single) {
                assertions.push(check(`${items}.0`, 'exists'));
                for (const [name, expected] of Object.entries(row.fields ?? {})) {
                    assertions.push(check(`${items}.0.${name}`, 'equals', value(expected, scope, shape.fields[name], label).expr));
                }
                for (const name of row.nonNullFields ?? []) assertions.push(check(`${items}.0.${name}`, 'exists'));
            }
            if (row.timeoutMs) {
                request.timeoutMs = row.timeoutMs;
                request.checks = assertions.map(({type, ...condition}) => condition);
            }
            steps.push({...trace, type: 'query', query: operation.name, request, assertions});
            duration += row.timeoutMs ?? 30000;
        }
        return steps;
    }

    const steps = ['given', 'when', 'then'].flatMap(phase => rows(item[phase], phase, {outputs}));
    const dataRequirements = [...new Set(preparations.flatMap(entry => entry.flow.dataRequirements ?? []))].map(id => ({id}));
    if (!item.approval) return {steps, preparations, dataRequirements};
    const reviewed = approveCases({schemaVersion: 2, cases: [{
        id: item.id, title: item.title, origin: 'model', status: 'review', reviewIssues: [], prerequisites: [],
        dataRequirements, steps, assertions: [], timeoutMs: Math.max(duration, 60000), cleanupPolicy: 'retain',
        journey: {version: item.version, model, approval: item.approval, parameters: item.parameters,
            interfaces: Object.fromEntries(usedContracts), preparations}
    }]}, item.approval.reviewer);
    return selectCases(reviewed, {ids: [item.id]});
}

function checkLimit(config) {
    if (config.maxItems !== undefined && (!Number.isSafeInteger(config.maxItems) || config.maxItems < 1 || config.maxItems > 1000)) {
        throw new Error('Journey maxItems must be between 1 and 1000');
    }
}

export function checkJourneyDraft(bundle, codegenModel, contracts, config, preparation) {
    checkLimit(config);
    verifyJourneyDraft(bundle, codegenModel, contracts);
    return compileItem(bundle.cases[0], bundle.model, contracts, config, preparation, codegenModel.valueTypes);
}

export function compileJourneyCases(bundle, codegenModel, contracts, config, preparation) {
    verifyJourneyModelPair(bundle, codegenModel);
    if (!Array.isArray(config.select) || !config.select.length) throw new Error('Choose journey case ids and versions explicitly');
    checkLimit(config);
    const seen = new Set();
    return config.select.map(selection => {
        const {id, version} = selection ?? {};
        if (typeof id !== 'string' || !Number.isSafeInteger(version) || version < 1) throw new Error('Invalid journey selection');
        if (seen.has(id)) throw new Error(`Select one version per journey: ${id}`);
        seen.add(id);
        const item = bundle.cases.find(candidate => candidate.id === id && candidate.version === version);
        if (!item) throw new Error(`Journey version not found: ${id}@${version}`);
        try {
            verifyJourneyInterfaces({...bundle, cases: [item], parameterSets: []}, contracts);
            const plan = compileItem(item, bundle.model, contracts, config, preparation, codegenModel.valueTypes);
            return {id, version, plan};
        } catch (error) {
            return {id, version, error: error.message};
        }
    });
}
