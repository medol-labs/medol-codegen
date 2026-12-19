import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import contract from '../.generator/common/core/toolchain-release.js';
import provenance from '../.generator/common/core/generation-provenance.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const {builds, contracts, registryPattern, launcherInfo, validateVersion, validatePlatforms, validateRelease} = contract;
const {sha256, generatorHash} = provenance;
const inputs = {
    medol: ['Dockerfile.project', 'Dockerfile.project.dockerignore', 'package.json', 'package-lock.json',
        'src', 'scripts/project.mjs', 'tsconfig.json', 'public', 'templates', 'index.html', 'vite.config.ts'],
    generator: ['Dockerfile.codegen', '.dockerignore', '.generator', 'gen.sh', 'update-codegen-model.js',
        'init-workspace.js', 'sync-release-support.js']
};

function snapshot(dir, name, cwd, ref = 'HEAD') {
    const commit = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'],
        {cwd, encoding: 'utf8'}).trim();
    const dest = path.join(dir, name);
    fs.mkdirSync(dest);
    const archive = execFileSync('git', ['archive', '--format=tar', commit, '--', ...inputs[name]],
        {cwd, maxBuffer: 128 * 1024 * 1024});
    execFileSync('tar', ['-xf', '-', '-C', dest], {input: archive});
    for (const entry of fs.readdirSync(dest, {recursive: true, withFileTypes: true})) {
        if (entry.isSymbolicLink()) throw Error('Symlink in release inputs: ' + entry.name);
    }
    console.log(name, commit);
    return {commit, dest};
}

// Keep this contract aligned with the project exporter. A mismatch also blocks generation.
function exporterHash(dir) {
    const hash = createHash('sha256');
    const sources = fs.readdirSync(path.join(dir, 'src'), {recursive: true})
        .filter(name => /^(lib|builtin-models|features\/model-i18n)\/.*\.(ts|medol)$/.test(name) && !name.endsWith('.test.ts')).sort();
    for (const file of ['package-lock.json', 'scripts/project.mjs', ...sources.map(name => 'src/' + name)]) {
        hash.update(file).update('\0').update(fs.readFileSync(path.join(dir, file))).update('\0');
    }
    return hash.digest('hex');
}

function checkAvailable(tag) {
    try {
        execFileSync('docker', ['buildx', 'imagetools', 'inspect', tag], {stdio: 'pipe'});
    } catch (error) {
        if (/manifest unknown|manifest_unknown|: not found\s*$/im.test(String(error.stderr))) return;
        throw error;
    }
    throw Error('Registry tag already exists: ' + tag);
}

function checkIndex(ref, platforms) {
    const index = JSON.parse(execFileSync('docker', ['buildx', 'imagetools', 'inspect', '--raw', ref]));
    for (const platform of platforms) {
        if (!index.manifests?.some(m => m.platform?.os + '/' + m.platform?.architecture === platform)) {
            throw Error('Published index missing ' + platform + ': ' + ref);
        }
    }
}

export function release(version, output, options) {
    const {registry = '', push, 'dry-run': dry, medol = path.resolve(root, '../medol')} = options;
    validateVersion(version);
    if (registry && !registryPattern.test(registry)) throw Error('Invalid registry prefix');
    if (push && !registry) throw Error('--push requires --registry');
    const platforms = (options.platform ?? (process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64')).split(',');
    validatePlatforms(platforms, push);
    const pending = output + '.partial';
    if (!dry && (fs.existsSync(output) || fs.existsSync(pending) || fs.existsSync(pending + '.ready'))) throw Error('Release file or pending build already exists: ' + output);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medol-build-'));
    let reserved = false;
    try {
        const editor = snapshot(dir, 'medol', medol, options['medol-ref']);
        const generator = snapshot(dir, 'generator', options.generator ?? root, options['generator-ref']);
        const app = path.join(generator.dest, '.generator');
        if (!fs.existsSync(path.join(app, 'common/core/toolchain-release.js'))) throw Error('Generator revision lacks release v2 support');
        const sources = {
            medol: {commit: editor.commit, sha256: exporterHash(editor.dest)},
            generator: {commit: generator.commit, sha256: sha256(generatorHash(app) + sha256(fs.readFileSync(path.join(generator.dest, 'gen.sh'))))}
        };
        const launcher = launcherInfo(fs.readFileSync(path.join(app, 'common/templates/workspace/medol.tpl')));
        const images = {};
        const manifest = {schemaVersion: 2, version, channel: push ? 'candidate' : 'development', distribution: push ? 'registry' : 'local',
            registry, platforms, sources, contracts, launcher, images};
        const jobs = Object.entries(builds).map(([key, [name, target]]) => {
            const repo = registry ? registry + '/' + name : name;
            return {key, target, repo, tag: repo + ':' + version};
        });
        if (!dry) {
            fs.writeFileSync(pending, JSON.stringify({version, sources}) + '\n', {flag: 'wx'});
            reserved = true;
            if (push) for (const {tag} of jobs) checkAvailable(tag);
        }
        for (const {key, target, repo, tag} of jobs) {
            const meta = path.join(dir, key + '.json');
            const args = ['buildx', 'build', push ? '--push' : '--load', '-t', tag,
                ...(push ? ['--metadata-file', meta] : []), '--platform', platforms.join(','),
                '--label', 'org.opencontainers.image.revision=' + (target ? editor.commit : generator.commit),
                '--label', 'org.opencontainers.image.version=' + version,
                ...(target ? ['--target', target, '-f', 'Dockerfile.project'] : ['-f', 'Dockerfile.codegen']), '.'];
            console.log('docker', ...args);
            if (dry) continue;
            fs.appendFileSync(pending, JSON.stringify({key, tag, state: 'started'}) + '\n');
            execFileSync('docker', args, {cwd: target ? editor.dest : generator.dest, stdio: 'inherit'});
            if (push) {
                const digest = JSON.parse(fs.readFileSync(meta))['containerimage.digest'];
                if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('Missing registry digest: ' + tag);
                images[key] = repo + '@' + digest;
                if (platforms.length > 1) checkIndex(images[key], platforms);
            } else images[key] = tag;
            fs.appendFileSync(pending, JSON.stringify({key, tag, image: images[key]}) + '\n');
        }
        if (dry) return;
        manifest.imagesSha256 = contract.imageHash(images);
        validateRelease(manifest);
        // Publish a complete file on the output filesystem without replacing another release.
        const ready = pending + '.ready';
        fs.writeFileSync(ready, JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx'});
        try {
            fs.linkSync(ready, output);
        } finally {
            fs.unlinkSync(ready);
        }
        fs.unlinkSync(pending);
    } catch (error) {
        if (reserved) console.error('Incomplete release. Inspect build results before retrying:', pending);
        throw error;
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
}
