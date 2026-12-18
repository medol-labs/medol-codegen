const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const {X509Certificate} = require('node:crypto');
const {execFile, execFileSync} = require('node:child_process');
const {promisify} = require('node:util');
const YAML = require('yaml');
const {buildOperationsModel} = require('../operations-model-builder');
const {generateOperationsFiles, targets} = require('../operations-generator');
const {obsoleteRancherFiles} = require('../renderers/rancher-renderer');
const {resolveRancher} = require('../rancher-config');
const exec = promisify(execFile);
const source = {domain: 'Example', contexts: [{name: 'Orders'}]};
const base = {enabled: true, version: 'v2.13.1', hostname: 'rancher.example.test'};
const make = (rancher = base, environments = {}) => buildOperationsModel(source, {rancher, environments});
function fixture(t, model = make({...base, mode: 'docker'}), environment = 'local') {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rancher-generator-'));
    t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
    const files = generateOperationsFiles(model, {target: 'rancher', environment});
    const prefix = `operations/rancher/${environment}/`;
    for (const [name, value] of Object.entries(files).filter(([key]) => key.startsWith(prefix))) fs.writeFileSync(path.join(directory, name.slice(prefix.length)), value);
    return directory;
}

test('optional Traefik selects the Helm entrypoint without changing Docker or removing APISIX', () => {
    const cfg = {rancher: {...base, tlsTermination: 'external', httpsPort: 9443}, traefik: {enabled: false},
        environments: {prod: {traefik: {enabled: true, httpsPort: 18443}}}};
    const model = buildOperationsModel(source, cfg);
    for (const env of ['test', 'prod']) {
        const enabled = env === 'prod';
        const files = generateOperationsFiles(model, {target: 'k3s', environment: env});
        const path = 'operations/rancher/' + env + '/';
        const config = JSON.parse(files[path + 'configuration.json']);
        assert.equal(config.httpsPort, enabled ? 18443 : 9443);
        assert.equal(config.ingressClassName, enabled ? 'traefik' : undefined);
        assert.equal(YAML.parse(files[path + 'values.yaml']).ingress.enabled, enabled);
        if (!enabled) assert.match(files[path + 'nginx.conf.example'], /listen 9443 ssl/);
        assert.match(files['operations/k3s/base/apisix.yaml'], /apisix/);
    }
    for (const traefik of [{enabled: 'false'}, {httpsPort: 0}, {httpsPort: 65536}, {typo: true}]) {
        assert.throws(() => buildOperationsModel(source, {traefik}), /traefik/);
    }
});

test('Helm ingress uses the public HTTPS port without binding the node', t => {
    const model = make({...base, httpsPort: 8443, ingressClassName: 'traefik'});
    const dir = fixture(t, model, 'prod');
    const values = YAML.parse(fs.readFileSync(path.join(dir, 'values.yaml'), 'utf8'));
    assert.equal(values.ingress.ingressClassName, 'traefik');
    assert.equal(values.hostname, base.hostname);
    assert(!fs.existsSync(path.join(dir, 'service.nodeport.yaml')));
    const dry = execFileSync(process.execPath, [path.join(dir, 'rancher.mjs'), 'check', '--ca-file', 'ca.crt', '--dry-run']);
    assert.equal(JSON.parse(dry).endpoint, 'https://rancher.example.test:8443');
    const files = generateOperationsFiles(model, {target: 'k3s', environment: 'prod'});
    assert.match(files['operations/k3s/scripts/site-ingress.mjs'], /HelmChartConfig/);
});

test('Rancher is opt-in and is an explicit operations target', () => {
    assert(targets.includes('rancher'));
    for (const model of [buildOperationsModel(source), make({enabled: false})]) {
        const files = generateOperationsFiles(model, {target: 'all', environment: 'prod'});
        assert(!Object.keys(files).some(key => key.startsWith('operations/rancher/')));
    }
});

