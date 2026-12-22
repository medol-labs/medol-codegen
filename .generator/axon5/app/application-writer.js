/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const {captureJourneyInterface} = require('./journey-interface');
const path = require('path');
const fs = require('fs');
const {tenantDatabaseName} = require('../../common/core/tenant-storage');
const {configureValueTypes} = require('../../common/util/generator');
const {pascal, kebab, safeDatabaseName, safeDatabaseIdentifier, safeIdentifier, filterModelByDeployment} = require('./model-helpers');
const {manualInfrastructurePortPathForCommand, writeAiIntegrationAdapter} = require('./infrastructure-port-writer');
const {writeMetadataSupport} = require('./metadata-support');
const {cleanupOperationAudit} = require('./operation-audit-writer');
const {tenantScoped, tenantTestFixture, writeTenantRuntimeContract, writeTenantBootstrap} = require('./tenant-support');
const {writeTenantMigrations} = require('./tenant-schema');
const {actorSecurityModel, iamSecurityContract} = require('./security-model');
const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const {hasIamProfile} = require('../../common/util/iam-profile');
const {preserveBusinessMavenDependencies} = require('./maven-dependencies');
const {
    auditProcessingGroup,
    hasLocalOperationAudit,
    automationProcessingGroup,
    beanNameForProcessingGroup,
    integrationProcessingGroup,
    readModelProcessingGroup
} = require('./axon-processing');

const SHARED_KERNEL_MODULE = 'shared-kernel';
const UMA_DB_EVENT_STORAGE_MODULE = 'axon-event-storage-umadb';
const IAM_PACKAGE_SEGMENT = 'iam';
const IAM_CONTEXT = 'IdentityAccessManagement';

function lowerCamel(value) {
    const name = pascal(value);
    return safeIdentifier(name.charAt(0).toLowerCase() + name.slice(1));
}

