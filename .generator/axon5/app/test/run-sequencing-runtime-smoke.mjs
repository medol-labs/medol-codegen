import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const cluster = process.argv.includes('--cluster');
const fixtures = cluster ? ['SequencingMultiNodeTest'] : [
    'SequencingRuntimeTest', 'SequencingGuardTest', 'SequencingClusterTest', 'SequencingMigrationTest'
];
const suites = cluster ? fixtures : [...fixtures, 'UmaDbEventStorageEngineTest', 'AxonNodeLifecycleTest', 'AxonNodeAllocationTest', 'AxonNodeBalanceTest'];
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const medol = process.env.MEDOL_SOURCE_ROOT ?? path.resolve(repo, '../medol');
const workspace = mkdtempSync(path.join(tmpdir(), 'medol-axon-sequencing-'));
console.log('Sequencing test workspace', workspace);
const fixture = path.join(here, 'fixtures/sequencing');
const json = execFileSync(process.execPath, ['--import', path.join(medol, 'node_modules/tsx/dist/loader.mjs'),
    path.join(medol, 'src/lib/dslToCodegenModelCli.ts'), path.join(fixture, cluster ? 'cluster.medol' : 'source.medol')], {encoding: 'utf8'});
writeFileSync(path.join(workspace, 'codegen-model.json'), json);
execFileSync(process.execPath, [path.join(repo, 'gen.sh'), path.join(repo, '.generator/axon5/app'),
    '--generator-type', 'all', '--output-root', 'axon5', '--force', '--skip-install'], {
    cwd: workspace, stdio: 'inherit', env: {...process.env, CODEGEN_DEPLOYMENT: '', CODEGEN_DOMAIN: ''}
});

// Only annotate the disposable fixture. Never enable the policy via a production flag.
const root = path.join(workspace, 'axon5');
const catalog = JSON.parse(readFileSync(path.join(root, 'src/main/resources/medol/axon-sequencing.json'), 'utf8'));
const candidate = catalog.groups.find(g => g.namespace === 'readmodel-order-progress');
if (candidate?.effective !== 'LEGACY' || candidate.candidate !== 'KEYED' || !candidate.className) {
    throw new Error('Expected an inactive generated KEYED policy');
}
if (cluster) {
    const dispatch = catalog.groups.find(g => g.namespace === 'automation-orders-dispatch-order');
    if (dispatch?.candidate !== 'KEYED' || new Set(dispatch.methods.map(m => m.handlerClass)).size !== 2) {
        throw new Error('Expected two distinct generated processors sharing one KEYED group');
    }
    copyFileSync(path.join(fixture, 'DispatchOrderCommandHandler.kt'),
        path.join(root, 'src/main/kotlin/tech/medo/context/orders/dispatchorder/DispatchOrderCommandHandler.kt'));
}
const projector = path.join(root, 'src/main/kotlin/tech/medo/context/orders/progress/OrderProgressReadModelProjector.kt');
const source = readFileSync(projector, 'utf8');
if (source.includes('SequencingPolicy') || source.match(/@EventHandler\b/g)?.length !== (cluster ? 2 : 1)) {
    throw new Error('Unexpected generated event handlers');
}
const annotation = '@org.axonframework.messaging.core.annotation.SequencingPolicy' +
    `(type = tech.medo.shared.infrastructure.sequencing.${candidate.className}::class)`;
// Keep the original for production registration checks, isolate the annotated class in test sources.
const start = source.lastIndexOf('@Namespace(');
if (start < 0) throw new Error('Expected a namespaced projector');
const annotated = source.slice(0, source.indexOf('interface ')) + source.slice(start)
    .replace('@Component', '').replace('class OrderProgressReadModelProjector', 'class ProbeProjector')
    .replace('@EventHandler', '@EventHandler\n    ' + annotation);
const tests = path.join(root, 'src/test/kotlin');
mkdirSync(tests, {recursive: true});
if (!cluster) {
    writeFileSync(path.join(tests, 'ProbeProjector.kt'), annotated);
    const test = 'UmaDbEventStorageEngineTest.java';
    const java = path.join(tests, 'tech/medo/infra/umadb');
    mkdirSync(java, {recursive: true});
    writeFileSync(path.join(java, test), readFileSync(path.join(here, '../templates/infra/src/test/java/umadb', test),
        'utf8').replaceAll('<%= rootPackage %>', 'tech.medo'));
}
for (const name of fixtures) {
    copyFileSync(path.join(fixture, `${name}.kt`), path.join(tests, `${name}.kt`));
}

const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8'}).trim();
const container = docker('run', '--rm', '-d', '-p', '127.0.0.1::50051', 'umadb/umadb:0.7.8');
let postgres;
try {
    postgres = docker('run', '--rm', '-d', '-e', 'POSTGRES_PASSWORD=sequencing-test',
        '-p', '127.0.0.1::5432', 'postgres:16');
    const database = docker('port', postgres, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(database)) throw new Error('Expected a loopback-only PostgreSQL fixture');
    docker('exec', postgres, 'sh', '-c', 'for i in $(seq 1 60); do pg_isready -h 127.0.0.1 -U postgres && exit 0; sleep 1; done; exit 1');
    const target = docker('port', container, '50051/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(target)) throw new Error('Expected a loopback-only UmaDB fixture');
    execFileSync(process.env.MAVEN_BIN ?? 'mvn', ['-q', `-Dtest=${suites.join(',')}`,
        `-Dc1.database=jdbc:postgresql://${database}/postgres`,
        '-Dkotlin.compiler.daemon=false', `-Db3.target=${target}`, 'test'], {cwd: root, stdio: 'inherit', timeout: 300000});
    if (!cluster) readFileSync(path.join(root, "target/surefire-reports/tech.medo.infra.umadb.UmaDbEventStorageEngineTest.txt"));
} finally {
    docker('rm', '-f', container, ...(postgres ? [postgres] : []));
}
