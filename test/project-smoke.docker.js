// Explicit integration test: uses the images pinned in the workspace launcher.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

test('fresh project: generate, inspect, evolve and protect local changes', t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'medol-smoke-'));
    t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
    const file = name => path.join(cwd, name);
    const read = name => fs.readFileSync(file(name), 'utf8');
    const run = (cmd, ...args) => execFileSync(cmd, args, {cwd, encoding: 'utf8', stdio: 'pipe'});
    const cli = (...args) => run('./medol', ...args);
    run('sh', path.resolve(__dirname, '../.generator/common/templates/workspace/medol.tpl'), 'init', 'Orders');
    const source = '.medol/source.medol';
    const initial = `domain Orders {
  context OrdersContext {
    slice SubmitOrder {
      startsLifecycle
      command SubmitOrder {
        orderId: UUID id
        description: String
      }
      event OrderSubmitted {
        orderId: UUID id
        description: String
      }
    }
    concept Order {
      slice SubmitOrder
    }
  }
  deployment OrdersApi {
    includes OrdersContext
  }
  frontend OrdersConsole {
    includes OrdersContext from OrdersApi
  }
}
`;
    fs.writeFileSync(file(source), initial);
    cli('sync');
    for (const name of ['package.json', 'pnpm-lock.yaml', 'index.html', 'vite.config.ts']) {
        assert.ok(fs.existsSync(file('orders-console/' + name)), name);
    }
    assert.match(read('orders-console/src/contexts/resources.tsx'), /backendModules: BackendModule\[\]/);
    assert.match(read('backend/pom.xml'), /protobuf-maven-plugin/);
    assert.match(read('backend/src/main/resources/application.yml'), /UMADB_TARGET/);
    assert.ok(fs.existsSync(file('backend/src/main/proto/v1/umadb.proto')));
    const selector = 'OrdersContext.SubmitOrder';
    const inspect = (...args) => JSON.parse(cli('context', selector, '--json', ...args));
    const brief = inspect();
    const decision = brief.slice.extensions.find(e => e.purpose === 'decision' && e.implementations.length);
    const custom = decision.directory + '/' + decision.implementations[0];
    fs.appendFileSync(file(custom), '\n// retained implementation\n');
    fs.copyFileSync(file('.medol/codegen-model.json'), file('before.json'));
    fs.writeFileSync(file(source), initial.replaceAll('description: String', 'description: String\n        reference: String?'));
    cli('export');
    const changed = inspect('--base', 'before.json');
    assert.ok(changed.impact.direct > 0);
    assert.ok(changed.slice.commands[0].fields.some(f => f.name === 'reference'));
    cli('sync');
    assert.match(read(custom), /retained implementation/);
    cli('check');
    const managed = 'orders-console/package.json';
    const edited = read(managed) + '\n';
    fs.writeFileSync(file(managed), edited);
    assert.throws(() => cli('verify'), /Drift/);
    assert.equal(read(managed), edited);
});
