#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import {randomBytes, X509Certificate, createPrivateKey} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(root, '.work');
const config = JSON.parse(fs.readFileSync(path.join(root, 'configuration.json')));
const command = process.argv[2];
const options = {};
const allowed = new Set(['context', 'kubeconfig', 'ca-file', 'cert-file', 'key-file', 'dry-run']);
for (let i = 3; i < process.argv.length; i++) {
    const name = process.argv[i].replace(/^--/, '');
    if (!process.argv[i].startsWith('--') || !allowed.has(name)) throw new Error('Unknown Rancher argument: ' + process.argv[i]);
    if (name === 'dry-run') options[name] = true;
    else {
        const value = process.argv[++i];
        if (!value || value.startsWith('--')) throw new Error('Missing value for --' + name);
        options[name] = value;
    }
}
const dockerCommands = ['prepare', 'up', 'cluster', 'dependencies'];
if (!['install', 'check', ...dockerCommands].includes(command)) throw new Error('Usage: node rancher.mjs install|prepare|up|cluster|dependencies|check [--context NAME] [--kubeconfig FILE] [--ca-file FILE] [--cert-file FILE --key-file FILE] [--dry-run]');
if (dockerCommands.includes(command) && config.mode !== 'docker') throw new Error(command + ' requires Rancher docker mode');
if (command === 'install' && config.mode !== 'helm') throw new Error('install requires Rancher helm mode');
if (['install', 'dependencies'].includes(command) && !options.context) throw new Error('Select the management cluster explicitly with --context');
if (command === 'install') {
    if (config.privateCA && !options['ca-file']) throw new Error('Private CA installation requires --ca-file');
    if (config.tlsTermination === 'ingress' && (!options['cert-file'] || !options['key-file'])) throw new Error('Ingress TLS requires --cert-file and --key-file');
}
if (command === 'dependencies' && (!config.compatibility || config.compatibility.version !== config.version)) throw new Error('No compatibility profile exists for this Rancher version; no workaround was applied');
if (command === 'dependencies' && !options.kubeconfig) throw new Error('dependencies requires the local management --kubeconfig');
if (options['dry-run']) {
    console.log(JSON.stringify({command, mode: config.mode, version: config.version,
        context: options.context, kubeconfig: options.kubeconfig,
        endpoint: `https://${config.hostname}${config.mode === 'docker' ? ':' + config.httpsPort : ''}`,
        namespace: 'cattle-system', managementSite: config.site,
        ...(command === 'install' ? {chart: 'rancher', chartVersion: config.version.slice(1), values: 'values.yaml',
            caFile: options['ca-file'], certFile: options['cert-file'], keyFile: options['key-file']} : {}),
        ...(command === 'dependencies' ? {compatibility: config.compatibility} : {}),
        dryRun: true}, null, 2));
    process.exit(0);
}
if (command === 'prepare') prepare();
if (command === 'up') {
    for (const name of ['ca.crt', 'cert.pem', 'key.pem', 'rancher.env']) requireFile(path.join(work, name));
    const inspect = spawnSync('docker', ['network', 'inspect', config.name], {encoding: 'utf8'});
    if (inspect.status !== 0) run('docker', ['network', 'create', config.name]);
    run('docker', ['compose', '--project-name', config.name, '--env-file', path.join(work, 'rancher.env'), '-f', path.join(root, 'docker-compose.yml'), 'up', '-d']);
}
if (command === 'cluster') cluster();
if (command === 'install') install();
if (command === 'dependencies') dependencies();
if (command === 'check') await checkHttps();

