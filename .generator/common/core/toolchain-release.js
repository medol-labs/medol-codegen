// Shared by the dependency-free host release CLI and the project generator.
const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {sha256} = require('./generation-provenance');

const builds = {
    exporterImage: ['medol-export', 'exporter'],
    editorImage: ['medol-project', 'editor'],
    generatorImage: ['medol-codegen'],
};
const contracts = {codegenModelSchema: 1, projectLockVersion: 2, baselineVersion: 1};
const legacy = '3cf5164166f20d1ca51800e7310752e82da87efab23ea2d83257e928341de4b0';
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const registryPattern = /^[a-z0-9][a-z0-9.-]*(:[0-9]+)?(\/[a-z0-9][a-z0-9._-]*)*$/;

function launcherInfo(bytes) {
    const digest = sha256(bytes);
    if (digest === legacy) return {version: 1, minimumCompatibleVersion: 1, sha256: digest};
    const marker = /^# MEDOL launcher v([1-9]\d*) minimum v([1-9]\d*)$/m.exec(bytes.toString());
    if (!marker) throw Error('Missing MEDOL launcher version');
    return {version: Number(marker[1]), minimumCompatibleVersion: Number(marker[2]), sha256: digest};
}

function validateVersion(version) {
    if (typeof version !== 'string' || !/^[a-zA-Z0-9_][\w.-]{0,127}$/.test(version) || version.toLowerCase() === 'latest') {
        throw Error('Expected explicit version');
    }
}

function validatePlatforms(platforms, published) {
    if (!Array.isArray(platforms) || !platforms.length || (!published && platforms.length !== 1) ||
        new Set(platforms).size !== platforms.length || platforms.some(p => !['linux/amd64', 'linux/arm64'].includes(p))) {
        throw Error('Expected linux/amd64 or linux/arm64, multiple platforms require --push');
    }
}

function imageHash(images) {
    return sha256(JSON.stringify(Object.keys(builds).map(key => images[key])));
}

function exactFields(value, names) {
    if (!value || !isDeepStrictEqual(Object.keys(value).sort(), names.split(' ').sort())) {
        throw Error('Invalid toolchain fields, expected ' + names);
    }
}

function validateRelease(release) {
    exactFields(release, 'schemaVersion version channel distribution registry platforms sources contracts launcher images imagesSha256');
    exactFields(release.sources, 'medol generator');
    exactFields(release.launcher, 'version minimumCompatibleVersion sha256');
    const {schemaVersion, version, registry, images, sources, launcher, platforms, distribution} = release;
    validateVersion(version);
    if (schemaVersion !== 2 || !['registry', 'local'].includes(distribution) ||
        !isDeepStrictEqual(release.contracts, contracts)) throw Error('Unsupported toolchain release contract');
    const published = distribution === 'registry';
    if (release.channel !== (published ? 'candidate' : 'development')) throw Error('Invalid release channel');
    validatePlatforms(platforms, published);
    if (typeof registry !== 'string' || (published && !registry) || (registry && !registryPattern.test(registry))) {
        throw Error('Invalid registry prefix');
    }
    if (!Number.isSafeInteger(launcher?.version) || !Number.isSafeInteger(launcher.minimumCompatibleVersion) ||
        launcher.minimumCompatibleVersion < 1 || launcher.minimumCompatibleVersion > launcher.version ||
        !isHash(launcher.sha256)) throw Error('Invalid launcher contract');
    for (const name of ['medol', 'generator']) {
        exactFields(sources[name], 'commit sha256');
        const source = sources[name];
        if (typeof source.commit !== 'string' || !/^[a-f0-9]{40}$/.test(source.commit) || !isHash(source.sha256)) {
            throw Error('Invalid source provenance: ' + name);
        }
    }
    if (Object.keys(images ?? {}).length !== 3) throw Error('Expected exactly three images');
    for (const [key, [name]] of Object.entries(builds)) {
        const repo = registry ? registry + '/' + name : name;
        const ref = images[key];
        const prefix = repo + '@sha256:';
        if (typeof ref !== 'string' || (published
            ? !ref.startsWith(prefix) || !isHash(ref.slice(prefix.length))
            : ref !== repo + ':' + version)) throw Error('Invalid release image: ' + key);
    }
    if (imageHash(images) !== release.imagesSha256) throw Error('Release image set changed');
}

// An unlocked legacy project may enter review only with an unmodified known launcher.
function checkLauncher(bytes, previous, candidate) {
    const current = sha256(bytes);
    if (!previous && current === candidate.sha256) return;
    const prior = previous ?? {version: 1, sha256: legacy};
    if (current !== prior.sha256) throw Error('Local launcher changes: review medol before upgrading');
    if (prior.version < candidate.minimumCompatibleVersion || prior.version > candidate.version) {
        throw Error('Incompatible launcher version: ' + prior.version);
    }
}

function protectDigests(locked, images) {
    for (const key of Object.keys(builds)) {
        if ((locked?.release?.distribution === 'registry' || locked?.images?.[key]?.includes('@sha256:')) &&
            !images?.[key]?.includes('@sha256:')) throw Error('Cannot downgrade digest lock: ' + key);
    }
}

function bindRelease(root, config, old, tools, safe) {
    protectDigests(old?.tools, tools.images);
    const release = config.toolchainRelease;
    const previous = old?.tools?.release;
    if (!release) {
        if (previous) throw Error('Missing locked toolchain release');
        return;
    }
    const manifest = {...release, images: tools.images};
    validateRelease(manifest);
    if (release.sources.medol.sha256 !== tools.exporter || release.sources.generator.sha256 !== tools.sha256 ||
        tools.schema !== release.contracts.codegenModelSchema) throw Error('Toolchain source mismatch: re-export with the candidate release');
    const candidate = fs.readFileSync(path.resolve(__dirname, '../templates/workspace/medol.tpl'));
    if (!isDeepStrictEqual(launcherInfo(candidate), release.launcher)) throw Error('Launcher does not match release');
    const file = safe(root, 'medol');
    const bytes = fs.readFileSync(file);
    if (!(fs.statSync(file).mode & 0o111)) throw Error('Project launcher must be executable');
    checkLauncher(bytes, previous?.launcher, release.launcher);
    tools.release = release;
    if (sha256(bytes) !== release.launcher.sha256) return {candidate, current: sha256(bytes)};
}

module.exports = {builds, imageHash, contracts, registryPattern, launcherInfo, validateVersion, validatePlatforms, validateRelease, checkLauncher, protectDigests, bindRelease};
