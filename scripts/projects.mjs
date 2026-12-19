import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {spawnSync} from 'node:child_process';
import {applyUpgrade, verifyUpgrade} from './upgrade-policy.mjs';
import {stage} from './toolchain.mjs';

const actions = {
    doctor: ['doctor'], verify: ['verify'], preview: ['upgrade', '--dry-run'],
    export: ['export', '--upgrade'], review: ['upgrade', '--review'],
    refresh: ['upgrade', '--refresh'], apply: ['upgrade', '--apply'], stage: null, 'apply-upgrade': null, 'verify-upgrade': null,
};
const {values, positionals} = parseArgs({allowPositionals: true, options: {
    project: {type: 'string', multiple: true}, report: {type: 'string'},
    gate: {type: 'string'}, release: {type: 'string'}, 'dry-run': {type: 'boolean'},
}});
const [inventory, action] = positionals;
if (positionals.length !== 2 || !Object.hasOwn(actions, action)
    || (actions[action] === null ? !values.release : values.release !== undefined || values.gate !== undefined)
    || (action !== 'stage' && values['dry-run'])) {
    throw Error('Expected INVENTORY ' + Object.keys(actions).join('|') + ' (stage requires --release FILE [--dry-run])');
}
const {schemaVersion, projects} = JSON.parse(fs.readFileSync(inventory));
if (schemaVersion !== 1 || !Array.isArray(projects) || !projects.length) throw Error('Invalid inventory');
const roots = new Map();
const paths = new Set();
for (const {id, directory} of projects) {
    if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || roots.has(id) || !directory) throw Error('Invalid or duplicate project');
    const cwd = path.resolve(path.dirname(inventory), directory);
    const key = fs.existsSync(cwd) ? fs.realpathSync(cwd) : cwd;
    if (paths.has(key)) throw Error('Duplicate project directory: ' + id);
    roots.set(id, cwd);
    paths.add(key);
}
const selected = new Set(values.project ?? roots.keys());
for (const id of selected) if (!roots.has(id)) throw Error('Unknown project: ' + id);
const report = values.report ? fs.openSync(values.report, 'wx') : null;
const results = [];
for (const id of selected) {
    const cwd = roots.get(id);
    console.log('[' + id + ']', action);
    let status = 1;
    try {
        if (action === 'stage') {
            stage(cwd, values.release, values['dry-run'], {gate: values.gate, project: id});
            status = 0;
        } else if (action === 'verify-upgrade' || action === 'apply-upgrade') {
            const operation = action === 'apply-upgrade' ? applyUpgrade : verifyUpgrade;
            operation(cwd, values.release, {gate: values.gate, project: id});
            status = 0;
        } else {
            if (action === 'apply' && /^toolchainRelease: .*"distribution"\s*:\s*"registry"/m.test(
                fs.readFileSync(path.join(cwd, '.medol/medol.yml'), 'utf8'))) throw Error('Use apply-upgrade with the candidate and gate');
            const child = spawnSync('./medol', actions[action], {cwd, stdio: 'inherit'});
            if (child.error) throw child.error;
            status = child.status ?? 1;
        }
    } catch (error) {
        console.error(id, error.message);
    }
    results.push({id, status});
    if (status) process.exitCode = 1;
}
const summary = JSON.stringify({schemaVersion: 1, action, dryRun: Boolean(values['dry-run']), results}, null, 2);
console.log(summary);
if (report !== null) {
    fs.writeFileSync(report, summary + '\n');
    fs.closeSync(report);
}