test('Helm management stays separate from all business sites in every environment', () => {
    const m = make({...base, site: 'central', privateCA: true, tlsTermination: 'external', systemDefaultRegistry: 'zot.example.test/ops'});
    m.networkTopology = {sites: [{name: 'central', applications: m.applications.map(a => a.name), infrastructure: m.infrastructure.map(a => a.name), gateway: true}]};
    for (const environment of ['local', 'dev', 'test', 'staging', 'prod']) {
        const files = generateOperationsFiles(m, {target: 'all', environment});
        const root = `operations/rancher/${environment}/`;
        const values = YAML.parse(files[root + 'values.yaml']);
        assert.equal(values.hostname, base.hostname);
        assert.equal(values.agentTLSMode, 'strict');
        assert.equal(values.privateCA, true);
        assert.equal(values.systemDefaultRegistry, 'zot.example.test/ops');
        assert.equal(values.ingress.enabled, false);
        const service = YAML.parse(files[root + 'service.nodeport.yaml']);
        assert.equal(service.metadata.namespace, 'cattle-system');
        assert.equal(service.spec.ports[0].nodePort, 30090);
        for (const target of ['kubernetes', 'k3s']) {
            const site = YAML.parse(files[`operations/${target}/environments/${environment}/sites/central/kustomization.yaml`]);
            assert(!JSON.stringify(site.resources).includes('rancher'));
        }
        assert(!files[root + 'docker-compose.yml']);
        assert(!files[root + 'api-extension-watch.yaml']);
    }
});

test('environment overrides select Docker locally and leave production with supplied-secret Ingress', () => {
    const model = make(base, {local: {rancher: {mode: 'docker', hostname: 'rancher.k3d.test', httpsPort: 24443, apiPort: 26443}}});
    const files = generateOperationsFiles(model, {environment: 'local', target: 'rancher'});
    const root = 'operations/rancher/local/';
    const compose = YAML.parse(files[root + 'docker-compose.yml']);
    assert.deepEqual(Object.keys(compose.services), ['rancher']);
    const rancher = compose.services.rancher;
    assert(Object.keys(files).every(name => name.startsWith(root)));
    assert.equal(rancher.image, 'rancher/rancher:v2.13.1');
    assert.deepEqual(rancher.ports, ['127.0.0.1:24443:24443']);
    assert.match(rancher.environment.CATTLE_BOOTSTRAP_PASSWORD, /\:\?/);
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) assert.equal(rancher.environment[key], rancher.environment[key.toLowerCase()]);
    assert.equal(rancher.environment.NO_PROXY, rancher.environment.no_proxy);
    assert(Object.values(compose.networks).every(n => n.external));
    assert(rancher.volumes.includes('rancher-data:/var/lib/rancher'));
    const k3d = YAML.parse(files[root + 'k3d.yaml']);
    assert.equal(k3d.servers, 1); assert.equal(k3d.agents, 0);
    assert.equal(k3d.network, compose.networks.management.name);
    assert.deepEqual(k3d.options.kubeconfig, {updateDefaultKubeconfig: false, switchCurrentContext: false});
    const production = generateOperationsFiles(model, {environment: 'prod', target: 'rancher'});
    const values = YAML.parse(production['operations/rancher/prod/values.yaml']);
    assert.equal(values.ingress.tls.source, 'secret');
    assert(!production['operations/rancher/prod/docker-compose.yml']);
    assert(Object.keys(files).filter(p => p.startsWith(root)).every(p => !/\.(?:key|pem|crt|kubeconfig)$/.test(p)));
    assert.match(files[root + '.gitignore'], /\.work\//);
    assert.match(files[root + 'README.md'], /Active/);
});

test('version-specific dependency workarounds never apply to another release', () => {
    for (const version of ['v2.13.1', 'v2.13.2']) {
        const files = generateOperationsFiles(make({...base, mode: 'docker', version}), {target: 'rancher', environment: 'test'});
        const root = 'operations/rancher/test/';
        const config = JSON.parse(files[root + 'configuration.json']);
        assert.equal(Boolean(config.compatibility), version === 'v2.13.1');
        assert.equal(Boolean(files[root + 'api-extension-watch.yaml']), version === 'v2.13.1');
        if (config.compatibility) {
            assert(config.compatibility.capiCrds.includes('/v2.13.1/'));
            const role = YAML.parseAllDocuments(files[root + 'api-extension-watch.yaml'])[0].toJSON();
            assert.deepEqual(role.rules[0].resourceNames, ['api-extension-ca']);
            assert.deepEqual(role.rules[0].verbs, ['list', 'watch']);
        }
    }
});