function run(executable, args, {capture = false, input} = {}) {
    console.log('[rancher] ' + executable + ' ' + args.join(' '));
    const result = spawnSync(executable, args, {cwd: root, input, encoding: 'utf8', stdio: capture || input !== undefined ? ['pipe', 'pipe', 'pipe'] : 'inherit'});
    if (result.error || result.status !== 0) throw new Error(`${executable} failed (${result.status ?? result.error?.code}): ${result.stderr ?? ''}`);
    return result.stdout?.trim() ?? '';
}
function requireFile(file) {
    if (!fs.statSync(file, {throwIfNoEntry: false})?.isFile()) throw new Error('Required runtime file not found: ' + file);
}
function privateDirectory() { fs.mkdirSync(work, {recursive: true, mode: 0o700}); fs.chmodSync(work, 0o700); }
function privateWrite(file, content) { fs.writeFileSync(file, content, {mode: 0o600}); fs.chmodSync(file, 0o600); }
function kubeArgs() { return [...(options.kubeconfig ? ['--kubeconfig', path.resolve(options.kubeconfig)] : []), '--context', options.context]; }
function apply(input, args = kubeArgs()) { run('kubectl', [...args, 'apply', '--server-side', '-f', '-'], {input}); }
function prepare() {
    privateDirectory();
    const names = ['ca.key', 'ca.crt', 'key.pem', 'cert.pem'];
    const present = names.filter(name => fs.existsSync(path.join(work, name)));
    if (present.length && present.length !== names.length) throw new Error('Partial certificate set in .work; recover the missing files before preparing again');
    if (!present.length) {
        const f = name => path.join(work, name);
        run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('ca.key'), '-out', f('ca.crt'), '-days', '30',
            '-subj', `/CN=${config.name} Test CA`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
        run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('key.pem'), '-out', f('server.csr'), '-subj', '/CN=' + config.hostname]);
        fs.writeFileSync(f('server.ext'), `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${config.hostname},DNS:localhost,IP:127.0.0.1\n`);
        run('openssl', ['x509', '-req', '-in', f('server.csr'), '-CA', f('ca.crt'), '-CAkey', f('ca.key'), '-CAcreateserial', '-out', f('cert.pem'), '-days', '30', '-extfile', f('server.ext')]);
    }
    for (const name of ['ca.key', 'key.pem']) fs.chmodSync(path.join(work, name), 0o600);
    const certificate = new X509Certificate(fs.readFileSync(path.join(work, 'cert.pem')));
    const ca = new X509Certificate(fs.readFileSync(path.join(work, 'ca.crt')));
    if (!certificate.checkPrivateKey(createPrivateKey(fs.readFileSync(path.join(work, 'key.pem')))) || !ca.checkPrivateKey(createPrivateKey(fs.readFileSync(path.join(work, 'ca.key'))))) throw new Error('Existing private keys do not match the certificates');
    if (!certificate.checkHost(config.hostname) || !certificate.verify(ca.publicKey) || Date.parse(certificate.validTo) <= Date.now()) throw new Error('Existing certificate does not match the hostname/CA or has expired; rotate it explicitly');
    const env = path.join(work, 'rancher.env');
    if (!fs.existsSync(env)) privateWrite(env, 'RANCHER_BOOTSTRAP_PASSWORD=' + randomBytes(24).toString('base64url') + '\n');
    fs.chmodSync(env, 0o600);
    console.log('[rancher] Local certificate and credentials ready in .work; existing credentials preserved.');
}
function cluster() {
    privateDirectory();
    const clusters = JSON.parse(run('k3d', ['cluster', 'list', '-o', 'json'], {capture: true}));
    if (!clusters.some(c => c.name === config.name)) run('k3d', ['cluster', 'create', '--config', path.join(root, 'k3d.yaml')]);
    const kubeconfig = path.join(work, 'k3d.kubeconfig');
    privateWrite(kubeconfig, run('k3d', ['kubeconfig', 'get', config.name], {capture: true}) + '\n');
    const inspect = JSON.parse(run('docker', ['inspect', config.name], {capture: true}));
    const ip = inspect[0]?.NetworkSettings?.Networks?.[config.name]?.IPAddress;
    if (!ip) throw new Error('Rancher container must be running on network ' + config.name);
    const args = ['--kubeconfig', kubeconfig, '-n', 'kube-system'];
    const cm = JSON.parse(run('kubectl', [...args, 'get', 'configmap', 'coredns', '-o', 'json'], {capture: true}));
    const hosts = (cm.data.NodeHosts ?? '').split('\n').filter(line => !line.trim().split(/\s+/).slice(1).includes(config.hostname)).filter(Boolean);
    hosts.push(`${ip} ${config.hostname}`);
    run('kubectl', [...args, 'patch', 'configmap', 'coredns', '--type=merge', '-p', JSON.stringify({data: {NodeHosts: hosts.join('\n') + '\n'}})]);
    console.log('[rancher] Single-node cluster ready for registration. Default kubeconfig context was not changed.');
}
function install() {
    for (const name of ['ca-file', 'cert-file', 'key-file']) if (options[name]) requireFile(path.resolve(options[name]));
    apply(run('kubectl', [...kubeArgs(), 'create', 'namespace', 'cattle-system', '--dry-run=client', '-o', 'json'], {capture: true}));
    if (config.privateCA) apply(run('kubectl', [...kubeArgs(), '-n', 'cattle-system', 'create', 'secret', 'generic', 'tls-ca',
        '--from-file=cacerts.pem=' + path.resolve(options['ca-file']), '--dry-run=client', '-o', 'json'], {capture: true}));
    if (config.tlsTermination === 'ingress') apply(run('kubectl', [...kubeArgs(), '-n', 'cattle-system', 'create', 'secret', 'tls', 'tls-rancher-ingress',
        '--cert=' + path.resolve(options['cert-file']), '--key=' + path.resolve(options['key-file']), '--dry-run=client', '-o', 'json'], {capture: true}));
    run('helm', ['upgrade', '--install', 'rancher', 'rancher', '--repo', 'https://releases.rancher.com/server-charts/stable', '--version', config.version.slice(1),
        '--namespace', 'cattle-system', '--create-namespace', '--kube-context', options.context,
        ...(options.kubeconfig ? ['--kubeconfig', path.resolve(options.kubeconfig)] : []),
        '--values', path.join(root, 'values.yaml'), '--wait', '--timeout', '600s']);
}
function dependencies() {
    privateDirectory();
    requireFile(path.resolve(options.kubeconfig));
    const uidArgs = ['get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}'];
    const dockerUid = run('docker', ['exec', config.name, 'kubectl', ...uidArgs], {capture: true});
    const suppliedUid = run('kubectl', [...kubeArgs(), ...uidArgs], {capture: true});
    if (!dockerUid || dockerUid !== suppliedUid) throw new Error('The supplied context is not this Docker Rancher management cluster');
    const profile = config.compatibility;
    const helmArgs = ['--kubeconfig', path.resolve(options.kubeconfig), '--kube-context', options.context];
    const namespace = run('kubectl', [...kubeArgs(), 'get', 'namespace', 'cattle-capi-system', '--ignore-not-found', '-o', 'json'], {capture: true});
    const owner = namespace && JSON.parse(namespace).metadata.annotations?.['meta.helm.sh/release-name'];
    if (owner && !['rancher-turtles', 'rancher-provisioning-capi'].includes(owner)) {
        throw new Error('Unexpected cattle-capi-system owner: ' + owner);
    }
    if (owner === 'rancher-turtles') {
        console.log('[rancher] Turtles owns cattle-capi-system; skipping standalone CAPI');
    } else {
        const releases = JSON.parse(run('helm', ['list', ...helmArgs, '-n', 'cattle-turtles-system',
            '--filter', '^rancher-turtles$', '-o', 'json'], {capture: true}));
        if (releases.length) {
            const values = JSON.parse(run('helm', ['get', 'values', 'rancher-turtles', ...helmArgs,
                '-n', 'cattle-turtles-system', '--all', '-o', 'json'], {capture: true}));
            if (values['cluster-api-operator']?.['cluster-api']?.enabled !== false) {
                throw new Error('Turtles may be provisioning CAPI; check cattle-capi-system ownership before retrying');
            }
        }
        const crds = path.join(work, 'capi-crds.yaml');
        run('curl', ['--fail', '--location', '--proto', '=https', '--max-time', '120', profile.capiCrds, '-o', crds]);
        apply(fs.readFileSync(crds, 'utf8'));
        if (!releases.length) {
            installBundledChart('rancher-turtles', profile.turtlesChart, 'cattle-turtles-system', helmArgs, [
                '--set', 'cluster-api-operator.cluster-api.enabled=false', '--set', 'features.no-cert-manager.enabled=true',
                '--labels', 'catalog.cattle.io/cluster-repo-name=rancher-charts',
                ...(config.systemDefaultRegistry ? ['--set-string', 'global.cattle.systemDefaultRegistry=' + config.systemDefaultRegistry] : [])
            ]);
        }
        installBundledChart('rancher-provisioning-capi', profile.capiChart, 'cattle-capi-system', helmArgs, [
            '--set-string', 'image.repository=' + profile.capiImageRepository, '--set-string', 'image.tag=' + profile.capiImageTag
        ]);
    }
    if (profile.apiExtensionSecretWatch) apply(fs.readFileSync(path.join(root, 'api-extension-watch.yaml'), 'utf8'));
}
function installBundledChart(release, filename, namespace, helmArgs, values) {
    const chartPath = run('docker', ['exec', config.name, 'find', '/var/lib/rancher-data/local-catalogs', '-name', filename, '-print', '-quit'], {capture: true});
    if (!chartPath.startsWith('/var/lib/rancher-data/local-catalogs/')) throw new Error('Missing Rancher chart: ' + filename);
    const chart = path.join(work, release + '.tgz');
    run('docker', ['cp', config.name + ':' + chartPath, chart]);
    run('helm', [...(release === 'rancher-turtles' ? ['install'] : ['upgrade', '--install']), release, chart, '--namespace', namespace, '--create-namespace',
        ...helmArgs, ...values, '--wait', '--timeout', '300s']);
}
async function checkHttps() {
    const caFile = options['ca-file'] ?? (config.mode === 'docker' ? path.join(work, 'ca.crt') : undefined);
    if (config.privateCA && !caFile) throw new Error('HTTPS check requires --ca-file for a private CA');
    if (caFile) requireFile(caFile);
    for (const resource of ['/healthz', '/']) {
        await new Promise((resolve, reject) => {
            const req = https.get({hostname: config.mode === 'docker' ? '127.0.0.1' : config.hostname,
                port: config.mode === 'docker' ? config.httpsPort : 443, servername: config.hostname,
                ...(caFile ? {ca: fs.readFileSync(caFile)} : {}), path: resource,
                headers: {Host: config.hostname + (config.mode === 'docker' ? ':' + config.httpsPort : '')}}, response => {
                response.resume();
                if (response.statusCode !== 200) reject(new Error(`HTTPS ${resource} returned ${response.statusCode}`));
                else { console.log('[rancher] CA and hostname verified: ' + resource + ' HTTP 200'); resolve(); }
            });
            req.setTimeout(10000, () => req.destroy(new Error('HTTPS check timed out')));
            req.on('error', reject);
        });
    }
    console.log('[rancher] HTTPS verified. Separately confirm imported cluster Active and proxy kubectl operations.');
}
