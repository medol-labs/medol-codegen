/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const { apisixFiles } = require('./renderers/apisix-renderer');
const { documentSupportFiles } = require('./document-support-generator');
const { dockerComposeFiles } = require('./renderers/docker-compose-renderer');
const { localDevelopmentFiles } = require('./renderers/local-development-renderer');
const { k3sFiles, kubernetesFiles } = require('./renderers/kubernetes-renderer');
const { resolveOperationsModel } = require('./environment-resolver');
const { renderNetworkTopology } = require('./renderers/network-topology-renderer');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const { serviceCatalogFiles } = require('./renderers/service-catalog-renderer');
const {resolveRancher} = require('./rancher-config');
const {rancherFiles} = require('./renderers/rancher-renderer');
const {observabilityFiles} = require('./observability');

const targets = ['all', 'model', 'apisix', 'docker-compose', 'kubernetes', 'k3s', 'harbor', 'zot', 'rancher'];

function generateOperationsFiles(model, options = {}) {
    if (model.applications.some((application) => application.kind === 'backend' && application.tenantIsolation)) {
        for (const environment of model.environments) resolveOperationsModel(model, environment.name);
    }
    const target = options.target ?? 'all';
    const environment = options.environment ?? 'dev';
    const environmentName = environmentDirectory(environment).split('/')[1];
    resolveRancher(model, environmentName);
    const modelRoot = `operations/model/${environmentName}`;
    const imagesRoot = 'operations/images';
    const baseModel = portableOperationsModel(model);
    if (target === 'rancher') return rancherFiles(baseModel, environmentName);
    const files = {
        ...serviceCatalogFiles(baseModel),
        [`${modelRoot}/.gitignore`]: 'operations-model.private.json\noperations-model.local.json\n',
        'operations/.gitignore': '# Generated delivery packages and packaging scratch directories\n/bundles/\n',
        [`${modelRoot}/operations-model.json`]: `${JSON.stringify(baseModel, null, 2)}\n`,
        [`${modelRoot}/operations-model.private.json`]: `${JSON.stringify({ registry: model.registry ?? null }, null, 2)}\n`,
        [`${modelRoot}/README.md`]: renderDeployReadme(baseModel, environment),
        [`${modelRoot}/network-topology.md`]: renderNetworkTopology(baseModel, environment),
        [`${imagesRoot}/images.mjs`]: renderOperationsImageScript(baseModel),
        [`${imagesRoot}/image-config.mjs`]: readFileSync(path.join(__dirname, 'image-config-runtime.mjs'), 'utf8'),
        [`${imagesRoot}/release-runtime.mjs`]: readFileSync(path.join(__dirname, '../../common/release-runtime.mjs'), 'utf8'),
        [`${imagesRoot}/image-archive-runtime.mjs`]: readFileSync(path.join(__dirname, '../../common/image-archive-runtime.mjs'), 'utf8'),
        [`${imagesRoot}/image-platform-runtime.mjs`]: readFileSync(path.join(__dirname, '../../common/image-platform-runtime.mjs'), 'utf8'),
        'operations/scripts/prepare-registry.sh': renderRegistryPreparationScript(baseModel),
        'operations/scripts/package-offline.mjs': readFileSync(path.join(__dirname, 'templates/package-offline.mjs'), 'utf8'),
        'operations/scripts/package-compose.mjs': readFileSync(path.join(__dirname, 'templates/package-compose.mjs'), 'utf8'),
        ...documentSupportFiles(baseModel, environment),
        ...observabilityFiles(baseModel, environment)
    };

    if (target === 'model') return files;
    if (environment === 'local' && (target === 'all' || target === 'docker-compose')) {
        Object.assign(files, localDevelopmentFiles(baseModel));
    }
    if (target === 'all' || target === 'apisix' || target === 'docker-compose') {
        Object.assign(files, apisixFiles(baseModel, {
            root: `operations/apisix/${environmentName}`
        }));
    }
    if (target === 'all' || target === 'docker-compose') {
        Object.assign(files, dockerComposeFiles(baseModel, environment, {
            root: `operations/docker-compose/${environmentName}`
        }));
    }
    if (target === 'all' || target === 'kubernetes') {
        Object.assign(files, kubernetesFiles(model, {
            environmentName: environment,
            root: 'operations/kubernetes'
        }));
    }
    if (target === 'all' || target === 'k3s') {
        Object.assign(files, k3sFiles(model, {
            environmentName: environment,
            root: 'operations/k3s'
        }));
    }
    if (target === 'all' || target === 'harbor') {
        Object.assign(files, harborFiles(baseModel, environment, {
            root: `operations/harbor/${environmentName}`
        }));
    }
    if (target === 'all' || target === 'zot') {
        Object.assign(files, zotFiles(baseModel, environment, {
            root: `operations/zot/${environmentName}`
        }));
    }

    if (['all', 'rancher', 'k3s', 'kubernetes', 'docker-compose'].includes(target)) Object.assign(files, rancherFiles(baseModel, environmentName));
    return files;
}

function portableOperationsModel(model) {
    const imagePrefix = model.registry
        ? (model.registry.namespace ?? model.name)
        : (model.imagePrefix ?? model.name);
    return {
        ...model,
        imagePrefix,
        registry: undefined,
        applications: model.applications.map((application) => ({
            ...application,
            imageName: `${imagePrefix}/${application.artifactName ?? application.name}`
        }))
    };
}

function renderRegistryPreparationScript(model) {
    const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
    const artifacts = new Map(model.applications.map((application) => [
        application.name,
        application.artifactName ?? application.name
    ]));
    const sites = (model.networkTopology?.sites ?? []).map((site) => ({
        name: site.name,
        applications: site.applications.map((application) => artifacts.get(application))
    }));
    const siteFunction = sites.length
        ? sites.map((site) => [
            `        ${quote(site.name)})`,
            ...site.applications.map((application) => `            printf '%s\\n' ${quote(application)}`),
            '            ;;'
        ].join('\n')).join('\n')
        : '        *) return 0 ;;';
    return readFileSync(path.join(__dirname, 'templates/prepare-registry.sh'), 'utf8')
        .replace('__BASE_PREFIX__', quote(model.imagePrefix))
        .replace('__IMAGE_TAG__', quote(model.imageTag))
        .replace('__APPLICATIONS__', model.applications.map((application) => quote(application.artifactName ?? application.name)).join(' '))
        .replace('__SITE_NAMES__', sites.map((site) => quote(site.name)).join(' '))
        .replace('__SITE_APPLICATION_CASES__', siteFunction);
}

