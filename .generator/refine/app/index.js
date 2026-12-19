/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const YeomanGenerator = require('yeoman-generator');
const Generator = YeomanGenerator.default ?? YeomanGenerator;
var path = require('path');
const fs = require('fs');
const {writeAppearance} = require('./frontend-appearance');
const {writePackage, writeBuildConfig, managedFiles, refreshLock} = require('./frontend-package');
const {loadGeneratorModel} = require("../../common/core/config-loader");
const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const {generatorOutputRoot, loadMedolWorkspace} = require("../../common/core/medol-workspace");
const {
    buildFrontendModel,
    buildDomainModel,
    buildFrontendApplicationChoices,
    buildCommandChoices,
    normalizeSelectedCommands
} = require('./model-builder');

let config = {};
let codegenModel = {};
const GENERATED_MARKER = '// Generated from config.json by the refine generator.';

function logGenerationWarnings(generator, warnings = []) {
    [...new Set(warnings)].forEach((warning) => generator.log(`Warning: ${warning}`));
}

function withExternalDictionaryI18n(model, cwd) {
    const dictionaryFile = path.join(cwd, 'dictionary-init', 'dictionaries.json');
    if (!fs.existsSync(dictionaryFile)) {
        return model;
    }
    try {
        const dictionarySource = JSON.parse(fs.readFileSync(dictionaryFile, 'utf8'));
        const dictionaries = Array.isArray(dictionarySource?.dictionaries)
            ? dictionarySource.dictionaries
            : [];
        if (dictionaries.length === 0) {
            return model;
        }
        return {
            ...model,
            i18n: {
                ...(model.i18n ?? {}),
                dictionaries: [
                    ...((model.i18n?.dictionaries ?? model.dictionaries ?? [])),
                    ...dictionaries
                ]
            }
        };
    } catch (error) {
        throw new Error(`Failed to load dictionary i18n source from ${dictionaryFile}: ${error.message}`);
    }
}

