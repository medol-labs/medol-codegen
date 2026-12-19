const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

function workspace(t) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-'));
    t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
    const read = file => fs.readFileSync(path.join(cwd, file), 'utf8');
    const write = (file, data) => fs.writeFileSync(path.join(cwd, file), data, {mode: 0o755});
    const run = (script, ...args) => spawnSync(process.execPath,
        [path.join(__dirname, '../scripts', script + '.mjs'), ...args], {
            cwd, encoding: 'utf8', env: {...process.env, PATH: cwd + ':' + process.env.PATH},
        });
    const projects = ['a', 'b'].map(id => ({id, directory: id + ' project'}));
    for (const {directory} of projects) {
        fs.mkdirSync(path.join(cwd, directory, '.medol'), {recursive: true});
        write(directory + '/.medol/medol.lock', 'original');
        write(directory + '/.medol/medol.yml', 'toolchain:\n  generatorImage: gen:v1 # local\n  editorImage: edit:v1\n  exporterImage: export:v1\nname: sample\n');
        write(directory + '/medol', '#!/bin/sh\necho "$@" >> called\n');
    }
    write('inventory.json', JSON.stringify({schemaVersion: 1, projects}));
    return {read, write, run, cwd};
}

test('release requires all three builds, pins pushed digests, and stages only selected projects', t => {
    const {run, cwd, read, write} = workspace(t);
    const release = () => run('toolchain', 'release', 'v2', 'release.json', '--registry', 'registry:5000/team', '--push', '--medol', cwd);
    write('docker', '#!/bin/sh\nexit 1\n');
    assert.notEqual(release().status, 0);
    assert.ok(!fs.existsSync(path.join(cwd, 'release.json')));
    write('docker', '#!/bin/sh\necho "$@" >> "' + cwd + '/calls"\necho \'{"containerimage.digest":"sha256:' + 'f'.repeat(64) + '"}\' > "$7"\n');
    const result = release();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('calls').trim().split('\n').length, 3);
    const command = ['inventory.json', 'stage', '--project', 'b', '--release', 'release.json'];
    const file = 'b project/.medol/medol.yml';
    const before = read(file);
    assert.equal(run('projects', ...command, '--dry-run').status, 0);
    assert.equal(read(file), before);
    assert.equal(run('projects', ...command).status, 0);
    assert.equal(read('a project/.medol/medol.yml'), before);
    assert.match(read(file), /registry:5000\/team\/medol-codegen@sha256:f{64} # local/);
    assert.equal(read('b project/.medol/medol.lock'), 'original');
    write(file, before + 'toolchain:\n');
    assert.notEqual(run('projects', ...command).status, 0);
    assert.equal(read(file), before + 'toolchain:\n');
    write(file, before.replace('  editorImage:', '  editorImage:edit:v0\n  editorImage:'));
    assert.notEqual(run('projects', ...command).status, 0);
});

test('fleet separates review from apply, checks IDs first and reports partial failures', t => {
    const {run, read, write, cwd} = workspace(t);
    const fleet = (...args) => run('projects', 'inventory.json', ...args);
    assert.notEqual(fleet('apply', '--project', 'b', '--project', 'missing').status, 0);
    assert.ok(!fs.existsSync(path.join(cwd, 'b project/called')));
    write('a project/medol', '#!/bin/sh\nexit 3\n');
    assert.equal(fleet('verify', '--report', 'report.json').status, 1);
    assert.deepEqual(JSON.parse(read('report.json')).results, [{id: 'a', status: 3}, {id: 'b', status: 0}]);
    for (const action of ['export', 'review', 'apply']) assert.equal(fleet(action, '--project', 'b').status, 0);
    assert.equal(read('b project/called'), 'verify\nexport --upgrade\nupgrade --review\nupgrade --apply\n');
});
