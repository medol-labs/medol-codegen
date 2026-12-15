/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const YeomanGenerator = require('yeoman-generator');
const Generator = YeomanGenerator.default ?? YeomanGenerator;
const { loadGeneratorModel } = require('../../common/core/config-loader');
const { generatorOutputRoot, loadMedolWorkspace } = require('../../common/core/medol-workspace');
const { buildOperationsModel } = require('./operations-model-builder');
const { loadOperationsConfig } = require('./operations-config');
const {obsoleteRancherFiles} = require('./renderers/rancher-renderer');
const { generateOperationsFiles, targets } = require('./operations-generator');

module.exports = class extends Generator {
    constructor(args, opts) {
        super(args, opts);
        this.opts = { ...(opts ?? {}), skipInstall: true };
        this.options.skipInstall = true;
        if (this.env?.options) {
            this.env.options.skipInstall = true;
        }
        this.argument('appname', { type: String, required: false });

        this.workspace = loadMedolWorkspace(this.env.cwd, this.opts);
        const outputRoot = this.opts.outputRoot ?? this.opts.output ?? generatorOutputRoot(this.workspace, 'operations', '.');
        if (outputRoot && outputRoot !== '.') {
            this.destinationRoot(this.destinationPath(outputRoot));
        }
        const loaded = loadGeneratorModel(this.env.cwd, this.opts);
        this.codegenModel = loaded.codegenModel;
    }

    async prompting() {
        const prompts = [];
        if (!this.opts.generatorType && !this.opts.target) {
            prompts.push({
                type: 'list',
                name: 'target',
                message: 'Which operations target should be generated?',
                choices: targets,
                default: 'all'
            });
        }
        if (!this.opts.environment) {
            prompts.push({
                type: 'list',
                name: 'environment',
                message: 'Which operations environment?',
                choices: ['local', 'dev', 'test', 'staging', 'prod'],
                default: 'dev'
            });
        }

        this.answers = {
            target: this.opts.target ?? this.opts.generatorType ?? 'all',
            environment: this.opts.environment ?? 'dev',
            force: this.opts.force ?? true,
            ...(await this.prompt(prompts))
        };
    }

    writing() {
        if (!this.answers.force) {
            this.log('Skipped operations generation.');
            return;
        }
        const target = targets.includes(this.answers.target)
            ? this.answers.target
            : 'all';
        const operationsConfig = loadOperationsConfig(this.env.cwd, this.workspace, this.answers.environment);
        const operationsModel = buildOperationsModel(this.codegenModel, operationsConfig);
        const files = generateOperationsFiles(operationsModel, {
            target,
            environment: this.answers.environment
        });

        if (operationsModel.networkTopology?.sites?.length && ['all', 'docker-compose'].includes(target)) {
            for (const name of ['docker-compose.yml', '.env-example']) {
                this.fs.delete(this.destinationPath(`operations/docker-compose/${this.answers.environment}/${name}`));
            }
        }
        if (['all', 'rancher', 'k3s', 'kubernetes', 'docker-compose'].includes(target)) {
            const previousPath = this.destinationPath(`operations/rancher/${this.answers.environment}/configuration.json`);
            let previous;
            if (this.fs.exists(previousPath)) {
                try { previous = this.fs.readJSON(previousPath); } catch { /* Preserve unrecognized files. */ }
            }
            for (const file of obsoleteRancherFiles(previous, files, this.answers.environment)) this.fs.delete(this.destinationPath(file));
        }
        Object.entries(files).forEach(([file, content]) => {
            this.fs.write(this.destinationPath(file), content);
        });
        require('../../common/core/generation-provenance').writeGenerationSupport(this, 'operations', this.answers);
    }
};