function renderDeployReadme(model, environment) {
    const applications = model.applications
        .map((application) => `- ${application.name} (${application.kind}, port ${application.servicePort})`)
        .join('\n');
    const infrastructure = model.infrastructure
        .map((component) => `- ${component.name} (${component.type}${component.enabled === false ? ', optional/profiled' : ''})`)
        .join('\n');
    const routes = (model.gateway?.routes ?? [])
        .map((route) => `- ${route.paths.join(', ')} -> ${route.upstreamId}`)
        .join('\n');

    return [
        '# Medol operations artifacts',
        '',
        `Generated by the Medol operations generator for the ${environment} environment. These files describe runtime topology only; they do not provision clusters or execute remote operations.`,
        '',
        '## Applications',
        '',
        applications || '- none',
        '',
        '## Infrastructure',
        '',
        infrastructure || '- none',
        '',
        '## Gateway Routes',
        '',
        routes || '- APISIX gateway disabled',
        '',
        '## Network Topology',
        '',
        model.networkTopology
            ? 'See [network-topology.md](network-topology.md) for configured deployment sites, local dependencies, and cross-site links. Cross-site routes require separately configured reachable upstreams.'
            : 'See [network-topology.md](network-topology.md) for the generated entry-point and service-dependency diagram.',
        '',
        '## Flow',
        '',
        '```text',
        'CodegenModel',
        '  -> DeploymentModelBuilder',
        '  -> EnvironmentResolver',
        '  -> Docker Compose / Kubernetes / K3s / APISIX renderers',
        '```',
        '',
        'Commit `operations-model.json` as the portable deployment model. Configure deployment settings in `operations/config/common.yml` and environment-specific settings in `operations/config/<environment>.yml`. Put machine-specific registry settings in the ignored `operations/config/<environment>.private.yml`. The generated `operations-model.private.json` is also ignored; the image script reads it for its default registry prefix.',
        '',
        '## Image Bundle Command',
        '',
        'Use `images.mjs` to orchestrate generated backend, frontend, and infrastructure images from this monorepo:',
        'Build/export names use the portable model prefix, independent of Registry configuration. Push retags verified local images to the Registry destination. Use --prefix / DOCKER_IMAGE_PREFIX only to override the local source name; use --push-prefix / DOCKER_PUSH_IMAGE_PREFIX for the push destination.',
        'For offline K3s delivery, `node operations/scripts/package-offline.mjs --help` describes the generic packager. It collects existing archives and renders the selected environment with optional project components; it never builds or pulls images.',
        'For Compose delivery, use `node operations/scripts/package-compose.mjs --environment <env>`. It copies site Compose files, public configuration and existing application/dependency archives, and creates checksums and an install.sh entry point. Real .env files are excluded. Export images first; packaging never builds or pulls.',
        '',
        '```bash',
        'node operations/images/images.mjs list --environment <environment>',
        'node operations/images/images.mjs all --environment <environment>',
        'node operations/images/images.mjs build --environment <environment> --exclude-service <service>',
        'node operations/images/images.mjs build --environment <environment> --service <backend-module>',
        'node operations/images/images.mjs push --environment <environment> --prefix registry.example.com/team',
        'node operations/images/images.mjs push-dependencies --environment <environment> --prefix registry.example.com/team',
        'node operations/images/images.mjs import --environment <environment>',
        '```',
        '',
        'Application image builds use the native Docker platform by default. Pass `--platform linux/amd64` or `--platform linux/arm64` only when you intentionally need a fixed target architecture; cross-architecture frontend builds can be much slower.',
        '',
        'Use `--service` to process only selected application services, or `--exclude-service` / `--skip-service` to skip selected services during development.',
        '',
        'When pushing dependency images for K3s registry mirrors, application images use `--prefix` as a registry namespace, while dependency images default to the registry root. For example, `--prefix registry.example.com/team` pushes `postgres:16` to `registry.example.com/library/postgres:16` so containerd mirror rewrites can resolve the original image path.',
        '',
        '## Not Implemented',
        '',
        '- Terraform',
        '- GitOps controllers',
        '- Secret manager integration',
        '- Cluster provisioning',
        '- APISIX Ingress Controller',
        '- Kubernetes Gateway API',
        '- Autoscaling',
        ''
    ].join('\n');
}

