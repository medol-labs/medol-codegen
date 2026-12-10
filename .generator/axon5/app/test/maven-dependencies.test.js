const assert = require('node:assert/strict');
const test = require('node:test');
const {preserveBusinessMavenDependencies} = require('../maven-dependencies');

const start = '        <!-- MEDOL generated dependencies: begin -->';
const end = '        <!-- MEDOL generated dependencies: end -->';
const generated = '        <dependency><groupId>org.example</groupId><artifactId>platform</artifactId><version>2</version></dependency>';
const csv = `        <!-- Used by the business CSV adapter. -->
        <dependency>
            <groupId>org.apache.commons</groupId>
            <artifactId>commons-csv</artifactId>
            <version>1.8</version>
            <scope>runtime</scope>
            <exclusions>
                <exclusion><groupId>org.example</groupId><artifactId>optional</artifactId></exclusion>
            </exclusions>
        </dependency>`;

function pom(...direct) {
    return `<project>
    <dependencyManagement>
        <dependencies>
            <dependency><groupId>org.apache.commons</groupId><artifactId>commons-csv</artifactId><version>9</version></dependency>
        </dependencies>
    </dependencyManagement>
    <dependencies>
${direct.join('\n')}
    </dependencies>
    <build>
        <plugins><plugin><dependencies>
            <dependency><groupId>org.example</groupId><artifactId>build-only</artifactId></dependency>
        </dependencies></plugin></plugins>
    </build>
</project>
`;
}

const fresh = pom(start, generated, end);
const preserve = (next, previous) => preserveBusinessMavenDependencies(next, previous, 'example-worker');

test('migrates an unmarked application POM and keeps business dependencies', () => {
    // Old POMs may use different indentation from the generated template.
    const legacy = pom(generated, csv).replace(/^    <dependencies>/m, '  <dependencies>');
    const output = preserve(fresh, legacy);
    assert.match(output, /<\/dependencyManagement>\s+<dependencies>[\s\S]*<artifactId>commons-csv<\/artifactId>\s+<version>1.8<\/version>/);
    assert.match(output, /<scope>runtime<\/scope>/);
    assert.match(output, /<artifactId>optional<\/artifactId>/);
    assert.equal(output.match(/<artifactId>platform<\/artifactId>/g).length, 1);
    assert.equal(preserve(fresh, output), output);
});

test('updates generated versions and removes obsolete generated dependencies', () => {
    const obsolete = generated.replace('platform', 'obsolete');
    const previous = pom(start, generated.replace('<version>2', '<version>1'), obsolete, end, csv);
    const output = preserve(fresh, previous);
    assert.equal(output, pom(start, generated, end, csv));
});

test('rejects a business declaration colliding with a generated dependency', () => {
    assert.throws(() => preserve(fresh, pom(start, end, generated)),
        /Conflicting Maven dependency org.example:platform:jar: in example-worker\/pom.xml/);
});

test('rejects legacy conflicts whose ownership cannot be inferred', () => {
    assert.throws(() => preserve(fresh, pom(generated.replace('<version>2', '<version>1'))),
        /Resolve the legacy declaration before regenerating/);
});

test('does not migrate dependencies owned by a BOM or plugin', () => {
    assert.equal(preserve(fresh, pom(generated)), fresh);
});

test('rejects broken ownership markers', () => {
    assert.throws(() => preserve(fresh, pom(start, generated, csv)), /Invalid MEDOL dependency markers/);
});
