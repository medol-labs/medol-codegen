import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';

import {admit, applyUpgrade, compatible, rollback, verifyUpgrade} from './upgrade-policy.mjs';
import {release} from './release-build.mjs';
import contract from '../.generator/common/core/toolchain-release.js';

const {builds, validateVersion, checkLauncher} = contract;

export function stage(project, manifest, dry, options = {}) {
    configure(project, fs.readFileSync(manifest), dry, options ?? {});
}

// The CI runner calls this only on its own disposable Git archives before a gate exists.
export function rehearse(project, manifest) {
    if (fs.existsSync(path.join(project, '.git'))) throw Error('Expected disposable archive');
    configure(project, fs.readFileSync(manifest), false, null);
}

function configure(project, raw, dry, options) {
    const {images, ...release} = JSON.parse(raw);
    const {schemaVersion, version} = release;
    if (schemaVersion === 1) validateVersion(version);
    else compatible({...release, images});
    const dir = path.join(project, '.medol');
    const file = path.join(dir, 'medol.yml');
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw Error('Expected regular project configuration');
    const original = fs.readFileSync(file, 'utf8');
    for (const name of ['generating', 'upgrade/review.json']) {
        if (fs.existsSync(path.join(dir, name))) throw Error('Project change in progress: ' + name);
    }
    const lock = path.join(dir, 'medol.lock');
    if (!fs.existsSync(lock) && fs.existsSync(path.join(dir, 'adoption/review.json'))) throw Error('Adoption in progress');
    if (fs.existsSync(lock) && !fs.lstatSync(lock).isFile()) throw Error('Invalid lock path');
    const locked = fs.existsSync(lock) ? JSON.parse(fs.readFileSync(lock)).tools : undefined;
    const prior = locked?.release;
    contract.protectDigests(locked, images);
    if ((prior || /^toolchainRelease:/m.test(original)) && schemaVersion === 1) throw Error('Cannot stage legacy manifest over v2');
    if (schemaVersion === 2) {
        const launcher = path.join(project, 'medol');
        if (!fs.lstatSync(launcher).isFile()) throw Error('Expected regular launcher');
        checkLauncher(fs.readFileSync(launcher), prior?.launcher, release.launcher);
    }
    if (Object.keys(images ?? {}).length !== 3) throw Error('Expected three images');
    const seen = new Set();
    let inside = false;
    let blocks = 0;
    let releases = 0;
    const metadata = 'toolchainRelease: ' + JSON.stringify(release);
    let updated = original.split('\n').map(line => {
        if (/^toolchainRelease\s*:/.test(line)) {
            if (++releases > 1 || !/^toolchainRelease: \{.*\}\r?$/.test(line)) throw Error('Expected one inline toolchainRelease mapping');
            inside = false;
            return metadata + (line.endsWith('\r') ? '\r' : '');
        }
        if (/^\S/.test(line) && !line.startsWith('#')) {
            inside = /^toolchain:\s*(?:#.*)?$/.test(line);
            if (!inside && /^toolchain\s*:/.test(line)) throw Error('Expected canonical toolchain block');
            if (inside) blocks++;
            return line;
        }
        if (!inside || /^\s*(?:#.*)?$/.test(line)) return line;
        const match = /^(  ([\w]+): +)([\w./:@-]+)([ \t]*(?:#.*)?\r?)$/.exec(line);
        if (!match || !Object.hasOwn(builds, match[2])) throw Error('Unsupported toolchain entry');
        const [, start, key, old, end] = match;
        const ref = images?.[key];
        if (seen.has(key) || typeof ref !== 'string' || !/^[a-z0-9][\w./:-]*(@sha256:[a-f0-9]{64}|:[\w.-]+)$/.test(ref)
            || !(ref.includes('@') || ref.endsWith(':' + version))) throw Error('Invalid or duplicate ' + key);
        seen.add(key);
        console.log(key, old, '->', ref);
        return start + ref + end;
    }).join('\n');
    if (blocks !== 1 || seen.size !== Object.keys(builds).length) throw Error('Expected one canonical toolchain block');
    if (schemaVersion === 2 && !releases) {
        const newline = original.includes('\r\n') ? '\r\n' : '\n';
        updated += (updated.endsWith('\n') ? '' : newline) + metadata + newline;
    }
    if (schemaVersion === 2) {
        console.log('Release', version, release.channel, 'launcher v' + release.launcher.version);
        if (options !== null && (release.distribution === 'registry' || options.gate)) admit(project, raw, options);
    } else if (options?.gate || Object.values(images).some(ref => ref.includes('@'))) {
        throw Error('Published upgrades require a v2 release and gate');
    }
    if (dry || original === updated) return;
    const tmp = file + '.' + randomUUID();
    try {
        fs.writeFileSync(tmp, updated, {flag: 'wx', mode: fs.statSync(file).mode});
        if (fs.readFileSync(file, 'utf8') !== original) throw Error('Configuration changed while staging');
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, {force: true});
    }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const action = process.argv[2];
    const {values, positionals} = parseArgs({args: process.argv.slice(3), allowPositionals: true, options: {
        ...(['stage', 'release'].includes(action) && {'dry-run': {type: 'boolean'}}),
        ...(action !== 'release' && {gate: {type: 'string'}, project: {type: 'string'}}),
        ...(action === 'rollback' && {commit: {type: 'string'}, apply: {type: 'string'}}),
        ...(action === 'release' && {
            generator: {type: 'string'}, 'medol-ref': {type: 'string'}, 'generator-ref': {type: 'string'}, platform: {type: 'string'},
            registry: {type: 'string'}, push: {type: 'boolean'}, medol: {type: 'string'},
        }),
    }});
    if (positionals.length !== 2 || !['stage', 'release', 'apply-upgrade', 'verify-upgrade', 'rollback'].includes(action)) throw Error('Expected release VERSION FILE or stage|apply-upgrade|verify-upgrade|rollback PROJECT FILE');
    if (action === 'release') release(...positionals, values);
    else if (action === 'rollback') rollback(...positionals, values);
    else if (action === 'apply-upgrade') applyUpgrade(...positionals, values);
    else if (action === 'verify-upgrade') verifyUpgrade(...positionals, values);
    else stage(...positionals, values['dry-run'], values);
}
