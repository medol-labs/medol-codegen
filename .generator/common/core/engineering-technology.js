const { existsSync, readFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');

function collectTechnologyStack(project, repositoryRoot) {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(project.name) || !['backend', 'frontend'].includes(project.kind)) return null;
    const manifestName = project.kind === 'backend' ? 'pom.xml' : 'package.json';
    const candidates = [];
    if (project.kind === 'backend') {
        for (const entry of readdirSync(repositoryRoot, { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) {
                candidates.push(join(entry.name, project.name, manifestName));
            }
        }
    }
    candidates.push(join(project.name, manifestName));
    const manifest = candidates.find((candidate) => existsSync(resolve(repositoryRoot, candidate)));
    if (!manifest) return null;
    const source = readFileSync(resolve(repositoryRoot, manifest), 'utf8');
    const technologies = project.kind === 'backend' ? backendTechnologies(source) : frontendTechnologies(JSON.parse(source));
    return { application: project.name, kind: project.kind, manifest, technologies };
}

function backendTechnologies(pom) {
    const element = (source, name) => {
        const open = '<' + name + '>';
        const close = '</' + name + '>';
        const start = source.indexOf(open);
        const end = start < 0 ? -1 : source.indexOf(close, start + open.length);
        return end < 0 ? undefined : source.slice(start + open.length, end).trim();
    };
    const property = (name) => element(pom, name);
    const technologies = [];
    const add = (name, version) => technologies.push({ name, version: version ?? '' });
    for (const [name, key] of [['Java', 'java.version'], ['Kotlin', 'kotlin.version'], ['Axon Framework', 'axon.version']]) {
        const version = property(key);
        if (version) add(name, version);
    }
    const parent = element(pom, 'parent') ?? '';
    if (parent.includes('<artifactId>spring-boot-starter-parent</artifactId>')) add('Spring Boot', element(parent, 'version'));
    if (pom.includes('<artifactId>spring-boot-starter-data-jpa</artifactId>')) add('Spring Data JPA');
    if (pom.includes('<artifactId>spring-boot-starter-security</artifactId>')) add('Spring Security');
    if (pom.includes('<artifactId>spring-cloud-starter-openfeign</artifactId>')) add('Spring Cloud OpenFeign', property('spring-cloud.version'));
    return technologies;
}

function frontendTechnologies(pkg) {
    const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
    const technologies = [
        ['React', 'react'], ['Refine', '@refinedev/core'], ['Vite', 'vite'], ['TypeScript', 'typescript'],
        ['Tailwind CSS', 'tailwindcss'], ['shadcn', 'shadcn'],
    ].filter(([, dependency]) => dependencies[dependency])
        .map(([name, dependency]) => ({ name, version: dependencies[dependency] }));
    if (pkg.packageManager) technologies.push({ name: 'Package manager', version: pkg.packageManager });
    return technologies;
}

function renderTechnologyCollector() {
    return [collectTechnologyStack, backendTechnologies, frontendTechnologies].map(String).join('\n\n');
}

module.exports = { collectTechnologyStack, renderTechnologyCollector };