function renderOperationsImageScript(model) {
    const applicationNames = model.applications.map((application) => application.name);
    const backendApplicationNames = model.applications
        .filter((application) => application.kind === 'backend')
        .map((application) => application.name);
    const frontendApplications = model.applications
        .filter((application) => application.kind === 'frontend')
        .map((application) => ({
            name: application.name,
            artifactName: application.artifactName,
            frontendApplicationName: application.frontendApplicationName,
            bundledWithBackend: application.bundledWithBackend
        }));
    const frontendArchives = Object.fromEntries(frontendApplications.map((application) => [
        application.name,
        `${application.name}-images.tar`
    ]));
    const deploymentSites = (model.networkTopology?.sites ?? []).map((site) => ({
        name: site.name,
        applications: site.applications ?? [],
        infrastructure: site.infrastructure ?? [],
        gateway: site.gateway === true
    }));
    const infrastructureComponents = model.infrastructure
        .filter((component) => component.enabled !== false && component.image)
        .map((component) => ({name: component.name, image: component.image}));
    const systemImages = [
        ...(model.cluster?.provider === 'k3s' || model.environments?.some((environment) => environment.name === 'dev')
            ? [
                'rancher/mirrored-pause:3.6',
                'rancher/local-path-provisioner:v0.0.31',
                'rancher/mirrored-library-busybox:1.36.1',
                'rancher/mirrored-coredns-coredns:1.12.3',
                'rancher/mirrored-metrics-server:v0.8.0'
            ]
            : [])
    ].filter(Boolean);
    const defaultPrefix = model.imagePrefix ?? 'medol';
    return `#!/usr/bin/env node

import {copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {resolveImageConfig} from './image-config.mjs';
import {prepareRelease} from './release-runtime.mjs';
import {createPlatformCache} from './image-platform-runtime.mjs';
import {verifyArchiveManifest, verifyLoadedImages} from './image-archive-runtime.mjs';

const imagesDir = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? 'help';
const environment = String(args.environment ?? process.env.OPERATIONS_ENVIRONMENT ?? '').trim();
if (command !== 'help' && command !== '--help' && command !== '-h' && !/^[a-zA-Z0-9_-]+$/.test(environment)) {
    throw new Error('Specify a valid --environment <name> or OPERATIONS_ENVIRONMENT.');
}
const scriptDir = join(imagesDir, environment);
if (command !== 'help' && command !== '--help' && command !== '-h' &&
    !existsSync(join(imagesDir, '..', 'model', environment, 'operations-model.json'))) {
    throw new Error(\`Operations model for environment \${environment} was not found. Generate that environment first.\`);
}
const monorepoRoot = resolve(scriptDir, args.root ?? process.env.MONOREPO_ROOT ?? '../../..');
const platform = String(args.platform ?? process.env.DOCKER_DEFAULT_PLATFORM ?? '').trim();
const dependencyPlatform = platform || hostDockerPlatform();
const imageConfig = resolveImageConfig(scriptDir, {prefix: args.prefix, pushPrefix: args['push-prefix'], version: args.version, mode: args['image-source'], operation: command});
const imagePrefix = imageConfig.buildPrefix;
const dependencyImagePrefix = String(args['dependency-prefix'] ?? process.env.DEPENDENCY_IMAGE_PREFIX ?? defaultDependencyImagePrefix(imageConfig.pushPrefix)).replace(/\\/+$/g, '');
const imageVersion = imageConfig.version;
const outputRoot = resolve(scriptDir, args.output ?? process.env.IMAGE_BUNDLE_OUTPUT ?? '.work/image-bundle');
const packageArchive = resolve(scriptDir, args.archive ?? process.env.IMAGE_BUNDLE_ARCHIVE ?? \`\${outputRoot}.tar.gz\`);
const dryRun = Boolean(args['dry-run']);
const release = ['build', 'export', 'push', 'push-registry', 'package', 'all'].includes(command)
    ? prepareRelease({root: monorepoRoot, version: imageVersion, target: 'operations',
        operation: command === 'push-registry' ? 'push' : ['all', 'package'].includes(command) ? 'build' : command, dryRun}) : undefined;
const clean = args.clean !== false && args.clean !== 'false';
const skipBackend = Boolean(args['skip-backend']);
const skipConsole = Boolean(args['skip-console']);
const skipDependencies = Boolean(args['skip-dependencies']);
const fastBuild = flagEnabled(args['fast-build'], process.env.OPERATIONS_FAST_IMAGE_BUILD);
const serviceIncludes = serviceFilterValues('service', 'include-service', 'only-service');
const serviceExcludes = serviceFilterValues('exclude-service', 'skip-service');
const applicationNames = ${JSON.stringify(applicationNames, null, 4)};
const backendModuleNames = ${JSON.stringify(backendApplicationNames, null, 4)};
const frontendApplications = ${JSON.stringify(frontendApplications, null, 4)};
const frontendArchives = ${JSON.stringify(frontendArchives, null, 4)};
const deploymentSites = ${JSON.stringify(deploymentSites, null, 4)};
const infrastructureComponents = ${JSON.stringify(infrastructureComponents, null, 4)};
const systemImages = ${JSON.stringify(systemImages, null, 4)};
const gatewayImage = ${JSON.stringify(model.gateway?.image ?? null)};
const siteName = String(args.site ?? process.env.OPERATIONS_SITE ?? '').trim();
const selectedSite = siteName ? deploymentSites.find((site) => site.name === siteName) : undefined;
if (siteName && !selectedSite) throw new Error(\`Unknown deployment site: \${siteName}. Available: \${deploymentSites.map((site) => site.name).join(', ')}\`);
const archiveScope = siteName ? \`\${normalizeServiceName(siteName)}-\` : '';
if (!siteName && deploymentSites.length > 0 && ['export', 'export-dependencies'].includes(command)) {
    for (const site of deploymentSites) {
        const result = spawnSync(process.execPath, [process.argv[1], ...process.argv.slice(2), '--site', site.name], {stdio: 'inherit'});
        if (result.status !== 0) process.exit(result.status ?? 1);
    }
    process.exit(0);
}
const projectRoots = resolveProjectRoots();
const appArchives = {
    backend: join(outputRoot, 'images', \`\${archiveScope}backend-images.tar\`),
    ...Object.fromEntries(Object.entries(frontendArchives).map(([name, file]) => [
        name,
        join(outputRoot, 'images', \`\${archiveScope}\${file}\`)
    ]))
};
const dependencyArchive = join(outputRoot, 'images', \`\${archiveScope}dependency-images.tar\`);

switch (command) {
    case 'list':
        printPlan();
        break;
    case 'build':
        buildImages();
        break;
    case 'export':
        writeAggregateManifest('export', true);
        prepareOutput();
        exportImages();
        break;
    case 'import':
        await importImages();
        break;
    case 'push':
    case 'push-registry':
        pushImages();
        break;
    case 'pull-dependencies':
    case 'pull':
    case 'download':
        pullDependencyImages();
        break;
    case 'export-dependencies':
        prepareOutput();
        exportDependencyImages();
        break;
    case 'import-dependencies':
        importDependencyImages();
        break;
    case 'push-dependencies':
        pushDependencyImages();
        break;
    case 'package':
        packageImages();
        break;
    case 'all':
        packageImages();
        break;
    default:
        printUsage();
        process.exit(command === 'help' || command === '--help' || command === '-h' ? 0 : 1);
}

function packageImages() {
    prepareOutput(true);
    buildImages();
    if (!siteName && deploymentSites.length > 0) {
        for (const site of deploymentSites) runSiteAction('export', site.name);
        if (!skipDependencies) {
            pullDependencyImages();
            for (const site of deploymentSites) runSiteAction('export-dependencies', site.name);
        }
    } else {
        exportImages();
        if (!skipDependencies) {
            pullDependencyImages();
            exportDependencyImages();
        }
    }
    collectComposeFiles();
    writeManifest();
    createPackageArchive();
}

function runSiteAction(action, site) {
    const childArgs = process.argv.slice(2);
    childArgs[0] = action;
    childArgs.push('--site', site);
    const result = spawnSync(process.execPath, [process.argv[1], ...childArgs], {stdio: 'inherit'});
    if (result.status !== 0) process.exit(result.status ?? 1);
}

function buildImages() {
    release.claim();
    for (const project of selectedProjects()) {
        runNode(project.root, [
            'scripts/image-bundle.mjs',
            'build',
            ...platformArgs(),
            '--prefix',
            imagePrefix,
            '--version',
            imageVersion,
            ...projectImageArgs(project),
            ...projectBuildOptimizationArgs(project)
        ]);
    }
    writeAggregateManifest('build');
}

function exportImages() {
    writeAggregateManifest('export', true);
    for (const project of selectedProjects()) {
        runNode(project.root, [
            'scripts/image-bundle.mjs',
            'export',
            ...platformArgs(),
            '--prefix',
            imagePrefix,
            '--version',
            imageVersion,
            ...projectImageArgs(project),
            '--output',
            appArchives[project.key]
        ]);
    }
    writeAggregateManifest('export');
}

async function importImages() {
    const plans = [];
    for (const project of selectedProjects()) {
        const archiveFile = appArchives[project.key];
        const manifest = await verifyArchiveManifest({archiveFile, dryRun});
        if (manifest) {
            const requested = project.key === 'backend' ? project.modules : [project.application.name];
            const archived = manifest.images.map((image) => image.name.split('/').pop().replace(/:[^:]+$/, ''));
            if (archived.length !== requested.length || requested.some((name) => !archived.includes(name))) {
                fail(\`Archive does not match the selected applications: \${project.key}\`);
            }
        }
        plans.push({archiveFile, manifest});
    }
    if (!dryRun && !skipDependencies && !existsSync(dependencyArchive)) {
        fail(\`Dependency image archive was not found: \${dependencyArchive}\`);
    }
    for (const {archiveFile, manifest} of plans) {
        run('docker', ['load', '-i', archiveFile], monorepoRoot);
        if (!dryRun) verifyLoadedImages({manifest, root: monorepoRoot});
    }
    if (!skipDependencies) importDependencyImages();
}

function pushImages() {
    release.claim();
    writeAggregateManifest('push', true);
    for (const project of selectedProjects()) {
        runNode(project.root, [
            'scripts/image-bundle.mjs',
            'push',
            '--push-prefix', imageConfig.pushPrefix,
            ...platformArgs(),
            '--prefix',
            imagePrefix,
            '--version',
            imageVersion,
            ...projectImageArgs(project)
        ]);
    }
    writeAggregateManifest('push');
}

function pullDependencyImages() {
    if (skipDependencies || !projectRoots.backend) return;
    runNode(projectRoots.backend, ['scripts/dependency-images.mjs', 'pull', '--platform', dependencyPlatform, '--image', infrastructureImages().join(','), ...(args.refresh ? ['--refresh'] : [])]);
}

function exportDependencyImages() {
    if (skipDependencies || !projectRoots.backend) return;
    runNode(projectRoots.backend, ['scripts/dependency-images.mjs', 'export', '--platform', dependencyPlatform, '--output', dependencyArchive, '--image', infrastructureImages().join(',')]);
}

function importDependencyImages() {
    if (skipDependencies) return;
    if (!dryRun && !existsSync(dependencyArchive)) {
        fail(\`Dependency image archive was not found: \${dependencyArchive}\`);
    }
    const cache = createPlatformCache({dryRun});
    for (const image of infrastructureImages()) cache.pin(image);
    run('docker', ['load', '-i', dependencyArchive], monorepoRoot);
    for (const image of infrastructureImages()) cache.pin(image);
}

function pushDependencyImages() {
    if (skipDependencies) return;
    return createPlatformCache({dryRun}).withImages(infrastructureImages(), dependencyPlatform, () => {
    for (const image of infrastructureImages()) {
        const target = dependencyRegistryImage(image);
        run('docker', ['tag', image, target], monorepoRoot);
        run('docker', ['push', target], monorepoRoot);
    }
    });
}

function collectComposeFiles() {
    const composeRoot = join(outputRoot, 'compose');
    if (deploymentSites.length) {
        for (const site of selectedSite ? [selectedSite] : deploymentSites) {
            const source = join(monorepoRoot, 'operations/docker-compose', environment, 'sites', site.name);
            if (!existsSync(join(source, 'docker-compose.yml'))) throw new Error('Generate Compose deployment site first: ' + source);
            copyKnownFiles(source, join(composeRoot, 'sites', site.name), [
                'docker-compose.yml', '.env-example', 'README.md',
                'gateway/config.yaml', 'gateway/apisix.yaml', 'configuration/tenant-storage.yml',
                'infrastructure/postgres/init/01-create-databases.sql',
                ...infrastructureComponents.map((component) => 'infrastructure/' + component.name + '/init/01-create-databases.sql')
            ]);
        }
        return;
    }
    const projects = selectedProjects();
    const backendProject = projects.find((project) => project.key === 'backend');
    const frontendProjects = projects.filter((project) => project.kind === 'frontend');
    if (backendProject && existsSync(join(backendProject.root, 'scripts/collect-deployment-compose-files.mjs'))) {
        runNode(backendProject.root, [
            'scripts/collect-deployment-compose-files.mjs',
            '--output',
            join(composeRoot, 'backend'),
            '--clean'
        ]);
    } else {
        copyKnownFiles(backendProject?.root, join(composeRoot, 'backend'), ['docker-compose.yml', '.env-example']);
    }
    for (const frontendProject of frontendProjects) {
        copyKnownFiles(frontendProject.root, join(composeRoot, frontendProject.key), ['docker-compose.yml', '.env-example']);
    }
}

function copyKnownFiles(sourceRoot, targetRoot, files) {
    if (!sourceRoot) return;
    for (const file of new Set(files)) {
        const source = join(sourceRoot, file);
        if (!existsSync(source) || !statSync(source).isFile()) continue;
        const target = join(targetRoot, file);
        console.log(\`[operations-images] copy \${relative(monorepoRoot, source)} -> \${relative(monorepoRoot, target)}\`);
        if (dryRun) continue;
        mkdirSync(dirname(target), {recursive: true});
        copyFileSync(source, target);
    }
}

function writeManifest() {
    const manifest = {
        ...release.manifest,
        generatedAt: new Date().toISOString(),
        environment,
        platform: platform || 'native',
        dependencyPlatform,
        imagePrefix,
        dependencyImagePrefix,
        imageVersion,
        site: siteName || null,
        monorepoRoot,
        applications: selectedApplicationNames(),
        infrastructureImages: infrastructureImages(),
        projects: Object.fromEntries(selectedProjects().map((project) => [project.key, project.root])),
        archives: !siteName && deploymentSites.length > 0 ? {
            sites: Object.fromEntries(deploymentSites.map((site) => [site.name,
                (dryRun && !existsSync(join(outputRoot, 'images')) ? [] : readdirSync(join(outputRoot, 'images')))
                    .filter((name) => name.startsWith(\`\${normalizeServiceName(site.name)}-\`) && name.endsWith('.tar'))
                    .map((name) => join(outputRoot, 'images', name))])),
            package: packageArchive
        } : {
            ...Object.fromEntries(selectedProjects().map((project) => [project.key, appArchives[project.key]])),
            ...(skipDependencies ? {} : {dependencies: dependencyArchive}),
            package: packageArchive
        }
    };
    const manifestPath = join(outputRoot, 'manifest.json');
    console.log(\`[operations-images] write \${manifestPath}\`);
    if (dryRun) return;
    mkdirSync(outputRoot, {recursive: true});
    writeFileSync(manifestPath, \`\${JSON.stringify(manifest, null, 2)}\\n\`);
}

function writeAggregateManifest(action, preflight = false) {
    const components = selectedProjects().map((project) => {
        const names = project.key === 'backend' ? project.modules : [project.application.name];
        const deliveryPrefix = action === 'push' && !preflight ? imageConfig.pushPrefix : imagePrefix;
        const requestedImages = names.map((name) => \`\${deliveryPrefix}/\${name}:\${imageVersion}\`);
        const file = action === 'export' && !preflight ? \`\${appArchives[project.key]}.manifest.json\`
            : join(project.root, '.medol', action === 'push' && !preflight ? 'release-manifest.json' : 'build-manifest.json');
        if (dryRun) return {project: project.key, manifest: relative(monorepoRoot, file)};
        let component;
        if (preflight) {
            const session = prepareRelease({root: project.root, version: imageVersion,
                target: project.key === 'backend' ? 'axon5' : 'refine', operation: action});
            component = {...session.manifest, images: session.verifyImages(requestedImages)};
        } else {
            if (!existsSync(file)) fail(\`Component manifest missing: \${file}\`);
            component = JSON.parse(readFileSync(file, 'utf8'));
        }
        if (component.imageVersion !== imageVersion || component.generation?.model?.sha256 !== release.manifest.generation?.model?.sha256) {
            fail(\`Component version/model hash mismatch: \${project.key}\`);
        }
        if (!preflight && requestedImages.some((name) => !(component.images ?? []).some((image) => image.name === name))) {
            fail(\`Component manifest does not contain the requested images: \${project.key}\`);
        }
        return {project: project.key, manifest: relative(monorepoRoot, file), ...component,
            images: requestedImages.map((name) => component.images.find((image) => image.name === name))};
    });
    release.manifest.components = components;
    const images = components.flatMap((component) => (component.images ?? []).map((image) => image.name));
    if (preflight) release.verifyImages(images);
    else {
        release.writeManifest(join(outputRoot, 'release-manifest.json'), images, {requireRepoDigests: action === 'push'});
        if (action === 'build') release.writeManifest('.medol/build-manifest.json', images);
    }
}

function createPackageArchive() {
    if (args['skip-archive']) return;
    const outputParent = dirname(outputRoot);
    const outputName = outputRoot.split(/[\\\\/]/).pop();
    if (!outputName) fail(\`Invalid output path: \${outputRoot}\`);
    run('tar', ['-czf', packageArchive, '-C', outputParent, outputName], scriptDir);
}

function prepareOutput(reset = false) {
    if (dryRun) {
        console.log(\`[operations-images] would prepare \${outputRoot}\`);
        return;
    }
    if (reset && clean && existsSync(outputRoot)) {
        rmSync(outputRoot, {recursive: true, force: true});
    }
    mkdirSync(join(outputRoot, 'images'), {recursive: true});
    mkdirSync(join(outputRoot, 'compose'), {recursive: true});
}

function selectedProjects() {
    validateServiceFilters();
    const selectedBackendModules = backendModuleNames.filter((moduleName) => siteAllows(moduleName) && serviceMatches([moduleName]));
    const selectedFrontends = frontendApplications.filter((application) => !skipConsole && siteAllows(application.name) && serviceMatches(frontendServiceAliases(application)));
    const missingFrontends = selectedFrontends.filter((application) => !projectRoots.frontends[application.name]);
    if (missingFrontends.length > 0) {
        fail(\`Missing frontend project root(s): \${missingFrontends.map((application) => application.name).join(', ')}. Generate each frontend application directory or pass --<frontend-service>-root.\`);
    }
    return [
        projectRoots.backend && !skipBackend && selectedBackendModules.length > 0
            ? {key: 'backend', root: projectRoots.backend, modules: selectedBackendModules}
            : undefined,
        ...selectedFrontends
            .map((application) => projectRoots.frontends[application.name]
                ? {
                    key: application.name,
                    kind: 'frontend',
                    root: projectRoots.frontends[application.name],
                    application
                }
                : undefined)
    ].filter(Boolean);
}

function selectedApplicationNames() {
    return [
        ...backendModuleNames.filter((moduleName) => siteAllows(moduleName) && serviceMatches([moduleName])),
        ...frontendApplications
            .filter((application) => projectRoots.frontends[application.name] && !skipConsole && siteAllows(application.name) && serviceMatches(frontendServiceAliases(application)))
            .map((application) => application.name)
    ];
}

function siteAllows(applicationName) {
    return !selectedSite || selectedSite.applications.includes(applicationName);
}

function projectImageArgs(project) {
    if (project.key === 'backend' && project.modules?.length > 0) {
        return ['--module', project.modules.join(',')];
    }
    if (project.kind === 'frontend') {
        return [
            '--image',
            project.application.name,
            ...(project.application.frontendApplicationName
                ? ['--build-arg', \`VITE_FRONTEND_APP=\${project.application.frontendApplicationName}\`]
                : [])
        ];
    }
    return [];
}

function projectBuildOptimizationArgs(project) {
    if (!fastBuild || project.key !== 'backend') return [];
    return ['--skip-install', '--offline'];
}

function platformArgs(value = platform) {
    return value ? ['--platform', value] : [];
}

function resolveProjectRoots() {
    const frontends = Object.fromEntries(frontendApplications.map((application, index) => [
        application.name,
        resolveFrontendProjectRoot(application, index)
    ]));
    return {
        backend: explicitRoot('backend-root', 'BACKEND_ROOT') ?? findProjectRoot(['backend'], isBackendProject),
        frontends
    };
}

function resolveFrontendProjectRoot(application, index) {
    const explicit = explicitRoot(\`\${application.name}-root\`, \`\${envName(application.name)}_ROOT\`)
        ?? (index === 0 ? explicitRoot('console-root', 'CONSOLE_ROOT') : undefined);
    if (explicit) return explicit;
    const preferred = [
        application.name,
        application.artifactName,
        ...(index === 0 ? ['console', 'frontend'] : [])
    ].filter(Boolean);
    return index === 0
        ? findProjectRoot(preferred, isConsoleProject)
        : findNamedProjectRoot(preferred, isConsoleProject);
}

function explicitRoot(argName, envName) {
    const value = args[argName] ?? process.env[envName];
    if (!value) return undefined;
    const root = resolve(monorepoRoot, value);
    return existsSync(root) ? root : fail(\`Configured \${argName} does not exist: \${root}\`);
}

function findProjectRoot(preferredNames, predicate) {
    for (const name of preferredNames) {
        const root = resolve(monorepoRoot, name);
        if (existsSync(root) && predicate(root)) return root;
    }
    for (const entry of readdirSync(monorepoRoot, {withFileTypes: true})) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || ['node_modules', 'operations', 'volumes', 'tmp'].includes(entry.name)) continue;
        const root = join(monorepoRoot, entry.name);
        if (predicate(root)) return root;
    }
    return undefined;
}

function findNamedProjectRoot(preferredNames, predicate) {
    for (const name of preferredNames) {
        const root = resolve(monorepoRoot, name);
        if (existsSync(root) && predicate(root)) return root;
    }
    return undefined;
}

function isBackendProject(root) {
    return existsSync(join(root, 'mvnw')) && existsSync(join(root, 'scripts/image-bundle.mjs'));
}

function isConsoleProject(root) {
    return existsSync(join(root, 'package.json')) && existsSync(join(root, 'Dockerfile')) && existsSync(join(root, 'scripts/image-bundle.mjs'));
}

function printPlan() {
    console.log('[operations-images] monorepo:', monorepoRoot);
    console.log('[operations-images] environment:', environment);
    console.log('[operations-images] deployment site:', siteName || 'all');
    console.log('[operations-images] application platform:', platform || 'native');
    console.log('[operations-images] dependency platform:', dependencyPlatform);
    console.log('[operations-images] fast build:', fastBuild ? 'enabled' : 'disabled');
    console.log('[operations-images] image prefix:', imagePrefix);
    console.log('[operations-images] deployment image prefix:', imageConfig.imagePrefix);
    console.log('[operations-images] image source:', imageConfig.mode);
    console.log('[operations-images] dependency image prefix:', dependencyImagePrefix);
    console.log('[operations-images] image version:', imageVersion);
    console.log('[operations-images] output:', outputRoot);
    console.log('[operations-images] package:', packageArchive);
    console.log('[operations-images] projects:');
    for (const project of selectedProjects()) {
        const moduleText = project.modules?.length ? \` (\${project.modules.join(', ')})\` : '';
        console.log(\`  - \${project.key}\${moduleText}: \${relative(monorepoRoot, project.root) || '.'}\`);
    }
    if (!skipDependencies && projectRoots.backend) {
        console.log('  - dependencies: generated infrastructure and K3s system images');
    }
    const dependencyTargets = infrastructureImages().map((image) => \`\${image} -> \${dependencyRegistryImage(image)}\`);
    if (dependencyTargets.length > 0) {
        console.log('[operations-images] dependency registry targets:');
        for (const target of dependencyTargets) {
            console.log(\`  - \${target}\`);
        }
    }
}

function serviceMatches(aliases) {
    const normalizedAliases = aliases.map(normalizeServiceName);
    const included = serviceIncludes.length === 0 || serviceIncludes.some((value) => normalizedAliases.includes(normalizeServiceName(value)));
    const excluded = serviceExcludes.some((value) => normalizedAliases.includes(normalizeServiceName(value)));
    return included && !excluded;
}

function validateServiceFilters() {
    const allAliases = [
        ...backendModuleNames,
        ...frontendApplications.flatMap(frontendServiceAliases)
    ].map(normalizeServiceName);
    const unknownIncludes = serviceIncludes.filter((value) => !allAliases.includes(normalizeServiceName(value)));
    if (unknownIncludes.length > 0) {
        fail(\`Unknown service filter(s): \${unknownIncludes.join(', ')}. Available: \${[
            ...backendModuleNames,
            ...frontendApplications.map((application) => application.name)
        ].join(', ')}\`);
    }
    const unknownExcludes = serviceExcludes.filter((value) => !allAliases.includes(normalizeServiceName(value)));
    if (unknownExcludes.length > 0) {
        console.log(\`[operations-images] ignore unmanaged excluded service(s): \${unknownExcludes.join(', ')}\`);
    }
}

function frontendServiceAliases(application) {
    const root = projectRoots.frontends[application.name];
    return unique([
        application.name,
        application.artifactName,
        application.frontendApplicationName,
        application.bundledWithBackend,
        'frontend',
        application.name === 'console' ? 'console' : undefined,
        root ? basename(root) : undefined
    ]);
}

function envName(value) {
    return String(value ?? '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function normalizeServiceName(value) {
    return String(value ?? '').trim().toLowerCase().replace(/_/g, '-');
}

function serviceFilterValues(...keys) {
    return keys
        .flatMap((key) => valuesOf(args[key]))
        .flatMap((value) => String(value).split(','))
        .map((value) => value.trim())
        .filter(Boolean);
}

function infrastructureImages() {
    const modelFile = join(imagesDir, '..', 'model', environment, 'operations-model.json');
    const runtimeModel = JSON.parse(readFileSync(modelFile, 'utf8'));
    const observability = {...runtimeModel.observability, ...runtimeModel.environments?.find(item => item.name === environment)?.observability};
    const selectedInfrastructure = selectedSite
        ? infrastructureComponents.filter((component) => selectedSite.infrastructure.includes(component.name))
        : infrastructureComponents;
    return unique([
        ...selectedInfrastructure.map((component) => component.image),
        ...(observability.mode === 'managed' ? [observability.image ?? 'grafana/otel-lgtm:0.41.0'] : []),
        ...(!selectedSite || selectedSite.gateway ? [gatewayImage] : []),
        ...systemImages,
        ...extraDependencyImages()
    ].filter(Boolean));
}

function dependencyRegistryImage(image) {
    const { repository, tag } = splitImage(image);
    return \`\${dependencyImagePrefix}/\${repository}:\${tag}\`;
}

function splitImage(image) {
    const parts = String(image).split('/');
    if (parts.length > 1 && (parts[0]?.includes('.') || parts[0]?.includes(':') || parts[0] === 'localhost')) {
        parts.shift();
    }
    const last = parts.pop() ?? 'image';
    const tagIndex = last.lastIndexOf(':');
    const name = tagIndex >= 0 ? last.slice(0, tagIndex) : last;
    const tag = tagIndex >= 0 ? last.slice(tagIndex + 1) : 'latest';
    const repository = [...parts, name].join('/') || name;
    return {
        repository: repository.includes('/') ? repository : \`library/\${repository}\`,
        tag
    };
}

function extraDependencyImages() {
    return String(args['dependency-image'] ?? process.env.EXTRA_DEPENDENCY_IMAGES ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
}

function defaultDependencyImagePrefix(prefix) {
    const first = String(prefix ?? '').split('/')[0];
    return isRegistryHost(first) ? first : \`\${prefix}/dependencies\`;
}

function isRegistryHost(value) {
    return value?.includes('.') || value?.includes(':') || value === 'localhost';
}

function unique(values) {
    return Array.from(new Set(values.filter(Boolean)));
}

function valuesOf(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function hostDockerPlatform() {
    if (['help', '--help', '-h'].includes(command)) return '';
    return createPlatformCache({dryRun: Boolean(args['dry-run'])}).nativePlatform();
}

function flagEnabled(argValue, envValue) {
    return truthy(argValue) || truthy(envValue);
}

function truthy(value) {
    if (value == null || value === false) return false;
    const normalized = String(value).trim().toLowerCase();
    return normalized !== '' && normalized !== '0' && normalized !== 'false' && normalized !== 'no' && normalized !== 'off';
}

function runNode(cwd, commandArgs) {
    run(process.execPath, commandArgs, cwd);
}

function run(commandName, commandArgs, cwd) {
    console.log(\`[operations-images] \${relative(monorepoRoot, cwd) || '.'}$ \${commandName} \${commandArgs.join(' ')}\`);
    if (dryRun) return;
    const result = spawnSync(commandName, commandArgs, {
        cwd,
        stdio: 'inherit',
        shell: process.platform === 'win32'
    });
    if (result.status !== 0) {
        throw new Error('Command failed: ' + commandName + ' (exit ' + (result.status ?? 1) + ')');
    }
}

function parseArgs(argv) {
    const result = {_: []};
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (!arg.startsWith('--')) {
            result._.push(arg);
            continue;
        }
        const key = arg.slice(2);
        const next = argv[index + 1];
        const value = !next || next.startsWith('--') ? true : next;
        result[key] = value;
        if (value !== true) index += 1;
    }
    return result;
}

function printUsage() {
    console.log(\`Usage:
  node operations/images/images.mjs <command> --environment <name> [options]

Commands:
  build                Build backend and frontend images.
  export               Save application images into per-project tar archives.
  import               Load application and dependency image archives.
  push                 Push application images to --prefix / DOCKER_IMAGE_PREFIX.
  pull-dependencies    Pull generated infrastructure and K3s system images.
  export-dependencies  Save infrastructure images into a site-prefixed dependency archive when --site is used.
  import-dependencies  Load the selected infrastructure dependency archive.
  push-dependencies    Retag dependencies under a registry-root mirror path and push them.
  package, all         Build, pull dependencies, export images, collect compose files, and tar the bundle.

Environment:
  --environment <name>          Select operations/model/<name> configuration and images/<name> output.
  --site <name>                 Select one networkTopology site. Omit it to export every configured site.

Options:
  --prefix <name>                 Image prefix or registry namespace. Defaults to DOCKER_IMAGE_PREFIX or ${defaultPrefix}.
  --image-source <import|registry> Image acquisition policy shared with deployment tools.
  --dependency-prefix <name>      Registry root for dependency mirrors. Defaults to DEPENDENCY_IMAGE_PREFIX, or the registry host from --prefix.
  --dependency-image <image[,..]> Add extra dependency images to pull/export/push.
  --version <tag>                 Image tag. Defaults to IMAGE_VERSION or ${model.imageTag ?? '0.0.1-SNAPSHOT'}.
  --platform <os/arch>            Docker platform. Defaults to DOCKER_DEFAULT_PLATFORM or native for application builds.
  --output <dir>                  Bundle directory. Defaults to .work/image-bundle beside this script.
  --archive <file>                Package archive. Defaults to <output>.tar.gz.
  --root <dir>                    Monorepo root. Defaults to ../../.. from this image environment.
  --backend-root <dir>            Override backend project root.
  --console-root <dir>            Override the first frontend project root for legacy workspaces.
  --<frontend-service>-root <dir> Override one generated frontend project root.
  --service <name[,name]>         Only process selected application services. Can be repeated.
  --exclude-service <name[,name]> Skip selected application services. Can be repeated.
  --skip-service <name[,name]>    Alias for --exclude-service.
  --skip-backend                  Skip backend image operations.
  --skip-console                  Skip frontend image operations.
  --skip-dependencies             Skip infrastructure dependency image operations.
  --skip-archive                  Leave package directory unpacked.
  --fast-build                    Skip backend reactor install and run Maven offline. Only use when local artifacts are already compiled.
  --dry-run                       Print commands without running them.\`);
}

function fail(message) {
    console.error(\`[operations-images] \${message}\`);
    process.exit(1);
}
`;
}