function toDisplayName(value) {
    const normalized = `${value ?? ''}`
        .replace(/[_-]+/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .trim()
        .replace(/\s+/g, ' ');

    if (!normalized) {
        return 'Medol Domain';
    }

    return normalized.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function toKebab(value) {
    return `${value ?? ''}`
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase() || 'medol-console';
}

function normalizeFrontendApplicationName(value) {
    return `${value ?? ''}`.replace(/[^a-zA-Z0-9]+/g, '').toLowerCase();
}

function frontendApplicationFor(model, frontendApp) {
    if (!frontendApp || `${frontendApp}` === '__all__') {
        return undefined;
    }
    const normalized = normalizeFrontendApplicationName(frontendApp);
    return (model.frontendApplications ?? []).find((application) => {
        return [application.name, application.title]
            .filter(Boolean)
            .some((value) => normalizeFrontendApplicationName(value) === normalized);
    });
}

function defaultFrontendOutputRoot(model, frontendApp) {
    const application = frontendApplicationFor(model, frontendApp);
    if (!application) {
        return undefined;
    }
    return toKebab(application.name ?? application.title);
}

function frontendApplicationsForSelection(model, frontendApp) {
    const applications = (model.frontendApplications ?? []).filter((application) => application?.name);
    if (`${frontendApp ?? ''}` === '__all__' && applications.length > 0) {
        return applications.map((application) => application.name);
    }
    const application = frontendApplicationFor(model, frontendApp);
    if (application?.name) {
        return [application.name];
    }
    return [undefined];
}

const RefineGenerator = class extends Generator {

    constructor(args, opts) {
        super(args, opts);
        // Disable Yeoman's automatic install independently of the requested lockfile policy.
        this.skipLockRefresh = Boolean(opts?.skipInstall);
        this.pendingLocks = new Set();
        this.opts = { ...(opts ?? {}), skipInstall: true };
        // An explicit empty selection is a read-only console, never a prompt for all commands.
        if (this.opts.commands === '') this.opts.commands = [];
        this.options.skipInstall = true;
        if (this.env?.options) {
            this.env.options.skipInstall = true;
        }
        this.argument('appname', { type: String, required: false });

        this.workspace = loadMedolWorkspace(this.env.cwd, this.opts);
        const i18n = this.workspace.config.generators?.refine?.i18n ?? {};
        const mode = process.env.CODEGEN_UI_I18N;
        if (mode && mode !== 'off' && mode !== 'on') throw new Error('CODEGEN_UI_I18N must be on or off.');
        this.i18nOptions = {
            ...i18n,
            enabled: mode ? mode === 'on' : i18n.enabled,
            locale: process.env.CODEGEN_UI_LOCALE ?? i18n.locale
        };
        for (const key of ['locale', 'defaultLocale']) {
            const locale = this.i18nOptions[key];
            if (locale !== undefined) {
                if (typeof locale !== 'string' || !locale.trim()) throw new Error(`Refine i18n ${key} must be a language tag.`);
                this.i18nOptions[key] = Intl.getCanonicalLocales(locale)[0];
            }
        }
        const loaded = loadGeneratorModel(this.env.cwd, { ...this.opts, skipTranslations: this.i18nOptions.enabled === false });
        config = loaded.config;
        codegenModel = hasBuiltinCapability(loaded.codegenModel, 'DictionaryMaintenance')
            ? withExternalDictionaryI18n(loaded.codegenModel, this.env.cwd)
            : loaded.codegenModel;

        const outputRoot = this._resolveOutputRoot();
        if (outputRoot && outputRoot !== '.') {
            this.destinationRoot(this.destinationPath(outputRoot));
        }
    }

    async prompting() {
        const prompts = [];
        const frontendApplicationChoices = buildFrontendApplicationChoices(codegenModel);
        const configuredFrontendApp = this.opts.frontendApp
            ?? this.opts.frontendApplication
            ?? process.env.CODEGEN_FRONTEND_APP;
        const commandChoices = buildCommandChoices(codegenModel);

        if (!this.opts.generatorType) {
            prompts.push({
                type: 'list',
                name: 'generatorType',
                message: 'What frontend code should be generated?',
                choices: ['Skeleton', 'all', 'resources', 'router', 'pages'],
                default: 'Skeleton'
            });
        }

        if (!configuredFrontendApp && frontendApplicationChoices.length > 0) {
            prompts.push({
                type: 'list',
                name: 'frontendApp',
                message: 'Which frontend application should be generated?',
                choices: [
                    { name: 'All frontend applications', value: '__all__' },
                    ...frontendApplicationChoices
                ],
                default: '__all__',
                when: () => frontendApplicationChoices.length > 1
            });
        }

        if (!this.opts.commands && !this.opts.allCommands) {
            prompts.push({
                type: 'checkbox',
                name: 'commands',
                loop: false,
                message: 'Choose Commands to generate?',
                choices: commandChoices,
                default: commandChoices.map((choice) => choice.value),
                when: (answers) => {
                    const generatorType = answers.generatorType ?? this.opts.generatorType ?? 'all';
                    return generatorType !== 'Skeleton' && commandChoices.length > 0;
                }
            });
        }

        this.answers = {
            generatorType: this.opts.generatorType ?? 'all',
            force: this.opts.force ?? true,
            commands: this.opts.commands,
            allCommands: this.opts.allCommands,
            frontendApp: configuredFrontendApp ?? (frontendApplicationChoices.length === 1 ? frontendApplicationChoices[0].value : undefined),
            ...(await this.prompt(prompts))
        };

        this._applyFrontendDestinationRoot(this.answers.frontendApp);
    }

    writing() {
        if (!this.answers.force) {
            this.log('Skipped refine generation.');
            return;
        }

        const frontendApps = frontendApplicationsForSelection(codegenModel, this.answers.frontendApp);
        this._assertCanWriteFrontendApplications(frontendApps);
        frontendApps.forEach((frontendApp) => {
            this._withFrontendDestinationRoot(frontendApp, () => {
                this._writeFrontendApplication(frontendApp);
                require('../../common/core/generation-provenance').writeGenerationSupport(this, 'refine', {...this.answers, frontendApp});
            });
        });
    }

    end() {
        // Yeoman has flushed all applications and resolved file conflicts at this point.
        for (const root of this.pendingLocks) refreshLock(root);
    }

    _writeFrontendApplication(frontendApp) {
        if (this.opts.withSkeleton && this.answers.generatorType === 'all') {
            this._writeSkeleton(frontendApp);
        }
        if (this.answers.generatorType === 'Skeleton') {
            this._writeSkeleton(frontendApp);
            const model = buildFrontendModel(codegenModel, undefined, { frontendApp, i18n: this.i18nOptions });
            logGenerationWarnings(this, model.generationWarnings);
            require('./ai-capability-model').writeCapabilities(this, model.frontendSource, model);
            this._writeDomainModel(buildDomainModel(model.frontendSource), model.resources);
            this._writeI18n(model.i18n);
            this._writeExtensionManifest(model);
            return;
        }

        const selectedCommandKeys = this.answers.allCommands
            ? undefined
            : normalizeSelectedCommands(this.answers.commands);
        const model = buildFrontendModel(codegenModel, selectedCommandKeys, { frontendApp, i18n: this.i18nOptions });
        logGenerationWarnings(this, model.generationWarnings);
        writeAppearance(this, model, false);
        writePackage(this, model, false);
        this._writeFrameworkComponents(model);
        require('./ai-capability-model').writeCapabilities(this, model.frontendSource, model);
        this._writeDomainModel(buildDomainModel(model.frontendSource), model.resources);
        this._writeI18n(model.i18n);
        this._writeExtensionManifest(model);
        this._writeComposition(model);

        if (this.answers.generatorType === 'all' || this.answers.generatorType === 'resources') {
            this._writeResources(model);
        }

        if (this.answers.generatorType === 'all' || this.answers.generatorType === 'router') {
            this._writeRouter(model);
        }

        if (this.answers.generatorType === 'all' || this.answers.generatorType === 'pages') {
            this._cleanupGeneratedPages(model.resources);
            model.resources.forEach((resource) => this._writePages(resource));
        }
    }

    _writeResources(model) {
        this._deleteGeneratedFile(this.destinationPath('./src/contexts/resources.tsx'));
        this.fs.copyTpl(
            this.templatePath('src/providers/resources.tsx.tpl'),
            this.destinationPath('./src/contexts/resources.tsx'),
            model
        );
    }

    _writeRouter(model) {
        this._deleteGeneratedFile(this.destinationPath('./src/contexts/routes.tsx'));
        this.fs.copyTpl(
            this.templatePath('src/providers/app-router.tsx.tpl'),
            this.destinationPath('./src/contexts/routes.tsx'),
            model
        );
    }

    _writePages(resource) {
        const basePath = `./src/contexts/${resource.pagePath}`;

        this.fs.copyTpl(
            this.templatePath('src/pages/index.ts.tpl'),
            this.destinationPath(`${basePath}/index.ts`),
            { resource }
        );
        if (resource.canList) {
            this.fs.copyTpl(
                this.templatePath('src/pages/list.tsx.tpl'),
                this.destinationPath(`./src/contexts/${resource.listPagePath}/${resource.listFile}.tsx`),
                { resource }
            );
        }
        this.fs.copyTpl(
            this.templatePath('src/pages/show.tsx.tpl'),
            this.destinationPath(`./src/contexts/${resource.showPagePath}/${resource.showFile}.tsx`),
            { resource }
        );

        if (resource.createCommand?.requiresPage) {
            this.fs.copyTpl(
                this.templatePath('src/pages/command-form.tsx.tpl'),
                this.destinationPath(`./src/contexts/${resource.createCommand.pagePath}/${resource.createCommand.file}.tsx`),
                { resource, command: resource.createCommand }
            );
        }

        if (resource.deleteCommand?.requiresPage) {
            this.fs.copyTpl(
                this.templatePath('src/pages/command-form.tsx.tpl'),
                this.destinationPath(`./src/contexts/${resource.deleteCommand.pagePath}/${resource.deleteCommand.file}.tsx`),
                { resource, command: resource.deleteCommand }
            );
        }

        resource.itemCommands.filter((command) => command.requiresPage).forEach((command) => {
            this.fs.copyTpl(
                this.templatePath('src/pages/command-form.tsx.tpl'),
                this.destinationPath(`./src/contexts/${command.pagePath}/${command.file}.tsx`),
                { resource, command }
            );
        });
    }

    _cleanupGeneratedPages(resources) {
        this._deleteGeneratedFiles(this.destinationPath('./src/contexts/pages'));

        const contextsRoot = this.destinationPath('./src/contexts');
        if (!fs.existsSync(contextsRoot)) {
            return;
        }

        for (const contextEntry of fs.readdirSync(contextsRoot, { withFileTypes: true })) {
            if (!contextEntry.isDirectory()) {
                continue;
            }

            const slicesRoot = path.join(contextsRoot, contextEntry.name, 'slices');
            this._deleteGeneratedFiles(slicesRoot);
            this._deleteEmptyDirectories(slicesRoot);

            const readModelsRoot = path.join(contextsRoot, contextEntry.name, 'read-models');
            this._deleteGeneratedFiles(readModelsRoot);
            this._deleteEmptyDirectories(readModelsRoot);
        }
    }

    _expectedPageFiles(resource) {
        const files = new Set(['index.ts', 'show.tsx']);
        if (resource.canList) {
            files.add('list.tsx');
        }
        if (resource.createCommand?.requiresPage) {
            files.add(`${resource.createCommand.file}.tsx`);
        }
        if (resource.deleteCommand?.requiresPage) {
            files.add(`${resource.deleteCommand.file}.tsx`);
        }
        resource.itemCommands
            .filter((command) => command.requiresPage)
            .forEach((command) => files.add(`${command.file}.tsx`));
        return files;
    }

    _deleteGeneratedFiles(directory) {
        if (!fs.existsSync(directory)) {
            return;
        }

        for (const file of fs.readdirSync(directory)) {
            const filePath = path.join(directory, file);
            const stat = fs.statSync(filePath);
            if (stat.isDirectory()) {
                this._deleteGeneratedFiles(filePath);
                this._deleteEmptyDirectory(filePath);
            } else if ((file.endsWith('.ts') || file.endsWith('.tsx')) && this._isGeneratedFile(filePath)) {
                fs.rmSync(filePath, { force: true });
            }
        }
    }

    _deleteEmptyDirectory(directory) {
        if (fs.existsSync(directory) && fs.readdirSync(directory).length === 0) {
            fs.rmdirSync(directory);
        }
    }

    _deleteEmptyDirectories(directory) {
        if (!fs.existsSync(directory)) {
            return;
        }

        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                this._deleteEmptyDirectories(path.join(directory, entry.name));
            }
        }

        this._deleteEmptyDirectory(directory);
    }

    _isGeneratedFile(filePath) {
        try {
            return fs.readFileSync(filePath, 'utf8').startsWith(GENERATED_MARKER);
        } catch {
            return false;
        }
    }

    _deleteGeneratedFile(filePath) {
        if (fs.existsSync(filePath) && this._isGeneratedFile(filePath)) {
            fs.rmSync(filePath, { force: true });
        }
    }

    _writeDomainModel(model, resources) {
        const queries = Object.fromEntries(resources.filter(r => r.queryPermission).map(r => [r.name, r.queryPermission]));
        this.fs.write(this.destinationPath('./src/contexts/domain/query-permissions.ts'),
            `export const queryPermissions: Readonly<Record<string, string>> = ${JSON.stringify(queries, null, 2)};\n`);
        this.fs.copyTpl(
            this.templatePath('src/domain/value-types.ts.tpl'),
            this.destinationPath('./src/contexts/domain/value-types.ts'),
            model
        );
        this.fs.copyTpl(
            this.templatePath('src/domain/schemas.ts.tpl'),
            this.destinationPath('./src/contexts/domain/schemas.ts'),
            model
        );
    }

    _writeI18n(model) {
        this.fs.copyTpl(
            this.templatePath('src/i18n/messages.ts.tpl'),
            this.destinationPath('./src/contexts/i18n/messages.ts'),
            model
        );
    }

    _writeExtensionManifest(model) {
        this.fs.copyTpl(
            this.templatePath('EXTENSIONS.md.tpl'),
            this.destinationPath('./EXTENSIONS.md'),
            buildExtensionManifestModel(model)
        );
    }

    _writeComposition(model) {
        const customCompositionPath = this.destinationPath('./src/app/composition/composition.custom.ts');
        if (!fs.existsSync(customCompositionPath)) {
            this.fs.copy(
                this.templatePath('composition.custom.ts'),
                customCompositionPath
            );
        }
        this.fs.copy(
            this.templatePath('composition.resolved.ts'),
            this.destinationPath('./src/app/composition/composition.resolved.ts')
        );
        this._deleteGeneratedFile(this.destinationPath('./src/app/composition/composition.generated.ts'));
        this.fs.copyTpl(
            this.templatePath('src/app/composition/composition.generated.ts.tpl'),
            this.destinationPath('./src/app/composition/composition.generated.ts'),
            buildExtensionManifestModel(model)
        );
    }

    _writeFrameworkComponents(model) {
        for (const file of ['index.ts', 'command-execution.ts']) {
            this.fs.copy(this.templatePath('root/src/platform/composition/' + file), this.destinationPath('src/platform/composition/' + file));
        }
        this._writeTenantRuntime(model);
        this._writeOptionalFeatures(model);
        this.fs.copy(
            this.templatePath('root/src/components/refine-ui/fields/copyable-text.tsx'),
            this.destinationPath('./src/components/refine-ui/fields/copyable-text.tsx')
        );
        this.fs.copy(
            this.templatePath('root/src/components/download/file-download.tsx'),
            this.destinationPath('./src/components/download/file-download.tsx')
        );
        this.fs.copy(
            this.templatePath('root/src/components/refine-ui/buttons/command.tsx'),
            this.destinationPath('./src/components/refine-ui/buttons/command.tsx')
        );
        this.fs.copy(
            this.templatePath('root/src/hooks/command/useCommandButton.ts'),
            this.destinationPath('./src/hooks/command/useCommandButton.ts')
        );
        this.fs.copy(
            this.templatePath('root/src/hooks/command/useCommandForm.ts'),
            this.destinationPath('./src/hooks/command/useCommandForm.ts')
        );
        for (const file of ['command-provider.ts', 'interaction.ts', 'interaction-core.ts', 'permify-access-control-provider.ts']) {
            this.fs.copy(this.templatePath('root/src/providers/' + file), this.destinationPath('./src/providers/' + file));
        }
        this.fs.copy(
            this.templatePath('root/src/lib/problem-detail.ts'),
            this.destinationPath('./src/lib/problem-detail.ts')
        );
        this.fs.copy(
            this.templatePath('root/src/lib/dictionary-i18n.ts'),
            this.destinationPath('./src/lib/dictionary-i18n.ts')
        );
        this.fs.copy(
            this.templatePath('root/src/components/refine-ui/form/resource-select.tsx'),
            this.destinationPath('./src/components/refine-ui/form/resource-select.tsx')
        );
    }

    _writeOptionalFeatures(model) {
        for (const file of ['src/providers/app-router.tsx', 'src/components/refine-ui/layout/layout.tsx', 'docker-entrypoint.d/40-runtime-config.sh']) {
            this.fs.copyTpl(this.templatePath('root/' + file), this.destinationPath(file), model);
        }
        for (const [template, path, enabled] of [
            ['iam/profile.tsx', 'src/pages/account/profile.tsx', model.iamProfileEnabled],
            ['iam/admin-setup.tsx', 'src/pages/setup/admin.tsx', model.iamEnabled],
            ['iam/admin-setup-form.tsx', 'src/components/refine-ui/form/admin-setup-form.tsx', model.iamEnabled],
            ['iam/use-admin-setup-status.ts', 'src/hooks/use-admin-setup-status.ts', model.iamEnabled],
            ['iam/portal.tsx', 'src/pages/sso/portal.tsx', model.iamEnabled],
            ['report-panel.tsx', 'src/components/reporting/report-panel.tsx', model.reportingEnabled]
        ]) {
            const source = this.templatePath(template);
            const destination = this.destinationPath(path);
            if (enabled) {
                this.fs.copy(source, destination);
            } else if (this.fs.exists(destination)) {
                const content = this.fs.read(destination);
                const original = fs.readFileSync(source, 'utf8').replace(GENERATED_MARKER + '\n', '');
                if (content.startsWith(GENERATED_MARKER) || content === original) this.fs.delete(destination);
            }
        }

        const legacyCapability = this.destinationPath('src/providers/iam-profile-capability.ts');
        if (this.fs.exists(legacyCapability)
            && /^export const iamProfileEnabled = (?:true|false);$/.test(this.fs.read(legacyCapability).trim())) {
            this.fs.delete(legacyCapability);
        }
    }

    _writeTenantRuntime(model) {
        const tenancyEnabled = Boolean(codegenModel.tenancy?.enabled);
        for (const file of ['providers/api-auth.ts', 'providers/auth.ts', 'components/refine-ui/layout/header.tsx']) {
            this.fs.copyTpl(this.templatePath('root/src/' + file), this.destinationPath('src/' + file), {...model, tenancyEnabled});
        }
        for (const [template, destination] of [
            ['tenant-session.ts.tpl', 'src/lib/tenant-session.ts'],
            ['tenant-switcher.tsx.tpl', 'src/components/refine-ui/layout/tenant-switcher.tsx']
        ]) {
            if (tenancyEnabled) this.fs.copyTpl(this.templatePath('tenancy/' + template), this.destinationPath(destination), {tenantScopeKey: JSON.stringify(codegenModel.domain ?? 'application')});
            else this.fs.delete(this.destinationPath(destination));
        }
    }

    _writeSkeleton(frontendApp) {
        const model = buildFrontendModel(codegenModel, undefined, { frontendApp, i18n: this.i18nOptions });
        const appName = model.frontendApplication?.name ?? codegenModel?.domain ?? 'frontend-foundation';
        const {brand, i18n} = model;
        const appTitle = i18n.messages[i18n.defaultLocale]?.['app.brand.title'] ?? brand.title;
        const imageName = toKebab(appName);
        const skeletonModel = {
            appName,
            appTitle,
            domainTitle: brand.title,
            brandIconSvg: brand.icon,
            imageName,
            imageTarName: `${imageName}-images.tar`,
            backendModules: model.backendModules,
            authBackendModule: model.authBackendModule,
            iamEnabled: model.iamEnabled,
            iamProfileEnabled: model.iamProfileEnabled,
            agentAssistanceEnabled: model.agentAssistanceEnabled,
            notificationsEnabled: model.notificationsEnabled,
            tenancyEnabled: Boolean(codegenModel.tenancy?.enabled)
        };

        this.fs.copyTpl(
            this.templatePath('root'),
            this.destinationPath('.'),
            skeletonModel,
            {},
            {globOptions: {ignore: [...managedFiles.map(file => '**/' + file), '**/src/App.css', '**/src/App.tsx', '**/node_modules/**', '**/public/medol-logo.png', '**/public/favicon.ico', '**/src/ai/**']}}
        );
        writeAppearance(this, model, true);
        writePackage(this, model, true);
        writeBuildConfig(this);
        this._writeTenantRuntime(model);
        this._writeOptionalFeatures(model);
        const appExtensionsPath = this.destinationPath('./src/domain/app-extensions.tsx');
        if (!fs.existsSync(appExtensionsPath)) {
            this.fs.copy(
                this.templatePath('app-extensions.tsx'),
                appExtensionsPath
            );
        }
        const menuIconsPath = this.destinationPath('./src/domain/menu-icons.tsx');
        if (!fs.existsSync(menuIconsPath)) {
            this.fs.copy(
                this.templatePath('menu-icons.tsx'),
                menuIconsPath
            );
        }
        const customPagesPath = this.destinationPath('./src/domain/custom-pages.tsx');
        if (!fs.existsSync(customPagesPath)) {
            this.fs.copy(this.templatePath('custom-pages.tsx'), customPagesPath);
        }
        const pageOverridesPath = this.destinationPath('./src/domain/page-overrides.tsx');
        if (!fs.existsSync(pageOverridesPath)) {
            this.fs.copy(
                this.templatePath('page-overrides.tsx'),
                pageOverridesPath
            );
        }
        const resourceOverridesPath = this.destinationPath('./src/domain/resource-overrides.tsx');
        if (!fs.existsSync(resourceOverridesPath)) {
            this.fs.copy(
                this.templatePath('resource-overrides.tsx'),
                resourceOverridesPath
            );
        }
        this._writeComposition(model);
        ['.dockerignore', '.env-example', '.gitignore', '.npmrc'].forEach((file) => {
            this.fs.copyTpl(
                this.templatePath(`root/${file}`),
                this.destinationPath(file),
                skeletonModel
            );
        });
        this._writeAgentSkills();
    }

    _resolveOutputRoot(frontendApp) {
        const explicit = this.opts.outputRoot ?? this.opts.output;
        if (explicit) return explicit;

        const configuredFrontendApp = frontendApp
            ?? this.opts.frontendApp
            ?? this.opts.frontendApplication
            ?? process.env.CODEGEN_FRONTEND_APP;
        const frontendOutput = this._defaultFrontendOutputRoot(configuredFrontendApp);
        if (frontendOutput) return frontendOutput;

        return generatorOutputRoot(this.workspace, 'refine', '.');
    }

    _applyFrontendDestinationRoot(frontendApp) {
        if (this.opts.outputRoot || this.opts.output) {
            return;
        }
        const outputRoot = this._resolveOutputRoot(frontendApp);
        if (outputRoot && outputRoot !== '.') {
            this.destinationRoot(path.resolve(this.workspace.root, outputRoot));
        }
    }

    _withFrontendDestinationRoot(frontendApp, write) {
        const previousRoot = this.destinationRoot();
        try {
            this._applyFrontendDestinationRoot(frontendApp);
            write();
        } finally {
            this.destinationRoot(previousRoot);
        }
    }

    _assertCanWriteFrontendApplications(frontendApps) {
        if (frontendApps.length > 1 && (this.opts.outputRoot || this.opts.output)) {
            throw new Error('Cannot generate all frontend applications into one explicit output directory. Omit --output or select one --frontend-app.');
        }
    }

    _defaultFrontendOutputRoot(frontendApp) {
        return defaultFrontendOutputRoot(codegenModel, frontendApp);
    }

    _frontendApplication(frontendApp) {
        return frontendApplicationFor(codegenModel, frontendApp);
    }

    _writeAgentSkills() {
        const agentTemplates = path.resolve(__dirname, '../../common/agent-templates');
        this.fs.copy(agentTemplates, this.destinationPath('.agent'));
    }
};

