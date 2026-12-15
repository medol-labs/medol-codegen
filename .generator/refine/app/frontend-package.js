const fs = require('node:fs');
const {isDeepStrictEqual} = require('node:util');
const ejs = require('ejs');
const YAML = require('yaml');

const configs = ['vite.config.ts', 'tsconfig.json', 'tsconfig.node.json'];
const managedFiles = ['package.json', 'pnpm-lock.yaml', ...configs];
const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const snapshot = '.medol/generated-dependencies.json';
const json = value => JSON.stringify(value, null, 2) + '\n';
const keys = [...sections, 'scripts'];
const pick = (pkg, names) => Object.fromEntries(names.map(key => [key, pkg[key] ?? {}]));

// Only entries written by this generator are owned. A null records a deliberate
// local deletion so a later template change cannot silently reintroduce it.
function reconcile(current, previous, next, warn, featureNames) {
    const result = featureNames ? {...current} : {...next, ...current};
    const owned = pick(previous, keys);
    for (const key of keys) {
        const local = current[key] ?? {};
        const before = previous[key] ?? {};
        const wanted = next[key] ?? {};
        const merged = {...local};
        owned[key] = {...before};
        for (const name of new Set([...Object.keys(before), ...Object.keys(wanted)])) {
            if (featureNames && (key !== 'dependencies' || !featureNames.has(name))) continue;
            const wasOwned = Object.hasOwn(before, name);
            const present = Object.hasOwn(local, name);
            const requested = Object.hasOwn(wanted, name);
            if (present && (!wasOwned || local[name] !== before[name])) {
                delete owned[key][name];
                if (requested && local[name] !== wanted[name]) {
                    warn(`Keeping local ${key}.${name} instead of the template value.`);
                }
                continue;
            }
            if (!present && wasOwned) {
                owned[key][name] = null;
                if (requested) warn(`Keeping locally removed ${key}.${name}.`);
                continue;
            }
            if (!requested) {
                delete merged[name];
                delete owned[key][name];
            } else if (key !== 'scripts' && !present && sections.some(other =>
                other !== key && Object.hasOwn(current[other] ?? {}, name)
                && current[other][name] !== previous[other]?.[name])) {
                warn(`Keeping locally moved dependency ${name}.`);
            } else {
                merged[name] = owned[key][name] = wanted[name];
            }
        }
        if (Object.keys(merged).length || Object.hasOwn(result, key)) result[key] = merged;
    }
    return {result, owned};
}

// Inspect only. pnpm owns the peer dependency graph and all existing lockfiles.
function lockMatches(content, pkg) {
    const lock = YAML.parse(content);
    const importer = lock?.importers?.['.'];
    if (lock?.lockfileVersion !== '9.0' || !importer) return false;
    return sections.slice(0, 3).every(key => {
        const specs = Object.fromEntries(Object.entries(importer[key] ?? {}).map(([name, item]) => [name, item.specifier]));
        return isDeepStrictEqual(specs, pkg[key] ?? {});
    });
}

function refreshLock(root) {
    const {execFileSync} = require('node:child_process');
    const args = ['install', '--lockfile-only', '--ignore-scripts'];
    for (const mode of ['--no-frozen-lockfile', '--frozen-lockfile']) {
        execFileSync('pnpm', [...args, mode], {cwd: root, stdio: 'inherit'});
    }
}

function writePackage(generator, model, skeleton) {
    const store = generator.fs;
    const target = name => generator.destinationPath(name);
    const pkg = target('package.json');
    const fresh = !store.exists(pkg);
    if (!skeleton && fresh) return;
    const baseline = target(snapshot);
    const warn = message => generator.log('Warning: ' + message);
    const render = (name, enabled = model.agentAssistanceEnabled) =>
        ejs.render(fs.readFileSync(generator.templatePath('root/' + name), 'utf8'), {agentAssistanceEnabled: enabled});
    const next = JSON.parse(render('package.json'));
    const current = fresh ? {} : JSON.parse(store.read(pkg));
    const saved = !fresh && store.exists(baseline) ? JSON.parse(store.read(baseline)) : {};
    // Old snapshots listed template defaults, including developer-owned packages.
    // Without ownership evidence never claim or remove an existing local entry.
    const previous = saved.owned ?? {};
    let featureNames;
    if (!skeleton) {
        const on = JSON.parse(render('package.json', true)).dependencies;
        const off = JSON.parse(render('package.json', false)).dependencies;
        featureNames = new Set(Object.keys(on).filter(name => !Object.hasOwn(off, name)));
    }
    const {result, owned} = reconcile(current, previous, next, warn, featureNames);
    const lock = target('pnpm-lock.yaml');
    if (fresh && !store.exists(lock)) store.write(lock, render('pnpm-lock.yaml'));
    if (!isDeepStrictEqual(current, result)) store.write(pkg, json(result));
    const state = {schemaVersion: 2, owned};
    if (!isDeepStrictEqual(saved, state) && (skeleton || saved.owned || !isDeepStrictEqual(current, result))) {
        store.write(baseline, json(state));
    }
    if (!store.exists(lock) || !lockMatches(store.read(lock), result)) {
        if (generator.skipLockRefresh) {
            warn(`Missing or outdated ${lock}. Run pnpm install --lockfile-only --no-frozen-lockfile in this frontend before a frozen install.`);
        } else {
            generator.pendingLocks.add(generator.destinationPath('.'));
        }
    }
}

function writeBuildConfig(generator) {
    const store = generator.fs;
    for (const name of configs) {
        const defaults = fs.readFileSync(generator.templatePath('root/' + name), 'utf8');
        const generated = name.replace(/\.(ts|json)$/, '.generated.$1');
        const custom = name.replace(/\.(ts|json)$/, '.custom.$1');
        const entry = generator.destinationPath(name);
        const customPath = generator.destinationPath(custom);
        const vite = name === 'vite.config.ts';
        const legacy = name.replace(/\.(ts|json)$/, '.legacy.$1');
        const legacyPath = generator.destinationPath(legacy);
        const wrapper = base => vite
            ? fs.readFileSync(generator.templatePath(base === legacy
                ? 'config/vite.legacy-wrapper.ts' : 'config/vite.config.ts'), 'utf8')
            : json({extends: ['./' + base, './' + custom]});
        const original = store.exists(entry) ? store.read(entry) : undefined;
        const stock = wrapper(generated);
        const migrated = wrapper(legacy);
        const firstRun = !store.exists(generator.destinationPath(generated));
        store.write(generator.destinationPath(generated), defaults);
        if (!store.exists(customPath)) store.write(customPath, vite ? 'export default {};\n' : '{}\n');
        if (original === undefined || original.trim() === defaults.trim()) {
            store.write(entry, stock);
        } else if (original.trim() !== stock.trim() && original.trim() !== migrated.trim()) {
            // Preserve the complete previous base, including JSONC and Vite callbacks.
            // Combining two complete Vite configs could register plugins twice.
            if (firstRun && !store.exists(legacyPath) && !original.includes('.custom')
                && !original.includes('.generated') && !original.includes('"references"')) {
                store.write(legacyPath, original);
                store.write(entry, migrated);
                generator.log(`Migrated ${name} to ${legacy}. It remains the base for ${custom}.`);
            } else {
                generator.log(`Warning: Preserved modified ${name}. Check that it loads ${custom}.`);
            }
        }
    }
}

module.exports = {managedFiles, reconcile, refreshLock, writeBuildConfig, writePackage};