function environmentDirectory(environment) {
    const name = String(environment ?? 'dev')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'dev';
    return `operations/${name}`;
}

function harborFiles(model, environment, options = {}) {
    const root = options.root ?? `operations/harbor/${environmentDirectory(environment).split('/')[1]}`;
    const hostname = `${model.name}-harbor.local`;
    return {
        [`${root}/README.md`]: renderHarborReadme(model, environment),
        [`${root}/.env-example`]: renderHarborEnvExample(hostname),
        [`${root}/harbor.yml-example`]: renderHarborConfig(hostname),
        [`${root}/install-harbor.mjs`]: renderHarborInstallScript()
    };
}

function renderHarborReadme(model, environment) {
    return [
        '# Harbor operations',
        '',
        `Optional Harbor registry operations assets for ${model.title} (${environment}).`,
        '',
        'Harbor is treated as shared operations infrastructure. Keep it separate from application Docker Compose files, then point application image names at the Harbor registry.',
        '',
        '## Offline install',
        '',
        '1. Download the Harbor offline installer on a connected machine.',
        '2. Copy the installer tarball to this environment.',
        '3. Copy `.env-example` to `.env` and set `HARBOR_INSTALLER`.',
        '4. Run:',
        '',
        '```bash',
        'node install-harbor.mjs',
        '```',
        '',
        'The script renders `harbor.yml` from `harbor.yml-example`, extracts the official installer, and runs Harbor\'s `install.sh`. The final `docker-compose.yml` is generated by Harbor itself.',
        '',
        '## Application image naming',
        '',
        'Use the registry host from this Harbor instance as the generated operations image prefix, for example:',
        '',
        '```text',
        `${model.name}-harbor.local/${model.name}/<service>:<tag>`,
        '```',
        ''
    ].join('\n');
}

