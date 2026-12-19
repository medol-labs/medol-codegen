const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

function project(t) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'medol cli-'));
    t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
    const file = name => path.join(cwd, name);
    const read = name => fs.readFileSync(file(name), 'utf8');
    const write = (name, value) => fs.writeFileSync(file(name), value, {mode: 0o755});
    const env = {...process.env, PATH: cwd + ':' + process.env.PATH};
    const run = (cmd, ...args) => spawnSync(cmd, args, {cwd, env, encoding: 'utf8'});
    const init = (...args) => run(process.execPath, path.resolve(__dirname, '../gen.sh'), 'init', ...args);
    const launch = (...args) => run('./medol', ...args);
    write('docker', '#!/bin/sh\necho "$@" >> calls\nif [ -f fail ]; then exit 13; fi\n');
    return {file, read, write, init, launch, run};
}

test('local init is independent of the remote service and does not overwrite files', t => {
    const {file, write, read, init, launch, run} = project(t);
    write('README.md', 'hand written');
    assert.notEqual(init('../bad').status, 0);
    assert.equal(fs.existsSync(file('.medol')), false);
    const result = init('Orders');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('.medol/source.medol'), 'domain Orders {\n  context OrdersContext {\n  }\n}\n');
    assert.equal(read('README.md'), 'hand written');
    assert.notEqual(init('Another').status, 0);
    assert.equal(init().status, 0);
    assert.match(launch('status').stdout, /missing .medol\/medol.lock/);
    assert.equal(fs.existsSync(file('calls')), false);
    assert.equal(run('sh', path.resolve(__dirname, '../.generator/common/templates/workspace/medol.tpl'), 'init', 'Orders').status, 0);
    assert.ok(read('calls').includes(file('') + ':/workspace:rw medol-codegen:p3.3 gen init Orders'));
    write('.medol/medol.lock', '{}');
    assert.notEqual(init().status, 0);
});

test('context uses a read-only workspace and receives HEAD only on request', t => {
    const {init, launch, read, write} = project(t);
    assert.equal(init('Orders').status, 0);
    write('git', '#!/bin/sh\necho baseline\n');
    write('docker', '#!/bin/sh\necho "$@" >> calls\ncase "$*" in *" -i "*) cat >> calls;; esac\n');
    assert.equal(launch('context').status, 0);
    assert.equal(launch('context', 'Sales.CreateOrder', '--diff', '--json').status, 0);
    assert.equal(launch('context', '--base', 'previous.json', '--diff').status, 2);
    const [overview, selected, input] = read('calls').trim().split('\n');
    assert.match(overview, /workspace:ro \S+ gen context$/);
    assert.match(selected, /workspace:ro -i \S+ gen context Sales.CreateOrder --json --base -$/);
    assert.equal(input, 'baseline');
});

test('studio --diff mounts a transient report read-only and stops if diff fails', t => {
    const {init, launch, read, write} = project(t);
    assert.equal(init('Orders').status, 0);
    write('git', '#!/bin/sh\necho baseline\n');
    write('docker', '#!/bin/sh\necho "$@" >> calls\ncase "$*" in *"gen diff"*) cat; exit 0;; esac\n');
    assert.equal(launch('studio', '--diff').status, 0);
    const [diff, editor] = read('calls').trim().split('\n');
    assert.match(diff, /workspace:ro -i .*gen diff --base - --json/);
    assert.match(editor, /MEDOL_PROJECT_IMPACT=.*medol-project:p3\.3 open/);
    const file = editor.match(/-v (\S+):\/tmp\/medol-impact\.json:ro/)[1];
    assert.equal(fs.existsSync(file), false);
    write('docker', '#!/bin/sh\necho "$@" >> calls\nexit 12\n');
    assert.equal(launch('studio', '--diff').status, 12);
    assert.equal(read('calls').trim().split('\n').length, 3);
});

test('init preflights symlinked destinations before writing', t => {
    const {file, init} = project(t);
    fs.symlinkSync('missing', file('operations'));
    assert.match(init('Orders').stderr, /Symlink/);
    assert.equal(fs.existsSync(file('medol')), false);
    assert.equal(fs.existsSync(file('.medol')), false);
});

test('sync exports before generation; check is read only and stops at the first failure', t => {
    const {init, launch, write, read} = project(t);
    assert.equal(init('Orders').status, 0);
    assert.notEqual(launch('sync', '--dry-run').status, 0);
    assert.notEqual(launch('upgrade', '--prepare').status, 0);
    assert.equal(launch('sync').status, 0);
    assert.equal(launch('check').status, 0);
    write('fail', '');
    assert.equal(launch('check').status, 13);
    assert.equal(launch('sync').status, 13);
    assert.deepEqual(read('calls').trim().split('\n').map(line => line.split('/workspace:').pop()), [
        'rw medol-export:p1.2 export /workspace', 'rw medol-codegen:p3.3 gen generate',
        'ro medol-export:p1.2 validate /workspace', 'ro medol-codegen:p3.3 gen verify',
        'ro medol-export:p1.2 validate /workspace', 'rw medol-export:p1.2 export /workspace',
    ]);
});

test('pending changes require explicit upgrade, which never applies decisions automatically', t => {
    const {init, file, write, read, launch} = project(t);
    assert.equal(init('Orders').status, 0);
    write('.medol/medol.lock', JSON.stringify({tools: {images: {
        exporterImage: 'exporter:old', generatorImage: 'generator:old',
    }}}, null, 2));
    fs.mkdirSync(file('.medol/adoption'));
    write('.medol/adoption/review.json', '{}');
    assert.doesNotMatch(launch('status').stdout, /pending .medol\/adoption/);
    assert.match(launch('status').stdout, /generator:old \(candidate: medol-codegen:p3\.3\)/);
    assert.notEqual(launch('sync').status, 0);
    assert.equal(launch('upgrade', '--prepare').status, 0);
    fs.mkdirSync(file('.medol/upgrade'));
    write('.medol/upgrade/review.json', '{}');
    assert.match(launch('status').stdout, /pending .medol\/upgrade\/review.json/);
    assert.notEqual(launch('upgrade', '--prepare').status, 0);
    assert.notEqual(launch('sync').status, 0);
    const calls = read('calls').trim().split('\n');
    assert.equal(calls.length, 2);
    assert.match(calls[0], /medol-export:p1\.2 export/);
    assert.match(calls[1], /medol-codegen:p3\.3 gen upgrade --review$/);
});
