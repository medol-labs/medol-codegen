import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const builds = {
    exporterImage: ['medol-export', 'exporter'],
    editorImage: ['medol-project', 'editor'],
    generatorImage: ['medol-codegen'],
};

function validate(version, prefix) {
    if (!/^[a-zA-Z0-9_][\w.-]{0,127}$/.test(version) || version === 'latest') throw Error('Expected explicit version');
    if (prefix && !/^[a-z0-9][a-z0-9.-]*(:[0-9]+)?(\/[a-z0-9][a-z0-9._-]*)*$/.test(prefix)) throw Error('Invalid registry prefix');
}

function release(version, output, {registry = '', push, 'dry-run': dry, medol = path.resolve(root, '../medol')}) {
    validate(version, registry);
    if (push && !registry) throw Error('--push requires --registry');
    if (!dry && fs.existsSync(output)) throw Error('Release file already exists: ' + output);
    const images = {};
    const dir = dry ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'medol-build-'));
    try {
        for (const [key, [name, target]] of Object.entries(builds)) {
            const repo = registry ? registry + '/' + name : name;
            const tag = repo + ':' + version;
            const meta = path.join(dir ?? '<tmp>', key + '.json');
            const args = ['buildx', 'build', push ? '--push' : '--load', '-t', tag,
                ...(push ? ['--metadata-file', meta] : []),
                ...(target ? ['--target', target, '-f', 'Dockerfile.project'] : ['-f', 'Dockerfile.codegen']), '.'];
            const cwd = target ? path.resolve(medol) : root;
            console.log(cwd, 'docker', ...args);
            if (dry) continue;
            execFileSync('docker', args, {cwd, stdio: 'inherit'});
            if (push) {
                const digest = JSON.parse(fs.readFileSync(meta))['containerimage.digest'];
                if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('Missing registry digest: ' + tag);
                images[key] = repo + '@' + digest;
            } else images[key] = tag;
        }
        if (!dry) fs.writeFileSync(output, JSON.stringify({schemaVersion: 1, version, images}, null, 2) + '\n', {flag: 'wx'});
    } finally {
        if (dir) fs.rmSync(dir, {recursive: true, force: true});
    }
}

export function stage(project, manifest, dry) {
    const {schemaVersion, version, images} = JSON.parse(fs.readFileSync(manifest));
    if (schemaVersion !== 1 || typeof version !== 'string') throw Error('Invalid toolchain manifest');
    validate(version);
    const dir = path.join(project, '.medol');
    const file = path.join(dir, 'medol.yml');
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw Error('Expected regular project configuration');
    const original = fs.readFileSync(file, 'utf8');
    const seen = new Set();
    let inside = false;
    let blocks = 0;
    const updated = original.split('\n').map(line => {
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
        'dry-run': {type: 'boolean'}, ...(action === 'release' && {
            registry: {type: 'string'}, push: {type: 'boolean'}, medol: {type: 'string'},
        }),
    }});
    if (positionals.length !== 2 || !['stage', 'release'].includes(action)) throw Error('Expected release VERSION FILE or stage PROJECT FILE');
    if (action === 'release') release(...positionals, values);
    else stage(...positionals, values['dry-run']);
}