test('invalid versions, destinations, secret values and Docker production fail before generating', () => {
    for (const extra of [{version: 'latest'}, {version: 'v2.13'}, {mode: 'unknown'}, {hostname: 'https://rancher.test'},
        {hostname: 'x; touch bad'}, {privateCA: 'false'}, {image: 'rancher/rancher:latest'},
        {replicas: 0}, {httpsPort: 0}, {nodePort: 6443}, {systemDefaultRegistry: 'user:password@registry.test'},
        {bootstrapPassword: 'secret'}, {token: 'secret'}, {site: 'missing'}]) {
        assert.throws(() => generateOperationsFiles(make({...base, ...extra}), {environment: 'prod'}));
    }
    for (const extra of [{hostname: 'rancher.localhost'}, {privateCA: false}, {httpsPort: 26443}]) {
        assert.throws(() => generateOperationsFiles(make({...base, mode: 'docker', ...extra}), {environment: 'local'}));
    }
    assert.throws(() => generateOperationsFiles(make({...base, mode: 'docker'}), {environment: 'prod'}));
    assert.throws(() => make(base, {local: {rancher: {adminPassword: 'private'}}}));
});

test('runtime dry-run never creates credentials or invokes Docker, kubectl or Helm', t => {
    const directory = fixture(t);
    for (const command of ['prepare', 'up', 'cluster', 'check', 'dependencies']) {
        const args = [path.join(directory, 'rancher.mjs'), command, '--dry-run'];
        if (command === 'dependencies') args.push('--context', 'management', '--kubeconfig', '/secure/local.kubeconfig');
        const output = execFileSync(process.execPath, args, {env: {...process.env, PATH: '/nonexistent'}, encoding: 'utf8'});
        assert.equal(JSON.parse(output).dryRun, true);
    }
    assert(!fs.existsSync(path.join(directory, '.work')));
    assert.throws(() => execFileSync(process.execPath, [path.join(directory, 'rancher.mjs'), 'dependencies', '--dry-run'], {stdio: 'pipe'}));
});

