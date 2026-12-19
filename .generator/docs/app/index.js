const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YeomanGenerator = require('yeoman-generator');
const Generator = YeomanGenerator.default ?? YeomanGenerator;
const { loadGeneratorModel } = require('../../common/core/config-loader');
const { generatorConfig, generatorOutputRoot, loadMedolWorkspace } = require('../../common/core/medol-workspace');
const { buildOperationsModel } = require('../../operations/app/operations-model-builder');
const { resolveOperationsModel } = require('../../operations/app/environment-resolver');
const { loadOperationsConfig } = require('../../operations/app/operations-config');
const { buildEngineeringDocument, renderMarkdown } = require('./engineering-document');
const { buildRequirements } = require('./requirements');
const { buildDocumentation } = require('./documentation');

const generated = 'docs/generated';

module.exports = class extends Generator {
    writing() {
        const cwd = this.env.cwd;
        const workspace = loadMedolWorkspace(cwd, this.options);
        const settings = generatorConfig(workspace, 'docs');
        const options = { ...settings, ...this.options };
        const output = path.resolve(cwd, options.outputRoot ?? options.output ?? generatorOutputRoot(workspace, 'docs'));
        const { codegenModel, rawCodegenModel } = loadGeneratorModel(cwd, options);
        const mode = options.mode ?? 'engineering';
        if (mode === 'documentation') {
            const files = buildDocumentation(rawCodegenModel ?? codegenModel, {
                language: options.language, kinds: options.kinds, translations: codegenModel.translations
            });
            for (const [name, content] of Object.entries(files)) {
                this.fs.write(path.join(output, generated, name), content);
            }
            return;
        }
        if (options.kinds != null) throw new Error('docs.kinds requires mode: documentation');
        if (!['engineering', 'requirements', 'all'].includes(mode)) throw new Error('Invalid docs mode: ' + mode);
        if (mode !== 'engineering') {
            const {document, markdown} = buildRequirements(rawCodegenModel ?? codegenModel, options.language, codegenModel.translations);
            this.fs.write(path.join(output, generated, 'requirements.json'), JSON.stringify(document, null, 2) + '\n');
            this.fs.write(path.join(output, generated, 'requirements.md'), markdown);
            if (mode === 'requirements') return;
        }
        const environment = options.environment ?? 'dev';
        const baseOperations = buildOperationsModel(codegenModel, loadOperationsConfig(cwd, workspace, environment));
        const operations = baseOperations.environments.some((entry) => entry.name === environment)
            ? resolveOperationsModel(baseOperations, environment) : baseOperations;
        const readJson = (file) => file ? JSON.parse(fs.readFileSync(path.resolve(cwd, file), 'utf8')) : {};
        const document = buildEngineeringDocument(operations, {
            root: cwd,
            environment,
            language: options.language ?? 'en-US',
            translations: codegenModel.translations,
            input: readJson(options.docsInput ?? options.input),
            medol: readJson(options.medolDocs),
        });
        const json = `${JSON.stringify(document, null, 2)}\n`;
        const word = options.wordTemplate ?? options.word?.template;
        let wordOutput;
        let wordContent;
        if (word) {
            const requested = options.wordSections ?? options.word?.sections;
            const sections = Array.isArray(requested) ? requested : String(requested ?? '').split(',').map((id) => id.trim()).filter(Boolean);
            if (!sections.length) throw new Error('Word rendering requires explicit --word-sections.');
            const filename = options.wordOutput ?? options.word?.output ?? 'engineering-design.docx';
            if (typeof filename !== 'string' || /[/\\\x00-\x1f]/.test(filename) ||
                path.extname(filename).toLowerCase() !== '.docx') {
                throw new Error('Word output must be a .docx filename within docs/generated.');
            }
            wordOutput = path.join(output, generated, filename);
            if (fs.existsSync(wordOutput)) throw new Error(`Word output already exists: ${wordOutput}`);
            const result = spawnSync(options.python ?? 'python3', [
                path.join(__dirname, 'render-word.py'), path.resolve(cwd, word), ...sections,
            ], { input: json, maxBuffer: 64 * 1024 * 1024 });
            if (result.error) throw new Error(`Cannot execute Word renderer: ${result.error.message}`);
            if (result.status !== 0) throw new Error(result.stderr.toString().trim() || 'Word rendering failed.');
            wordContent = result.stdout;
        }
        this.fs.write(path.join(output, generated, 'engineering-design.json'), json);
        this.fs.write(path.join(output, generated, 'engineering-design.md'), renderMarkdown(document));
        if (wordContent) this.fs.write(wordOutput, wordContent);
    }
};