function renderHarborEnvExample(hostname) {
    return [
        '# Harbor offline installer tarball, for example ./harbor-offline-installer-v2.12.2.tgz',
        'HARBOR_INSTALLER=',
        `HARBOR_HOSTNAME=${hostname}`,
        'HARBOR_HTTP_PORT=8088',
        'HARBOR_HTTPS_PORT=8443',
        'HARBOR_ADMIN_PASSWORD=change-me',
        'HARBOR_DATA_VOLUME=./data',
        'HARBOR_VERSION=v2.12.2',
        ''
    ].join('\n');
}

function renderHarborConfig(hostname) {
    return [
        `hostname: \${HARBOR_HOSTNAME:-${hostname}}`,
        '',
        'http:',
        '  port: ${HARBOR_HTTP_PORT:-8088}',
        '',
        '# Configure HTTPS certificates before enabling this in production.',
        '# https:',
        '#   port: ${HARBOR_HTTPS_PORT:-8443}',
        '#   certificate: /your/certificate/path',
        '#   private_key: /your/private/key/path',
        '',
        'harbor_admin_password: ${HARBOR_ADMIN_PASSWORD:-change-me}',
        '',
        'database:',
        '  password: ${HARBOR_DATABASE_PASSWORD:-root123}',
        '  max_idle_conns: 100',
        '  max_open_conns: 900',
        '',
        'data_volume: ${HARBOR_DATA_VOLUME:-./data}',
        '',
        'trivy:',
        '  ignore_unfixed: false',
        '  skip_update: true',
        '  offline_scan: true',
        '',
        'jobservice:',
        '  max_job_workers: 10',
        '  job_loggers:',
        '    - STD_OUTPUT',
        '',
        'log:',
        '  level: info',
        '  local:',
        '    rotate_count: 50',
        '    rotate_size: 200M',
        '    location: /var/log/harbor',
        '',
        '_version: 2.12.0',
        ''
    ].join('\n');
}