test('real local HTTPS preparation preserves credentials and validates CA and hostname', async t => {
    const directory = fixture(t);
    const file = path.join(directory, 'rancher.mjs');
    execFileSync(process.execPath, [file, 'prepare'], {stdio: 'pipe'});
    const work = path.join(directory, '.work');
    const password = fs.readFileSync(path.join(work, 'rancher.env'), 'utf8');
    const ca = fs.readFileSync(path.join(work, 'ca.crt'));
    const cert = fs.readFileSync(path.join(work, 'cert.pem'));
    assert(new X509Certificate(cert).verify(new X509Certificate(ca).publicKey));
    assert.match(password, /^RANCHER_BOOTSTRAP_PASSWORD=[a-zA-Z0-9_-]{32}\n$/);
    assert.equal(fs.statSync(path.join(work, 'key.pem')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(work, 'rancher.env')).mode & 0o777, 0o600);
    execFileSync(process.execPath, [file, 'prepare'], {stdio: 'pipe'});
    assert.equal(fs.readFileSync(path.join(work, 'rancher.env'), 'utf8'), password);
    const server = https.createServer({key: fs.readFileSync(path.join(work, 'key.pem')), cert}, (_req, res) => res.end('ok'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const configPath = path.join(directory, 'configuration.json');
        const config = JSON.parse(fs.readFileSync(configPath)); config.httpsPort = server.address().port;
        fs.writeFileSync(configPath, JSON.stringify(config));
        const {stdout} = await exec(process.execPath, [file, 'check']); assert.match(stdout, /CA and hostname verified/);
        assert(!stdout.includes(password.trim().split('=')[1]));
        config.hostname = 'wrong.example.test'; fs.writeFileSync(configPath, JSON.stringify(config));
        await assert.rejects(exec(process.execPath, [file, 'check']), /Hostname\/IP does not match|not in the cert/);
    } finally { await new Promise(resolve => server.close(resolve)); }
    fs.rmSync(path.join(work, 'cert.pem'));
    assert.throws(() => execFileSync(process.execPath, [file, 'prepare'], {stdio: 'pipe'}));
    assert.deepEqual(fs.readFileSync(path.join(work, 'ca.crt')), ca);
});

test('Helm install requires explicit context and complete runtime TLS references', t => {
    const directory = fixture(t, make(base), 'prod');
    const script = path.join(directory, 'rancher.mjs');
    for (const args of [[], ['--context', 'management'], ['--context', 'management', '--ca-file', '/secure/ca.crt']]) {
        assert.throws(() => execFileSync(process.execPath, [script, 'install', '--dry-run', ...args], {stdio: 'pipe'}));
    }
    const output = execFileSync(process.execPath, [script, 'install', '--context', 'management', '--ca-file', '/secure/ca.crt',
        '--cert-file', '/secure/fullchain.pem', '--key-file', '/secure/tls.key', '--dry-run'], {encoding: 'utf8'});
    assert.equal(JSON.parse(output).chartVersion, '2.13.1');
    assert(!fs.existsSync(path.join(directory, '.work')));
});


test('regeneration removes only stale generator-owned files and preserves runtime credentials', () => {
    const old = generateOperationsFiles(make({...base, mode: 'docker'}), {target: 'rancher', environment: 'local'});
    const previous = JSON.parse(old['operations/rancher/local/configuration.json']);
    const next = generateOperationsFiles(make({...base, mode: 'docker', version: 'v2.13.2'}), {target: 'rancher', environment: 'local'});
    assert.deepEqual(obsoleteRancherFiles(previous, next, 'local'), ['operations/rancher/local/api-extension-watch.yaml']);
    const disabled = generateOperationsFiles(make({enabled: false}), {target: 'rancher', environment: 'local'});
    const removed = obsoleteRancherFiles(previous, disabled, 'local');
    assert(removed.includes('operations/rancher/local/configuration.json'));
    assert(removed.every(name => !name.includes('.work/') && !name.endsWith('.private.yaml')));
    assert.deepEqual(obsoleteRancherFiles({}, disabled, 'local'), []);
});

test('dependency setup rejects a kubeconfig for another cluster before applying CRDs or RBAC', t => {
    const directory = fixture(t);
    const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
    const log = path.join(directory, 'calls.jsonl');
    const mock = `#!${process.execPath}\nconst fs = require('fs'), path = require('path');
const name = path.basename(process.argv[1]), args = process.argv.slice(2);
fs.appendFileSync(process.env.RANCHER_TEST_LOG, JSON.stringify({name,args})+'\\n');
if(name==='docker' && args[0]==='exec') console.log('docker-management-uid');
else if(name==='kubectl' && args.includes('get')) console.log('different-cluster-uid');
else process.exit(99);
`;
    for (const command of ['docker', 'kubectl', 'helm', 'curl']) fs.writeFileSync(path.join(bin, command), mock, {mode: 0o755});
    const kubeconfig = path.join(directory, 'management.kubeconfig'); fs.writeFileSync(kubeconfig, 'runtime input');
    const result = require('node:child_process').spawnSync(process.execPath, [path.join(directory, 'rancher.mjs'), 'dependencies',
        '--context', 'management', '--kubeconfig', kubeconfig], {encoding: 'utf8', env: {...process.env, PATH: bin + ':' + process.env.PATH, RANCHER_TEST_LOG: log}});
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not this Docker Rancher management cluster/);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.map(c => c.name), ['docker', 'kubectl']);
    assert(!calls.some(c => c.args.includes('apply')));
});

