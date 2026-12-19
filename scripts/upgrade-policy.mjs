import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matrix from './compatibility.json' with {type: 'json'};
import contract from '../.generator/common/core/toolchain-release.js';

const sha = data => createHash('sha256').update(data).digest('hex');
const digest = value => sha(JSON.stringify(value));
export const policy = {version: matrix.version, sha256: digest(matrix)};
const git = (cwd, args, input) => execFileSync('git', args, {cwd, input, maxBuffer: 128 * 1024 * 1024});
const head = dir => git(dir, ['rev-parse', 'HEAD']).toString().trim();
const read = file => JSON.parse(fs.readFileSync(file));
const files = ['medol', '.medol/medol.yml', '.medol/medol.lock', '.medol/codegen-model.json',
    '.medol/upgrade.json', '.medol/model-translations.json', '.medol/translations.json'];
const generation = /^(?:[\w.-]+\/)*\.medol\/generation\/[\w-]+\.json$/;

function bytes(dir, name) {
    let file = dir;
    for (const part of name.split('/')) {
        assert.ok(part && part !== '.' && part !== '..', 'Invalid project path');
        file = path.join(file, part);
        const stat = fs.lstatSync(file, {throwIfNoEntry: false});
        if (!stat) return null;
        assert.ok(!stat.isSymbolicLink(), 'Unexpected symbolic link: ' + name);
    }
    assert.ok(fs.statSync(file).isFile(), 'Expected regular file: ' + name);
    return fs.readFileSync(file);
}

export function compatible(manifest) {
    contract.validateRelease(manifest);
    assert.equal(manifest.schemaVersion, matrix.manifest);
    assert.deepEqual(manifest.contracts, matrix.contracts);
    assert.equal(manifest.launcher.version, matrix.launcher.current, 'Unsupported candidate launcher');
    if (manifest.distribution === 'registry') {
        assert.deepEqual([...manifest.platforms].sort(), matrix.registryPlatforms, 'Incomplete platform matrix');
    }
}

// Normalize only generatedAt, after verifying the original bytes against their baseline.
export function projectState(dir, id, candidate) {
    assert.ok(Object.hasOwn(matrix.projects, id), 'Unknown downstream project');
    const lock = JSON.parse(bytes(dir, '.medol/medol.lock'));
    assert.equal(lock.version, matrix.contracts.projectLockVersion, 'Unsupported project lock');
    assert.equal(lock.tools.schema, matrix.contracts.codegenModelSchema, 'Incompatible CodegenModel');
    assert.deepEqual(lock.targets, matrix.projects[id], 'Unexpected downstream targets');
    assert.ok(matrix.toolPairs.some(pair => pair.medol === lock.tools.medol && pair.generator === lock.tools.generator),
        'Unsupported MEDOL and generator versions');
    const launcher = bytes(dir, 'medol');
    assert.ok(fs.statSync(path.join(dir, 'medol')).mode & 0o111, 'Launcher is not executable');
    const previous = lock.tools.release;
    if (previous) {
        contract.validateRelease({...previous, images: lock.tools.images});
        assert.equal(previous.sources.medol.sha256, lock.tools.exporter);
        assert.equal(previous.sources.generator.sha256, lock.tools.sha256);
        assert.deepEqual(previous.launcher, contract.launcherInfo(launcher));
        if (previous.version === candidate.version) {
            assert.deepEqual({...previous, images: lock.tools.images}, candidate, 'Release version reused');
        }
    }
    const current = contract.launcherInfo(launcher);
    assert.ok(matrix.launcher.upgradeFrom.includes(current.version), 'Unsupported installed launcher');
    contract.checkLauncher(launcher, previous?.launcher, candidate.launcher);
    contract.protectDigests(lock.tools, candidate.images);
    const hashes = {};
    for (const name of [...files, '.medol/source.medol']) {
        const data = bytes(dir, name);
        if (data) hashes[name] = sha(data);
    }
    for (const target of lock.targets) {
        const name = '.medol/baselines/' + target + '.json';
        const baseline = JSON.parse(bytes(dir, name));
        assert.equal(baseline.version, matrix.contracts.baselineVersion, 'Unsupported generation baseline');
        assert.equal(baseline.target, target);
        for (const [file, entry] of Object.entries(baseline.files)) {
            if (!generation.test(file)) continue;
            const data = bytes(dir, file);
            assert.equal(sha(data), entry.sha256, 'Generation record drift: ' + file);
            const record = JSON.parse(data);
            delete record.generatedAt;
            hashes[file] = entry.sha256 = digest(record);
        }
        hashes[name] = digest(baseline);
    }
    return {fingerprint: digest(hashes), lock, paths: Object.keys(hashes)};
}

