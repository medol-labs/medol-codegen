const fs = require('node:fs');
const {isDeepStrictEqual} = require('node:util');
const {createTwoFilesPatch} = require('diff');
const {sha256} = require('./generation-provenance');

const choices = ['keep', 'replace', 'custom'];

// Release timestamps vary between the review and the application pass.
function candidateHash(name, file) {
    const bytes = fs.readFileSync(file);
    if (!/(^|\/)\.medol\/generation\/[^/]+\.json$/.test(name)) return sha256(bytes);
    const record = JSON.parse(bytes);
    delete record.generatedAt;
    return sha256(JSON.stringify(record));
}

function patch(name, local, generated) {
    const a = fs.existsSync(local) ? fs.readFileSync(local) : Buffer.alloc(0);
    const b = fs.existsSync(generated) ? fs.readFileSync(generated) : Buffer.alloc(0);
    if ([a,b].some(bytes => bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes))) {
        return 'Binary files differ. Review hashes and inspect a separate clean generation before replacing.\n';
    }
    return createTwoFilesPatch('local/' + name, 'generated/' + name, a.toString(), b.toString());
}

function adoption(root, action, tools, safe, prior, requested = []) {
    const upgrade = action.startsWith('upgrade-');
    const directory = upgrade ? '.medol/upgrade/' : '.medol/adoption/';
    const reviewFile = directory + 'review.json';
    const applying = action.endsWith('-apply');
    const file = safe(root, reviewFile);
    const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (applying && !previous) throw new Error(upgrade ? 'Run gen upgrade --review first' : 'Run gen adopt first');
    const saved = previous && !action.endsWith('-refresh') ? JSON.parse(previous) : null;
    const report = {version: 1, tools, targets: {}, conflicts: [], ...(upgrade && {prior})};
    const revisit = new Set(requested.length ? requested : upgrade ? saved?.revisit : []);
    if (revisit.size) {
        for (const name of revisit) safe(root, name);
        report.revisit = [...revisit].sort();
    }
    const artifacts = [];
    const approved = [];
    const checks = [];
    const stale = () => { throw new Error(upgrade ? 'Stale upgrade review. Run gen upgrade --refresh.' : 'Stale adoption review. Run gen adopt --refresh and review again.'); };

    function inspect(target, stage, hashes, manifest, changes, existing, active) {
        const candidates = Object.create(null);
        const conflicts = changes.filter(change => change.action === 'conflict');
        for (const name of new Set([...Object.keys(manifest), ...changes.map(c => c.name)])) {
            const entry = manifest[name] ?? existing?.record.files[name];
            const source = safe(stage, name);
            const dest = safe(root, name);
            const local = fs.existsSync(dest) ? sha256(fs.readFileSync(dest)) : null;
            candidates[name] = [entry.kind, local, fs.existsSync(source) ? candidateHash(name, source) : null];
            checks.push(() => {
                if ((fs.existsSync(dest) ? sha256(fs.readFileSync(dest)) : null) !== local) stale();
            });
        }
        report.targets[target] = {
            inputs: hashes, snapshot: sha256(JSON.stringify(candidates)),
            identical: Object.keys(candidates).length - changes.length,
            ...(upgrade && {
                baseline: existing?.hash ?? null, active,
                changedInputs: [...new Set([...Object.keys(existing?.record.inputs ?? {}), ...Object.keys(hashes)])]
                    .filter(name => existing?.record.inputs[name] !== hashes[name]),
                update: changes.filter(c => c.action === 'update').map(c => c.name),
                delete: changes.filter(c => c.action === 'delete').map(c => c.name)
            }),
            create: changes.filter(c => c.action === 'create').map(c => c.name),
            conflicts: conflicts.length
        };
        console.log(target, 'identical:', report.targets[target].identical, 'create:', report.targets[target].create.length, 'review:', conflicts.length);
        for (const change of conflicts) {
            const {name, kind, current} = change;
            const generated = candidates[name][2];
            const diff = 'diff/' + sha256(name + current + generated) + '.patch';
            const index = report.conflicts.length;
            const decision = saved?.conflicts?.[index]?.decision ?? null;
            const item = {target, name, kind, local: current, generated, diff, decision};
            report.conflicts.push(item);
            if (!applying) {
                if (!saved) artifacts.push({name: directory + diff, content: patch(name, safe(root, name), safe(stage, name))});
                continue;
            }
            if (!choices.includes(decision)) continue;
            if (kind === 'launcher' && decision !== 'replace') throw Error('Launcher requires replace or cancel the upgrade');
            approved.push(item);
            if (decision === 'replace') {
                change.action = !generated ? 'delete' : current ? 'update' : 'create';
                if (!generated) delete manifest[name];
                else if (kind === 'keep') manifest[name] = {kind: change.owner, sha256: sha256(fs.readFileSync(safe(stage, name)))};
            }
            else {
                change.action = 'preserve';
                manifest[name] = {kind: decision, sha256: current, generated};
            }
        }
    }

    function finish(dry, apply) {
        if (saved && !isDeepStrictEqual(saved, report)) stale();
        for (const name of revisit) {
            if (!report.conflicts.some(item => item.name === name && item.kind === 'keep')) {
                throw new Error('Not a divergent keep file: ' + name);
            }
        }
        const pending = report.conflicts.length - report.conflicts.filter(c => choices.includes(c.decision)).length;
        console.log(upgrade ? 'Upgrade:' : 'Adoption:', report.conflicts.length, 'differences,', pending, 'pending.', reviewFile);
        if (applying && pending) throw new Error('Unresolved decisions: choose keep, replace or custom for each difference');
        if (dry || (!applying && saved)) return;
        if (previous ? sha256(fs.readFileSync(file)) !== sha256(previous) : fs.existsSync(file)) stale();
        for (const check of checks) check();
        if (!applying) {
            artifacts.push({name: directory + '.gitignore', content: '*\n'});
            artifacts.push({name: reviewFile, content: JSON.stringify(report, null, 2) + '\n'});
            apply(root, artifacts.map(entry => {
                const dest = safe(root, entry.name);
                return {...entry, current: fs.existsSync(dest) ? sha256(fs.readFileSync(dest)) : null};
            }));
        }
    }
    return {inspect, finish, applying, approved, report, revisit, reviewFile, reviewHash: previous && sha256(previous)};
}

module.exports = {adoption, candidateHash};