function renderHarborInstallScript() {
    return `#!/usr/bin/env node

import {copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const scriptDir = dirname(fileURLToPath(import.meta.url));
loadDotEnv(resolve(scriptDir, '.env'));

const installer = resolve(scriptDir, process.env.HARBOR_INSTALLER ?? '');
const workDir = resolve(scriptDir, '.work');
const extractDir = resolve(workDir, 'installer');
const configTemplate = resolve(scriptDir, 'harbor.yml-example');
const renderedConfig = resolve(scriptDir, 'harbor.yml');

if (!process.env.HARBOR_INSTALLER) {
    fail('Set HARBOR_INSTALLER in .env or the environment. Use the Harbor offline installer tarball.');
}
if (!existsSync(installer)) {
    fail(\`Harbor installer was not found: \${installer}\`);
}
if (!existsSync(configTemplate)) {
    fail(\`Harbor config template was not found: \${configTemplate}\`);
}

mkdirSync(workDir, {recursive: true});
rmSync(extractDir, {recursive: true, force: true});
mkdirSync(extractDir, {recursive: true});
renderTemplate(configTemplate, renderedConfig);

run('tar', ['-xzf', installer, '-C', extractDir]);

const harborDir = resolve(extractDir, 'harbor');
if (!existsSync(harborDir)) {
    fail(\`Expected extracted Harbor directory was not found: \${harborDir}\`);
}

copyFileSync(renderedConfig, resolve(harborDir, 'harbor.yml'));
run('./install.sh', [], harborDir);

console.log('[harbor] installed. Use docker compose in the extracted Harbor directory for lifecycle operations.');

function renderTemplate(source, target) {
    const text = readFileSync(source, 'utf8').replace(/\\$\\{([A-Z0-9_]+)(:-([^}]*))?}/g, (_, name, _fallbackExpression, fallback) =>
        process.env[name] ?? fallback ?? ''
    );
    writeFileSync(target, text);
}

function loadDotEnv(path) {
    if (!existsSync(path)) return;
    const lines = readFileSync(path, 'utf8').split(/\\r?\\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
        const index = trimmed.indexOf('=');
        const key = trimmed.slice(0, index).trim();
        const value = trimmed.slice(index + 1).trim().replace(/^['"]|['"]$/g, '');
        if (key && process.env[key] === undefined) {
            process.env[key] = value;
        }
    }
}

function run(command, args, cwd = scriptDir) {
    console.log(\`[harbor] $\{command} $\{args.join(' ')}\`);
    const result = spawnSync(command, args, {cwd, stdio: 'inherit'});
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
}

function fail(message) {
    console.error(\`[harbor] \${message}\`);
    process.exit(1);
}
`;
}

