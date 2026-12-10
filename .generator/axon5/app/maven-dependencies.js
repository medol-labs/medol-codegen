const generatedStart = '<!-- MEDOL generated dependencies: begin -->';
const generatedEnd = '<!-- MEDOL generated dependencies: end -->';

function directDependencies(pom) {
    const stack = [];
    let start;
    // Follow the XML nesting so dependency management, profiles, and plugins
    // are never confused with the application's direct dependencies.
    for (const tag of pom.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/?([\w:.-]+)(?:\s+[^<>]*?)?\s*\/?>/g)) {
        const [xml, qualifiedName] = tag;
        if (!qualifiedName) continue;
        const name = qualifiedName.split(':').at(-1);
        if (xml.startsWith('</')) {
            if (name === 'dependencies' && stack.join('/') === 'project/dependencies') {
                return {start, end: tag.index, contents: pom.slice(start, tag.index)};
            }
            stack.pop();
        } else if (name === 'dependencies' && stack.join('/') === 'project') {
            if (xml.endsWith('/>')) return undefined;
            start = tag.index + xml.length;
            stack.push(name);
        } else if (!xml.endsWith('/>')) {
            stack.push(name);
        }
    }
    return undefined;
}

function dependencyEntries(contents) {
    const withoutComments = contents.replace(/<!--[\s\S]*?-->/g, (comment) => ' '.repeat(comment.length));
    return Array.from(withoutComments.matchAll(/<dependency\s*>[\s\S]*?<\/dependency\s*>/g), (match) => {
        const [xml] = match;
        const fields = {};
        for (const [, name, value] of xml.matchAll(/<(groupId|artifactId|type|classifier)>\s*([^<]*?)\s*<\/\1>/g)) {
            fields[name] ??= value;
        }
        const {groupId, artifactId, type = 'jar', classifier = ''} = fields;
        return {
            key: `${groupId}:${artifactId}:${type}:${classifier}`,
            canonical: xml.replace(/>\s+</g, '><'),
            start: match.index,
            end: match.index + xml.length
        };
    });
}

function trimBlankLines(text) {
    return text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
}

function businessDependencies(previous, generatedEntries, moduleName) {
    const start = previous.indexOf(generatedStart);
    const end = previous.indexOf(generatedEnd);
    if (start !== -1 || end !== -1) {
        if (start < 0 || end < start || previous.lastIndexOf(generatedStart) !== start
            || previous.lastIndexOf(generatedEnd) !== end) {
            throw new Error(`Invalid MEDOL dependency markers in ${moduleName}/pom.xml`);
        }
        return previous.slice(0, start) + previous.slice(end + generatedEnd.length);
    }

    // Migrate old, unmarked POMs. Only exact template declarations can be
    // classified as generated without guessing who owns a custom version.
    let business = previous;
    for (const dependency of dependencyEntries(previous).reverse()) {
        const generated = generatedEntries.get(dependency.key);
        if (!generated) continue;
        if (dependency.canonical !== generated.canonical) {
            throw new Error(`Conflicting Maven dependency ${dependency.key} in ${moduleName}/pom.xml. Resolve the legacy declaration before regenerating.`);
        }
        business = business.slice(0, dependency.start) + business.slice(dependency.end);
    }
    return business;
}

function preserveBusinessMavenDependencies(generatedPom, previousPom, moduleName) {
    const previous = directDependencies(previousPom);
    if (!previous) return generatedPom;
    const generated = directDependencies(generatedPom);
    const generatedEntries = new Map(dependencyEntries(generated.contents).map((entry) => [entry.key, entry]));
    const business = trimBlankLines(businessDependencies(previous.contents, generatedEntries, moduleName));
    const seen = new Set(generatedEntries.keys());
    for (const dependency of dependencyEntries(business)) {
        if (seen.has(dependency.key)) {
            throw new Error(`Conflicting Maven dependency ${dependency.key} in ${moduleName}/pom.xml. Keep one direct dependency declaration.`);
        }
        seen.add(dependency.key);
    }
    if (!business.trim()) return generatedPom;

    const next = `${generated.contents.trimEnd()}\n${business}\n    `;
    return generatedPom.slice(0, generated.start) + next + generatedPom.slice(generated.end);
}

module.exports = {preserveBusinessMavenDependencies};
