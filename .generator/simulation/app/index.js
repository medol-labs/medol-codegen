/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const YeomanGenerator = require('yeoman-generator');
const Generator = YeomanGenerator.default ?? YeomanGenerator;
const { loadGeneratorModel } = require('../../common/core/config-loader');
const { generatorOutputRoot, loadMedolWorkspace } = require('../../common/core/medol-workspace');
const { buildSimulationModel } = require('./simulation-model-builder');
const { loadSimulationConfig } = require('./simulation-config');
const { generateSimulationFiles, targets } = require('./simulation-generator');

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
        const outputRoot = this.opts.outputRoot ?? this.opts.output ?? this.opts.root ?? generatorOutputRoot(this.workspace, 'simulation');
        if (outputRoot && outputRoot !== '.') {
            this.destinationRoot(this.destinationPath(outputRoot));
        }
        const loaded = loadGeneratorModel(this.env.cwd, this.opts);
        this.codegenModel = loaded.codegenModel;
        this.rawCodegenModel = loaded.rawCodegenModel;
        this.simulationConfig = loadSimulationConfig(this.env.cwd);
    }

    async prompting() {
        const prompts = [];
        if (!this.opts.generatorType && !this.opts.target) {
            prompts.push({
                type: 'list',
                name: 'target',
                message: 'Which simulation target should be generated?',
                choices: targets,
                default: 'all'
            });
        }

        this.answers = {
            target: this.opts.target ?? this.opts.generatorType ?? 'all',
            force: this.opts.force ?? true,
            ...(await this.prompt(prompts))
        };
    }

    async writing() {
        if (!this.answers.force) {
            this.log('Skipped simulation generation.');
            return;
        }
        const simulationModel = buildSimulationModel(this.codegenModel, this.simulationConfig);
        const files = generateSimulationFiles(simulationModel, {
            target: this.answers.target,
            root: '.'
        });

        const journey = this.simulationConfig.journey;
        if (journey && ['all', 'service', 'runtime'].includes(this.answers.target)) {
            const {loadJourneyUpdate, previewJourneyUpdate, journeyUpdateArtifacts} = await import('./journey-adoption.mjs');
            if (!this.rawCodegenModel) throw new Error('Journey adoption requires a MEDOL codegen model');
            const store = this.destinationPath('cases/journeys');
            const entries = loadJourneyUpdate(journey, this.env.cwd, this.rawCodegenModel);
            const preview = previewJourneyUpdate(store, entries);
            for (const change of preview.changes) {
                this.log(`Journey ${change.id}@${change.version}: ${change.result}${change.error ? ' - ' + change.error : ''}`);
            }
            if (preview.changes.some(change => change.current && (change.result !== 'unchanged'
                || change.parameterSets?.some(set => set.result === 'new')))) {
                throw new Error('Use journey-adoption.mjs preview and adopt to switch an installed journey version');
            }
            for (const [file, artifact] of journeyUpdateArtifacts(store, entries, preview)) {
                files['cases/journeys/' + file] = JSON.stringify(artifact, null, 2) + '\n';
            }
        }

        Object.entries(files).forEach(([file, content]) => {
            this.fs.write(this.destinationPath(file), content);
        });
    }
};
