const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const gen = path.resolve(__dirname, '../../../../gen.sh');
const generator = path.resolve(__dirname, '../../app');
const run = (cwd, ...args) => spawnSync(process.execPath, [gen, generator, ...args], { cwd, encoding: 'utf8' });
const output = (cwd, file) => path.join(cwd, 'docs', 'generated', file);

function fixture(runTest) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'engineering-docs-'));
    try {
        fs.writeFileSync(path.join(cwd, 'codegen-model.json'), JSON.stringify({
            domain: 'SampleSystem',
            contexts: [{ name: 'Work', title: 'Work' }],
            deployments: [{ name: 'WorkService', title: 'Work Service', contexts: [{ name: 'Work' }] }],
        }));
        fs.mkdirSync(path.join(cwd, 'work-service'));
        fs.writeFileSync(path.join(cwd, 'work-service', 'pom.xml'),
            '<project><properties><java.version>21</java.version></properties></project>');
        fs.writeFileSync(path.join(cwd, 'operations.config.json'), JSON.stringify({
            eventStorage: 'axon-server', registry: { host: '192.0.2.12:5000' },
            applications: { 'work-service': { environmentVariables: [{ name: 'DB_PASSWORD', value: 'secret-fixture' }] } },
        }));
        runTest(cwd);
    } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
    }
}

test('docs runs without operations artifacts and consumes manifest facts and reviewed project input', () => fixture((cwd) => {
    fs.writeFileSync(path.join(cwd, 'medol.json'), JSON.stringify({ title: '示例项目', contexts: [{ name: 'Work', title: '工作管理' }] }));
    fs.writeFileSync(path.join(cwd, 'docs-input.json'), JSON.stringify({
        storage: [{ unit: 'work-service', technology: 'PostgreSQL', objects: '工作目录', evidence: '数据库设计/工作目录' }],
    }));
    const result = spawnSync(process.execPath, [
        gen, '--generator=docs', '--language=zh-CN', '--medol-docs=medol.json', '--docs-input=docs-input.json',
    ], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(cwd, 'operations')), false);
    assert.equal(fs.existsSync(path.join(cwd, 'AGENTS.md')), false);
    const json = fs.readFileSync(output(cwd, 'engineering-design.json'), 'utf8');
    const doc = JSON.parse(json);
    assert.equal(doc.title, '示例项目');
    assert(doc.sections[0].rows.some((row) => row.includes('工作管理')));
    assert(doc.sections[1].rows.some((row) => row[1] === 'Java' && row[2] === '21'));
    assert(doc.sections[2].rows.some((row) => row[1] === 'Axon Server' && row[2] === '待确认'));
    assert(doc.sections[2].rows.some((row) => row[1] === 'PostgreSQL' && row[2] === '工作目录'));
    assert.doesNotMatch(json, /192\.0\.2\.12|secret-fixture/);
    assert.match(fs.readFileSync(output(cwd, 'engineering-design.md'), 'utf8'), /## 存储对象清单/);
}));

function writeTemplate(cwd, markerCount) {
    execFileSync('python3', ['-c', `
import sys
from zipfile import ZipFile
main = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
def para(text): return f'<w:p><w:r><w:t>{text}</w:t></w:r></w:p>'
with ZipFile('template.docx','w') as z:
    z.writestr('word/document.xml', f'<w:document xmlns:w="{main}"><w:body>' + para('Manual text')
        + para('{{docs.storage}}') * int(sys.argv[1]) + para('{{docs.technology-stack}}') + '</w:body></w:document>')
    z.writestr('word/styles.xml', 'unchanged')
`, String(markerCount)], { cwd });
}

test('Word fills only the selected marker, preserves package parts and refuses overwrite', () => fixture((cwd) => {
    writeTemplate(cwd, 1);
    const original = fs.readFileSync(path.join(cwd, 'template.docx'));
    const args = ['--word-template=template.docx', '--word-sections=storage'];
    const result = run(cwd, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(path.join(cwd, 'template.docx')), original);
    execFileSync('python3', ['-c', `
import sys
from zipfile import ZipFile
with ZipFile(sys.argv[1]) as z:
    assert z.read('word/styles.xml') == b'unchanged'
    text = z.read('word/document.xml')
    assert b'Manual text' in text and b'{{docs.technology-stack}}' in text
    assert b'{{docs.storage}}' not in text and b'<w:tbl>' in text and b'<w:tblHeader' in text
`, output(cwd, 'engineering-design.docx')], { cwd });
    assert.match(run(cwd, ...args).stderr, /Word output already exists/);
}));

test('Word stops on ambiguous or missing markers before writing output', () => fixture((cwd) => {
    for (const count of [0, 2]) {
        writeTemplate(cwd, count);
        const result = run(cwd, '--word-template=template.docx', '--word-sections=storage');
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, new RegExp(`found ${count}\\.`));
        assert.equal(fs.existsSync(output(cwd, 'engineering-design.docx')), false);
        assert.equal(fs.existsSync(output(cwd, 'engineering-design.json')), false);
    }
}));