function zotFiles(model, environment, options = {}) {
    const root = options.root ?? `operations/zot/${environmentDirectory(environment).split('/')[1]}`;
    const hostname = `${model.name}-zot.local`;
    return {
        [`${root}/README.md`]: renderZotReadme(model, environment, hostname),
        [`${root}/.env-example`]: renderZotEnvExample(hostname),
        [`${root}/docker-compose.yml`]: renderZotDockerCompose(),
        [`${root}/config.json`]: renderZotConfig()
    };
}

function renderZotReadme(model, environment, hostname) {
    return [
        '# zot operations',
        '',
        `Optional zot OCI registry operations assets for ${model.title} (${environment}).`,
        '',
        'zot is the recommended lightweight registry for ARM64 and offline LAN deployments. The official container image is multi-architecture, so Docker or containerd selects the host architecture automatically unless you explicitly pull another platform.',
        '',
        '## Start',
        '',
        '```bash',
        'cp .env-example .env',
        'docker compose up -d',
        '```',
        '',
        'The registry listens on `ZOT_HTTP_PORT` and stores blobs under the `zot-data` volume.',
        '',
        '## Offline image package',
        '',
        'On a connected machine, pull and save the image for the target architecture:',
        '',
        '```bash',
        'docker pull --platform linux/arm64 ghcr.io/project-zot/zot:v2.1.20',
        'docker save ghcr.io/project-zot/zot:v2.1.20 -o zot-linux-arm64-v2.1.20.tar',
        '```',
        '',
        'Load it on the offline host:',
        '',
        '```bash',
        'docker load -i zot-linux-arm64-v2.1.20.tar',
        '```',
        '',
        '## Application image naming',
        '',
        'Use this registry as the generated operations image prefix, for example:',
        '',
        '```text',
        `${hostname}:5000/${model.name}/<service>:<tag>`,
        '```',
        '',
        'For plain HTTP LAN deployments, configure Docker/containerd on each node to trust the registry as an insecure registry.',
        ''
    ].join('\n');
}

