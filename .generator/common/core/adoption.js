const fs = require('node:fs');
const {isDeepStrictEqual} = require('node:util');
const {createTwoFilesPatch} = require('diff');
const {sha256} = require('./generation-provenance');

const reviewFile = '.medol/adoption/review.json';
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
    const a = fs.readFileSync(local);
    const b = fs.readFileSync(generated);
    if ([a,b].some(bytes => bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes))) {
        return 'Binary files differ. Review hashes and inspect a separate clean generation before replacing.\n';
    }
    return createTwoFilesPatch('local/' + name, 'generated/' + name, a.toString(), b.toString());
}

function adoption(root, action, tools, safe) {
    const applying = action === 'adopt-apply';
    const file = safe(root, reviewFile);
    const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (applying && !previous) throw new Error('Run gen adopt first');
    const saved = previous && action !== 'adopt-refresh' ? JSON.parse(previous) : null;
    const report = {version: 1, tools, targets: {}, conflicts: []};
    const artifacts = [];
    const approved = [];
    const checks = [];
    const stale = () => { throw new Error('Stale adoption review. Run gen adopt --refresh and review again.'); };

    function inspect(target, stage, hashes, manifest, changes) {
        const candidates = Object.create(null);
        const conflicts = changes.filter(change => change.action === 'conflict');
        for (const [name, entry] of Object.entries(manifest)) {
            const source = safe(stage, name);
            const dest = safe(root, name);
            const local = fs.existsSync(dest) ? sha256(fs.readFileSync(dest)) : null;
            candidates[name] = [entry.kind, local, candidateHash(name, source)];
            checks.push(() => {
                if ((fs.existsSync(dest) ? sha256(fs.readFileSync(dest)) : null) !== local) stale();
            });
        }
        report.targets[target] = {
            inputs: hashes, snapshot: sha256(JSON.stringify(candidates)),
            identical: Object.keys(manifest).length - changes.length,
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
                if (!saved) artifacts.push({name: '.medol/adoption/' + diff, content: patch(name, safe(root, name), safe(stage, name))});
                continue;
            }
            if (!choices.includes(decision)) continue;
            approved.push(item);
            if (decision === 'replace') change.action = 'update';
            else {
                change.action = 'preserve';
                manifest[name] = {kind: decision, sha256: current, generated};
            }
        }
    }

    function finish(dry, apply) {
        if (saved && !isDeepStrictEqual(saved, report)) stale();
        const pending = report.conflicts.length - report.conflicts.filter(c => choices.includes(c.decision)).length;
        console.log('Adoption:', report.conflicts.length, 'differences,', pending, 'pending.', reviewFile);
        if (applying && pending) throw new Error('Unresolved decisions: choose keep, replace or custom for each difference');
        if (dry || (!applying && saved)) return;
        if (previous ? sha256(fs.readFileSync(file)) !== sha256(previous) : fs.existsSync(file)) stale();
        for (const check of checks) check();
        if (!applying) {
            artifacts.push({name: '.medol/adoption/.gitignore', content: '*\n'});
            artifacts.push({name: reviewFile, content: JSON.stringify(report, null, 2) + '\n'});
            apply(root, artifacts.map(entry => {
                const dest = safe(root, entry.name);
                return {...entry, current: fs.existsSync(dest) ? sha256(fs.readFileSync(dest)) : null};
            }));
        }
    }
    return {inspect, finish, applying, approved};
}

module.exports = {adoption, candidateHash};