function envPrefix(value) {
    return kebab(value).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function mapEnvKey(value) {
    return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

function processorDependency(processor, direction, elementType) {
    return (processor.dependencies ?? []).find((candidate) =>
        candidate.direction === direction && candidate.elementType === elementType
    );
}

function deploymentName(generator) {
    return kebab(generator.currentDeployment?.name ?? generator.model.deployment ?? generator.modulePrefix ?? 'application');
}

function deploymentScopedProcessingGroup(generator, processingGroup) {
    const [kind, ...rest] = processingGroup.split('-');
    return `${kind}-${deploymentName(generator)}-${rest.join('-')}`;
}

function isDeploymentScopedDataExchangeReadModel(context, readmodel) {
    const name = kebab(readmodel.name ?? readmodel.title);
    return context === 'dataexchange' && (name === 'data-export-job-catalog' || name === 'data-import-job-catalog');
}

function readModelProcessingGroupFor(generator, context, readmodel) {
    const group = readModelProcessingGroup(readmodel);
    return hasBuiltinCapability(generator.model, 'DataExchange') && isDeploymentScopedDataExchangeReadModel(context, readmodel)
        ? deploymentScopedProcessingGroup(generator, group)
        : group;
}

function isDataExchangeExecutionProcessor(processor) {
    const metadata = processor.metadata ?? {};
    const uses = String(metadata.uses ?? '').toLowerCase();
    return (metadata.on === 'DataExportRequested' || metadata.on === 'DataImportRequested')
        && (uses === 'platformdataexchange.export'
            || uses === 'platformdataexchange.import'
            || uses.endsWith('dataexchange.export')
            || uses.endsWith('dataexchange.import'));
}

const applicationWriterMethods = {
    _isMonoMode() {
        return !process.env.CODEGEN_DEPLOYMENT && (this.model.deployments ?? []).length > 1;
    },

    _writeMonoSkeleton() {
        const deployments = this.model.deployments ?? [];
        const modules = [
            UMA_DB_EVENT_STORAGE_MODULE,
            SHARED_KERNEL_MODULE,
            ...deployments.map((deployment) => this._deploymentModuleName(deployment))
        ];
        const appName = this._rootAggregatorName();
        this.fs.copyTpl(this.templatePath('mono-pom.xml.tpl'), this.destinationPath('pom.xml'), {
            rootPackage: this.model.rootPackage,
            appName,
            modules
        });
        this.fs.copyTpl(this.templatePath('README.md.tpl'), this.destinationPath('README.md'), {
            appName,
            domain: this.model.domain,
            rootPackage: this.model.rootPackage,
            appPort: 8080,
            dbPort: 5432,
            umadbPort: 50051,
            dbName: safeDatabaseName(appName),
            modulePrefix: '',
            iamEnabled: hasBuiltinCapability(this.model, IAM_CONTEXT),
            hasInfra: true,
            deploymentFrontends: [],
            imageTarName: this._imageTarName()
        });
        this.fs.copy(this.templatePath('gitignore'), this.destinationPath('.gitignore'));
        this._copyMavenWrapper();
        this._writeDevSeedScript();
        this._writeAgentSkills();
        this._writeSharedKernelModule();
        this._writeInfraModule();
        deployments.forEach((deployment) => this._withDeployment(deployment, () => this._writeSkeleton()));
    },

    _writeMonoSlices() {
        for (const deployment of this.model.deployments ?? []) {
            this._withDeployment(deployment, () => {
                const selected = this.answers.sliceNames ?? this.model.slices.map((slice) => slice.title);
                const selectedSlices = this.model.slices.filter((slice) => selected.includes(slice.title));
                captureJourneyInterface(this, selectedSlices, () => {
                    this._writeConceptStates();
                    selectedSlices.forEach((slice) => this._writeSlice(slice));
                    this._writeConceptEntityStates(selectedSlices);
                });
            });
        }
    },

    _withDeployment(deployment, write) {
        const previousModel = this.model;
        const previousPrefix = this.modulePrefix;
        const previousDeployment = this.currentDeployment;
        const previousDeploymentIndex = this.currentDeploymentIndex;
        const deploymentIndex = deployment.index ?? (previousModel.deployments ?? []).findIndex((candidate) => candidate.name === deployment.name);
        this.model = filterModelByDeployment(previousModel, deployment);
        this.modulePrefix = this._deploymentModuleName(deployment);
        this.currentDeployment = deployment;
        this.currentDeploymentIndex = deploymentIndex >= 0 ? deploymentIndex : 0;
        configureValueTypes(this.model.valueTypes, this.model.rootPackage, this.model.concepts);
        try {
            write();
        } finally {
            this.model = previousModel;
            this.modulePrefix = previousPrefix;
            this.currentDeployment = previousDeployment;
            this.currentDeploymentIndex = previousDeploymentIndex;
            configureValueTypes(this.model.valueTypes, this.model.rootPackage, this.model.concepts);
        }
    },

    _deploymentModuleName(deployment) {
        return kebab(deployment.name) || 'application';
    },

    _rootAggregatorName() {
        const appName = kebab(this.model.domain) || 'medol-application';
        return `${appName}-parent`;
    },

    _usesInfraModule() {
        return Boolean(this.modulePrefix || this.model.deployment || process.env.CODEGEN_DEPLOYMENT);
    },

    _writeSkeleton() {
        const appName = kebab(this.model.domain) || 'medol-application';
        const applicationClass = `${pascal(this.model.domain)}Application`;
        const runtime = this._runtimeConfig(appName);
        const hasInfra = this._usesInfraModule();
        const pomPath = this._destPath('pom.xml');
        const previousPom = this.fs.exists(pomPath) ? this.fs.read(pomPath) : undefined;
        this.fs.copyTpl(this.templatePath('pom.xml.tpl'), pomPath, {
            rootPackage: this.model.rootPackage,
            appName,
            appPort: runtime.appPort,
            hasInfra,
            embeddedInfra: !hasInfra,
            modelIntegration: !!require('./model-integration-writer').local(this.model),
            streamWorker: require('./model-streaming-inference-writer').managed(this.model),
            modelInference: require('./model-inference-writer').localInference(this) || require('./model-streaming-inference-writer').enabled(this.model),
            documentGeneration: require('./document-generation-writer').localDocuments(this),
            hasSharedKernel: this._usesSharedKernelModule()
        });
        if (previousPom) {
            this.fs.write(pomPath, preserveBusinessMavenDependencies(this.fs.read(pomPath), previousPom, appName));
        }
        // Standalone applications use the same default event store as reactor modules.
        if (!hasInfra) {
            this.fs.copyTpl(this.templatePath('infra/src/main/java/umadb'),
                this._destPath(`src/main/java/${this.model.rootPackage.replaceAll('.', '/')}/infra/umadb`),
                {rootPackage: this.model.rootPackage});
            this.fs.copy(this.templatePath('infra/src/main/proto'), this._destPath('src/main/proto'));
            if (!this.model.tenancy) {
                this.fs.delete(this._destPath(`src/main/java/${this.model.rootPackage.replaceAll('.', '/')}/infra/umadb/RoutingUmaDbEventStorageEngine.java`));
            }
        }
        this.fs.copyTpl(this.templatePath('Application.kt.tpl'), this._rootKotlinPath('Application.kt'), {
            rootPackage: this.model.rootPackage,
            applicationClass
        });
        require('./numbering-writer').writeNumberingRuntime(this);
        require('./model-inference-writer').writeRuntime(this);
        require('./model-integration-writer').writeRuntime(this);
        require('./model-streaming-inference-writer').writeRuntime(this);
        require('./scheduling-writer').writeRuntime(this);
        require('./archiving-writer').writeRuntime(this);
        require('./document-generation-writer').writeRuntime(this);
        require('./management-writer').writeRuntime(this);
        this._writeEventProcessorConfiguration();
        for (const name of ['RuntimeObservations', 'AxonExecutionResources', 'AxonSegmentPolicy', 'AxonSegmentCapacity', 'AxonNodeRegistry', 'AxonNodeLifecycle', 'AxonNodeAllocation', 'AxonNodeBalance', 'AxonSegmentMigration']) {
            this.fs.copyTpl(this.templatePath(`${name}.kt.tpl`),
                this._rootKotlinPath(`shared/infrastructure/configuration/${name}.kt`),
                {rootPackage: this.model.rootPackage});
        }
        const nodeMigration = 'V2026122201__axon_node.sql';
        this.fs.copy(this.templatePath(nodeMigration), this._destPath(`src/main/resources/db/migration/${nodeMigration}`));
        const catalogMigration = 'V2026122202__axon_processor_catalog.sql';
        this.fs.copy(this.templatePath(catalogMigration), this._destPath(`src/main/resources/db/migration/${catalogMigration}`));
        const readyMigration = 'V2026122203__axon_allocation_ready.sql';
        this.fs.copy(this.templatePath(readyMigration), this._destPath(`src/main/resources/db/migration/${readyMigration}`));
        writeTenantBootstrap(this);
        writeTenantMigrations(this);
        this.fs.copyTpl(this.templatePath('README.md.tpl'), this._destPath('README.md'), {
            appName,
            domain: this.model.domain,
            rootPackage: this.model.rootPackage,
            modulePrefix: this.modulePrefix,
            hasInfra,
            modelInference: require('./model-inference-writer').localInference(this),
            iamEnabled: runtime.iamEnabled,
            appPort: runtime.appPort,
            dbPort: runtime.dbPort,
            umadbPort: runtime.umadbPort,
            dbName: runtime.dbName,
            deploymentFrontends: runtime.deploymentFrontends,
            imageTarName: this._imageTarName()
        });
        this.fs.copyTpl(this.templatePath('RuntimeObservationsTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/configuration/RuntimeObservationsTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('AxonNodeBalanceTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/configuration/AxonNodeBalanceTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('AxonNodeAllocationTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/configuration/AxonNodeAllocationTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('AxonNodeLifecycleTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/configuration/AxonNodeLifecycleTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('AxonSegmentCapacityTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/configuration/AxonSegmentCapacityTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('AxonSegmentPolicyTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/configuration/AxonSegmentPolicyTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('AxonExecutorPoolsTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/configuration/AxonExecutorPoolsTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('ApplicationTest.kt.tpl'), this._rootTestKotlinPath('ApplicationTest.kt'), {
            rootPackage: this.model.rootPackage,
            applicationClass,
            tenancyFixture: tenantTestFixture(this.model)
        });
        this.fs.copyTpl(this.templatePath('execution/ExecutionRuntimeTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/execution/ExecutionRuntimeTest.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('interaction/InteractionRuntimeTest.kt.tpl'),
            this._rootTestKotlinPath('shared/infrastructure/interaction/InteractionRuntimeTest.kt'),
            {rootPackage: this.model.rootPackage});
        if (!this._usesSharedKernelModule()) {
            this._writeSharedKernelArtifacts({hasInfra: true});
        }
        this.fs.copyTpl(this.templatePath('application.yml'), this._destPath('src/main/resources/application.yml'), {
            ...runtime,
            modelDirectory: !!require('./model-integration-writer').local(this.model),
            moduleEnvFile: this.modulePrefix ? `${this.modulePrefix}/.env` : '.env',
            rootPackage: this.model.rootPackage,
            hasInfra: true,
            tenancyEnabled: Boolean(this.model.tenancy),
            migrationTable: safeDatabaseIdentifier(`${appName}_flyway_history`)
        });
        this.fs.copyTpl(this.templatePath('logback-spring.xml.tpl'), this._destPath('src/main/resources/logback-spring.xml'), {
            rootPackage: this.model.rootPackage
        });
        this.fs.copy(this.templatePath('application-observability.yml'), this._destPath('src/main/resources/application-observability.yml'));
        this.fs.copyTpl(this.templatePath('docker-compose.yml'), this._destPath('docker-compose.yml'), runtime);
        this.fs.copy(this.templatePath('V1__baseline.sql'), this._destPath('src/main/resources/db/migration/V1__baseline.sql'));
        if (runtime.aiIntegrationEnabled) writeAiIntegrationAdapter(this);
        if (this._shouldWriteIamIntoCurrentModule()) {
            this._writeIamArtifacts({
                modulePath: this._modulePath(''),
                migrationFileName: 'V2__identity_access_management.sql'
            });
        }
        this.fs.copy(this.templatePath('gitignore'), this._destPath('.gitignore'));
        if (!this.modulePrefix) {
            if (hasInfra) {
                this.fs.copyTpl(this.templatePath('env-example'), this._destPath('.env-example'), runtime);
            }
            this._copyMavenWrapper();
            this._writeDevSeedScript();
        } else if (hasInfra) {
            this.fs.copyTpl(this.templatePath('env-example'), this._destPath('.env-example'), runtime);
        }
        this._writeValueTypes();
        if (!this._usesSharedKernelModule()) {
            this._writeFieldOptionEnums();
        }
        this._writeConceptStates();
        this._writeConceptCatalog();
        this._writeExternalSystems();
        this._writeManualInfrastructureDirectories();
        if (!this.modulePrefix) {
            this._writeAgentSkills();
        }
    },

    _writeEventProcessorConfiguration() {
        cleanupOperationAudit(this);
        const namespaces = this._eventProcessorNamespaces();
        const usedBeanNames = new Set();
        const beanMethods = namespaces
            .map((namespace) => {
                const beanName = beanNameForProcessingGroup(namespace, usedBeanNames);
                return `    @Bean
    fun ${beanName}(): EventProcessorDefinition =
        EventProcessorDefinition.pooledStreamingMatching("${namespace}").notCustomized()`;
            })
            .join('\n\n');

        this.fs.write(this._rootKotlinPath('shared/infrastructure/configuration/AxonEventProcessorConfiguration.kt'), `package ${this.model.rootPackage}.shared.infrastructure.configuration

import org.axonframework.extension.spring.config.EventProcessorDefinition
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration

@Configuration
class AxonEventProcessorConfiguration {
${beanMethods}
}
`);
    },

    _eventProcessorNamespaces() {
        const namespaces = new Set(hasLocalOperationAudit(this.model) ? [auditProcessingGroup(this)] : []);
        if (require('./model-inference-writer').localInference(this)) namespaces.add('model-inference-queue');
        if (require('./scheduling-writer').localScheduling(this)) namespaces.add('scheduling-integration');
        if (require('./archiving-writer').localArchiving(this)) namespaces.add('archiving-integration');
        for (const slice of this.model.slices ?? []) {
            for (const readmodel of slice.readmodels ?? []) {
                if (this.model.operationAudit?.context === slice.context && this.model.operationAudit.readModel === readmodel.name) continue;
                namespaces.add(readModelProcessingGroupFor(this, slice.context, readmodel));
            }
            for (const processor of slice.processors ?? []) {
                if (processor.metadata?.onKind === 'todo') {
                    continue;
                }
                const inbound = processorDependency(processor, 'INBOUND', 'EVENT');
                const outbound = processorDependency(processor, 'OUTBOUND', 'COMMAND');
                if (!inbound || !outbound) {
                    continue;
                }
                if (isDataExchangeExecutionProcessor(processor)) {
                    if (!hasBuiltinCapability(this.model, 'DataExchange')) continue;
                    namespaces.add(deploymentScopedProcessingGroup(this, `automation-data-exchange-${kebab(processor.name ?? processor.title)}`));
                    continue;
                }
                namespaces.add(automationProcessingGroup(slice));
                namespaces.add(integrationProcessingGroup(slice));
            }
        }
        return [...namespaces].sort();
    },

    _writeMetadataSupport() {
        writeMetadataSupport(this);
    },

    _usesSharedKernelModule() {
        return Boolean(this.modulePrefix || this.model.deployment || process.env.CODEGEN_DEPLOYMENT);
    },

    _writeSharedKernelModule() {
        this.fs.copyTpl(this.templatePath('shared-kernel/pom.xml.tpl'), this.destinationPath(`${SHARED_KERNEL_MODULE}/pom.xml`), {
            rootPackage: this.model.rootPackage,
            tenancyEnabled: Boolean(this.model.tenancy)
        });
        const previousWritingSharedKernel = this.writingSharedKernel;
        this.writingSharedKernel = true;
        try {
            this._writeSharedKernelArtifacts({hasInfra: true});
            this._writeFieldOptionEnums();
        } finally {
            this.writingSharedKernel = previousWritingSharedKernel;
        }
    },

    _writeSharedKernelArtifacts({hasInfra}) {
        require('./access-policy').writeAccessSupport(this);
        this.fs.copyTpl(this.templatePath('execution/ExecutionRuntime.kt.tpl'),
            this._sharedKernelKotlinPath('shared/infrastructure/execution/ExecutionRuntime.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('interaction/InteractionRuntime.kt.tpl'),
            this._sharedKernelKotlinPath('shared/infrastructure/interaction/InteractionRuntime.kt'),
            {rootPackage: this.model.rootPackage});
        this.fs.copyTpl(this.templatePath('OpenApiConfig.kt.tpl'), this._sharedKernelKotlinPath('shared/infrastructure/configuration/OpenApiConfig.kt'), {
            rootPackage: this.model.rootPackage,
            domain: this.model.domain
        });
        this.fs.copyTpl(this.templatePath('KubernetesClientConfiguration.kt.tpl'), this._sharedKernelKotlinPath('shared/infrastructure/configuration/KubernetesClientConfiguration.kt'), {
            rootPackage: this.model.rootPackage
        });
        this.fs.copyTpl(this.templatePath('ApiExceptionHandler.kt.tpl'), this._sharedKernelKotlinPath('shared/infrastructure/web/ApiExceptionHandler.kt'), {
            rootPackage: this.model.rootPackage,
            tenancyEnabled: Boolean(this.model.tenancy)
        });
        this.fs.copyTpl(this.templatePath('CommandRejectedException.kt.tpl'), this._sharedKernelKotlinPath('shared/domain/CommandRejectedException.kt'), {
            rootPackage: this.model.rootPackage
        });
        this._writeMetadataSupport();
        writeTenantRuntimeContract(this);
        this.fs.copyTpl(this.templatePath('AxonFlowLoggingConfiguration.kt.tpl'), this._sharedKernelKotlinPath('shared/application/axon/AxonFlowLoggingConfiguration.kt'), {
            rootPackage: this.model.rootPackage
        });
        this.fs.copyTpl(this.templatePath('ObservabilityLoggingConfiguration.kt.tpl'), this._sharedKernelKotlinPath('shared/application/logging/ObservabilityLoggingConfiguration.kt'), {
            rootPackage: this.model.rootPackage
        });
        this.fs.copyTpl(this.templatePath('ObservabilityLoggingConfigurationTest.java.tpl'), this.destinationPath(`${SHARED_KERNEL_MODULE}/src/test/java/${this.model.rootPackage.replace(/\./g, '/')}/shared/application/logging/ObservabilityLoggingConfigurationTest.java`), {
            rootPackage: this.model.rootPackage
        });
        this.fs.copy(this.templatePath('application-observability.yml'), this.destinationPath(`${SHARED_KERNEL_MODULE}/src/test/resources/observability-test.yml`));
        this.fs.copyTpl(this.templatePath('SuppressScheduledHibernateSqlLogFilter.kt.tpl'), this._sharedKernelKotlinPath('shared/application/logging/SuppressScheduledHibernateSqlLogFilter.kt'), {
            rootPackage: this.model.rootPackage
        });
        this.fs.copyTpl(this.templatePath('AxonEventStorageConfig.kt.tpl'), this._sharedKernelKotlinPath('shared/infrastructure/configuration/AxonEventStorageConfig.kt'), {
            rootPackage: this.model.rootPackage,
            hasInfra,
            tenancyEnabled: Boolean(this.model.tenancy)
        });
        [
            'CurrentUser.kt',
            'CurrentUserProvider.kt',
            'CurrentUserJwtResolver.kt',
            'MedolSecurityProperties.kt',
            'MedolSecurityConfiguration.kt',
            'SpringSecurityCurrentUserProvider.kt',
            'InternalTokenAuthenticationFilter.kt',
            'MedolFeignSecurityConfiguration.kt',
            'MedolRestClientSecurityConfiguration.kt',
            'MeResource.kt'
        ].forEach((fileName) => {
            this.fs.copyTpl(this.templatePath(`security/${fileName}.tpl`), this._sharedKernelKotlinPath(`shared/security/${fileName}`), {
                rootPackage: this.model.rootPackage,
                tenancyEnabled: Boolean(this.model.tenancy)
            });
        });
    },

    _writeInfraModule() {
        this.fs.copyTpl(this.templatePath('infra/pom.xml.tpl'), this.destinationPath(`${UMA_DB_EVENT_STORAGE_MODULE}/pom.xml`), {
            rootPackage: this.model.rootPackage
        });
        this.fs.copyTpl(
            this.templatePath('infra/src/main/java/umadb'),
            this.destinationPath(`${UMA_DB_EVENT_STORAGE_MODULE}/src/main/java/${this.model.rootPackage.split('.').join('/')}/infra/umadb`),
            {rootPackage: this.model.rootPackage}
        );
        this.fs.copyTpl(
            this.templatePath('infra/src/test/java/umadb'),
            this.destinationPath(`${UMA_DB_EVENT_STORAGE_MODULE}/src/test/java/${this.model.rootPackage.split('.').join('/')}/infra/umadb`),
            {rootPackage: this.model.rootPackage}
        );
        this.fs.copy(this.templatePath('infra/src/main/proto'), this.destinationPath(`${UMA_DB_EVENT_STORAGE_MODULE}/src/main/proto`));
        if (!this.model.tenancy) {
            for (const [folder, file] of [['main', 'RoutingUmaDbEventStorageEngine.java'], ['test', 'RoutingUmaDbEventStorageEngineTest.java']]) {
                this.fs.delete(this.destinationPath(`${UMA_DB_EVENT_STORAGE_MODULE}/src/${folder}/java/${this.model.rootPackage.split('.').join('/')}/infra/umadb/${file}`));
            }
        }
    },

    _shouldWriteIamIntoCurrentModule() {
        if (!hasBuiltinCapability(this.fullModel ?? this.model, IAM_CONTEXT)) return false;
        const hasIamContext = (this.fullModel?.contexts ?? this.model.contexts ?? [])
            .some((context) => context.name === IAM_CONTEXT);
        if (!hasIamContext) return false;
        if (!this.currentDeployment) {
            return (this.model.deployments ?? []).length === 0
                || (this.model.contexts ?? []).some((context) => context.name === IAM_CONTEXT);
        }
        return (this.currentDeployment.contexts ?? []).some((context) => context.name === IAM_CONTEXT);
    },

    _writeIamArtifacts({modulePath, migrationFileName}) {
        const model = this.fullModel ?? this.model;
        const deploymentContexts = (this.model.contexts ?? []).map((context) => context.name).filter(Boolean);
        const security = actorSecurityModel(model, {contexts: deploymentContexts});
        const iam = iamSecurityContract(model);
        const iamProfileEnabled = hasIamProfile(model);
        const modulePrefix = modulePath ? `${modulePath.replace(/\/+$/, '')}/` : '';
        this.fs.write(
            this.destinationPath(`${modulePrefix}src/main/resources/iam/bootstrap/authorization-seed.json`),
            `${JSON.stringify(security, null, 2)}\n`
        );
        const dictionarySeed = this.workspace?.config?.generators?.axon5?.dictionarySeed;
        if (dictionarySeed && deploymentContexts.includes('DictionaryMaintenance')) {
            const seed = JSON.parse(fs.readFileSync(path.resolve(this.workspace.root, dictionarySeed), 'utf8'));
            const dictionaries = seed.dictionaries.map(dictionary => ({
                ...dictionary, values: dictionary.values.filter(value => value.active !== false)
            }));
            this.fs.write(
                this.destinationPath(`${modulePrefix}src/main/resources/dictionary/bootstrap/dictionary-seed.json`),
                `${JSON.stringify({dictionaries}, null, 2)}\n`
            );
        }
        this.fs.copyTpl(this.templatePath('identity-access-management/src/main/resources/db/migration/V1__identity_access.sql.tpl'), this.destinationPath(`${modulePrefix}src/main/resources/db/migration/${migrationFileName}`), {
            security,
            iam
        });
        const adminSetupMigration = 'V20261129_01__iam_admin_setup.sql';
        this.fs.copy(
            this.templatePath(`identity-access-management/src/main/resources/db/migration/${adminSetupMigration}`),
            this.destinationPath(`${modulePrefix}src/main/resources/db/migration/${adminSetupMigration}`)
        );
        if (iamProfileEnabled) {
            const migration = 'V20261129_02__iam_account_profile.sql';
            const path = `src/main/resources/db/migration/${migration}`;
            this.fs.copy(this.templatePath(`identity-access-management/${path}`), this.destinationPath(modulePrefix + path));
        }
        [
            'AuthIdentityRepository.kt',
            'BuiltinReadModelAuthIdentityRepository.kt',
            'IamAuthorizationBootstrap.kt',
            'IamAdminSetupResource.kt',
            'IamAdminSetupStore.kt',
            'InitializeIamAdminCommandHandler.kt',
            'IamPermissionService.kt',
            'IamAuthResource.kt',
            ...(iamProfileEnabled ? ['IamProfileResource.kt', 'MaintainIamAccountCommandHandler.kt'] : [])
        ].forEach((fileName) => {
            this.fs.copyTpl(this.templatePath(`identity-access-management/src/main/kotlin/infrastructure/security/${fileName}.tpl`), this.destinationPath(`${modulePrefix}src/main/kotlin/${this.model.rootPackage.split('.').join('/')}/${IAM_PACKAGE_SEGMENT}/infrastructure/security/${fileName}`), {
                rootPackage: this.model.rootPackage,
                security,
                dataAccessEnabled: require('./access-policy').dataAccessEnabled(model),
                iamTenantScoped: tenantScoped(model, IAM_CONTEXT),
                iamControlScoped: Boolean(model.tenancy) && !tenantScoped(model, IAM_CONTEXT),
                iamProfileEnabled,
                tenancyEnabled: Boolean(model.tenancy),
                iam
            });
        });
    },

    _runtimeConfig(appName) {
        const index = this.currentDeployment ? this.currentDeploymentIndex : 0;
        const sharedDatabase = tenantDatabaseName(this.fullModel ?? this.model);
        const appPort = 8080 + index;
        return {
            appName,
            aiIntegrationEnabled: hasBuiltinCapability(this.model, 'AiIntegration'),
            iamEnabled: this._shouldWriteIamIntoCurrentModule(),
            appPort,
            dbPort: sharedDatabase ? 5432 : 5432 + index,
            umadbPort: 50051 + index,
            dbName: sharedDatabase ?? safeDatabaseName(appName),
            composeFile: 'docker-compose.yml',
            envFile: '.env',
            dockerComposeEnabled: sharedDatabase && index > 0 ? 'false' : 'true',
            deploymentFrontends: this._deploymentFrontends(appName, appPort),
            externalSystems: this._externalSystemConfigs(),
            integrationClients: this._integrationClientConfigs(),
            syncSourceContexts: this._syncSourceContextConfigs()
        };
    },

    _syncSourceContextConfigs() {
        const contexts = new Map();
        for (const slice of this.model.slices ?? []) {
            for (const readmodel of slice.readmodels ?? []) {
                if (!readmodel.syncSource) continue;
                const parts = String(readmodel.syncSource).split('.').filter(Boolean);
                const sourceContext = parts.length > 1 ? parts.slice(0, -1).join('.') : '';
                if (!sourceContext) continue;
                const configKey = kebab(sourceContext);
                contexts.set(configKey, {
                    sourceContext,
                    configKey,
                    env: `MEDOL_SYNC_SOURCE_BASE_URLS_${mapEnvKey(sourceContext)}`
                });
            }
        }
        return [...contexts.values()].sort((a, b) => a.configKey.localeCompare(b.configKey));
    },

    _deploymentFrontends(appName, appPort) {
        if (!this.currentDeployment) return [];
        const currentDeploymentName = kebab(this.currentDeployment.name);
        const frontendApplications = this.fullModel?.frontendApplications ?? this.model.frontendApplications ?? [];
        let offset = 0;

        return frontendApplications
            .map((application) => {
                const backendNames = Array.from(new Set((application.contexts ?? [])
                    .map((context) => context.backend)
                    .filter(Boolean)
                    .map(kebab)));
                if (backendNames.length !== 1 || backendNames[0] !== currentDeploymentName) return undefined;

                const serviceName = kebab(application.name ?? application.title) || `${appName}-console`;
                const prefix = envPrefix(serviceName);
                const backendPrefix = envPrefix(appName);
                const defaultPort = 5173 + this.currentDeploymentIndex + offset;
                offset += 1;

                return {
                    applicationName: application.name,
                    serviceName,
                    imageEnv: `${prefix}_IMAGE`,
                    portEnv: `${prefix}_PORT`,
                    apiUrlEnv: `${prefix}_API_URL`,
                    backendApiUrlEnv: `VITE_${backendPrefix}_API_URL`,
                    defaultPort,
                    defaultApiUrl: `http://localhost:${appPort}`
                };
            })
            .filter(Boolean);
    },

    _externalSystemConfigs() {
        return (this.model.externalSystems ?? []).map((external) => ({
            ...external,
            className: pascal(external.name),
            configKey: kebab(external.name),
            endpointEnv: external.endpoint?.type === 'config' ? external.endpoint.key : `${kebab(external.name).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_URL`
        }));
    },

    _integrationClientConfigs() {
        const localContexts = new Set((this.model.contexts ?? []).map((context) => context.name));
        return (this.fullModel?.deployments ?? this.model.deployments ?? [])
            .filter((deployment) => !(deployment.contexts ?? []).some((context) => localContexts.has(context.name)))
            .map((deployment) => {
                const configKey = kebab(deployment.name);
                return {
                    name: deployment.name,
                    configKey,
                    endpointEnv: `${configKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_URL`
                };
            });
    },

    _writeExternalSystems() {
        const externalSystems = this._externalSystemConfigs();
        for (const external of externalSystems) {
            this.fs.write(
                this._kotlinPath(`external/${external.className}Properties.kt`),
                this._renderExternalProperties(external)
            );
            this.fs.write(
                this._kotlinPath(`external/${external.className}Client.kt`),
                this._renderExternalClient(external)
            );
            if ((external.capabilities ?? []).some((capability) => capability.type === 'event')) {
                this.fs.write(
                    this._kotlinPath(`external/${external.className}EventResource.kt`),
                    this._renderExternalEventResource(external)
                );
            }
        }
    },

    _renderExternalProperties(external) {
        return `package ${this.model.rootPackage}.external

import org.springframework.boot.context.properties.ConfigurationProperties

@ConfigurationProperties(prefix = "external.${external.configKey}")
data class ${external.className}Properties(
    var endpoint: String = ""
)
`;
    },

    _renderExternalClient(external) {
        const commandMethods = (external.capabilities ?? [])
            .filter((capability) => capability.type === 'command')
            .map((capability) => this._renderExternalCommandMethod(capability))
            .join('\n\n');
        return `package ${this.model.rootPackage}.external

import org.springframework.cloud.openfeign.FeignClient
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import ${this.model.rootPackage}.shared.security.MedolFeignSecurityConfiguration

@FeignClient(
    name = "${external.configKey}",
    url = "\\${'${'}external.${external.configKey}.endpoint:}",
    configuration = [MedolFeignSecurityConfiguration::class]
)
interface ${external.className}Client {
${commandMethods}
}
`;
    },

    _renderExternalCommandMethod(capability) {
        const methodName = lowerCamel(capability.name);
        const route = kebab(capability.name);
        return `    @PostMapping("/${route}")
    fun ${methodName}(@RequestBody payload: Map<String, Any?>): Any?`;
    },

    _renderExternalEventResource(external) {
        const eventMethods = (external.capabilities ?? [])
            .filter((capability) => capability.type === 'event')
            .map((capability) => this._renderExternalEventMethod(capability))
            .join('\n\n');
        return `package ${this.model.rootPackage}.external

import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/external/${external.configKey}/events")
class ${external.className}EventResource {
${eventMethods}
}
`;
    },

    _renderExternalEventMethod(capability) {
        const methodName = lowerCamel(capability.name);
        const route = kebab(capability.name);
        return `    @PostMapping("/${route}")
    fun ${methodName}(@RequestBody payload: Map<String, Any?>): ResponseEntity<Void> =
        ResponseEntity.accepted().build()`;
    },

    _writeAgentSkills() {
        const agentTemplates = path.resolve(__dirname, '../../common/agent-templates');
        this.fs.copy(agentTemplates, this.destinationPath('.agent'));
    },

    _copyMavenWrapper() {
        this.fs.copy(this.templatePath('.mvn'), this.destinationPath('.mvn'));
        this.fs.copy(this.templatePath('mvnw'), this.destinationPath('mvnw'));
        this.fs.copy(this.templatePath('mvnw.cmd'), this.destinationPath('mvnw.cmd'));
    },

    _writeDevSeedScript() {
        this.fs.copy(this.templatePath('seed-dev-data.mjs'), this.destinationPath('scripts/seed-dev-data.mjs'));
        this.fs.copy(this.templatePath('clean-docker-compose-data.mjs'), this.destinationPath('scripts/clean-docker-compose-data.mjs'));
        const imageModules = this._deployableImageModules();
        const imageTarName = this._imageTarName();
        this.fs.copyTpl(this.templatePath('image-bundle.mjs.tpl'), this.destinationPath('scripts/image-bundle.mjs'), {
            imageModules,
            imageTarName
        });
        this.fs.copy(this.templatePath('build-images.mjs'), this.destinationPath('scripts/build-images.mjs'));
        this.fs.copy(this.templatePath('export-images.mjs'), this.destinationPath('scripts/export-images.mjs'));
        this.fs.copy(this.templatePath('import-images.mjs'), this.destinationPath('scripts/import-images.mjs'));
        this.fs.copy(this.templatePath('push-images.mjs'), this.destinationPath('scripts/push-images.mjs'));
        this.fs.copy(this.templatePath('dependency-images.mjs'), this.destinationPath('scripts/dependency-images.mjs'));
        this.fs.copy(this.templatePath('pull-dependency-images.mjs'), this.destinationPath('scripts/pull-dependency-images.mjs'));
        this.fs.copy(this.templatePath('export-dependency-images.mjs'), this.destinationPath('scripts/export-dependency-images.mjs'));
        this.fs.copy(this.templatePath('collect-deployment-compose-files.mjs'), this.destinationPath('scripts/collect-deployment-compose-files.mjs'));
    },

    _deployableImageModules() {
        const deployments = this.model.deployments ?? [];
        if (deployments.length > 0) {
            return deployments.map((deployment) => this._deploymentModuleName(deployment));
        }
        return [kebab(this.model.domain) || 'medol-application'];
    },

    _imageTarName() {
        return `${kebab(this.model.domain) || 'medol-application'}-images.tar`;
    },

    _writeManualInfrastructureDirectories() {
        this.fs.write(this._manualInfrastructurePath('.gitkeep'), '');
        this.fs.write(this._manualTestInfrastructurePath('.gitkeep'), '');
        this._writeCreateOnly(this._manualDomainPath('.gitkeep'), '');
        this._writeCreateOnly(this._manualTestDomainPath('.gitkeep'), '');
        for (const directory of this._manualInfrastructurePortDirectories()) {
            this.fs.write(this._manualInfrastructurePath(`${directory}/.gitkeep`), '');
            this.fs.write(this._manualTestInfrastructurePath(`${directory}/.gitkeep`), '');
        }
    },

    _writeCreateOnly(targetPath, contents) {
        if (this.fs.exists(targetPath)) return;
        this.fs.write(targetPath, contents);
    },

    _manualInfrastructurePortDirectories() {
        const directories = new Set();
        for (const slice of this.model.slices ?? []) {
            for (const command of slice.commands ?? []) {
                const directory = manualInfrastructurePortPathForCommand(slice, command);
                if (directory) {
                    directories.add(directory);
                }
            }
        }
        return [...directories].sort();
    },

    _kotlinPath(relative) {
        return this.destinationPath(this._modulePath(`src/main/kotlin/${this.model.rootPackage.split('.').join('/')}/context/${relative}`));
    },

    _rootKotlinPath(relative) {
        return this.destinationPath(this._modulePath(`src/main/kotlin/${this.model.rootPackage.split('.').join('/')}/${relative}`));
    },

    _sharedKernelKotlinPath(relative) {
        const base = `src/main/kotlin/${this.model.rootPackage.split('.').join('/')}/${relative}`;
        return this.destinationPath((this.writingSharedKernel || this._usesSharedKernelModule()) ? `${SHARED_KERNEL_MODULE}/${base}` : this._modulePath(base));
    },

    _sharedKernelResourcePath(relative) {
        const base = `src/main/resources/${relative}`;
        return this.destinationPath((this.writingSharedKernel || this._usesSharedKernelModule()) ? `${SHARED_KERNEL_MODULE}/${base}` : this._modulePath(base));
    },

    _testKotlinPath(relative) {
        return this.destinationPath(this._modulePath(`src/test/kotlin/${this.model.rootPackage.split('.').join('/')}/context/${relative}`));
    },

    _rootTestKotlinPath(relative) {
        return this.destinationPath(this._modulePath(`src/test/kotlin/${this.model.rootPackage.split('.').join('/')}/${relative}`));
    },

    _manualInfrastructurePath(relative) {
        return this.destinationPath(this._modulePath(`src/main/kotlin/${this.model.rootPackage.split('.').join('/')}/infrastructure/${relative}`));
    },

    _manualTestInfrastructurePath(relative) {
        return this.destinationPath(this._modulePath(`src/test/kotlin/${this.model.rootPackage.split('.').join('/')}/infrastructure/${relative}`));
    },

    _manualDomainPath(relative) {
        return this.destinationPath(this._modulePath(`src/main/kotlin/${this.model.rootPackage.split('.').join('/')}/domain/${relative}`));
    },

    _manualTestDomainPath(relative) {
        return this.destinationPath(this._modulePath(`src/test/kotlin/${this.model.rootPackage.split('.').join('/')}/domain/${relative}`));
    },

    _modulePath(relative) {
        return this.modulePrefix ? `${this.modulePrefix}/${relative}` : relative;
    },

    _destPath(relative) {
        return this.destinationPath(this._modulePath(relative));
    }
};

module.exports = {applicationWriterMethods};