function renderZotEnvExample(hostname) {
    return [
        'ZOT_IMAGE=ghcr.io/project-zot/zot:v2.1.20',
        `ZOT_HOSTNAME=${hostname}`,
        'ZOT_HTTP_PORT=5000',
        ''
    ].join('\n');
}

function renderZotDockerCompose() {
    return [
        'services:',
        '  zot:',
        '    image: ${ZOT_IMAGE:-ghcr.io/project-zot/zot:v2.1.20}',
        '    restart: unless-stopped',
        '    ports:',
        '      - "${ZOT_HTTP_PORT:-5000}:5000"',
        '    volumes:',
        '      - ./config.json:/etc/zot/config.json:ro',
        '      - zot-data:/var/lib/registry',
        '    command:',
        '      - serve',
        '      - /etc/zot/config.json',
        '',
        'volumes:',
        '  zot-data:',
        ''
    ].join('\n');
}

function renderZotConfig() {
    return `${JSON.stringify({
        distSpecVersion: '1.1.0',
        storage: {
            rootDirectory: '/var/lib/registry'
        },
        http: {
            address: '0.0.0.0',
            port: '5000',
            compat: [
                'docker2s2'
            ]
        },
        log: {
            level: 'info'
        }
    }, null, 2)}\n`;
}

module.exports = {
    generateOperationsFiles,
    targets
};
