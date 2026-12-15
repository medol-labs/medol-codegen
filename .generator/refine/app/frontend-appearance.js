const ejs = require('ejs');
const {createHash} = require('node:crypto');
const fs = require('node:fs');

const hash = text => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const cssBaseline = '.medol/generated-app-css.sha256';
// Before ownership tracking, App.css was copied verbatim by Skeleton.
const legacyCss = '2a3df2aa3d9f6b7405e2801df9705121edae0e6a4d5209ed84b6e57d9c80b502';

function writeAppearance(generator, model, skeleton) {
    const store = generator.fs;
    const target = file => generator.destinationPath(file);
    const template = file => generator.templatePath(file);
    for (const [source, file] of [
        ['branding.ts', 'src/domain/branding.ts'],
        ['theme.css', 'src/domain/styles/theme.css'],
        ['custom.css', 'src/domain/styles/custom.css']
    ]) {
        if (!store.exists(target(file))) store.copy(template(source), target(file));
    }

    const css = target('src/App.css');
    const baseline = target(cssBaseline);
    const defaults = fs.readFileSync(template('root/src/App.css'), 'utf8');
    const defaultHash = hash(defaults);
    const previous = store.exists(baseline) ? store.read(baseline).trim() : legacyCss;
    const current = store.exists(css) ? hash(store.read(css)) : undefined;
    if (current && current !== previous && current !== defaultHash) {
        generator.log('Warning: Keeping local src/App.css. Move overrides into src/domain/styles before restoring the generated stylesheet.');
    } else if (skeleton || !current || current === defaultHash) {
        if (current !== defaultHash) store.write(css, defaults);
        store.write(baseline, defaultHash + '\n');
    }

    if (!skeleton) {
        const provider = 'src/components/refine-ui/theme/theme-provider.tsx';
        const previousProvider = 'fe79a3a159c6947d3d3b31bc7cc2adedc96573ab32b9c8cad3f67141ae76e5dd';
        if (!store.exists(target(provider)) || hash(store.read(target(provider))) === previousProvider) {
            store.copy(template('root/' + provider), target(provider));
        }
        store.copy(template('root/src/lib/app-branding.ts'), target('src/lib/app-branding.ts'));
    }
    const app = target('src/App.tsx');
    if (!skeleton && !store.exists(app)) return;
    const entryBaseline = target('.medol/generated-app-tsx.sha256');
    const entry = fs.readFileSync(template('root/src/App.tsx'), 'utf8');
    const render = appTitleLiteral => ejs.render(entry, {appTitleLiteral});
    const generated = render(JSON.stringify(model.brand.title));
    if (store.exists(app)) {
        const source = store.read(app);
        const currentHash = hash(source);
        const owned = store.exists(entryBaseline) && store.read(entryBaseline).trim() === currentHash;
        if (owned && !skeleton) return;
        if (!owned && currentHash !== hash(generated)) {
            const literal = legacyTitle(source);
            if (!literal) {
                generator.log('Warning: Keeping custom src/App.tsx. Review styles and branding integration in EXTENSIONS.md.');
                return;
            }
            if (literal !== JSON.stringify(model.brand.title)) {
                store.write(app, render(literal));
                generator.log('Warning: Preserved previous App.tsx title. Review it and move local overrides into src/domain/branding.ts.');
                return;
            }
        }
    }
    store.write(app, generated);
    store.write(entryBaseline, hash(generated) + '\n');
}

// Match the last stock entry before ownership tracking, excluding its per-app title.
function legacyTitle(source) {
    const title = source.match(/  const projectTitle = i18nProvider\.translate\("app\.brand\.title", \{\}, ("(?:[^"\\\n]|\\.)*")\);/);
    if (!title) return;
    const legacyHash = '7a7000c4ddc0d2af55d683a43f929b6e33e90fb4068261ee8b5e7ce14346b741';
    if (hash(source.replace(title[0], '')) === legacyHash) return title[1];
}

module.exports = {writeAppearance};