function clean(dir) {
    assert.equal(git(dir, ['rev-parse', '--show-prefix']).toString().trim(), '', 'Expected project Git root');
    assert.ok(!git(dir, ['status', '--porcelain', '--untracked-files=normal']).length, 'Dirty project checkout');
    for (const item of ['.medol/generating', '.medol/upgrade/review.json']) {
        assert.ok(!fs.existsSync(path.join(dir, item)), 'Pending project change');
    }
}

function evidence(manifest, raw, gateFile, revision, project) {
    compatible(manifest);
    assert.ok(gateFile, 'Governed upgrade requires --gate FILE');
    const gate = read(gateFile);
    assert.equal(gate.schemaVersion, matrix.gate, 'Unsupported gate report');
    assert.equal(gate.mode, manifest.distribution, 'Wrong gate mode');
    assert.equal(gate.status, 'passed');
    assert.deepEqual(gate.policy, policy, 'Compatibility matrix changed');
    assert.equal(gate.manifestSha256, sha(raw), 'Candidate differs from gate manifest');
    assert.deepEqual(gate.platforms, manifest.platforms);
    assert.deepEqual(gate.revisions, {medol: manifest.sources.medol.commit, generator: manifest.sources.generator.commit});
    assert.deepEqual(Object.keys(gate.projects).sort(), Object.keys(matrix.projects).sort(), 'Missing downstream results');
    for (const [id, targets] of Object.entries(matrix.projects)) {
        const entry = gate.projects[id];
        assert.equal(entry.status, 'passed', id + ' did not pass');
        assert.deepEqual(entry.targets, targets);
        assert.match(entry.commit, /^[a-f0-9]{40}$/);
        for (const value of [entry.before, entry.prepared, entry.after]) assert.match(value, /^[a-f0-9]{64}$/);
    }
    const matches = Object.keys(gate.projects).filter(id => gate.projects[id].commit === revision);
    assert.equal(matches.length, 1, 'Project revision was not uniquely tested');
    const id = matches[0];
    if (project !== undefined) assert.equal(project, id, 'Wrong downstream identity');
    return {id, ...gate.projects[id]};
}

export function admit(dir, raw, options) {
    const manifest = JSON.parse(raw);
    const entry = evidence(manifest, raw, options.gate, head(dir), options.project);
    clean(dir);
    const state = projectState(dir, entry.id, manifest);
    assert.equal(state.fingerprint, entry.before, 'Project differs from tested baseline');
    console.log('Admitted', entry.id, entry.commit, manifest.version, 'matrix', matrix.version);
}

function applied(dir, manifest, entry) {
    const state = projectState(dir, entry.id, manifest);
    assert.deepEqual({...state.lock.tools.release, images: state.lock.tools.images}, manifest);
    assert.equal(state.fingerprint, entry.after, 'Installed state differs from gate');
    const receipt = read(path.join(dir, '.medol/upgrade.json'));
    assert.deepEqual(receipt.tools, state.lock.tools, 'Upgrade receipt differs from lock');
    return state;
}

function allowed(names, state) {
    for (const name of names) {
        assert.ok(state.paths.includes(name) && name !== '.medol/source.medol', 'Unrelated project change: ' + name);
    }
}
const paths = buffer => buffer.toString().split('\0').filter(Boolean);

export function preparedState(dir, id, manifest) {
    const {fingerprint} = projectState(dir, id, manifest);
    const review = JSON.parse(bytes(dir, '.medol/upgrade/review.json'));
    assert.deepEqual({...review.tools.release, images: review.tools.images}, manifest);
    return digest({fingerprint, review});
}