module.exports = RefineGenerator;
module.exports._test = {
    defaultFrontendOutputRoot,
    frontendApplicationsForSelection,
    frontendApplicationFor,
    buildExtensionManifestModel
};

function buildExtensionManifestModel(model) {
    const appName = model.frontendApplication?.name ?? model.appName ?? 'FrontendApplication';
    const appTitle = model.frontendApplication?.title ?? model.appName ?? appName;
    const backendModules = model.backendModules ?? [];
    const resources = (model.resources ?? []).map((resource) => ({
        ...resource,
        extensionId: `resource:${resource.route}`,
        pageOverrides: [
            { view: 'list', key: `${resource.route}:list`, path: `src/contexts/${resource.listPagePath}/${resource.listFile}.tsx`, enabled: resource.canList },
            { view: 'show', key: `${resource.route}:show`, path: `src/contexts/${resource.showPagePath}/${resource.showFile}.tsx`, enabled: true },
            ...(resource.commands ?? []).map((command) => ({
                view: command.name,
                key: `${resource.route}:${command.name}`,
                path: `src/contexts/${command.pagePath}/${command.file}.tsx`,
                enabled: true
            })),
        ].filter((item) => item.enabled),
        commandOverrides: (resource.commands ?? []).map((command) => ({
            ...command,
            extensionId: `command:${resource.route}:${command.name}`,
            overrideKey: `${resource.route}:${command.name}`,
            pagePath: `src/contexts/${command.pagePath}/${command.file}.tsx`,
            fields: (command.fields ?? []).map((field) => extensionField(field))
        })),
        fieldOverrides: (resource.fields ?? []).map((field) => extensionField(field)),
    }));

    return {
        appName,
        appTitle,
        backendModules,
        resources,
        extensionPoints: [
            {
                id: 'app.provider',
                area: 'Extension',
                typeSignature: 'AppExtensionProvider(props: PropsWithChildren): ReactNode',
                defaultImplementation: 'src/domain/app-extensions.tsx',
                overridePath: 'src/domain/app-extensions.tsx',
                description: 'Wraps the app with application-specific providers such as runtime-agent access or tenant selection.'
            },
            {
                id: 'app.backendModules',
                area: 'Extension',
                typeSignature: 'filterBackendModules(modules: BackendModule[]): BackendModule[]',
                defaultImplementation: 'src/domain/app-extensions.tsx',
                overridePath: 'src/domain/app-extensions.tsx',
                description: 'Selects the backend systems visible to one frontend application.'
            },
            {
                id: 'app.resources',
                area: 'Extension',
                typeSignature: 'filterResources(resources: IResourceItem[]): IResourceItem[]',
                defaultImplementation: 'src/domain/app-extensions.tsx',
                overridePath: 'src/domain/app-extensions.tsx',
                description: 'Selects the resources visible in menus, routing, dashboard cards, and Refine metadata.'
            },
            {
                id: 'app.backendBaseUrl',
                area: 'Extension',
                typeSignature: 'resolveBackendBaseUrl(module: BackendModule): string',
                defaultImplementation: 'src/domain/app-extensions.tsx',
                overridePath: 'src/domain/app-extensions.tsx',
                description: 'Rewrites backend endpoints per frontend application or selected runtime.'
            },
            {
                id: 'layout.headerActions',
                area: 'Extension',
                typeSignature: 'HeaderExtensionActions(props: { compact?: boolean }): ReactNode',
                defaultImplementation: 'src/domain/app-extensions.tsx',
                overridePath: 'src/domain/app-extensions.tsx',
                description: 'Adds stable hand-written actions to the generated header.'
            },
            {
                id: 'layout.authenticatedRoute',
                area: 'Extension',
                typeSignature: 'AuthenticatedRouteExtension(props: PropsWithChildren): ReactNode',
                defaultImplementation: 'src/domain/app-extensions.tsx',
                overridePath: 'src/domain/app-extensions.tsx',
                description: 'Wraps authenticated routes with application-specific guards.'
            },
            {
                id: 'access.additionalDecision',
                area: 'Extension',
                typeSignature: 'evaluateAdditionalAccess(params: AdditionalAccessParams): Promise<AdditionalAccessDecision | undefined>',
                defaultImplementation: 'src/domain/app-extensions.tsx',
                overridePath: 'src/domain/app-extensions.tsx',
                description: 'Adds app-local access decisions on top of generated permission checks.'
            },
            {
                id: 'navigation.menuIcon',
                area: 'Override',
                typeSignature: 'resolveMenuIcon(request: MenuIconRequest): ReactNode',
                defaultImplementation: 'src/domain/menu-icons.tsx',
                overridePath: 'src/domain/menu-icons.tsx',
                description: 'Overrides dashboard, chapter, and resource menu icons while generated metadata remains fallback.'
            },
            {
                id: 'resource.metadata',
                area: 'Override',
                typeSignature: 'ResourceOverride = Partial<IResourceItem> & { name: string }',
                defaultImplementation: 'src/domain/resource-overrides.tsx',
                overridePath: 'src/domain/resource-overrides.tsx',
                description: 'Overrides resource labels, routes, icon metadata, or visibility metadata without editing generated resources.'
            },
            {
                id: 'resource.page',
                area: 'Override',
                typeSignature: 'pageOverrides: Partial<Record<`${resourceRoute}:${view}`, ReactElement>>',
                defaultImplementation: 'src/domain/page-overrides.tsx',
                overridePath: 'src/domain/page-overrides.tsx',
                description: 'Replaces generated resource pages or command pages; generated pages remain fallback.'
            },
            {
                id: 'blueprint.resource',
                area: 'Blueprint',
                typeSignature: 'future: ResourceBlueprint<ResourceRecord>',
                defaultImplementation: 'generated resource metadata',
                overridePath: 'src/domain/blueprints/**',
                description: 'Planned typed composition unit for resource pages, toolbar, row actions, and field renderers.'
            },
            {
                id: 'blueprint.overrideRegistry',
                area: 'Blueprint',
                typeSignature: 'future: OverrideRegistry.register(extensionPoint, implementation)',
                defaultImplementation: 'generated fallback registry',
                overridePath: 'src/domain/overrides/**',
                description: 'Planned typed registry inspired by Backstage extension overrides for static composition.'
            },
        ],
    };
}

function extensionField(field) {
    return {
        name: field.name,
        label: field.label ?? field.name,
        type: field.type ?? field.tsType ?? 'unknown',
        tsType: field.tsType ?? field.type ?? 'unknown',
        overrideId: `field:${field.name}`,
        rendererSignature: `FieldRenderer<${field.tsType ?? 'unknown'}>`,
        defaultRenderer: field.longText ? 'CopyableText' : (field.enumOptions?.length ? 'Select/display text' : 'formatValue/display text')
    };
}
