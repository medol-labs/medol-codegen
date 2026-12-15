const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {reconcile, writePackage, writeBuildConfig} = require('../frontend-package');

function fixture(initial = {}) {
    const files = new Map(Object.entries(initial));
    const warnings = [];
    const generator = {
        skipLockRefresh: true, pendingLocks: new Set(),
        fs: {exists: name => files.has(name), read: name => files.get(name), write: (name, value) => files.set(name, value)},
        templatePath: name => path.resolve(__dirname, '../templates', name),
        destinationPath: name => name,
        log: message => warnings.push(message)
    };
    return {files, warnings, generator, run: (enabled, skeleton = true) =>
        writePackage(generator, {agentAssistanceEnabled: enabled}, skeleton)};
}

test('three-way merge updates owned entries, respects removals, moves, overrides and custom scripts', () => {
    const previous = {dependencies: {upgrade:'1', drop:'1', pinned:'1', moved:'1', deleted:'1', retained:'1'},
        scripts: {build:'old', dev:'dev', obsolete:'remove'}};
    const current = {dependencies: {upgrade:'1', drop:'1', pinned:'2', retained:'custom', local:'1'},
        devDependencies: {moved:'2'}, scripts: {build:'mine', dev:'dev', obsolete:'remove', lint:'eslint'},
        pnpm: {overrides: {local:'1'}}};
    const next = {dependencies: {upgrade:'2', pinned:'3', moved:'2', deleted:'2', added:'1'},
        scripts: {build:'new', dev:'vite'}};
    const warnings = [];
    const {result, owned} = reconcile(current, previous, next, m => warnings.push(m));
    assert.deepEqual(result, {...current, dependencies: {upgrade:'2', pinned:'2', retained:'custom', local:'1', added:'1'},
        scripts: {build:'mine', dev:'vite', lint:'eslint'}});
    assert.equal(warnings.length, 4);
    assert.deepEqual(reconcile(result, owned, next, () => {}).result, result);
});

test('legacy package adopts defaults without overwriting local versions or lock on repeat', () => {
    const {run, files, warnings} = fixture({'package.json': JSON.stringify({name:'local',
        dependencies: {react:'local-version'}, devDependencies: {extra:'1'}, scripts:{build:'my-build'}})});
    run(false);
    const pkg = JSON.parse(files.get('package.json'));
    assert.equal(pkg.name, 'local');
    assert.equal(pkg.dependencies.react, 'local-version');
    assert.equal(pkg.devDependencies.extra, '1');
    assert.equal(pkg.scripts.build, 'my-build');
    assert.ok(pkg.devDependencies.vite);
    assert.ok(warnings.some(message => message.includes('dependencies.react')));
    const before = new Map(files);
    run(false);
    assert.deepEqual(files, before);
});

test('Agent toggles across skeleton and incremental passes retain local pins and custom lock entries', () => {
    const {run, files} = fixture();
    run(false);
    const pkg = JSON.parse(files.get('package.json'));
    pkg.dependencies.local = 'link:extras';
    pkg.dependencies['@tanstack/ai'] = 'link:fork';
    files.set('package.json', JSON.stringify(pkg));
    const lock = files.get('pnpm-lock.yaml');
    for (const enabled of [true, false]) {
        run(enabled, !enabled);
        const deps = JSON.parse(files.get('package.json')).dependencies;
        assert.equal(deps['@tanstack/ai'], 'link:fork');
        assert.equal(deps.local, 'link:extras');
        assert.equal(deps['@tanstack/ai-client'], enabled ? '1.1.0' : undefined);
        assert.equal(files.get('pnpm-lock.yaml'), lock);
    }
});

test('config generation migrates stock files and preserves custom files and edited legacy entries', () => {
    const {generator, files, warnings} = fixture();
    writeBuildConfig(generator);
    files.set('vite.config.ts', files.get('vite.config.generated.ts'));
    files.set('tsconfig.json', files.get('tsconfig.generated.json'));
    files.set('tsconfig.node.json', '{"extends":"./legacy.json"}');
    files.set('vite.config.custom.ts', 'export default {server:{port:5222}};');
    files.set('tsconfig.custom.json', '{"compilerOptions":{"allowJs":true}}');
    files.set('tsconfig.node.custom.json', '{"compilerOptions":{"strict":false}}');
    const before = new Map(files);
    writeBuildConfig(generator);
    assert.match(files.get('vite.config.ts'), /mergeConfig\(generated, custom\)/);
    assert.deepEqual(JSON.parse(files.get('tsconfig.json')).extends, ['./tsconfig.generated.json','./tsconfig.custom.json']);
    for (const name of ['vite.config.custom.ts','tsconfig.custom.json','tsconfig.node.custom.json','tsconfig.node.json']) {
        assert.equal(files.get(name), before.get(name));
    }
    assert.match(warnings[0], /tsconfig.node.json/);
});