test('Helm setup preserves explicit context and never logs Secret contents, propagating apply failure', t => {
    const directory = fixture(t, make(base), 'prod');
    const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
    const log = path.join(directory, 'calls.jsonl');
    const mock = `#!${process.execPath}\nconst fs = require('fs'), path = require('path');
const name = path.basename(process.argv[1]), args = process.argv.slice(2);
fs.appendFileSync(process.env.RANCHER_TEST_LOG, JSON.stringify({name,args})+'\\n');
if(name==='kubectl' && args.includes('create')) console.log(JSON.stringify({apiVersion:'v1',kind:args.includes('secret')?'Secret':'Namespace',metadata:{name:'test'},data:{test:'PRIVATE-SECRET-CONTENT'}}));
if(name==='kubectl' && args.includes('apply')) {fs.readFileSync(0); if(process.env.FAIL_APPLY) process.exit(7);}
`;
    for (const command of ['kubectl', 'helm']) fs.writeFileSync(path.join(bin, command), mock, {mode: 0o755});
    const ca = path.join(directory, 'ca.crt'); fs.writeFileSync(ca, 'runtime CA');
    const cert = path.join(directory, 'tls.crt'); fs.writeFileSync(cert, 'runtime cert');
    const key = path.join(directory, 'tls.key'); fs.writeFileSync(key, 'runtime key');
    const args = [path.join(directory, 'rancher.mjs'), 'install', '--context', 'chosen-management', '--ca-file', ca, '--cert-file', cert, '--key-file', key];
    const env = {...process.env, PATH: bin + ':' + process.env.PATH, RANCHER_TEST_LOG: log};
    const result = require('node:child_process').spawnSync(process.execPath, args, {encoding: 'utf8', env});
    assert.equal(result.status, 0, result.stderr);
    assert(!result.stdout.includes('PRIVATE-SECRET-CONTENT'));
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert(calls.filter(c => c.name === 'kubectl').every(c => c.args[c.args.indexOf('--context') + 1] === 'chosen-management'));
    const helm = calls.find(c => c.name === 'helm');
    assert.equal(helm.args[helm.args.indexOf('--kube-context') + 1], 'chosen-management');
    assert.equal(helm.args[helm.args.indexOf('--version') + 1], '2.13.1');
    fs.writeFileSync(log, '');
    const failed = require('node:child_process').spawnSync(process.execPath, args, {encoding: 'utf8', env: {...env, FAIL_APPLY: '1'}});
    assert.notEqual(failed.status, 0);
    assert(!fs.readFileSync(log, 'utf8').includes('"helm"'));
});
test('Docker dependencies install Turtles without duplicate CAPI and respect existing ownership', t => {
    const dir = fixture(t);
    const mock = `#!/bin/sh
echo "$0 $*" >> "$LOG"
case "$*" in
  *kube-system*) echo management ;;
  *"get namespace cattle-capi-system"*) echo "$NS_JSON" ;;
  list*) echo '[]' ;;
  *"find /var/lib/rancher-data"*) echo /var/lib/rancher-data/local-catalogs/chart.tgz ;;
  *capi-crds.yaml*) echo crds > .work/capi-crds.yaml ;;
  *"apply --server-side"*) cat >/dev/null ;;
esac
`;
    for (const cmd of ['helm', 'docker', 'kubectl', 'curl']) fs.writeFileSync(path.join(dir, cmd), mock, {mode: 0o755});
    const log = path.join(dir, 'log');
    const run = owner => {
        fs.writeFileSync(log, '');
        execFileSync(process.execPath, ['rancher.mjs', 'dependencies', '--context', 'local', '--kubeconfig', 'configuration.json'],
            {cwd: dir, env: {...process.env, PATH: dir + ':' + process.env.PATH, LOG: log,
                NS_JSON: owner ? JSON.stringify({metadata: {annotations: {'meta.helm.sh/release-name': owner}}}) : ''}});
        return fs.readFileSync(log, 'utf8');
    };
    assert.match(run(), /helm install rancher-turtles .*cluster-api-operator\.cluster-api\.enabled=false[\s\S]*helm upgrade --install rancher-provisioning-capi/);
    const existing = run('rancher-turtles');
    assert.doesNotMatch(existing, /helm |curl /);
    assert.match(existing, /apply --server-side/);
});
