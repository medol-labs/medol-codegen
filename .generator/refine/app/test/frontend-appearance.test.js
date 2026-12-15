const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {writeAppearance} = require('../frontend-appearance');

async function fixture() {
    const {create} = await import('mem-fs');
    const {create: editor} = await import('mem-fs-editor');
    const fs = editor(create());
    const warnings = [];
    const generator = {
        fs, log: message => warnings.push(message),
        templatePath: file => path.resolve(__dirname, '../templates', file),
        destinationPath: file => path.resolve(__dirname, 'appearance-output', file)
    };
    return {generator, warnings, fs};
}

test('appearance survives skeleton and incremental passes', async () => {
    const {generator, warnings, fs} = await fixture();
    const target = generator.destinationPath;
    writeAppearance(generator, {brand: {title: 'Example'}}, true);
    const custom = ['src/domain/styles/theme.css', 'src/domain/styles/custom.css',
        'src/domain/branding.ts', 'src/App.css', 'src/App.tsx'];
    for (const file of custom) {
        assert.ok(fs.exists(target(file)));
        fs.write(target(file), 'local ' + file);
    }
    for (const skeleton of [false, true]) {
        writeAppearance(generator, {brand: {title: 'Example'}}, skeleton);
        for (const file of custom) assert.equal(fs.read(target(file)), 'local ' + file);
    }
    assert.match(warnings[0], /Keeping local src\/App.css/);
});

test('incremental migration recognizes only the previous stock App entry', async () => {
    const {generator, warnings, fs} = await fixture();
    const app = generator.destinationPath('src/App.tsx');
    const template = fs.read(generator.templatePath('root/src/App.tsx'));
    const old = template.replace(/^import .*app-branding.*\n|^import .*domain\/styles.*\n|^  useEffect\(applyBrowserBrand.*\n/gm, '')
        .replace('appBrand.title ?? ', '').replace('appBrand.logo || ', '')
        .replace(' defaultTheme={appBrand.defaultTheme}', '').replace('<%- appTitleLiteral %>', '"Legacy"');
    fs.write(app, old + '// local');
    const run = () => writeAppearance(generator, {brand: {title: 'Example'}}, false);
    run();
    assert.equal(fs.read(app), old + '// local');
    assert.match(warnings.at(-1), /Keeping custom/);
    fs.write(app, old);
    run();
    run();
    assert.equal(fs.read(app), template.replace('<%- appTitleLiteral %>', '"Legacy"'));
});

test('Skeleton updates owned titles and keeps edited entry points', async () => {
    const {generator, fs} = await fixture();
    const app = generator.destinationPath('src/App.tsx');
    const run = title => writeAppearance(generator, {brand: {title}}, true);
    run('Initial');
    run('Updated');
    assert.match(fs.read(app), /"Updated"/);
    const local = fs.read(app).replace('"Updated"', '"Custom"');
    fs.write(app, local);
    run('Next');
    assert.equal(fs.read(app), local);
});