test('local SDK identical to a later template default survives multiple toggles', () => {
    const {files, run} = fixture();
    run(false);
    const pkg = JSON.parse(files.get('package.json'));
    pkg.dependencies['@tanstack/ai'] = '1.4.0';
    files.set('package.json', JSON.stringify(pkg));
    run(true, false);
    run(true);
    const {owned} = JSON.parse(files.get('.medol/generated-dependencies.json'));
    assert.equal(owned.dependencies['@tanstack/ai'], undefined);
    assert.equal(owned.dependencies['@tanstack/ai-client'], '1.1.0');
    run(false, false);
    const deps = JSON.parse(files.get('package.json')).dependencies;
    assert.equal(deps['@tanstack/ai'], '1.4.0');
    assert.equal(deps['@tanstack/ai-client'], undefined);
});

test('a pin stays local when the template catches up, even after removal', () => {
    const first = reconcile({dependencies:{lib:'2'}}, {dependencies:{lib:'1'}}, {dependencies:{lib:'2'}}, assert.fail);
    const next = reconcile(first.result, first.owned, {}, assert.fail);
    assert.equal(next.result.dependencies.lib, '2');
});

test('old unowned template snapshots cannot authorize deletion of a local SDK', () => {
    const {run, files} = fixture({
        'package.json': JSON.stringify({dependencies:{'@tanstack/ai':'1.4.0'}}),
        '.medol/generated-dependencies.json': JSON.stringify({dependencies:{'@tanstack/ai':'1.4.0'}}),
        'src/ai/capabilities.generated.json': '{}'
    });
    run(false);
    assert.equal(JSON.parse(files.get('package.json')).dependencies['@tanstack/ai'], '1.4.0');
});

test('incremental sync only changes feature dependencies and preserves unrelated baseline entries', () => {
    const state = {schemaVersion:2,owned:{dependencies:{react:'old'},scripts:{dev:'old'}}};
    const {files, run} = fixture({
        'package.json': JSON.stringify(state.owned),
        '.medol/generated-dependencies.json': JSON.stringify(state)
    });
    run(true, false);
    run(false, false);
    assert.deepEqual(JSON.parse(files.get('package.json')), state.owned);
    assert.equal(JSON.parse(files.get('.medol/generated-dependencies.json')).owned.dependencies.react, 'old');
    assert.equal(files.has('pnpm-lock.yaml'), false);
});

test('manual changes trigger lock checks even when manifest merge is a no-op', () => {
    const {files, generator, run, warnings} = fixture();
    run(false);
    assert.deepEqual(warnings, []);
    const pkg = JSON.parse(files.get('package.json'));
    pkg.dependencies.react = '19.1.1';
    files.set('package.json', JSON.stringify(pkg));
    const lock = files.get('pnpm-lock.yaml');
    run(false);
    assert.ok(warnings.some(message => message.includes('pnpm install --lockfile-only')));
    assert.equal(generator.pendingLocks.size, 0);
    generator.skipLockRefresh = false;
    run(false);
    assert.deepEqual([...generator.pendingLocks], ['.']);
    assert.equal(files.get('pnpm-lock.yaml'), lock);
});

test('first migration preserves legacy Vite functions and TS JSONC, then remains stable', () => {
    const vite = 'export default ({mode}) => ({base: mode});';
    const ts = '{// custom\n"compilerOptions":{"allowJs":true}}';
    const {files, generator} = fixture({'vite.config.ts':vite, 'tsconfig.json':ts});
    writeBuildConfig(generator);
    assert.equal(files.get('vite.config.legacy.ts'), vite);
    assert.match(files.get('vite.config.ts'), /vite.config.legacy/);
    assert.equal(files.get('tsconfig.legacy.json'), ts);
    assert.deepEqual(JSON.parse(files.get('tsconfig.json')).extends, ['./tsconfig.legacy.json','./tsconfig.custom.json']);
    const before = new Map(files);
    writeBuildConfig(generator);
    assert.deepEqual(files, before);
});