function onlyChanges(dir, state) {
    allowed(paths(git(dir, ['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD'])), state);
    allowed(paths(git(dir, ['diff', '--no-renames', '--name-only', '-z', 'HEAD'])), state);
    allowed(paths(git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])), state);
}

export function applyUpgrade(dir, file, options) {
    const raw = fs.readFileSync(file);
    const manifest = JSON.parse(raw);
    const entry = evidence(manifest, raw, options.gate, head(dir), options.project);
    onlyChanges(dir, {paths: ['.medol/medol.yml', '.medol/codegen-model.json',
        '.medol/model-translations.json', '.medol/translations.json']});
    assert.equal(preparedState(dir, entry.id, manifest), entry.prepared, 'Review differs from the tested upgrade');
    execFileSync('./medol', ['upgrade', '--apply'], {cwd: dir, stdio: 'inherit'});
    verifyUpgrade(dir, file, options);
}

export function verifyUpgrade(dir, file, options) {
    const raw = fs.readFileSync(file);
    const manifest = JSON.parse(raw);
    const entry = evidence(manifest, raw, options.gate, head(dir), options.project);
    const state = applied(dir, manifest, entry);
    onlyChanges(dir, state);
    execFileSync('./medol', ['check'], {cwd: dir, stdio: 'inherit'});
    console.log('Verified upgrade', entry.id, manifest.version);
}

export function rollback(dir, file, options) {
    clean(dir);
    const raw = fs.readFileSync(file);
    const manifest = JSON.parse(raw);
    const upgrade = options.commit;
    assert.match(upgrade, /^[a-f0-9]{40}$/, 'Specify the full upgrade commit');
    const current = head(dir);
    const parents = git(dir, ['show', '-s', '--format=%P', upgrade]).toString().trim().split(' ');
    assert.equal(parents.length, 1, 'Expected a single-parent upgrade');
    const [base] = parents;
    git(dir, ['merge-base', '--is-ancestor', upgrade, current]);
    const entry = evidence(manifest, raw, options.gate, base, options.project);
    const state = applied(dir, manifest, entry);
    const changed = paths(git(dir, ['diff', '--no-renames', '--name-only', '-z', base, upgrade]));
    assert.ok(changed.includes('.medol/medol.lock'), 'Not a toolchain upgrade');
    allowed(changed, state);
    assert.ok(!git(dir, ['diff', '--name-only', upgrade, current, '--', ...changed]).length, 'Upgrade files changed since commit');
    const patch = git(dir, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', upgrade, base]);
    git(dir, ['apply', '--index', '--check'], patch);
    const plan = digest({current, upgrade, base, gate: sha(fs.readFileSync(options.gate)), patch: sha(patch)});
    if (options.apply !== undefined) assert.equal(options.apply, plan, 'Stale rollback approval');
    let restore;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'medol-rollback-'));
    try {
        const archive = path.join(temp, 'project.tar');
        git(dir, ['archive', '--output', archive, current]);
        execFileSync('tar', ['-xf', archive], {cwd: temp});
        fs.unlinkSync(archive);
        git(temp, ['apply', '--whitespace=nowarn'], patch);
        const prior = projectState(temp, entry.id, manifest);
        assert.equal(prior.fingerprint, entry.before, 'Previous baseline mismatch');
        assert.deepEqual(prior.lock.tools, read(path.join(dir, '.medol/upgrade.json')).previous);
        restore = {version: prior.lock.tools.release?.version ?? null, images: prior.lock.tools.images};
        execFileSync('./medol', ['check'], {cwd: temp, stdio: 'inherit'});
    } finally {
        fs.rmSync(temp, {recursive: true, force: true});
    }
    if (options.apply) {
        clean(dir);
        assert.equal(head(dir), current, 'Project revision changed');
        git(dir, ['apply', '--index', '--whitespace=nowarn'], patch);
    }
    console.log(JSON.stringify({action: options.apply ? 'rollback-staged' : 'rollback-preview', project: entry.id,
        current, upgrade, base, version: manifest.version, restore, changed, plan}));
}
