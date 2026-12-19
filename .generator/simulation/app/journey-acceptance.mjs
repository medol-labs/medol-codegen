import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {journeyCaseFingerprint, projectJourneyModel, validateJourneyBundle} from './journey-case-bundle.mjs';
import {checkJourneyDraft, compileJourneyCases} from './journey-compiler.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const serialize = value => JSON.stringify(value, null, 2) + '\n';

function save(file, value) {
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, serialize(value), {flag: 'wx', mode: 0o600});
}

// A stage belongs to a context, not necessarily to a single command.
export function journeyCatalog(model) {
    const views = model.slices.flatMap(slice => slice.readmodels ?? []);
    const describe = ({id, name, fields = []}) => ({id, name, fields: fields.map(
        ({name, type, optional, generated, cardinality, idAttribute}) =>
            ({name, type, optional, generated, cardinality, idAttribute}))});
    return {
        model: projectJourneyModel(model),
        journeys: model.userJourneys ?? [],
        valueTypes: (model.valueTypes ?? []).map(({context, name, kind, baseType, values}) => ({context, name, kind, baseType, values})),
        slices: model.slices.map(slice => ({
            id: slice.id, context: slice.context, name: slice.name,
            commands: (slice.commands ?? []).map(command => {
                const outbound = new Set((command.dependencies ?? []).filter(link => link.direction === 'OUTBOUND').map(link => link.id));
                const related = views.filter(view => outbound.has(view.id) ||
                    view.dependencies?.some(link => link.direction === 'INBOUND' && outbound.has(link.id)));
                return {...describe(command), relatedObservations: related.map(view => view.id)};
            }),
            observations: (slice.readmodels ?? []).map(describe)
        }))
    };
}

function draft(model, id, previous) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(id)) throw new Error('Invalid case id');
    let item = {id, version: 1, title: id, parameters: {}, given: [], when: [], then: []};
    if (previous) {
        const matches = validateJourneyBundle(previous).cases.filter(entry => entry.id === id);
        if (matches.length !== 1) throw new Error('Provide one approved source version for ' + id);
        const {approval, ...source} = matches[0];
        item = {...source, version: source.version + 1};
    }
    return {schemaVersion: 1, model: projectJourneyModel(model), cases: [item], parameterSets: []};
}

function review(file, input) {
    const config = read(file);
    const model = read(config.model);
    const contracts = config.contracts.map(read);
    const preparation = config.preparation ? read(config.preparation) : undefined;
    const bundle = read(input);
    const preview = checkJourneyDraft(bundle, model, contracts, config, preparation);
    const {id, version} = bundle.cases[0];
    if (config.select?.length !== 1 || config.select[0].id !== id || config.select[0].version !== version) {
        throw new Error('Select only the submitted case id and version');
    }
    const snapshot = {bundle, preview, config, interfaces: contracts.map(contract => contract.fingerprint)};
    return {snapshot, token: hash(snapshot), model, contracts, preparation};
}

export function journeyAcceptance(args) {
    const [action, file, input, output] = args;
    if (action === 'catalog' && file) return journeyCatalog(read(file));
    if (action === 'draft' && output) {
        const previous = args[4];
        save(output, draft(read(file), input, previous ? read(previous) : undefined));
        return {draft: output};
    }
    if (['check', 'submit', 'approve'].includes(action) && input) {
        const [token, reviewer] = args.slice(4);
        const current = review(file, input);
        if (action === 'check') return current.snapshot.preview;
        if (action === 'submit' && output) {
            save(output, current.snapshot);
            return {review: output, token: current.token};
        }
        if (action === 'approve' && output && token && reviewer?.trim()) {
            if (current.token !== token || hash(read(output)) !== token) throw new Error('Stale review; submit again');
            const {bundle, config} = current.snapshot;
            const item = bundle.cases[0];
            item.approval = {reviewer: reviewer.trim(), reviewedAt: new Date().toISOString(),
                fingerprint: journeyCaseFingerprint(bundle.model, item)};
            const [result] = compileJourneyCases(bundle, current.model, current.contracts, config, current.preparation);
            if (result.error) throw new Error(result.error);
            save(config.bundle, bundle);
            return {approved: config.bundle, fingerprint: item.approval.fingerprint};
        }
    }
    throw new Error('Usage: catalog MODEL | draft MODEL ID OUT [APPROVED] | check CONFIG DRAFT | submit CONFIG DRAFT REVIEW | approve CONFIG DRAFT REVIEW TOKEN REVIEWER');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        process.stdout.write(serialize(journeyAcceptance(process.argv.slice(2))));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
