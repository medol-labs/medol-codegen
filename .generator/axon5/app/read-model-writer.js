const {recordJourneyOperation, journeyField} = require('./journey-interface');
const {hasBuiltinCapability} = require('../../common/core/builtin-capabilities');
const {accessPolicyFor, policyLiteral, writeAccessSupport, writeBusinessAccessSource, dataAccessEnabled} = require('./access-policy');
/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const {
    selectionFor,
    uniqueReservationsForSlice,
    parseUniqueExpression,
    reservationForUniqueExpression,
    uniqueFieldLabel,
    normalizedFieldExpression,
    conceptSelectionFor,
    sliceSelectionFor,
    explicitConsistencyTags,
    selectionFromTags,
    commandFieldsWithSelection,
    fieldsWithSelection,
    eventFieldsWithTags,
    eventTagFieldsFor,
    injectEntityExpression,
    uniqueTags,
    commandIdFields,
    fallbackTags,
    selectionTargetFor,
    stateTargetFor,
    primaryConcept,
    childStateTransitions,
    childTransitionKeyField,
    tagSource,
    renderTagExpression,
    compositeKeyExpression,
    renderDerivedEventTags,
    derivedEventTagProperty,
    relatedEventsForSlice,
    outboundEvents,
    isSelfTransition,
    transitionForCommand,
    conceptStateEnumName,
    stateEnumEntry,
    conceptHasState,
    transitionUsesConceptState,
    renderStateGuard,
    eventArguments,
    fallbackValue,
    nullableType,
    stateFieldType,
    stateFieldDefault,
    readModelStorageImports,
    readModelStorageField,
    readModelStorageType,
    readModelStorageFieldType,
    readModelStorageFieldDefault,
    readModelStorageExpression,
    isScalarValueTypeField,
    valueTypeForField,
    METADATA_FIELD_DEFINITIONS,
    readModelMetadataFields,
    readModelMetadataAssignments,
    mappedType,
    kotlinFieldImports,
    kotlinEnumImports,
    isJpaEnumField,
    uniqueFields,
    uniqueBy,
    groupByMap,
    stringList,
    pascal,
    kebab,
    safeDatabaseName,
    safeDatabaseIdentifier,
    readModelTableName,
    safeIdentifier,
    httpRoute,
    constant,
    kotlinPrimitive,
    kotlinImports,
    renderScalarValueType,
    renderEnum,
    renderObjectValueType,
    renderValidation,
    literal,
    escapeKotlin,
    filterModelByDeployment
} = require('./model-helpers');
const {deploymentName, deploymentScopedProcessingGroup, isDeploymentScopedDataExchangeReadModel, readModelProcessingGroupFor} = require('./axon-processing');
const {contextPackage} = require('../../common/util/value-types');
const {writeOperationAudit} = require('./operation-audit-writer');
const {eventPaths} = require('../../common/core/event-references');
const {_commandTitle, _eventTitle, _readmodelTitle, _sliceTitle} = require('../../common/util/naming');
const {tenantScoped} = require('./tenant-support');
const {projectionExtension} = require('./projection-extensions');

function interactionPlan(model, slice, readmodel, idFields) {
    const policy = readModelAccessPolicyFor(model, readmodel);
    if (policy.fields.length || policy.rules.length > 1 ||
        (model.tenancy && (!model.tenancy.enabled || !tenantScoped(model, slice.context)))) return null;
    const rule = policy.rules[0];
    if (rule && (!['identity.userId', 'identity.organizationId'].includes(rule.source) ||
        !readmodel.fields.some(f => f.name === rule.field && f.type === 'UUID'))) return null;
    const id = idFields.length === 1 && ['UUID', 'String', 'Int', 'Long'].includes(idFields[0].type)
        ? idFields[0].name : null;
    return {rule, id, tenant: !!model.tenancy, pkg: model.rootPackage + '.shared.infrastructure.interaction'};
}

function interactionEndpoints(model, slice, readmodel, idFields, idType, topic, permission) {
    const plan = interactionPlan(model, slice, readmodel, idFields);
    if (!plan) return '    fun interactionUpdates(): ResponseEntity<Void> = ResponseEntity.noContent().build()';
    const {rule, id, tenant, pkg} = plan;
    const scope = rule ? `        val scope = interactionFilter.interactionScope(
            "${escapeKotlin(slice.context ?? slice.chapter)}", "${escapeKotlin(readmodel.name ?? readmodel.title)}",
            ${policyLiteral(readModelAccessPolicyFor(model, readmodel))}
        ) ?: return ResponseEntity.noContent().build()
` : '';
    const args = `"${topic}"` + (tenant ? `, tenant = ${model.rootPackage}.shared.application.tenancy.TenantScope.requireTenant()` : '') +
        (rule ? ', scope = scope' : '');
    const response = 'ResponseEntity<org.springframework.web.servlet.mvc.method.annotation.SseEmitter>';
    return `    fun interactionUpdates(): ${response} {
${scope}        return interaction.subscribe(${pkg}.InteractionKey(${args}))
    }
${id ? `
    @PreAuthorize("isAuthenticated() and (hasAuthority('*:*') or hasAuthority('${permission}:read'))")
    @GetMapping("/{id}/_interaction/updates", produces = ["text/event-stream"])
    fun resourceUpdates(@PathVariable id: ${idType}): ${response} {
${scope}        repository.findByIdWithAccessPolicy(id) ?: return ResponseEntity.notFound().build()
        return interaction.subscribe(${pkg}.InteractionKey(${args}, resource = id))
    }
` : ''}
    @field:org.springframework.beans.factory.annotation.Autowired
    private lateinit var interaction: ${pkg}.InteractionRuntime${rule ? `

    @field:org.springframework.beans.factory.annotation.Autowired
    private lateinit var interactionFilter: ${model.rootPackage}.shared.application.access.ReadModelAccessPolicyFilter` : ''}`;
}

function readModelAccessPolicyFor(model, readmodel) { return accessPolicyFor(model, readmodel); }
function readModelAccessPolicyLiteral(policy) { return policyLiteral(policy); }

function collectionAuthority(view, permission) {
    const list = `hasAuthority('${permission}:list')`;
    return view.queryGrants ? list : `${list} or hasAuthority('${permission}:read')`;
}

function permissionCode(name) {
    return kebab(name)
        .replace(/-/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase();
}

function mergeKotlinImports(...blocks) {
    const seen = new Set();
    return blocks
        .filter(Boolean)
        .flatMap((block) => String(block).split('\n'))
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.startsWith('import ') ? line.replace(/;$/, '') : line)
        .filter((line) => {
            if (seen.has(line)) return false;
            seen.add(line);
            return true;
        })
        .join('\n');
}

function conventionallyCompatibleReadModelField(readModelField, eventField) {
    if (readModelField.type === eventField.type) {
        return true;
    }
    return valueTypeForField(readModelField)?.name === valueTypeForField(eventField)?.name;
}

function bestSemanticFieldMatch(event, candidates, hint) {
    if (!candidates.length) {
        return undefined;
    }
    const ranked = candidates
        .map((field) => {
            return {
                field,
                score: semanticFieldScore(event, field, hint)
            };
        })
        .sort((left, right) => right.score - left.score || left.field.name.length - right.field.name.length);
    return ranked[0]?.score > 0 ? ranked[0].field : undefined;
}

function semanticFieldScore(event, field, hint) {
    const eventWords = semanticWords([event.title, event.name, hint].filter(Boolean).join(' '));
    const fieldWords = semanticWords(field.name);
    const overlap = fieldWords.filter((word) => eventWords.includes(word)).length;
    const extraFieldWords = fieldWords.filter((word) => !eventWords.includes(word)).length;
    const suffixBonus = hint && field.name.toLowerCase().endsWith(String(hint).toLowerCase()) ? 2 : 0;
    return overlap * 3 + suffixBonus - extraFieldWords;
}

function bestSemanticStateMatch(event, states) {
    if (!states.length) {
        return undefined;
    }
    const eventWords = semanticWords([event.title, event.name].filter(Boolean).join(' '));
    const ranked = states
        .map((state) => {
            const stateWords = semanticWords(state);
            const overlap = stateWords.filter((word) => eventWords.includes(word)).length;
            const extraStateWords = stateWords.filter((word) => !eventWords.includes(word)).length;
            return {
                state,
                score: overlap * 3 - extraStateWords
            };
        })
        .sort((left, right) => right.score - left.score || left.state.length - right.state.length);
    return ranked[0]?.score > 0 ? ranked[0].state : undefined;
}

function ownsState(field, context, concept) {
    return field.type === `${concept}.State` && (!field.stateContext || field.stateContext === context);
}

function conceptStates(model, context, conceptName) {
    const concept = (model.concepts ?? []).find((candidate) =>
        candidate.name === conceptName && (!context || candidate.context === context)
    );
    return concept?.states ?? [];
}

function isFailureEvent(event) {
    return semanticWords([event.title, event.name].filter(Boolean).join(' ')).includes('failed');
}

function semanticWords(value) {
    const synonyms = {
        failure: 'failed',
        fail: 'failed',
        fails: 'failed',
        failing: 'failed',
        installation: 'deployment',
        installed: 'deployment',
        install: 'deployment',
        succeeded: 'ready',
        success: 'ready',
        established: 'connected',
        profiled: 'metadata',
        profiling: 'metadata',
        profile: 'metadata',
        reprofiled: 'metadata',
        reprofiling: 'metadata',
        validated: 'contract',
        validation: 'contract',
        revalidated: 'contract',
        revalidation: 'contract'
    };
    return splitWords(value)
        .map((word) => synonyms[word] ?? word)
        .filter((word) => !['event', 'read', 'model', 'reason', 'at'].includes(word));
}

function splitWords(value) {
    return String(value ?? '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[^A-Za-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => word.toLowerCase());
}

function lowerCamel(value) {
    const text = String(value ?? '');
    return text.charAt(0).toLowerCase() + text.slice(1);
}

function singularFieldCandidates(value) {
    const name = String(value ?? '');
    const candidates = [];
    if (name.endsWith('ies')) {
        candidates.push(`${name.slice(0, -3)}y`);
    }
    if (name.endsWith('s')) {
        candidates.push(name.slice(0, -1));
    }
    return uniqueBy(candidates.filter(Boolean), (candidate) => candidate);
}

function readModelPersistencePackage(rootPackage, context, readmodelName) {
    return `${rootPackage}.${context}.infrastructure.secondary.persistence.${_sliceTitle(readmodelName)}`;
}

function readModelPersistencePath(context, readmodelName) {
    return `${context}/infrastructure/secondary/persistence/${_sliceTitle(readmodelName)}`;
}

function isDataExportExecutionAutomation(processor) {
    const metadata = processor.metadata ?? {};
    const uses = String(metadata.uses ?? '').toLowerCase();
    const emits = Object.entries(metadata)
        .filter(([key]) => /^emits\d*$/.test(key))
        .map(([, value]) => String(value).toLowerCase());
    return metadata.on === 'DataExportRequested'
        && (uses === 'platformdataexchange.export' || uses.endsWith('dataexchange.export'))
        && emits.includes('markdataexportprocessing')
        && emits.includes('completedataexport')
        && emits.includes('faildataexport');
}

function dataExportExecutionAutomation(model) {
    return (model.slices ?? [])
        .flatMap((slice) => slice.processors ?? [])
        .find(isDataExportExecutionAutomation);
}

function readModelRepositoryMethodName(filterFields) {
    return filterFields.length > 0 ? 'findAllByFilter' : 'findAll';
}

function publicReadModelFields(model, slice, readmodel) {
    return hasBuiltinCapability(model, 'IdentityAccessManagement') && slice.context === 'IdentityAccessManagement' && readmodel.name === 'UserAccountCatalog'
        ? readmodel.fields.filter((field) => field.name !== 'passwordHash')
        : readmodel.fields ?? [];
}

function exportColumns(readmodel) {
    const metadataFieldNames = new Set(METADATA_FIELD_DEFINITIONS.map((field) => field.name));
    return (readmodel.fields ?? [])
        .filter((field) => field?.name)
        .filter((field) => !metadataFieldNames.has(field.name))
        .filter((field) => !field.generated && !field.excludeFromApi && !field.technicalAttribute)
        .filter((field) => !['version'].includes(String(field.name).toLowerCase()));
}

function dataExportColumnLiteral(field) {
    const label = escapeKotlin(field.label ?? field.title ?? field.name);
    const dictionary = field.dictionary ? `, dictionaryCode = "${escapeKotlin(field.dictionary)}"` : '';
    return `DataExportColumn("${field.name}", "${label}"${dictionary})`;
}

function readModelSlicePackage(readmodel) {
    return safeIdentifier(_readmodelTitle(readmodel.title)).toLowerCase();
}

function dictionaryCapabilityProvider(readmodel, kind) {
    return (readmodel?.capabilityProviders ?? [])
        .find((item) => item?.capability === 'DictionaryMaintenance' && item?.kind === kind && item?.mappings);
}

function isJsonJpaField(field) {
    return field.cardinality === 'Multiple' || valueTypeForField(field)?.kind === 'object';
}

function jpaEntityFieldType(field) {
    return isJsonJpaField(field) ? 'String?' : readModelStorageFieldType(field);
}

function jpaEntityFieldDefault(field) {
    return isJsonJpaField(field) ? 'null' : readModelStorageFieldDefault(field);
}

function jpaEntityImports(fields, rootPackage) {
    return readModelStorageImports((fields ?? []).filter((field) => !isJsonJpaField(field)), rootPackage);
}

function jpaEntityColumnAnnotation(field) {
    if (isJsonJpaField(field) || isLongTextField(field)) return '    @Column(columnDefinition = "text")\n';
    return readModelStorageType(field, false) === 'BigDecimal' ? '    @Column(columnDefinition = "numeric")\n' : '';
}

function isLongTextField(field) {
    if (field.cardinality === 'Multiple') {
        return false;
    }
    if (String(readModelStorageField(field).type ?? '').toLowerCase() === 'text') return true;
    if (String(field.type ?? '').toLowerCase() === 'text') return true;
    if (readModelStorageField(field).type !== 'String') return false;
    return /(?:reason|reasons|message|description|error|output|log|hint|detail|stackTrace)$/i.test(field.name);
}

function isCriteriaField(field) {
    return !isJsonJpaField(field);
}

function criteriaFilterType(field) {
    if (field.name === 'projectionUpdatedAt') return 'RangeFilter<LocalDateTime>';
    const type = readModelStorageType(field, false);
    switch (type) {
        case 'String': return 'StringFilter';
        case 'UUID': return 'StringFilter';
        case 'Int': return 'IntegerFilter';
        case 'Long': return 'LongFilter';
        case 'Float': return 'FloatFilter';
        case 'Double': return 'DoubleFilter';
        case 'BigDecimal': return 'BigDecimalFilter';
        case 'Boolean': return 'BooleanFilter';
        case 'LocalDate': return 'LocalDateFilter';
        case 'LocalDateTime': return 'RangeFilter<LocalDateTime>';
        default: return `Filter<${type}>`;
    }
}

function criteriaFilterImports(fields) {
    const filterTypes = new Set((fields ?? []).map(criteriaFilterType).map((type) => type.replace(/<.*$/, '')));
    return Array.from(filterTypes).sort().map((type) => `import tech.jhipster.service.filter.${type}`).join('\n');
}

function queryServiceSpecificationBuilder(field, entityName) {
    if (field.name === 'projectionUpdatedAt') {
        return `            criteria.projectionUpdatedAt?.let { specification = specification.and(buildLocalDateTimeRangeSpecification(it, Function<Root<${entityName}>, Expression<LocalDateTime>> { root -> root.get("projectionUpdatedAt") })) }`;
    }
    const type = readModelStorageType(field, false);
    const expression = type === 'UUID'
        ? `Function<Root<${entityName}>, Expression<String>> { root -> (root.get<UUID>("${field.name}") as JpaExpression<UUID>).cast(String::class.java) }`
        : `Function<Root<${entityName}>, Expression<${type}>> { root -> root.get("${field.name}") }`;
    const builder = type === 'LocalDateTime'
        ? 'buildLocalDateTimeRangeSpecification'
        : type === 'LocalDate'
            ? 'buildLocalDateRangeSpecification'
            : isRangeCriteriaType(type) ? 'buildExpressionRangeSpecification' : 'buildSpecification';
    return `            criteria.${field.name}?.let { specification = specification.and(${builder}(it, ${expression})) }`;
}

function isRangeCriteriaType(type) {
    return ['Int', 'Long', 'Float', 'Double', 'BigDecimal', 'LocalDate', 'LocalDateTime'].includes(type);
}

function jsonTypeReference(field) {
    return `object : com.fasterxml.jackson.core.type.TypeReference<${readModelStorageFieldType(field)}>() {}`;
}

const readModelWriterMethods = {
    _jpaEntityColumnAnnotation: jpaEntityColumnAnnotation,

    _writeReadModel(packageName, context, slicePackage, slice, readmodel) {
        const name = _readmodelTitle(readmodel.title);
        const tableName = readModelTableName(this.model, slice.context ?? context, readmodel);
        const imports = readModelStorageImports(readmodel.fields, this.model.rootPackage);
        const entityImports = jpaEntityImports(readmodel.fields, this.model.rootPackage);
        const hasJsonJpaFields = (readmodel.fields ?? []).some(isJsonJpaField);
        const metadataFields = readModelMetadataFields(readmodel);
        const scoped = tenantScoped(this.model, slice.context);
        const tenantField = metadataFields.find((field) => field.key === 'TENANT_ID');
        const tenantIndexes = scoped ? [tenantField.name] : [];
        const membershipProvider = this.model.tenancy?.memberships;
        if (membershipProvider && membershipProvider.context === slice.context && membershipProvider.readModel === readmodel.name) {
            tenantIndexes.push(`${membershipProvider.mappings.user},${membershipProvider.mappings.tenant}`);
        }
        const indexAnnotation = tenantIndexes.length ? `, indexes = [${tenantIndexes.map((fields, index) => `Index(name = "${safeDatabaseIdentifier(`${tableName}_tenant_${index}_idx`)}", columnList = "${fields.split(',').map(safeDatabaseName).join(',')}")`).join(', ')}]` : '';
        if (scoped && (readmodel.sync || this._isSyncReadModelSource?.(slice, readmodel))) {
            throw new Error('Tenant-scoped readmodel sync requires a tenant-partitioned checkpoint/outbox adapter; default unpartitioned sync is not allowed.');
        }
        const metadataImports = metadataFields.some((field) => field.type.startsWith('LocalDateTime'))
            ? 'import java.time.LocalDateTime'
            : '';
        const allImports = mergeKotlinImports(imports, metadataImports);
        const allEntityImports = mergeKotlinImports(entityImports, metadataImports);
        const ids = readmodel.fields.filter((field) => field.idAttribute);
        const idFields = ids.length > 0 ? ids : readmodel.fields.slice(0, 1);
        const id = idFields[0];
        const compositeId = idFields.length > 1;
        const entityFields = [
            ...readmodel.fields.map((field) => {
                const annotation = idFields.some((candidate) => candidate.name === field.name) ? '    @Id\n' : '';
                const enumAnnotation = isJpaEnumField(field) ? '    @Enumerated(EnumType.STRING)\n' : '';
                const columnAnnotation = jpaEntityColumnAnnotation(field);
                return `${annotation}${enumAnnotation}${columnAnnotation}    var ${field.name}: ${jpaEntityFieldType(field)} = ${jpaEntityFieldDefault(field)}`;
            }),
            ...metadataFields.map((field) => `${scoped && field.key === 'TENANT_ID' ? '    @Id\n    @Column(nullable = false)\n' : ''}    var ${field.name}: ${field.type} = null`)
        ].join('\n');
        const keyName = `${name}Key`;
        const keyDeclaration = compositeId
            ? `data class ${keyName}(\n${idFields.map((field) => `    var ${field.name}: ${readModelStorageType(field, true)} = null`).join(',\n')}\n) : java.io.Serializable\n\n`
            : '';
        const projectionFields = [
            ...readmodel.fields.map((field) => `    var ${field.name}: ${readModelStorageFieldType(field)} = ${readModelStorageFieldDefault(field)}`),
            ...metadataFields.map((field) => `    var ${field.name}: ${field.type} = null`)
        ].join('\n');
        const assignMetadata = `
    override fun assignMetadata(metadata: ${this.model.rootPackage}.shared.application.metadata.MetadataSnapshot, updateTimestamp: Boolean) {
${metadataFields.map((field) => `        ${field.sourceName === 'projectionUpdatedAt' ? 'if (updateTimestamp) ' : ''}this.${field.name} = metadata.${field.sourceName}`).join('\n')}
    }`;
        const hints = id && interactionPlan(this.model, slice, readmodel, idFields);
        const storageKeyName = scoped ? `${name}TenantKey` : keyName;
        const storageKeyDeclaration = scoped ? `data class ${storageKeyName}(\n${[...idFields.map((field) => `    var ${field.name}: ${readModelStorageType(field, true)} = null`), `    var ${tenantField.name}: String? = null`].join(',\n')}\n) : java.io.Serializable\n\n` : '';
        const idClassAnnotation = compositeId || scoped ? `@IdClass(${storageKeyName}::class)\n` : '';
        const publicFields = publicReadModelFields(this.model, slice, readmodel);
        const resultFields = [
            ...publicFields.map((field) => `    val ${field.name}: ${readModelStorageType(field, true)}`),
            ...metadataFields.map((field) => `    val ${field.name}: ${field.type} = null`)
        ].join(',\n');
        const resultArguments = [
            ...publicFields.map((field) => `    ${field.name} = ${field.name}`),
            ...metadataFields.map((field) => `    ${field.name} = ${field.name}`)
        ].join(',\n');
        const queryDeclaration = readmodel.listElement || !id
            ? `class ${name}Query`
            : `data class ${name}Query(val ${id.name}: ${readModelStorageType(id, false)})`;
        const idType = compositeId ? keyName : readModelStorageType(id, false);
        const filterFields = readModelFilterFields(readmodel);
        const criteriaFields = [
            ...publicFields.filter(isCriteriaField),
            ...metadataFields.filter((field) => field.name === 'projectionUpdatedAt')
        ];
        const criteriaDeclaration = criteriaFields.length > 0
            ? `
class ${name}Criteria {
${criteriaFields.map((field) => `    var ${field.name}: ${criteriaFilterType(field)}? = null`).join('\n')}
}
`
            : '';
        const criteriaImports = criteriaFields.length > 0 ? criteriaFilterImports(criteriaFields) : '';
        const filterParameters = filterFields
            .map((field) => `${field.name}: ${readModelStorageType(field, false)}?`)
            .join(', ');
        const filterSignaturePrefix = filterFields.length > 0 ? `${filterParameters}, ` : '';
        const projectionLookups = projectionLookupFields(readmodel, idFields);
        const partialLookupMethods = projectionLookups.length
            ? projectionLookups.map((field) =>
                `    fun findProjectionsBy${pascal(field.name)}(${field.name}: ${readModelStorageType(field, false)}): List<${name}Projection>`
            ).join('\n')
            : '';
        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${name}.kt`), `package ${packageName}

import org.springframework.data.domain.Page
import org.springframework.data.domain.Pageable
${metadataFields.length > 0 ? `import ${this.model.rootPackage}.shared.application.metadata.MetadataProjection\n` : ''}${allImports}
${criteriaImports ? `${criteriaImports}\n` : ''}

${keyDeclaration}${queryDeclaration}
${criteriaDeclaration}

class ${name}Projection${metadataFields.length > 0 ? ' : MetadataProjection' : ''} {
${projectionFields}
${assignMetadata}
}

fun ${name}Projection.toReadModel(): ${name} =
    ${name}(
${resultArguments}
    )

interface ${name}Repository {
    fun ${readModelRepositoryMethodName(filterFields)}(${filterSignaturePrefix}pageable: Pageable): Page<${name}>
    fun findAllByCriteria(criteria: ${name}Criteria?, pageable: Pageable): Page<${name}>
${id ? `    fun findById(id: ${idType}): ${name}?\n    fun findByIdWithAccessPolicy(id: ${idType}): ${name}?\n` : ''}    fun findProjectionById(id: ${idType}): ${name}Projection?
${partialLookupMethods ? `${partialLookupMethods}\n` : ''}    fun save(projection: ${name}Projection)
}

data class ${name}(
${resultFields}
)
`);
        this.fs.write(this._kotlinPath(`${readModelPersistencePath(context, name)}/${name}Entity.kt`), `package ${readModelPersistencePackage(this.model.rootPackage, context, name)}

import jakarta.persistence.Entity
import jakarta.persistence.Column
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.Id
import jakarta.persistence.IdClass
import jakarta.persistence.Table
${tenantIndexes.length ? 'import jakarta.persistence.Index\n' : ''}
${metadataFields.length > 0 ? `import ${this.model.rootPackage}.shared.application.metadata.MetadataProjection\n` : ''}${compositeId ? `import ${packageName}.${keyName}\n` : ''}${allEntityImports}

${storageKeyDeclaration}${idClassAnnotation}${hints ? `@jakarta.persistence.EntityListeners(${hints.pkg}.InteractionListener::class)\n` : ''}@Entity
@Table(name = "${tableName}"${this.model.tenancy && !scoped ? ', schema = "__medol_control__"' : ''}${indexAnnotation})
class ${name}Entity${metadataFields.length > 0 ? ' : MetadataProjection' : ''}${hints ? `${metadataFields.length ? ', ' : ' : '}${hints.pkg}.InteractionProjection` : ''} {
${entityFields}
${hints ? `
    @field:jakarta.persistence.Transient
    override var previousInteractionKey: ${hints.pkg}.InteractionKey? = null

    override fun interactionKey(): ${hints.pkg}.InteractionKey? {
        return ${hints.pkg}.InteractionKey("${context}.${name}"${hints.tenant ? `, tenant = this.${tenantField.name} ?: return null` : ''}${hints.rule ? `, scope = this.${hints.rule.field} ?: return null` : ''}${hints.id ? `, resource = this.${hints.id}` : ''})
    }
` : ''}
${assignMetadata}
}
`);
        if (id) {
            this._writeReadModelAccessPolicySupport();
            this._writeReadModelJpaRepository(packageName, context, slicePackage, slice, readmodel, name, idFields, hasJsonJpaFields);
            if (readmodel.exportable) {
                this._writeDataExportSupport();
            }
            this._writeReadModelResource(packageName, context, slicePackage, slice, readmodel, name, idFields);
            writeOperationAudit(this, {packageName, context, slicePackage, slice, readmodel, name});
            this._writeReadModelProjector(packageName, context, slicePackage, slice, readmodel, name, idFields);
            this._writeDictionaryDataExportLabelProviderIfNeeded(packageName, context, slicePackage, slice, readmodel);
            if (readmodel.sync) {
                this._writeSyncReadModelSupport();
                this._writeSyncReadModelRegistration(packageName, context, slicePackage, readmodel, name, idFields);
            }
        }
    },

    _writeReadModelAccessPolicySupport() {
        if (this._readModelAccessPolicySupportWritten) return;
        this._readModelAccessPolicySupportWritten = true;
        writeAccessSupport(this);
    },

    _writeDictionaryDataExportLabelProviderIfNeeded(packageName, context, slicePackage, slice, readmodel) {
        if (!hasBuiltinCapability(this.model, 'DictionaryMaintenance')) return;
        const translationProvider = dictionaryCapabilityProvider(readmodel, 'dictionaryTranslations');
        if (!translationProvider?.mappings?.code || !translationProvider?.mappings?.value || !translationProvider?.mappings?.locale || !translationProvider?.mappings?.label) {
            return;
        }
        const valueSource = this._findCapabilityProviderReadModel('dictionaryValues', slice.context ?? slice.boundedContext ?? context);
        if (!valueSource?.readmodel || !valueSource?.provider?.mappings?.code || !valueSource?.provider?.mappings?.value || !valueSource?.provider?.mappings?.label) {
            return;
        }
        const className = `${_readmodelTitle(readmodel.title)}DataExportLabelProvider`;
        const valueName = _readmodelTitle(valueSource.readmodel.title);
        const translationName = _readmodelTitle(readmodel.title);
        const valuePackage = `${this.model.rootPackage}.${contextPackage(valueSource.slice.context ?? valueSource.slice.boundedContext ?? context)}.${_sliceTitle(valueSource.slice.title)}`;
        const valueMappings = valueSource.provider.mappings;
        const translationMappings = translationProvider.mappings;
        const valueFilterArgs = [
            'dictionaryCode',
            ...(valueMappings.active ? ['true'] : []),
            ...(valueMappings.state ? ['null'] : []),
            'pageable'
        ].join(', ');
        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${className}.kt`), `package ${packageName}

import org.springframework.data.domain.Page
import org.springframework.data.domain.PageRequest
import org.springframework.data.domain.Pageable
import org.springframework.stereotype.Component
import ${valuePackage}.${valueName}
import ${valuePackage}.${valueName}Repository
import ${packageName}.${translationName}
import ${packageName}.${translationName}Repository
import ${this.model.rootPackage}.shared.application.export.DataExportDictionaryLabelProvider

@Component
class ${className}(
    private val dictionaryValues: ${valueName}Repository,
    private val dictionaryTranslations: ${translationName}Repository
) : DataExportDictionaryLabelProvider {
    override fun labels(dictionaryCode: String, locale: String?): Map<String, String> {
        val labels = mutableMapOf<String, String>()
        loadDictionaryValues(dictionaryCode).forEach { value ->
            val valueCode = value.${valueMappings.value} ?: return@forEach
            labels[valueCode] = value.${valueMappings.label} ?: valueCode
        }
        fallbackLocales(locale).forEach { currentLocale ->
            loadDictionaryTranslations(dictionaryCode, currentLocale).forEach { translation ->
                val valueCode = translation.${translationMappings.value} ?: return@forEach
                labels[valueCode] = translation.${translationMappings.label} ?: labels[valueCode] ?: valueCode
            }
        }
        return labels
    }

    private fun fallbackLocales(locale: String?): List<String> {
        val normalized = locale?.trim()?.takeIf { it.isNotEmpty() } ?: return emptyList()
        val base = normalized.substringBefore("-").substringBefore("_")
        return listOf(base, normalized).distinct()
    }

    private fun loadDictionaryValues(dictionaryCode: String): List<${valueName}> =
        loadAll { pageable -> dictionaryValues.findAllByFilter(${valueFilterArgs}) }

    private fun loadDictionaryTranslations(dictionaryCode: String, locale: String): List<${translationName}> =
        loadAll { pageable -> dictionaryTranslations.findAllByFilter(dictionaryCode, null, locale, pageable) }

    private fun <T> loadAll(fetch: (Pageable) -> Page<T>): List<T> {
        val records = mutableListOf<T>()
        var pageNumber = 0
        do {
            val page = fetch(PageRequest.of(pageNumber, 1000))
            records += page.content
            pageNumber += 1
        } while (pageNumber < page.totalPages)
        return records
    }
}
`);
    },

    _findCapabilityProviderReadModel(kind, contextName) {
        const model = this.fullModel ?? this.model;
        for (const candidateSlice of model?.slices ?? []) {
            if (contextName && candidateSlice.context !== contextName && candidateSlice.boundedContext !== contextName) {
                continue;
            }
            for (const candidateReadModel of candidateSlice.readmodels ?? []) {
                const provider = dictionaryCapabilityProvider(candidateReadModel, kind);
                if (provider) {
                    return {slice: candidateSlice, readmodel: candidateReadModel, provider};
                }
            }
        }
        return null;
    },

    _writeDataExportSupport() {
        if (this._dataExportSupportWritten) {
            this._writeDataExportJobAxonPorts();
            return;
        }
        this._dataExportSupportWritten = true;
        const basePath = 'shared/application/export';
        const basePackage = `${this.model.rootPackage}.shared.application.export`;
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/DataExportModels.kt`), `package ${basePackage}

import java.time.Instant
import java.util.UUID

data class DataExportColumn(
    val field: String,
    val label: String? = null,
    val dictionaryCode: String? = null
)

data class DataExportRequest(
    val columns: List<DataExportColumn>? = null,
    val requestedLocale: String? = null
)

data class DataExportSortOrder(
    val property: String,
    val direction: String = "ASC"
)

data class DataExportJobResponse(
    val jobId: UUID,
    val status: String,
    val fileName: String? = null,
    val errorMessage: String? = null
)

data class DataExportJobRequestMessage(
    val dataExportJobId: UUID,
    val resourceName: String,
    val criteriaJson: String,
    val sortJson: String,
    val columnsJson: String,
    val requestedLocale: String?,
    val requestedAt: Instant,
    val snapshotUpperBound: Instant,
    val requestHash: String,
    val fileName: String,
    val requestedBy: String? = null
)

data class DataExportExecutionTask(
    val dataExportJobId: UUID,
    val resourceName: String,
    val criteriaJson: String,
    val sortJson: String,
    val columnsJson: String,
    val requestedLocale: String?,
    val requestedAt: Instant,
    val snapshotUpperBound: Instant,
    val requestHash: String,
    val fileName: String,
    val requestedBy: String? = null
)

data class DataExportExecutionResult(
    val fileName: String,
    val filePath: String,
    val rowCount: Long
)
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/DataExportProperties.kt`), `package ${basePackage}

import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.stereotype.Component

@Component
@ConfigurationProperties(prefix = "medol.data-exchange.export")
class DataExportProperties {
    var pageSize: Int = 1000
    var asyncThreshold: Long = 10000
    var maxRows: Long = 800000
    var storagePath: String = "build/data-exports"
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/DataExportPorts.kt`), `package ${basePackage}

import java.util.UUID

interface DataExportJobRequestPort {
    fun request(message: DataExportJobRequestMessage)
}

interface DataExportJobLifecyclePort {
    fun markProcessing(dataExportJobId: UUID)
    fun complete(dataExportJobId: UUID, fileName: String, filePath: String, rowCount: Long)
    fun fail(dataExportJobId: UUID, errorMessage: String)
}

interface DataExportResourceExecutor {
    val resourceName: String
    fun execute(task: DataExportExecutionTask): DataExportExecutionResult
}

interface DataExportDictionaryLabelProvider {
    fun labels(dictionaryCode: String, locale: String?): Map<String, String>
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/DataExportService.kt`), `package ${basePackage}

import com.fasterxml.jackson.core.type.TypeReference
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.beans.factory.ObjectProvider
import org.springframework.core.io.ByteArrayResource
import org.springframework.data.domain.Page
import org.springframework.data.domain.PageRequest
import org.springframework.data.domain.Pageable
import org.springframework.data.domain.Sort
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.stereotype.Service
import org.springframework.web.server.ResponseStatusException
import java.net.URLEncoder
import java.nio.file.Files
import java.nio.file.Path
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.security.MessageDigest
import java.util.UUID
import kotlin.io.path.createDirectories

@Service
class DataExportService(
    private val properties: DataExportProperties,
    private val objectMapper: ObjectMapper,
    private val requestPort: ObjectProvider<DataExportJobRequestPort>,
    private val dictionaryLabelProviders: ObjectProvider<DataExportDictionaryLabelProvider>,
    private val currentUsers: ${this.model.rootPackage}.shared.security.CurrentUserProvider${dataAccessEnabled(this.model) ? `,\n    private val backgroundAccess: ${this.model.rootPackage}.shared.application.access.BackgroundDataAccess` : ''}
) {
    private val accessorCache = java.util.concurrent.ConcurrentHashMap<String, java.lang.reflect.Method?>()
    private val columnsType = object : TypeReference<List<DataExportColumn>>() {}
    private val sortType = object : TypeReference<List<DataExportSortOrder>>() {}

    fun pageSize(): Int = properties.pageSize.coerceAtLeast(1)

    fun validatedColumns(requested: List<DataExportColumn>?, allowed: List<DataExportColumn>): List<DataExportColumn> {
        val allowedByField = allowed.associateBy { it.field }
        val selected = requested
            ?.mapNotNull { requestedColumn ->
                allowedByField[requestedColumn.field]?.copy(
                    label = requestedColumn.label ?: allowedByField[requestedColumn.field]?.label,
                    dictionaryCode = requestedColumn.dictionaryCode ?: allowedByField[requestedColumn.field]?.dictionaryCode
                )
            }
            ?.takeIf { it.isNotEmpty() }
            ?: allowed
        return selected
    }

    fun <T : Any> export(
        resourceName: String,
        columns: List<DataExportColumn>,
        criteria: Any,
        sort: Sort,
        firstPage: Page<T>,
        fetchPage: (Pageable) -> Page<T>,
        requestedLocale: String? = null,
        snapshotUpperBound: Instant? = null,
        protectedAccess: Boolean = false
    ): ResponseEntity<Any> {
        val total = firstPage.totalElements
        if (total > properties.maxRows) {
            throw ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY, "Data export exceeds the configured maximum row count.")
        }
        val fileName = exportFileName(resourceName)
        return if (total > properties.asyncThreshold) {
            val requestedBy = ${dataAccessEnabled(this.model) ? 'if (protectedAccess) backgroundAccess.prepare() else exportOwner()' : 'exportOwner()'}
            val requestedAt = Instant.now()
            val effectiveSnapshotUpperBound = snapshotUpperBound ?: requestedAt
            val criteriaJson = objectMapper.writeValueAsString(criteria)
            val sortJson = objectMapper.writeValueAsString(sortOrders(sort))
            val columnsJson = objectMapper.writeValueAsString(columns)
            val requestHash = requestHash(resourceName, criteriaJson, sortJson, columnsJson, requestedLocale, effectiveSnapshotUpperBound)
            val jobId = UUID.nameUUIDFromBytes((requestHash + "|" + (requestedBy ?: "")).toByteArray(StandardCharsets.UTF_8))
            val request = DataExportJobRequestMessage(
                dataExportJobId = jobId,
                resourceName = resourceName,
                criteriaJson = criteriaJson,
                sortJson = sortJson,
                columnsJson = columnsJson,
                requestedLocale = requestedLocale,
                requestedAt = requestedAt,
                snapshotUpperBound = effectiveSnapshotUpperBound,
                requestHash = requestHash,
                fileName = fileName,
                requestedBy = requestedBy
            )
            val port = requestPort.getIfAvailable()
                ?: throw ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Data export job request port is not available.")
            port.request(request)
            ResponseEntity.accepted().body(DataExportJobResponse(jobId, "REQUESTED", fileName) as Any)
        } else {
            csvResponse(fileName, renderCsv(columns, firstPage, fetchPage, requestedLocale).content)
        }
    }

    fun csvResponse(fileName: String, content: ByteArray): ResponseEntity<Any> {
        val encoded = URLEncoder.encode(fileName, StandardCharsets.UTF_8).replace("+", "%20")
        return ResponseEntity.ok()
            .header(HttpHeaders.CONTENT_DISPOSITION, "attachment; filename*=UTF-8''$encoded")
            .contentType(MediaType.parseMediaType("text/csv;charset=UTF-8"))
            .body(ByteArrayResource(content) as Any)
    }

    fun <T : Any> writeCsvFile(
        fileName: String,
        columns: List<DataExportColumn>,
        firstPage: Page<T>,
        requestedLocale: String? = null,
        requestedBy: String,
        fetchPage: (Pageable) -> Page<T>
    ): DataExportExecutionResult {
        val rendered = renderCsv(columns, firstPage, fetchPage, requestedLocale)
        val owner = UUID.fromString(requestedBy)
        require(owner != UUID(0, 0)) { "Export owner is required." }
        val directory = exportRoot().resolve("owners").resolve(owner.toString()).createDirectories()
        val path = directory.resolve(UUID.randomUUID().toString() + "-" + Path.of(fileName).fileName).normalize()
        Files.write(path, rendered.content, java.nio.file.StandardOpenOption.CREATE_NEW)
        return DataExportExecutionResult(fileName, path.toString(), rendered.rowCount)
    }

    private fun exportOwner(): String {
        val actor = currentUsers.currentUser()
        if (actor.id == UUID(0, 0)) throw org.springframework.security.access.AccessDeniedException("An authenticated export owner is required.")
        return actor.id.toString()
    }

    private fun exportRoot(): Path = ${this.model.tenancy ? `${this.model.rootPackage}.shared.application.tenancy.TenantFiles.directory(properties.storagePath)` : 'Path.of(properties.storagePath)'}.toAbsolutePath().normalize()

    fun ownedDownload(filePath: String): Path {
        val owner = exportOwner()
        val directory = exportRoot().resolve("owners").resolve(owner).normalize()
        val path = Path.of(filePath).toAbsolutePath().normalize()
        if (!path.startsWith(directory) || path == directory) throw org.springframework.security.access.AccessDeniedException("Export file does not belong to the current user.")
        if (Files.exists(path) && (!Files.isRegularFile(path) || !path.toRealPath().startsWith(directory.toRealPath()))) {
            throw org.springframework.security.access.AccessDeniedException("Export file is outside its owner directory.")
        }
        return path
    }

    fun columnsFromJson(columnsJson: String, allowed: List<DataExportColumn>): List<DataExportColumn> =
        validatedColumns(objectMapper.readValue(columnsJson, columnsType), allowed)

    fun sortFromJson(sortJson: String): Sort {
        val orders = objectMapper.readValue(sortJson, sortType)
        if (orders.isEmpty()) return Sort.unsorted()
        return Sort.by(orders.map {
            Sort.Order(Sort.Direction.fromOptionalString(it.direction).orElse(Sort.Direction.ASC), it.property)
        })
    }

    private data class RenderedCsv(val content: ByteArray, val rowCount: Long)

    private fun <T : Any> renderCsv(
        columns: List<DataExportColumn>,
        firstPage: Page<T>,
        fetchPage: (Pageable) -> Page<T>,
        requestedLocale: String?
    ): RenderedCsv {
        val builder = StringBuilder()
        val dictionaryCache = mutableMapOf<String, Map<String, String>>()
        var rowCount = 0L
        builder.append(columns.joinToString(",") { csvCell(it.label ?: it.field) }).append("\\n")
        appendRows(builder, columns, firstPage.content, requestedLocale, dictionaryCache)
        rowCount += firstPage.content.size
        var pageNumber = 1
        while (pageNumber < firstPage.totalPages) {
            val page = fetchPage(PageRequest.of(pageNumber, pageSize(), firstPage.pageable.sort))
            appendRows(builder, columns, page.content, requestedLocale, dictionaryCache)
            rowCount += page.content.size
            pageNumber += 1
        }
        return RenderedCsv(("\\uFEFF" + builder.toString()).toByteArray(StandardCharsets.UTF_8), rowCount)
    }

    private fun <T : Any> appendRows(
        builder: StringBuilder,
        columns: List<DataExportColumn>,
        rows: List<T>,
        requestedLocale: String?,
        dictionaryCache: MutableMap<String, Map<String, String>>
    ) {
        for (row in rows) {
            builder.append(columns.joinToString(",") { column ->
                csvCell(formatValue(readField(row, column.field), column, requestedLocale, dictionaryCache))
            }).append("\\n")
        }
    }

    private fun readField(row: Any, field: String): Any? {
        val key = row.javaClass.name + "#" + field
        val method = accessorCache.computeIfAbsent(key) {
            val suffix = field.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }
            row.javaClass.methods.firstOrNull { method ->
                method.parameterCount == 0 && (method.name == "get$suffix" || method.name == "is$suffix")
            }
        }
        return method?.invoke(row)
    }

    private fun formatValue(
        value: Any?,
        column: DataExportColumn,
        requestedLocale: String?,
        dictionaryCache: MutableMap<String, Map<String, String>>
    ): String {
        if (value == null) return ""
        if (value is Iterable<*>) {
            return value.map { formatValue(it, column, requestedLocale, dictionaryCache) }
                .filter { it.isNotBlank() }
                .joinToString("; ")
        }
        if (value.javaClass.isArray) {
            return (0 until java.lang.reflect.Array.getLength(value))
                .map { index -> formatValue(java.lang.reflect.Array.get(value, index), column, requestedLocale, dictionaryCache) }
                .filter { it.isNotBlank() }
                .joinToString("; ")
        }
        val rawValue = when (value) {
            is Enum<*> -> value.name
            else -> value.toString()
        }
        val dictionaryCode = column.dictionaryCode
        if (!dictionaryCode.isNullOrBlank()) {
            val labels = dictionaryCache.getOrPut(dictionaryCacheKey(dictionaryCode, requestedLocale)) {
                dictionaryLabels(dictionaryCode, requestedLocale)
            }
            return labels[rawValue] ?: rawValue
        }
        if (value is Boolean) {
            return if (isChineseLocale(requestedLocale)) {
                if (value) "是" else "否"
            } else {
                if (value) "Yes" else "No"
            }
        }
        return rawValue
    }

    private fun dictionaryCacheKey(dictionaryCode: String, requestedLocale: String?): String =
        listOf(requestedLocale.orEmpty(), dictionaryCode).joinToString("\\u001F")

    private fun dictionaryLabels(dictionaryCode: String, requestedLocale: String?): Map<String, String> =
        dictionaryLabelProviders.orderedStream()
            .map { provider -> provider.labels(dictionaryCode, requestedLocale) }
            .filter { labels -> labels.isNotEmpty() }
            .findFirst()
            .orElse(emptyMap())

    private fun isChineseLocale(requestedLocale: String?): Boolean {
        val locale = requestedLocale?.lowercase() ?: return false
        return locale == "zh" || locale.startsWith("zh-") || locale.startsWith("zh_")
    }

    private fun csvCell(value: String): String {
        val escaped = value.replace("\\\"", "\\\"\\\"")
        return if (escaped.any { it == ',' || it == '"' || it == '\\n' || it == '\\r' }) "\\\"$escaped\\\"" else escaped
    }

    private fun exportFileName(resourceName: String): String {
        val timestamp = DateTimeFormatter.ofPattern("yyyyMMddHHmmss")
            .withZone(java.time.ZoneId.systemDefault())
            .format(Instant.now())
        return "${'$'}resourceName-${'$'}timestamp.csv"
    }

    private fun sortOrders(sort: Sort): List<DataExportSortOrder> =
        sort.map { DataExportSortOrder(it.property, it.direction.name) }.toList()

    private fun requestHash(
        resourceName: String,
        criteriaJson: String,
        sortJson: String,
        columnsJson: String,
        requestedLocale: String?,
        snapshotUpperBound: Instant
    ): String {
        val value = listOf(${this.model.tenancy ? `${this.model.rootPackage}.shared.application.tenancy.TenantScope.requireTenant(), ` : ''}resourceName, criteriaJson, sortJson, columnsJson, requestedLocale.orEmpty(), snapshotUpperBound.toString()).joinToString("\\u001F")
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(StandardCharsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/DataExportResourceExecutorRegistry.kt`), `package ${basePackage}

import org.springframework.stereotype.Component

@Component
class DataExportResourceExecutorRegistry(executors: List<DataExportResourceExecutor>) {
    private val executorsByResourceName = executors.associateBy { it.resourceName }

    fun availableResourceNames(): Set<String> = executorsByResourceName.keys

    fun executor(resourceName: String): DataExportResourceExecutor =
        executorsByResourceName[resourceName]
            ?: throw IllegalArgumentException("No data export executor registered for resource $resourceName. Available resources: ${'$'}{availableResourceNames().sorted().joinToString(", ")}")
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/DataExportJobResource.kt`), `package ${basePackage}

import org.springframework.http.ResponseEntity
import org.springframework.security.access.prepost.PreAuthorize
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import java.nio.file.Files
import java.nio.file.Path

@RestController("dataExportJobDownloadResource")
@RequestMapping("/data-export/jobs")
class DataExportJobResource(
    private val dataExportService: DataExportService
) {
    @PreAuthorize("isAuthenticated()")
    @GetMapping("/download")
    fun download(
        @RequestParam filePath: String,
        @RequestParam fileName: String
    ): ResponseEntity<Any> {
        val path = dataExportService.ownedDownload(filePath)
        if (!Files.exists(path)) return ResponseEntity.notFound().build()
        return dataExportService.csvResponse(fileName, Files.readAllBytes(path))
    }
}
`);
        this._writeDataExportJobAxonPorts();
    },

    _writeDataExportJobAxonPorts() {
        if (!hasBuiltinCapability(this.model, 'DataExchange')) return;
        const hasDataExportJobSlice = (this.model.slices ?? []).some((slice) =>
            String(slice.name ?? slice.title ?? '').toLowerCase() === 'dataexportjob'
            || String(slice.name ?? slice.title ?? '').toLowerCase() === 'data-export-job'
        );
        if (!hasDataExportJobSlice) {
            return;
        }
        const packageName = `${this.model.rootPackage}.dataexchange.dataexportjob`;
        const lifecycleCommandNames = ['RequestDataExport', 'MarkDataExportProcessing', 'CompleteDataExport', 'FailDataExport'];
        const lifecycleCommandImports = lifecycleCommandNames.map((name) => {
            const owner = (this.model.slices ?? []).find((candidate) =>
                candidate.context === 'DataExchange' && (candidate.commands ?? []).some((command) => command.name === name));
            // Older models keep all lifecycle commands in the job slice.
            const commandPackage = owner
                ? `${this.model.rootPackage}.${contextPackage(owner.context)}.${_sliceTitle(owner.title ?? owner.name)}`
                : packageName;
            return `import ${commandPackage}.${name}Command`;
        }).join('\n');

        const localDeploymentName = deploymentName(this);
        this.fs.write(this._kotlinPath('dataexchange/dataexportjob/DataExportJobPorts.kt'), `package ${packageName}

${lifecycleCommandImports}
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.core.Metadata
import org.springframework.stereotype.Component
import ${this.model.rootPackage}.shared.application.export.DataExportJobLifecyclePort
import ${this.model.rootPackage}.shared.application.export.DataExportJobRequestMessage
import ${this.model.rootPackage}.shared.application.export.DataExportJobRequestPort
import ${this.model.rootPackage}.shared.application.metadata.MetadataKeys
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID

@Component
class AxonDataExportJobRequestPort(
    private val commandGateway: CommandGateway
) : DataExportJobRequestPort {
    private val metadata: Metadata = Metadata.from(mapOf(MetadataKeys.DEPLOYMENT_NAME to DEPLOYMENT_NAME))

    override fun request(message: DataExportJobRequestMessage) {
        commandGateway.send(
            RequestDataExportCommand(
                dataExportJobId = message.dataExportJobId,
                resourceName = message.resourceName,
                criteriaJson = message.criteriaJson,
                sortJson = message.sortJson,
                columnsJson = message.columnsJson,
                requestedLocale = message.requestedLocale,
                requestedAt = LocalDateTime.ofInstant(message.requestedAt, ZoneOffset.UTC),
                snapshotUpperBound = LocalDateTime.ofInstant(message.snapshotUpperBound, ZoneOffset.UTC),
                requestHash = message.requestHash,
                fileName = message.fileName,
                status = DataExportJobStatus.REQUESTED
            ),
            message.requestedBy?.let { Metadata.from(mapOf(MetadataKeys.DEPLOYMENT_NAME to DEPLOYMENT_NAME, MetadataKeys.USER_ID to it)) } ?: metadata
        ).resultMessage.toCompletableFuture().join()
    }

    companion object {
        const val DEPLOYMENT_NAME = "${localDeploymentName}"
    }
}

@Component
class AxonDataExportJobLifecyclePort(
    private val commandGateway: CommandGateway
) : DataExportJobLifecyclePort {
    private val metadata: Metadata${this.model.tenancy ? '\n        get()' : ''} = Metadata.from(mapOf(MetadataKeys.DEPLOYMENT_NAME to AxonDataExportJobRequestPort.DEPLOYMENT_NAME${this.model.tenancy ? `, MetadataKeys.TENANT_ID to ${this.model.rootPackage}.shared.application.tenancy.TenantScope.requireTenant(), MetadataKeys.USER_ID to ${this.model.rootPackage}.shared.application.tenancy.TenantScope.requireIdentity().userId` : ''}))

    override fun markProcessing(dataExportJobId: UUID) {
        commandGateway.send(MarkDataExportProcessingCommand(dataExportJobId, DataExportJobStatus.PROCESSING), metadata).resultMessage.toCompletableFuture().join()
    }

    override fun complete(dataExportJobId: UUID, fileName: String, filePath: String, rowCount: Long) {
        val encodedFilePath = URLEncoder.encode(filePath, StandardCharsets.UTF_8).replace("+", "%20")
        val encodedFileName = URLEncoder.encode(fileName, StandardCharsets.UTF_8).replace("+", "%20")
        val downloadUri = "/data-export/jobs/download?filePath=$encodedFilePath&fileName=$encodedFileName"
        commandGateway.send(CompleteDataExportCommand(dataExportJobId, fileName, filePath, downloadUri, rowCount, DataExportJobStatus.COMPLETED), metadata).resultMessage.toCompletableFuture().join()
    }

    override fun fail(dataExportJobId: UUID, errorMessage: String) {
        commandGateway.send(FailDataExportCommand(dataExportJobId, errorMessage, DataExportJobStatus.FAILED), metadata).resultMessage.toCompletableFuture().join()
    }
}

object DataExportJobStatus {
    const val REQUESTED = "REQUESTED"
    const val PROCESSING = "PROCESSING"
    const val COMPLETED = "COMPLETED"
    const val FAILED = "FAILED"
}
`);
        if (!hasBuiltinCapability(this.model, 'DataExchange')) return;
        const automation = dataExportExecutionAutomation(this.model);
        if (!automation) {
            return;
        }
        const processorClass = `${pascal(automation.name)}Processor`;
        const eventClass = _eventTitle(automation.metadata?.on ?? 'DataExportRequested');
        this.fs.write(this._kotlinPath(`dataexchange/dataexportjob/${processorClass}.kt`), `package ${packageName}

import org.axonframework.messaging.core.annotation.Namespace
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Component
import ${this.model.rootPackage}.dataexchange.events.${eventClass}
import ${this.model.rootPackage}.shared.application.export.DataExportExecutionTask
import ${this.model.rootPackage}.shared.application.export.DataExportJobLifecyclePort
import ${this.model.rootPackage}.shared.application.export.DataExportResourceExecutorRegistry
import ${this.model.rootPackage}.shared.application.metadata.MetadataKeys
import java.time.ZoneOffset

@Namespace("${deploymentScopedProcessingGroup(this, `automation-data-exchange-${kebab(automation.name)}`)}")
@Component
class ${processorClass}(
    private val registry: DataExportResourceExecutorRegistry,
    private val lifecyclePort: DataExportJobLifecyclePort${this.model.tenancy ? `,\n    private val tenantAccess: ${this.model.rootPackage}.shared.application.tenancy.TenantAccess` : ''}
) {
    private val log = LoggerFactory.getLogger(javaClass)

    @EventHandler
    fun on(event: ${eventClass}, message: EventMessage) {
        if (message.metadata()[MetadataKeys.DEPLOYMENT_NAME]?.toString() != AxonDataExportJobRequestPort.DEPLOYMENT_NAME) {
            return
        }
${this.model.tenancy ? `        ${this.model.rootPackage}.shared.application.tenancy.TenantScope.withIdentity(
            tenantAccess.verify(requireNotNull(message.metadata()["tenantId"]), requireNotNull(message.metadata()["userId"]))
        ) {\n` : ''}
        val task = DataExportExecutionTask(
            dataExportJobId = event.dataExportJobId,
            resourceName = event.resourceName,
            criteriaJson = event.criteriaJson,
            sortJson = event.sortJson,
            columnsJson = event.columnsJson,
            requestedLocale = event.requestedLocale,
            requestedAt = event.requestedAt.toInstant(ZoneOffset.UTC),
            snapshotUpperBound = event.snapshotUpperBound.toInstant(ZoneOffset.UTC),
            requestHash = event.requestHash,
            fileName = event.fileName,
            requestedBy = message.metadata()[MetadataKeys.USER_ID]?.toString()
        )
        try {
            lifecyclePort.markProcessing(event.dataExportJobId)
            val result = registry.executor(event.resourceName).execute(task)
            lifecyclePort.complete(event.dataExportJobId, result.fileName, result.filePath, result.rowCount)
        } catch (ex: Exception) {
            log.warn("Data export job {} failed", event.dataExportJobId, ex)
            lifecyclePort.fail(event.dataExportJobId, ex.message ?: "Data export failed.")
        }
${this.model.tenancy ? '        }' : ''}
    }
}
`);
    },

    _writeSyncReadModelSupport() {
        if (this._syncReadModelSupportWritten) {
            return;
        }
        this._syncReadModelSupportWritten = true;
        const basePath = 'shared/application/sync';
        const basePackage = `${this.model.rootPackage}.shared.application.sync`;
        const outboxBasePath = 'shared/application/outbox';
        const outboxBasePackage = `${this.model.rootPackage}.shared.application.outbox`;
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/SyncReadModelProperties.kt`), `package ${basePackage}

import org.springframework.boot.context.properties.ConfigurationProperties

@ConfigurationProperties("medol.sync")
data class SyncReadModelProperties(
    var enabled: Boolean = true,
    var mode: String = "outbox-delta",
    var sourceBaseUrl: String = "",
    var sourceBaseUrls: Map<String, String> = emptyMap(),
    var pageSize: Int = 200,
    var fixedDelayMs: Long = 30000,
    var parameters: Map<String, String> = emptyMap()
) {
    fun sourceBaseUrlFor(target: SyncReadModelTarget): String =
        sourceBaseUrls.firstMatching(target.sourceContext)
            ?: sourceBaseUrls.firstMatching(target.source)
            ?: sourceBaseUrl

    private fun Map<String, String>.firstMatching(name: String): String? =
        entries.firstOrNull { (key, value) ->
            relaxedKey(key) == relaxedKey(name) && value.isNotBlank()
        }?.value

    private fun relaxedKey(value: String): String =
        value.filter { it.isLetterOrDigit() }.lowercase()
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/SyncReadModelTarget.kt`), `package ${basePackage}

import java.time.LocalDateTime

data class SyncReadModelTarget(
    val name: String,
    val source: String,
    val sourceContext: String,
    val sourceReadModel: String,
    val sourcePath: String,
    val deltaPath: String = "$sourcePath/deltas",
    val fieldMappings: Map<String, String>,
    val queryParameters: (SyncReadModelContext) -> Map<String, String> = { emptyMap() },
    val upsert: (Map<String, Any?>, LocalDateTime) -> Unit
)

data class SyncReadModelContext(
    val properties: SyncReadModelProperties,
    val checkpoint: SyncReadModelCheckpoint?
) {
    fun requiredParameter(name: String, target: String): String =
        properties.parameters[name]
            ?: properties.parameters.entries.firstOrNull { (key, _) -> relaxedKey(key) == relaxedKey(name) }?.value
            ?: throw IllegalArgumentException("Sync target $target requires medol.sync.parameters.$name")

    private fun relaxedKey(value: String): String =
        value.filter { it.isLetterOrDigit() }.lowercase()
}

data class SyncReadModelResult(
    val target: String,
    val itemCount: Int,
    val nextCursor: String? = null,
    val nextSequence: Long? = null
)
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/SyncReadModelAdapter.kt`), `package ${basePackage}

interface SyncReadModelAdapter {
    fun supports(mode: String): Boolean
    fun syncOnce(target: SyncReadModelTarget, checkpoint: SyncReadModelCheckpoint?): SyncReadModelResult
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/SyncReadModelCheckpoint.kt`), `package ${basePackage}

import jakarta.persistence.Entity
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.springframework.data.jpa.repository.JpaRepository
import java.time.LocalDateTime

@Entity
@Table(name = "medol_sync_read_model_checkpoint"${this.model.tenancy ? ', schema = "__medol_control__"' : ''})
class SyncReadModelCheckpoint {
    @Id
    var target: String = ""
    var source: String = ""
    var lastSuccessfulSyncedAt: LocalDateTime? = null
    var lastAttemptedAt: LocalDateTime? = null
    var lastStatus: String = "NEVER_SYNCED"
    var lastError: String? = null
    var syncedItemCount: Int = 0
    var lastCursor: String? = null
    var lastSequence: Long = 0
    var bootstrapCompleted: Boolean = false
}

interface SyncReadModelCheckpointRepository : JpaRepository<SyncReadModelCheckpoint, String>
`);
        this.fs.write(this._sharedKernelKotlinPath(`${outboxBasePath}/MedolOutbox.kt`), `package ${outboxBasePackage}

import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.GeneratedValue
import jakarta.persistence.GenerationType
import jakarta.persistence.Id
import jakarta.persistence.Index
import jakarta.persistence.LockModeType
import jakarta.persistence.Table
import jakarta.persistence.UniqueConstraint
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.axonframework.messaging.eventhandling.EventMessage
import org.slf4j.LoggerFactory
import org.springframework.data.domain.PageRequest
import org.springframework.data.domain.Pageable
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import java.time.Duration
import java.time.LocalDateTime
import java.time.ZoneOffset

@Entity
@Table(
    name = "medol_outbox",
${this.model.tenancy ? '    schema = "__medol_control__",\n' : ''}\
    uniqueConstraints = [
        UniqueConstraint(
            name = "uk_medol_outbox_event",
            columnNames = ["source_context", "source_name", "message_key", "event_id", "operation"]
        )
    ],
    indexes = [
        Index(
            name = "idx_medol_outbox_channel_sequence",
            columnList = "channel, sequence"
        ),
        Index(
            name = "idx_medol_outbox_source_sequence",
            columnList = "source_context, source_name, sequence"
        ),
        Index(
            name = "idx_medol_outbox_queue_available",
            columnList = "channel, status, available_at, sequence"
        )
    ]
)
class MedolOutboxMessage {
    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    var sequence: Long? = null

    var channel: String = ""

    @Column(name = "source_context")
    var sourceContext: String = ""

    @Column(name = "source_name")
    var sourceName: String = ""

    @Column(name = "message_key")
    var messageKey: String = ""
    var operation: String = "UPSERT"

    @Column(name = "event_id")
    var eventId: String = ""

    @Column(name = "event_type")
    var eventType: String = ""

    @Column(name = "occurred_at")
    var occurredAt: LocalDateTime? = null

    @Column(name = "created_at")
    var createdAt: LocalDateTime = LocalDateTime.now()

    @JdbcTypeCode(SqlTypes.LONGVARCHAR)
    @Column(columnDefinition = "text")
    var payloadJson: String = "{}"

    @JdbcTypeCode(SqlTypes.LONGVARCHAR)
    @Column(columnDefinition = "text")
    var headersJson: String = "{}"

    var status: String? = MedolOutboxStatus.AVAILABLE

    @Column(name = "available_at")
    var availableAt: LocalDateTime? = LocalDateTime.now()

    @Column(name = "claimed_by")
    var claimedBy: String? = null

    @Column(name = "claimed_until")
    var claimedUntil: LocalDateTime? = null

    @Column(name = "retry_count")
    var retryCount: Int? = 0

    @Column(name = "processed_at")
    var processedAt: LocalDateTime? = null

    @Column(name = "last_error", columnDefinition = "text")
    var lastError: String? = null
}

object MedolOutboxStatus {
    const val AVAILABLE = "AVAILABLE"
    const val PROCESSING = "PROCESSING"
    const val PROCESSED = "PROCESSED"
    const val FAILED = "FAILED"
}

interface MedolOutboxRepository : JpaRepository<MedolOutboxMessage, Long> {
    fun findByChannelAndSequenceGreaterThanOrderBySequenceAsc(
        channel: String,
        sequence: Long,
        pageable: Pageable
    ): List<MedolOutboxMessage>

    fun findBySourceContextAndSourceNameAndSequenceGreaterThanOrderBySequenceAsc(
        sourceContext: String,
        sourceName: String,
        sequence: Long,
        pageable: Pageable
    ): List<MedolOutboxMessage>

    fun existsByChannelAndMessageKeyAndEventIdAndOperation(
        channel: String,
        messageKey: String,
        eventId: String,
        operation: String
    ): Boolean

    fun existsBySourceContextAndSourceNameAndMessageKeyAndEventIdAndOperation(
        sourceContext: String,
        sourceName: String,
        messageKey: String,
        eventId: String,
        operation: String
    ): Boolean

    fun findFirstByChannelOrderBySequenceDesc(channel: String): MedolOutboxMessage?

    fun findFirstBySourceContextAndSourceNameOrderBySequenceDesc(
        sourceContext: String,
        sourceName: String
    ): MedolOutboxMessage?

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query(
        """
        select message from MedolOutboxMessage message
        where message.channel = :channel
          and (message.status is null or message.status = :status)
          and (message.availableAt is null or message.availableAt <= :availableAt)
        order by message.sequence asc
        """
    )
    fun findAvailableForClaim(
        @Param("channel") channel: String,
        @Param("status") status: String,
        @Param("availableAt") availableAt: LocalDateTime,
        pageable: Pageable
    ): List<MedolOutboxMessage>

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query(
        """
        select message from MedolOutboxMessage message
        where message.channel = :channel
          and message.status = :status
          and message.claimedUntil <= :claimedUntil
        order by message.sequence asc
        """
    )
    fun findExpiredClaimsForClaim(
        @Param("channel") channel: String,
        @Param("status") status: String,
        @Param("claimedUntil") claimedUntil: LocalDateTime,
        pageable: Pageable
    ): List<MedolOutboxMessage>

    fun deleteByStatusAndProcessedAtBefore(status: String, processedAt: LocalDateTime): Long
}

@Component
class MedolOutboxAppender(
    private val repository: MedolOutboxRepository,
    private val objectMapper: ObjectMapper
) {
    private val log = LoggerFactory.getLogger(javaClass)

    fun appendReadModel(
        sourceContext: String,
        sourceReadModel: String,
        readModelKey: String,
        operation: String,
        payload: Any,
        message: EventMessage
    ) {
        val eventId = message.identifier()
        if (repository.existsBySourceContextAndSourceNameAndMessageKeyAndEventIdAndOperation(
                sourceContext,
                sourceReadModel,
                readModelKey,
                eventId,
                operation
            )
        ) {
            log.debug(
                "MEDOL OUTBOX skip duplicate readmodel source={}.{} key={} operation={} eventId={}",
                sourceContext,
                sourceReadModel,
                readModelKey,
                operation,
                eventId
            )
            return
        }
        append(
            channel = readModelOutboxChannel(sourceContext, sourceReadModel),
            sourceContext = sourceContext,
            sourceName = sourceReadModel,
            messageKey = readModelKey,
            operation = operation,
            payload = payload,
            message = message,
            eventId = eventId
        )
    }

    fun append(
        channel: String,
        sourceContext: String,
        sourceName: String,
        messageKey: String,
        operation: String,
        payload: Any,
        message: EventMessage,
        eventId: String = message.identifier(),
        headers: Map<String, Any?> = emptyMap()
    ) {
        if (repository.existsByChannelAndMessageKeyAndEventIdAndOperation(
                channel,
                messageKey,
                eventId,
                operation
            )
        ) {
            log.debug(
                "MEDOL OUTBOX skip duplicate channel={} key={} operation={} eventId={}",
                channel,
                messageKey,
                operation,
                eventId
            )
            return
        }
        val saved = repository.save(MedolOutboxMessage().also {
            it.channel = channel
            it.sourceContext = sourceContext
            it.sourceName = sourceName
            it.messageKey = messageKey
            it.operation = operation
            it.eventId = eventId
            it.eventType = message.type().toString()
            it.occurredAt = LocalDateTime.ofInstant(message.timestamp(), ZoneOffset.UTC)
            it.payloadJson = objectMapper.writeValueAsString(payload)
            it.headersJson = objectMapper.writeValueAsString(headers)
        })
        log.info(
            "MEDOL OUTBOX stored sequence={} channel={} source={}.{} key={} operation={} eventId={} eventType={}",
            saved.sequence,
            saved.channel,
            saved.sourceContext,
            saved.sourceName,
            saved.messageKey,
            saved.operation,
            saved.eventId,
            saved.eventType
        )
    }

    fun appendExternal(
        channel: String,
        sourceContext: String,
        sourceName: String,
        messageKey: String,
        operation: String,
        payload: Any,
        eventId: String,
        eventType: String,
        occurredAt: LocalDateTime = LocalDateTime.now(),
        headers: Map<String, Any?> = emptyMap()
    ) {
        if (repository.existsByChannelAndMessageKeyAndEventIdAndOperation(
                channel,
                messageKey,
                eventId,
                operation
            )
        ) {
            log.debug(
                "MEDOL OUTBOX skip duplicate channel={} key={} operation={} eventId={}",
                channel,
                messageKey,
                operation,
                eventId
            )
            return
        }
        val saved = repository.save(MedolOutboxMessage().also {
            it.channel = channel
            it.sourceContext = sourceContext
            it.sourceName = sourceName
            it.messageKey = messageKey
            it.operation = operation
            it.eventId = eventId
            it.eventType = eventType
            it.occurredAt = occurredAt
            it.payloadJson = objectMapper.writeValueAsString(payload)
            it.headersJson = objectMapper.writeValueAsString(headers)
        })
        log.info(
            "MEDOL OUTBOX stored sequence={} channel={} source={}.{} key={} operation={} eventId={} eventType={}",
            saved.sequence,
            saved.channel,
            saved.sourceContext,
            saved.sourceName,
            saved.messageKey,
            saved.operation,
            saved.eventId,
            saved.eventType
        )
    }
}

@Component
class MedolOutboxQueue(
    private val repository: MedolOutboxRepository
) {
    @Transactional
    fun claimAvailable(
        channel: String,
        consumerId: String,
        batchSize: Int,
        claimTimeout: Duration = Duration.ofMinutes(5)
    ): List<MedolOutboxMessage> {
        val now = LocalDateTime.now()
        val limit = PageRequest.of(0, batchSize.coerceIn(1, 1000))
        val available = repository.findAvailableForClaim(
            channel,
            MedolOutboxStatus.AVAILABLE,
            now,
            limit
        )
        val expired = repository.findExpiredClaimsForClaim(
            channel,
            MedolOutboxStatus.PROCESSING,
            now,
            limit
        )
        val claimed = (available + expired)
            .distinctBy { it.sequence }
            .take(batchSize.coerceIn(1, 1000))
            .onEach {
                it.status = MedolOutboxStatus.PROCESSING
                it.claimedBy = consumerId
                it.claimedUntil = now.plus(claimTimeout)
                it.lastError = null
            }
        return repository.saveAll(claimed).toList()
    }

    @Transactional
    fun markProcessed(sequence: Long) {
        repository.findById(sequence).ifPresent {
            it.status = MedolOutboxStatus.PROCESSED
            it.processedAt = LocalDateTime.now()
            it.claimedBy = null
            it.claimedUntil = null
            repository.save(it)
        }
    }

    @Transactional
    fun markFailed(sequence: Long, error: String?, maxRetries: Int = 10, retryDelay: Duration = Duration.ofSeconds(30)) {
        repository.findById(sequence).ifPresent {
            val nextRetryCount = (it.retryCount ?: 0) + 1
            it.retryCount = nextRetryCount
            it.lastError = error?.take(4000)
            it.claimedBy = null
            it.claimedUntil = null
            if (nextRetryCount >= maxRetries) {
                it.status = MedolOutboxStatus.FAILED
            } else {
                it.status = MedolOutboxStatus.AVAILABLE
                it.availableAt = LocalDateTime.now().plus(retryDelay)
            }
            repository.save(it)
        }
    }

    @Transactional
    fun purgeProcessedBefore(cutoff: LocalDateTime): Long =
        repository.deleteByStatusAndProcessedAtBefore(MedolOutboxStatus.PROCESSED, cutoff)
}

fun readModelOutboxChannel(sourceContext: String, sourceReadModel: String): String =
    "readmodel.$sourceContext.$sourceReadModel"
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/SyncReadModelRegistry.kt`), `package ${basePackage}

import org.springframework.stereotype.Component

@Component
class SyncReadModelRegistry(targets: List<SyncReadModelTarget>) {
    val targets: List<SyncReadModelTarget> = targets.sortedBy { it.name }
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/SyncValueConverters.kt`), `package ${basePackage}

import java.math.BigDecimal
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.util.UUID

object SyncValueConverters {
    fun required(value: String?, target: String, field: String): String =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun required(value: Int?, target: String, field: String): Int =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun required(value: Long?, target: String, field: String): Long =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun required(value: Boolean?, target: String, field: String): Boolean =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun required(value: BigDecimal?, target: String, field: String): BigDecimal =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun required(value: UUID?, target: String, field: String): UUID =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun required(value: LocalDate?, target: String, field: String): LocalDate =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun required(value: LocalDateTime?, target: String, field: String): LocalDateTime =
        value ?: throw IllegalArgumentException("Sync target $target requires field $field")

    fun string(value: Any?): String? = value?.toString()

    fun int(value: Any?): Int? = when (value) {
        is Int -> value
        is Number -> value.toInt()
        is String -> value.takeIf { it.isNotBlank() }?.toInt()
        else -> null
    }

    fun long(value: Any?): Long? = when (value) {
        is Long -> value
        is Number -> value.toLong()
        is String -> value.takeIf { it.isNotBlank() }?.toLong()
        else -> null
    }

    fun decimal(value: Any?): BigDecimal? = when (value) {
        is BigDecimal -> value
        is Number -> BigDecimal.valueOf(value.toDouble())
        is String -> value.takeIf { it.isNotBlank() }?.let(::BigDecimal)
        else -> null
    }

    fun boolean(value: Any?): Boolean? = when (value) {
        is Boolean -> value
        is String -> value.takeIf { it.isNotBlank() }?.toBooleanStrictOrNull()
        else -> null
    }

    fun uuid(value: Any?): UUID? = when (value) {
        is UUID -> value
        is String -> value.takeIf { it.isNotBlank() }?.let(UUID::fromString)
        else -> null
    }

    fun localDate(value: Any?): LocalDate? = when (value) {
        is LocalDate -> value
        is String -> value.takeIf { it.isNotBlank() }?.let(LocalDate::parse)
        else -> null
    }

    fun localDateTime(value: Any?): LocalDateTime? = when (value) {
        is LocalDateTime -> value
        is OffsetDateTime -> value.toLocalDateTime()
        is String -> value.takeIf { it.isNotBlank() }?.let {
            runCatching { LocalDateTime.parse(it) }.getOrElse { _ -> OffsetDateTime.parse(it).toLocalDateTime() }
        }
        else -> null
    }

    fun stringList(value: Any?): List<String> = when (value) {
        is Iterable<*> -> value.mapNotNull { it?.toString() }
        is Array<*> -> value.mapNotNull { it?.toString() }
        is String -> if (value.isBlank()) emptyList() else value.split(",").map { it.trim() }.filter { it.isNotBlank() }
        else -> emptyList()
    }
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/HttpPullSyncReadModelAdapter.kt`), `package ${basePackage}

import com.fasterxml.jackson.core.type.TypeReference
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.stereotype.Component
import org.springframework.web.client.RestClient
import org.springframework.web.util.UriComponentsBuilder

@Component
class HttpPullSyncReadModelAdapter(
    private val properties: SyncReadModelProperties,
    @param:Qualifier("medolInternalRestClient") private val restClient: RestClient,
    private val objectMapper: ObjectMapper
) : SyncReadModelAdapter {
    private val mapType = object : TypeReference<Map<String, Any?>>() {}

    override fun supports(mode: String): Boolean =
        mode.equals("pull-http", ignoreCase = true)

    override fun syncOnce(target: SyncReadModelTarget, checkpoint: SyncReadModelCheckpoint?): SyncReadModelResult {
        val sourceBaseUrl = properties.sourceBaseUrlFor(target)
        if (sourceBaseUrl.isBlank()) {
            throw IllegalStateException("Sync target \${target.name} requires medol.sync.source-base-url")
        }

        var cursor: String? = null
        var count = 0
        val syncedAt = java.time.LocalDateTime.now()

        do {
            val uriBuilder = UriComponentsBuilder
                .fromHttpUrl(sourceBaseUrl)
                .path(target.sourcePath)
                .queryParam("size", properties.pageSize)
            val context = SyncReadModelContext(properties, checkpoint)
            target.queryParameters(context).forEach { (name, value) -> uriBuilder.queryParam(name, value) }
            checkpoint?.lastSuccessfulSyncedAt?.let { uriBuilder.queryParam("updatedAfter", it) }
            cursor?.let { uriBuilder.queryParam("cursor", it) }

            val response = restClient.get()
                .uri(uriBuilder.toUriString())
                .retrieve()
                .body(JsonNode::class.java)

            val items = response.itemsNode()
            items.forEach { item ->
                target.upsert(objectMapper.convertValue(item, mapType), syncedAt)
                count += 1
            }
            cursor = response?.get("nextCursor")?.takeIf { !it.isNull }?.asText()
        } while (!cursor.isNullOrBlank())

        return SyncReadModelResult(target.name, count, cursor)
    }

    private fun JsonNode?.itemsNode(): Iterable<JsonNode> {
        if (this == null || this.isNull) return emptyList()
        val items = this.get("items") ?: this.get("content") ?: this
        return if (items.isArray) items.toList() else emptyList()
    }
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/OutboxDeltaSyncReadModelAdapter.kt`), `package ${basePackage}

import com.fasterxml.jackson.core.type.TypeReference
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.stereotype.Component
import org.springframework.web.client.RestClient
import org.springframework.web.util.UriComponentsBuilder
import java.time.LocalDateTime

@Component
class OutboxDeltaSyncReadModelAdapter(
    private val properties: SyncReadModelProperties,
    @param:Qualifier("medolInternalRestClient") private val restClient: RestClient,
    private val objectMapper: ObjectMapper
) : SyncReadModelAdapter {
    private val log = LoggerFactory.getLogger(javaClass)
    private val mapType = object : TypeReference<Map<String, Any?>>() {}

    override fun supports(mode: String): Boolean =
        mode.equals("outbox-delta", ignoreCase = true)

    override fun syncOnce(target: SyncReadModelTarget, checkpoint: SyncReadModelCheckpoint?): SyncReadModelResult {
        val sourceBaseUrl = properties.sourceBaseUrlFor(target)
        if (sourceBaseUrl.isBlank()) {
            throw IllegalStateException("Sync target \${target.name} requires medol.sync.source-base-url")
        }

        var count = 0
        val context = SyncReadModelContext(properties, checkpoint)
        val queryParameters = target.queryParameters(context)
        var bootstrapHighWatermark: Long? = null
        if (checkpoint?.bootstrapCompleted != true) {
            var cursor: String? = null
            do {
                val snapshotUriBuilder = UriComponentsBuilder
                    .fromHttpUrl(sourceBaseUrl)
                    .path(target.sourcePath)
                    .queryParam("size", properties.pageSize)
                cursor?.takeIf { it.isNotBlank() }?.let { snapshotUriBuilder.queryParam("cursor", it) }
                queryParameters.forEach { (name, value) -> snapshotUriBuilder.queryParam(name, value) }

                log.debug(
                    "SYNC READMODEL snapshot pull target={} path={} cursor={} parameters={}",
                    target.name,
                    target.sourcePath,
                    cursor,
                    queryParameters
                )

                val snapshotResponse = restClient.get()
                    .uri(snapshotUriBuilder.toUriString())
                    .retrieve()
                    .body(JsonNode::class.java)

                val snapshotSyncedAt = LocalDateTime.now()
                val snapshotItems = snapshotResponse.itemsNode().toList()
                snapshotItems.forEach { item ->
                    target.upsert(objectMapper.convertValue(item, mapType), snapshotSyncedAt)
                    count += 1
                }
                bootstrapHighWatermark = snapshotResponse?.get("highWatermarkSequence")?.takeIf { !it.isNull }?.asLong()
                    ?: bootstrapHighWatermark
                cursor = snapshotResponse?.get("nextCursor")?.takeIf { !it.isNull }?.asText()
                if (snapshotItems.isNotEmpty()) {
                    log.info(
                        "SYNC READMODEL snapshot stored target={} itemCount={} highWatermarkSequence={} nextCursor={}",
                        target.name,
                        snapshotItems.size,
                        bootstrapHighWatermark,
                        cursor
                    )
                } else {
                    log.debug(
                        "SYNC READMODEL snapshot empty target={} highWatermarkSequence={} nextCursor={}",
                        target.name,
                        bootstrapHighWatermark,
                        cursor
                    )
                }
            } while (!cursor.isNullOrBlank())
        }

        val afterSequence = bootstrapHighWatermark ?: checkpoint?.lastSequence ?: 0
        val uriBuilder = UriComponentsBuilder
            .fromHttpUrl(sourceBaseUrl)
            .path(target.deltaPath)
            .queryParam("afterSequence", afterSequence)
            .queryParam("size", properties.pageSize)

        queryParameters.forEach { (name, value) -> uriBuilder.queryParam(name, value) }

        log.debug(
            "SYNC READMODEL delta pull target={} path={} afterSequence={} parameters={}",
            target.name,
            target.deltaPath,
            afterSequence,
            queryParameters
        )

        val response = restClient.get()
            .uri(uriBuilder.toUriString())
            .retrieve()
            .body(JsonNode::class.java)

        val syncedAt = LocalDateTime.now()
        val deltaItems = response.itemsNode().toList()
        var storedDeltaCount = 0
        deltaItems.forEach { item ->
            val operation = item.get("operation")?.asText() ?: "UPSERT"
            if (operation.equals("UPSERT", ignoreCase = true)) {
                val payload = item.get("payload") ?: item
                target.upsert(objectMapper.convertValue(payload, mapType), syncedAt)
                count += 1
                storedDeltaCount += 1
            }
        }

        val nextSequence = response?.get("nextSequence")?.takeIf { !it.isNull }?.asLong()
            ?: checkpoint?.lastSequence
        if (deltaItems.isNotEmpty()) {
            log.info(
                "SYNC READMODEL delta stored target={} pulledItemCount={} storedItemCount={} afterSequence={} nextSequence={}",
                target.name,
                deltaItems.size,
                storedDeltaCount,
                afterSequence,
                nextSequence
            )
        } else {
            log.debug(
                "SYNC READMODEL delta empty target={} afterSequence={} nextSequence={}",
                target.name,
                afterSequence,
                nextSequence
            )
        }
        return SyncReadModelResult(target.name, count, nextSequence = nextSequence)
    }

    private fun JsonNode?.itemsNode(): Iterable<JsonNode> {
        if (this == null || this.isNull) return emptyList()
        val items = this.get("items") ?: this.get("content") ?: this
        return if (items.isArray) items.toList() else emptyList()
    }
}
`);
        this.fs.write(this._sharedKernelKotlinPath(`${basePath}/SyncReadModelScheduler.kt`), `package ${basePackage}

import org.slf4j.LoggerFactory
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Component
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.time.LocalDateTime

@Component
class SyncReadModelScheduler(
    private val properties: SyncReadModelProperties,
    private val registry: SyncReadModelRegistry,
    private val adapters: List<SyncReadModelAdapter>,
    private val checkpoints: SyncReadModelCheckpointRepository,
    transactionManager: PlatformTransactionManager
) {
    private val log = LoggerFactory.getLogger(javaClass)
    private val transactions = TransactionTemplate(transactionManager)

    @Scheduled(fixedDelayString = "\\\${medol.sync.fixed-delay-ms:30000}")
    fun syncAll() {
        if (!properties.enabled || registry.targets.isEmpty()) return
        val adapter = adapters.firstOrNull { it.supports(properties.mode) }
        if (adapter == null) {
            log.warn("No sync read model adapter supports mode={}", properties.mode)
            return
        }

        registry.targets.forEach { target ->
            transactions.executeWithoutResult {
                syncTarget(adapter, target)
            }
        }
    }

    private fun syncTarget(adapter: SyncReadModelAdapter, target: SyncReadModelTarget) {
        val checkpoint = checkpoints.findById(target.name).orElseGet {
            SyncReadModelCheckpoint().also {
                it.target = target.name
                it.source = target.source
            }
        }
        checkpoint.lastAttemptedAt = LocalDateTime.now()
        log.debug(
            "SYNC READMODEL target start target={} source={} mode={} bootstrapCompleted={} lastSequence={}",
            target.name,
            target.source,
            properties.mode,
            checkpoint.bootstrapCompleted,
            checkpoint.lastSequence
        )
        try {
            val result = adapter.syncOnce(target, checkpoint)
            checkpoint.lastSuccessfulSyncedAt = LocalDateTime.now()
            checkpoint.lastStatus = "SYNCED"
            checkpoint.lastError = null
            checkpoint.syncedItemCount = result.itemCount
            checkpoint.lastCursor = result.nextCursor ?: checkpoint.lastCursor
            checkpoint.lastSequence = result.nextSequence ?: checkpoint.lastSequence
            checkpoint.bootstrapCompleted = true
        } catch (ex: Exception) {
            checkpoint.lastStatus = "FAILED"
            checkpoint.lastError = ex.message
            log.warn("Sync read model target={} failed", target.name, ex)
        }
        checkpoints.save(checkpoint)
        log.debug(
            "SYNC READMODEL checkpoint stored target={} status={} itemCount={} lastSequence={} bootstrapCompleted={}",
            target.name,
            checkpoint.lastStatus,
            checkpoint.syncedItemCount,
            checkpoint.lastSequence,
            checkpoint.bootstrapCompleted
        )
    }
}
`);
    },

    _writeSyncReadModelRegistration(packageName, context, slicePackage, readmodel, name, idFields) {
        const id = idFields[0];
        if (!id || idFields.length !== 1 || !readmodel.syncSource) {
            return;
        }
        const sourceParts = String(readmodel.syncSource).split('.').filter(Boolean);
        const sourceContext = sourceParts.length > 1 ? sourceParts.slice(0, -1).join('.') : '';
        const sourceReadModel = sourceParts.at(-1) ?? readmodel.syncSource;
        const beanName = `${lowerFirst(name)}SyncTarget`;
        const targetName = readmodel.name ?? readmodel.title;
        const sourceReadModelDefinition = this._findSyncSourceReadModel(readmodel.syncSource);
        const idSource = syncSourceFieldName(id, sourceReadModelDefinition);
        if (!idSource) {
            return;
        }
        const idExpression = syncValueExpression(id, `row["${idSource}"]`, 'targetName');
        const assignments = (readmodel.fields ?? [])
            .filter((field) => field.name !== id.name)
            .map((field) => syncProjectionAssignment(field, sourceReadModelDefinition))
            .filter(Boolean)
            .join('\n');
        const fieldMappings = (readmodel.fields ?? [])
            .map((field) => [field.name, syncSourceFieldName(field, sourceReadModelDefinition)])
            .filter(([, source]) => source)
            .map(([target, source]) => `            "${target}" to "${source}"`)
            .join(',\n');
        const queryParameters = syncQueryParameters(readmodel);
        const sourcePath = `/sync/read-models/${kebab(sourceContext)}/${kebab(sourceReadModel)}`;

        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${name}SyncRegistration.kt`), `package ${packageName}

import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import ${this.model.rootPackage}.shared.application.sync.SyncReadModelTarget
import ${this.model.rootPackage}.shared.application.sync.SyncValueConverters

@Configuration
class ${name}SyncRegistration {
    @Bean
    fun ${beanName}(repository: ${name}Repository): SyncReadModelTarget {
        val targetName = "${targetName}"
        return SyncReadModelTarget(
            name = targetName,
            source = "${readmodel.syncSource}",
            sourceContext = "${sourceContext}",
            sourceReadModel = "${sourceReadModel}",
            sourcePath = "${sourcePath}",
            fieldMappings = mapOf(
${fieldMappings}
            ),
            queryParameters = { context ->
                mapOf(
${queryParameters}
                )
            },
            upsert = { row, syncedAt ->
                val id = ${idExpression}
                val projection = repository.findProjectionById(id) ?: ${name}Projection()
                projection.${id.name} = id
${assignments}
                repository.save(projection)
            }
        )
    }
}
`);
    },

    _findSyncSourceReadModel(syncSource) {
        const parts = String(syncSource ?? '').split('.').filter(Boolean);
        const sourceReadModel = parts.at(-1);
        const sourceContext = parts.length > 1 ? parts.slice(0, -1).join('.') : undefined;
        if (!sourceReadModel) {
            return undefined;
        }
        const model = this.fullModel ?? this.model;
        for (const slice of model?.slices ?? []) {
            const match = (slice.readmodels ?? []).find((candidate) =>
                (candidate.name === sourceReadModel || candidate.title === sourceReadModel)
                && (!sourceContext || slice.context === sourceContext || slice.boundedContext === sourceContext)
            );
            if (match) {
                return match;
            }
        }
        for (const slice of model?.slices ?? []) {
            const match = (slice.readmodels ?? []).find((candidate) =>
                candidate.name === sourceReadModel || candidate.title === sourceReadModel
            );
            if (match) {
                return match;
            }
        }
        return undefined;
    },

    _writeReadModelJpaRepository(readModelPackageName, context, slicePackage, slice, readmodel, name, idFields, hasJsonJpaFields = false) {

        const hasDataAccess = dataAccessEnabled(this.model);
        const schedulingProjection = this.model.scheduling?.context === slice.context && readmodel.name === 'ScheduleCatalog';
        const numberingRuleProjection = this.model.numbering?.context === slice.context && readmodel.name === 'NumberingRuleCatalog';
        const scoped = tenantScoped(this.model, slice.context);
        const tenantField = readModelMetadataFields(readmodel).find((field) => field.key === 'TENANT_ID').name;
        const entityName = `${name}Entity`;
        const springDataRepositoryName = `SpringData${name}Repository`;
        const repositoryName = `${name}Repository`;
        const adapterName = `Jpa${name}Repository`;
        const id = idFields[0];
        const idType = idFields.length > 1 ? `${name}Key` : readModelStorageType(id, false);
        const filterFields = readModelFilterFields(readmodel);
        const criteriaFields = [
            ...publicReadModelFields(this.model, slice, readmodel).filter(isCriteriaField),
            ...readModelMetadataFields(readmodel).filter((field) => field.name === 'projectionUpdatedAt')
        ];
        const jsonFields = (readmodel.fields ?? []).filter(isJsonJpaField);
        const imports = readModelStorageImports([...idFields, ...filterFields, ...jsonFields, ...criteriaFields.filter((field) => field.name !== 'projectionUpdatedAt')], this.model.rootPackage);
        const projectionLookups = projectionLookupFields(readmodel, idFields);
        const partialLookupMethods = projectionLookups.length
            ? projectionLookups.map((field) =>
                `    fun findAllBy${pascal(field.name)}(${field.name}: ${readModelStorageType(field, false)}): List<${entityName}>`
            ).join('\n')
            : '';
        const projectionLookupMethods = projectionLookups.length
            ? projectionLookups.map((field) =>
                `    override fun findProjectionsBy${pascal(field.name)}(${field.name}: ${readModelStorageType(field, false)}): List<${name}Projection> =
        ${scoped ? `jpaRepository.findAll(Specification<${entityName}> { root, _, builder -> builder.equal(root.get<${readModelStorageType(field, false)}>("${field.name}"), ${field.name}) }.and(tenantSpecification()))` : `jpaRepository.findAllBy${pascal(field.name)}(${field.name})`}.map { it.toProjection() }`
            ).join('\n\n')
            : '';
        const packageName = readModelPersistencePackage(this.model.rootPackage, context, name);
        writeBusinessAccessSource(this, {context: slice.context, readmodel, packageName, entityName, scoped, tenantField,
            path: this._kotlinPath(`${readModelPersistencePath(context, name)}/${entityName}AccessScopeSource.kt`)});
        const filterParameters = filterFields
            .map((field) => `${field.name}: ${readModelStorageType(field, false)}?`)
            .join(', ');
        const filterSignaturePrefix = filterFields.length > 0 ? `${filterParameters}, ` : '';
        const filterArguments = filterFields.map((field) => field.name).join(', ');
        const accessPolicy = readModelAccessPolicyFor(this.model, readmodel);
        const accessPolicyLiteral = readModelAccessPolicyLiteral(accessPolicy);
        const contextName = slice.context ?? slice.chapter ?? context;
        const readModelName = readmodel.name ?? readmodel.title ?? name;
        const idSpecification = idFields.length > 1
            ? `    private fun idSpecification(id: ${idType}): Specification<${entityName}> =
        Specification { root, _, criteriaBuilder ->
            criteriaBuilder.and(
${idFields.map((field) => `                criteriaBuilder.equal(root.get<${readModelStorageType(field, false)}>("${field.name}"), id.${field.name})`).join(',\n')}
            )
        }`
            : `    private fun idSpecification(id: ${idType}): Specification<${entityName}> =
        Specification { root, _, criteriaBuilder ->
            criteriaBuilder.equal(root.get<${idType}>("${id.name}"), id)
        }`;
        const findAllImplementation = filterFields.length > 0
            ? `    override fun findAllByFilter(${filterSignaturePrefix}pageable: Pageable): Page<${name}> =
        jpaRepository.findAll(filters(${filterArguments}).and(accessSpecification()), pageable).map { it.toProjection().toReadModel() }`
            : `    override fun findAll(pageable: Pageable): Page<${name}> =
        findAllByCriteria(null, pageable)`;
        const criteriaImplementation = `    override fun findAllByCriteria(criteria: ${name}Criteria?, pageable: Pageable): Page<${name}> =
        jpaRepository.findAll(queryService.createSpecification(criteria).and(accessSpecification()), pageable).map { it.toProjection().toReadModel() }`;
        const filterSpecification = filterFields.length > 0
            ? `

    private fun filters(${filterParameters}): Specification<${entityName}> =
        Specification { root, _, criteriaBuilder ->
            val predicates = mutableListOf<Predicate>()
${filterFields.map((field) => `            ${field.name}?.let { predicates.add(criteriaBuilder.equal(root.get<${readModelStorageType(field, false)}>("${field.name}"), it)) }`).join('\n')}
            criteriaBuilder.and(*predicates.toTypedArray())
        }
`
            : '';
        const entityToProjectionAssignments = [
            ...readmodel.fields.map((field) => isJsonJpaField(field)
                ? `            it.${field.name} = this@toProjection.${field.name}?.let { json -> objectMapper.readValue(json, ${jsonTypeReference(field)}) } ?: ${readModelStorageFieldDefault(field)}`
                : `            it.${field.name} = this@toProjection.${field.name}`),
            ...readModelMetadataFields(readmodel).map((field) => `            it.${field.name} = this@toProjection.${field.name}`)
        ].join('\n');
        const projectionToEntityAssignments = [
            ...readmodel.fields.map((field) => isJsonJpaField(field)
                ? `            it.${field.name} = objectMapper.writeValueAsString(this@toEntity.${field.name})`
                : `            it.${field.name} = this@toEntity.${field.name}`),
            ...readModelMetadataFields(readmodel).map((field) => `            it.${field.name} = this@toEntity.${field.name}`)
        ].join('\n');
        this.fs.write(this._kotlinPath(`${readModelPersistencePath(context, name)}/${springDataRepositoryName}.kt`), `package ${packageName}

import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.JpaSpecificationExecutor
${imports}
${idFields.length > 1 ? `import ${readModelPackageName}.${name}Key\n` : ''}
interface ${springDataRepositoryName} : JpaRepository<${entityName}, ${scoped ? `${name}TenantKey` : idType}>, JpaSpecificationExecutor<${entityName}> {
${partialLookupMethods}
${schedulingProjection ? `    @org.springframework.data.jpa.repository.Lock(jakarta.persistence.LockModeType.PESSIMISTIC_WRITE)
    @org.springframework.data.jpa.repository.Query("select e from ${entityName} e where e.${idFields[0].name} = :id")
    fun findScheduleForUpdate(@org.springframework.data.repository.query.Param("id") id: ${idType}): java.util.Optional<${entityName}>` : ''}
${numberingRuleProjection ? `    @org.springframework.data.jpa.repository.Lock(jakarta.persistence.LockModeType.PESSIMISTIC_WRITE)
    @org.springframework.data.jpa.repository.Query("select r from NumberingRuleRow r where r.id = :id")
    fun lockRuleForProjection(@org.springframework.data.repository.query.Param("id") id: ${idType}): java.util.Optional<${this.model.rootPackage}.numbering.infrastructure.NumberingRuleRow>` : ''}
}
`);
        this.fs.write(this._kotlinPath(`${readModelPersistencePath(context, name)}/${adapterName}.kt`), `package ${packageName}

${filterFields.length > 0 ? 'import jakarta.persistence.criteria.Predicate\n' : ''}import org.springframework.data.jpa.domain.Specification
import org.springframework.data.domain.Page
import org.springframework.data.domain.Pageable
import org.springframework.stereotype.Repository
${hasJsonJpaFields ? 'import com.fasterxml.jackson.databind.ObjectMapper\n' : ''}${hasJsonJpaFields ? 'import com.fasterxml.jackson.module.kotlin.readValue\n' : ''}
${imports}
${hasDataAccess ? `import ${this.model.rootPackage}.shared.application.access.ReadModelAccessPolicy
import ${this.model.rootPackage}.shared.application.access.ReadModelAccessRule
import ${this.model.rootPackage}.shared.application.access.ReadModelAccessPolicyFilter\n` : ''}import ${readModelPackageName}.${name}
import ${readModelPackageName}.${name}Criteria
${idFields.length > 1 ? `import ${readModelPackageName}.${name}Key\n` : ''}import ${readModelPackageName}.${name}Projection
import ${readModelPackageName}.${repositoryName}
import ${readModelPackageName}.toReadModel

@Repository
${this.model.tenancy && !scoped ? `@${this.model.rootPackage}.shared.application.tenancy.TenantControlRepository\n` : ''}\
class ${adapterName}(
    private val jpaRepository: ${springDataRepositoryName},
${hasDataAccess ? '    private val accessPolicyFilter: ReadModelAccessPolicyFilter,\n' : ''}    private val queryService: ${name}QueryService${scoped ? `,\n    private val tenantBoundary: ${this.model.rootPackage}.shared.application.tenancy.TenantPersistenceBoundary` : ''}${hasJsonJpaFields ? ',\n    private val objectMapper: ObjectMapper' : ''}
) : ${repositoryName} {
${findAllImplementation}

${criteriaImplementation}

    override fun findById(id: ${idType}): ${name}? =
        ${scoped ? 'jpaRepository.findOne(idSpecification(id).and(tenantSpecification()))' : 'jpaRepository.findById(id)'}.map { it.toProjection().toReadModel() }.orElse(null)

    override fun findByIdWithAccessPolicy(id: ${idType}): ${name}? =
        jpaRepository.findOne(idSpecification(id).and(accessSpecification())).map { it.toProjection().toReadModel() }.orElse(null)

    override fun findProjectionById(id: ${idType}): ${name}Projection? ${numberingRuleProjection ? `{
        check(jpaRepository.lockRuleForProjection(id).isPresent) { "Authoritative numbering rule is missing; restore numbering data before replay." }
        return jpaRepository.findById(id).map { it.toProjection() }.orElse(null)
    }` : `=
        ${schedulingProjection ? 'jpaRepository.findScheduleForUpdate(id)' : scoped ? 'jpaRepository.findOne(idSpecification(id).and(tenantSpecification()))' : 'jpaRepository.findById(id)'}.map { it.toProjection() }.orElse(null)`}

${projectionLookupMethods ? `${projectionLookupMethods}\n\n` : ''}    override fun save(projection: ${name}Projection) {
${scoped ? `        val tenant = ${this.model.rootPackage}.shared.application.tenancy.TenantScope.requireTenant()
        tenantBoundary.assertTenantTransaction()
        if (projection.${tenantField} != null && projection.${tenantField} != tenant) throw org.springframework.security.access.AccessDeniedException("Cross-tenant projection write is forbidden.")
        projection.${tenantField} = tenant\n` : ''}\
        jpaRepository.save(projection.toEntity())
    }${filterSpecification}

${idSpecification}

${scoped ? `    private fun tenantSpecification(): Specification<${entityName}> {
        val tenant = ${this.model.rootPackage}.shared.application.tenancy.TenantScope.requireTenant()
        tenantBoundary.assertTenantTransaction()
        return Specification { root, _, builder -> builder.equal(root.get<String>("${tenantField}"), tenant) }
    }

` : ''}    private fun accessSpecification(): Specification<${entityName}> =
        ${hasDataAccess ? `accessPolicyFilter.specification${scoped ? `<${entityName}>` : ''}(
            contextName = "${escapeKotlin(contextName)}",
            readModelName = "${escapeKotlin(readModelName)}",
            policy = ${accessPolicyLiteral}
        )${scoped ? '.and(tenantSpecification())' : ''}` : scoped ? 'tenantSpecification()' : 'Specification.where(null)'}

    private fun ${entityName}.toProjection(): ${name}Projection =
        ${name}Projection().also {
${entityToProjectionAssignments}
        }

    private fun ${name}Projection.toEntity(): ${entityName} =
        ${entityName}().also {
${projectionToEntityAssignments}
        }
        }
`);
        if (criteriaFields.length > 0) {
            const hasRangeCriteriaFields = criteriaFields.some((field) => field.name === 'projectionUpdatedAt' || isRangeCriteriaType(readModelStorageType(field, false)));
            const hasLocalDateCriteriaFields = criteriaFields.some((field) => readModelStorageType(field, false) === 'LocalDate');
            const hasLocalDateTimeCriteriaFields = criteriaFields.some((field) => field.name === 'projectionUpdatedAt' || readModelStorageType(field, false) === 'LocalDateTime');
            const queryServiceConstructorParameters = [
                hasJsonJpaFields ? 'private val objectMapper: com.fasterxml.jackson.databind.ObjectMapper' : ''
            ].filter(Boolean);
            const queryServiceConstructor = queryServiceConstructorParameters.length > 0
                ? `(
    ${queryServiceConstructorParameters.join(',\n    ')}
)`
                : '()';
            const queryServiceImports = mergeKotlinImports(
                hasRangeCriteriaFields ? 'import tech.jhipster.service.filter.RangeFilter' : '',
                'import java.util.function.Function',
                hasLocalDateTimeCriteriaFields ? 'import java.time.LocalDateTime' : '',
                hasLocalDateCriteriaFields ? 'import java.time.LocalDate' : '',
                imports
            );
            this.fs.write(this._kotlinPath(`${readModelPersistencePath(context, name)}/${name}QueryService.kt`), `package ${packageName}

import org.springframework.data.jpa.domain.Specification
import org.springframework.stereotype.Service
import jakarta.persistence.criteria.Expression
import jakarta.persistence.criteria.Root
import org.hibernate.query.criteria.JpaExpression
import tech.jhipster.service.QueryService
${queryServiceImports}
import ${readModelPackageName}.${name}Criteria
import ${readModelPackageName}.${name}Projection

@Service
class ${name}QueryService${queryServiceConstructor} : QueryService<${entityName}>() {
    fun createSpecification(criteria: ${name}Criteria?): Specification<${entityName}> {
        var specification = Specification.where<${entityName}>(null)
        if (criteria != null) {
${criteriaFields.map((field) => queryServiceSpecificationBuilder(field, entityName)).join('\n')}
        }
        return specification
    }

${hasLocalDateTimeCriteriaFields ? `    private fun buildLocalDateTimeRangeSpecification(
        filter: RangeFilter<*>,
        field: Function<Root<${entityName}>, Expression<LocalDateTime>>
    ): Specification<${entityName}> =
        Specification { root, _, builder ->
            val expression = field.apply(root)
            val predicates = mutableListOf<jakarta.persistence.criteria.Predicate>()
            filter.getEquals()?.let { predicates.add(builder.equal(expression, localDateTimeValue(it))) }
            filter.getNotEquals()?.let { predicates.add(builder.notEqual(expression, localDateTimeValue(it))) }
            filter.getSpecified()?.let { predicates.add(if (it) builder.isNotNull(expression) else builder.isNull(expression)) }
            (filter.getIn() as List<*>?)?.takeIf { it.isNotEmpty() }?.let { predicates.add(expression.\`in\`(it.map { value -> localDateTimeValue(value) })) }
            (filter.getNotIn() as List<*>?)?.takeIf { it.isNotEmpty() }?.let { predicates.add(builder.not(expression.\`in\`(it.map { value -> localDateTimeValue(value) }))) }
            filter.getGreaterThan()?.let { predicates.add(builder.greaterThan(expression, localDateTimeValue(it))) }
            filter.getGreaterThanOrEqual()?.let { predicates.add(builder.greaterThanOrEqualTo(expression, localDateTimeValue(it))) }
            filter.getLessThan()?.let { predicates.add(builder.lessThan(expression, localDateTimeValue(it))) }
            filter.getLessThanOrEqual()?.let { predicates.add(builder.lessThanOrEqualTo(expression, localDateTimeValue(it))) }
            builder.and(*predicates.toTypedArray())
        }

    private fun localDateTimeValue(value: Any?): LocalDateTime =
        when (value) {
            is LocalDateTime -> value
            null -> throw IllegalArgumentException("LocalDateTime filter value is required.")
            else -> value.toString().let { raw ->
                if (raw.all { it.isDigit() }) {
                    java.time.Instant.ofEpochMilli(raw.toLong()).atZone(java.time.ZoneId.systemDefault()).toLocalDateTime()
                } else {
                    LocalDateTime.parse(raw)
                }
            }
        }

` : ''}${hasLocalDateCriteriaFields ? `    private fun buildLocalDateRangeSpecification(
        filter: RangeFilter<*>,
        field: Function<Root<${entityName}>, Expression<LocalDate>>
    ): Specification<${entityName}> =
        Specification { root, _, builder ->
            val expression = field.apply(root)
            val predicates = mutableListOf<jakarta.persistence.criteria.Predicate>()
            filter.getEquals()?.let { predicates.add(builder.equal(expression, localDateValue(it))) }
            filter.getNotEquals()?.let { predicates.add(builder.notEqual(expression, localDateValue(it))) }
            filter.getSpecified()?.let { predicates.add(if (it) builder.isNotNull(expression) else builder.isNull(expression)) }
            (filter.getIn() as List<*>?)?.takeIf { it.isNotEmpty() }?.let { predicates.add(expression.\`in\`(it.map { value -> localDateValue(value) })) }
            (filter.getNotIn() as List<*>?)?.takeIf { it.isNotEmpty() }?.let { predicates.add(builder.not(expression.\`in\`(it.map { value -> localDateValue(value) }))) }
            filter.getGreaterThan()?.let { predicates.add(builder.greaterThan(expression, localDateValue(it))) }
            filter.getGreaterThanOrEqual()?.let { predicates.add(builder.greaterThanOrEqualTo(expression, localDateValue(it))) }
            filter.getLessThan()?.let { predicates.add(builder.lessThan(expression, localDateValue(it))) }
            filter.getLessThanOrEqual()?.let { predicates.add(builder.lessThanOrEqualTo(expression, localDateValue(it))) }
            builder.and(*predicates.toTypedArray())
        }

    private fun localDateValue(value: Any?): LocalDate =
        when (value) {
            is LocalDate -> value
            null -> throw IllegalArgumentException("LocalDate filter value is required.")
            else -> value.toString().let { raw ->
                if (raw.all { it.isDigit() }) {
                    java.time.Instant.ofEpochMilli(raw.toLong()).atZone(java.time.ZoneId.systemDefault()).toLocalDate()
                } else {
                    LocalDate.parse(raw)
                }
            }
        }

` : ''}${hasRangeCriteriaFields ? `    private fun <X : Comparable<in X>> buildExpressionRangeSpecification(
        filter: RangeFilter<X>,
        field: Function<Root<${entityName}>, Expression<X>>
    ): Specification<${entityName}> =
        Specification { root, _, builder ->
            val expression = field.apply(root)
            val predicates = mutableListOf<jakarta.persistence.criteria.Predicate>()
            filter.getEquals()?.let { predicates.add(builder.equal(expression, it)) }
            filter.getNotEquals()?.let { predicates.add(builder.notEqual(expression, it)) }
            filter.getSpecified()?.let { predicates.add(if (it) builder.isNotNull(expression) else builder.isNull(expression)) }
            filter.getIn()?.takeIf { it.isNotEmpty() }?.let { predicates.add(expression.\`in\`(it)) }
            filter.getNotIn()?.takeIf { it.isNotEmpty() }?.let { predicates.add(builder.not(expression.\`in\`(it))) }
            filter.getGreaterThan()?.let { predicates.add(builder.greaterThan(expression, it)) }
            filter.getGreaterThanOrEqual()?.let { predicates.add(builder.greaterThanOrEqualTo(expression, it)) }
            filter.getLessThan()?.let { predicates.add(builder.lessThan(expression, it)) }
            filter.getLessThanOrEqual()?.let { predicates.add(builder.lessThanOrEqualTo(expression, it)) }
            builder.and(*predicates.toTypedArray())
        }

` : ''}    private fun ${entityName}.toProjection(): ${name}Projection =
        ${name}Projection().also {
${entityToProjectionAssignments}
        }
}
`);
        }
    },

    _writeReadModelResource(packageName, context, slicePackage, slice, readmodel, name, idFields) {
        const repositoryName = `${name}Repository`;
        const resourceName = `${name}Resource`;
        const exportable = !!readmodel.exportable;
        const id = idFields[0];
        const idType = idFields.length > 1 ? `${name}Key` : readModelStorageType(id, false);
        const conceptRoute = httpRoute(slice.concepts[0] ?? slice.name);
        const readmodelRoute = httpRoute(readmodel.title);
        const path = `/${conceptRoute}/${readmodelRoute}`;
        const fields = publicReadModelFields(this.model, slice, readmodel);
        recordJourneyOperation(this, slice, readmodel, {
            kind: 'query',
            method: 'GET',
            path,
            request: {
                filters: fields.filter(isCriteriaField).flatMap((field) => {
                    const type = readModelStorageType(field, false);
                    return [
                        {field: field.name, operator: 'equals', parameter: `${field.name}.equals`, wireType: type === 'UUID' ? 'String' : type},
                        {field: field.name, operator: 'specified', parameter: `${field.name}.specified`, wireType: 'Boolean'}
                    ];
                }),
                page: {index: 'page', size: 'size', firstIndex: 0}
            },
            response: {
                kind: 'page',
                items: 'content',
                total: 'page.totalElements',
                fields: fields.map((field) => ({
                    ...journeyField(field, readModelStorageType(field, false)),
                    nullable: field.cardinality !== 'Multiple'
                }))
            }
        });
        const readModelPermission = permissionCode(readmodel.name ?? readmodel.title);
        const collectionAccess = collectionAuthority(readmodel, readModelPermission);
        const effectiveAccess = readModelAccessPolicyFor(this.model, readmodel);
        const protectedAccess = effectiveAccess.rules.length > 0 || effectiveAccess.fields.length > 0;
        const filterFields = readModelFilterFields(readmodel);
        const imports = readModelStorageImports([...idFields, ...filterFields], this.model.rootPackage);
        const resourceImports = mergeKotlinImports(
            exportable ? `import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.module.kotlin.readValue
import tech.jhipster.service.filter.RangeFilter
import ${this.model.rootPackage}.shared.application.export.DataExportColumn
import ${this.model.rootPackage}.shared.application.export.DataExportExecutionResult
import ${this.model.rootPackage}.shared.application.export.DataExportExecutionTask
import ${this.model.rootPackage}.shared.application.export.DataExportRequest
import ${this.model.rootPackage}.shared.application.export.DataExportResourceExecutor
import ${this.model.rootPackage}.shared.application.export.DataExportService
import java.time.LocalDateTime
import java.time.ZoneOffset` : '',
            effectiveAccess.rules.length ? `import ${this.model.rootPackage}.shared.application.access.ReadModelAccessPolicy
import ${this.model.rootPackage}.shared.application.access.ReadModelAccessRule` : '',
            imports
        );
        const findAllParameters = [
            `        criteria: ${name}Criteria`,
            '        @PageableDefault(size = 20) pageable: Pageable'
        ].filter(Boolean).join(',\n');
        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${resourceName}.kt`), `package ${packageName}

import org.springframework.data.domain.Page
${exportable ? 'import org.springframework.data.domain.PageRequest\n' : ''}import org.springframework.data.domain.Pageable
import org.springframework.data.web.PageableDefault
import org.springframework.http.ResponseEntity
import org.springframework.security.access.prepost.PreAuthorize
${exportable ? 'import org.springframework.stereotype.Component\n' : ''}import org.springframework.web.bind.annotation.CrossOrigin
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
${exportable ? 'import org.springframework.web.bind.annotation.PostMapping\nimport org.springframework.web.bind.annotation.RequestBody\n' : ''}import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
${resourceImports}

@CrossOrigin
@RestController
@RequestMapping("${path}")
class ${resourceName}(
    private val repository: ${repositoryName}${exportable ? ',\n    private val dataExportService: DataExportService' : ''}
) {
${exportable ? `    private val exportColumns = listOf(
${exportColumns(readmodel).map((field) => `        ${dataExportColumnLiteral(field)}`).join(',\n')}
    )

` : ''}    @PreAuthorize("isAuthenticated() and (hasAuthority('*:*') or ${collectionAccess})")
    @GetMapping("/_interaction/updates", produces = ["text/event-stream"])
${interactionEndpoints(this.model, slice, readmodel, idFields, idType, `${context}.${name}`, readModelPermission)}

    @PreAuthorize("hasAuthority('*:*') or ${collectionAccess}")
    @GetMapping
    fun findAll(
${findAllParameters}
    ): Page<${name}> =
        findPage(criteria, pageable)

${exportable ? `    @PreAuthorize("hasAuthority('*:*') or hasAuthority('${readModelPermission}:export') or ${collectionAccess}")
    @PostMapping("/export")
    fun export(
        @RequestBody(required = false) request: DataExportRequest?,
        criteria: ${name}Criteria,
        @PageableDefault(size = 20) pageable: Pageable
    ): ResponseEntity<Any> {
        val columns = dataExportService.validatedColumns(request?.columns, exportColumns)
        val snapshotUpperBound = LocalDateTime.now(ZoneOffset.UTC)
        val snapshotCriteria = applyExportSnapshot(criteria, snapshotUpperBound)
        val exportPageable = PageRequest.of(0, dataExportService.pageSize(), pageable.sort)
        val firstPage = findPage(snapshotCriteria, exportPageable)
        return dataExportService.export("${readmodelRoute}", columns, snapshotCriteria, pageable.sort, firstPage, fetchPage = { nextPage ->
            findPage(snapshotCriteria, nextPage)
        }, requestedLocale = request?.requestedLocale, snapshotUpperBound = snapshotUpperBound.toInstant(ZoneOffset.UTC), protectedAccess = ${protectedAccess})
    }

` : ''}
    private fun findPage(criteria: ${name}Criteria, pageable: Pageable): Page<${name}> =
        repository.findAllByCriteria(criteria, pageable)

${exportable ? `    private fun applyExportSnapshot(criteria: ${name}Criteria, snapshotUpperBound: LocalDateTime): ${name}Criteria {
        val projectionUpdatedAt = criteria.projectionUpdatedAt ?: RangeFilter<LocalDateTime>().also {
            criteria.projectionUpdatedAt = it
        }
        val requestedUpperBound = projectionUpdatedAt.getLessThanOrEqual()
        if (requestedUpperBound == null || requestedUpperBound.isAfter(snapshotUpperBound)) {
            projectionUpdatedAt.setLessThanOrEqual(snapshotUpperBound)
        }
        return criteria
    }

` : ''}
${idFields.length === 1 ? `
    @PreAuthorize("hasAuthority('*:*') or hasAuthority('${readModelPermission}:read')")
    @GetMapping("/{id}")
    fun findOne(@PathVariable id: ${idType}): ResponseEntity<${name}> =
        repository.findByIdWithAccessPolicy(id)?.let { ResponseEntity.ok(it) } ?: ResponseEntity.notFound().build()
` : ''}
}
${exportable ? `
@Component
class ${name}DataExportExecutor(
    private val repository: ${repositoryName},
    private val dataExportService: DataExportService,
    private val objectMapper: ObjectMapper${protectedAccess ? `,\n    private val backgroundAccess: ${this.model.rootPackage}.shared.application.access.BackgroundDataAccess` : ''}
) : DataExportResourceExecutor {
    override val resourceName: String = "${readmodelRoute}"
    private val exportColumns = listOf(
${exportColumns(readmodel).map((field) => `        ${dataExportColumnLiteral(field)}`).join(',\n')}
    )

    override fun execute(task: DataExportExecutionTask): DataExportExecutionResult${protectedAccess ? ` =
        backgroundAccess.run(task.requestedBy, setOf("*:*", "${readModelPermission}:export", "${readModelPermission}:list"${readmodel.queryGrants ? '' : `, "${readModelPermission}:read"`})) { executeAuthorized(task) }

    private fun executeAuthorized(task: DataExportExecutionTask): DataExportExecutionResult` : ''} {
        val criteria = objectMapper.readValue<${name}Criteria>(task.criteriaJson)
        val snapshotUpperBound = LocalDateTime.ofInstant(task.snapshotUpperBound, ZoneOffset.UTC)
        applyExportSnapshot(criteria, snapshotUpperBound)
        val columns = dataExportService.columnsFromJson(task.columnsJson, exportColumns)
        val sort = dataExportService.sortFromJson(task.sortJson)
        val firstPage = repository.findAllByCriteria(criteria, PageRequest.of(0, dataExportService.pageSize(), sort))
        return dataExportService.writeCsvFile(task.fileName, columns, firstPage, requestedLocale = task.requestedLocale, requestedBy = requireNotNull(task.requestedBy) { "Export owner is required." }) { nextPage ->
            repository.findAllByCriteria(criteria, nextPage)
        }
    }

    private fun applyExportSnapshot(criteria: ${name}Criteria, snapshotUpperBound: LocalDateTime): ${name}Criteria {
        val projectionUpdatedAt = criteria.projectionUpdatedAt ?: RangeFilter<LocalDateTime>().also {
            criteria.projectionUpdatedAt = it
        }
        val requestedUpperBound = projectionUpdatedAt.getLessThanOrEqual()
        if (requestedUpperBound == null || requestedUpperBound.isAfter(snapshotUpperBound)) {
            projectionUpdatedAt.setLessThanOrEqual(snapshotUpperBound)
        }
        return criteria
    }
}
` : ''}
`.trimEnd() + '\n');
        if (this._isSyncReadModelSource(slice, readmodel)) {
            this._writeSyncReadModelSourceResource(packageName, context, slicePackage, slice, readmodel, name);
        }
    },

    _isSyncReadModelSource(slice, readmodel) {
        const currentContext = slice.context ?? slice.boundedContext ?? '';
        const currentReadModelNames = [
            readmodel.name,
            readmodel.title
        ].filter(Boolean);
        const sourceNames = currentReadModelNames.map((readModelName) => `${currentContext}.${readModelName}`);
        const fullModel = this.fullModel ?? this.model;
        return (fullModel.slices ?? []).some((candidateSlice) =>
            (candidateSlice.readmodels ?? []).some((candidateReadModel) =>
                candidateReadModel.sync && (
                    sourceNames.includes(candidateReadModel.syncSource)
                    || currentReadModelNames.includes(String(candidateReadModel.syncSource ?? '').split('.').filter(Boolean).at(-1))
                )
            )
        );
    },

    _writeSyncReadModelSourceResource(packageName, context, slicePackage, slice, readmodel, name) {
        const hasDataAccess = dataAccessEnabled(this.model);
        const syncAccessLiteral = readModelAccessPolicyLiteral(readModelAccessPolicyFor(this.model, readmodel));
        const repositoryName = `${name}Repository`;
        const resourceName = `${name}SyncReadModelResource`;
        const sourceAlias = this._syncSourceAliasForReadModel(slice, readmodel);
        const sourceContext = sourceAlias?.context ?? slice.context ?? slice.boundedContext ?? context;
        const sourceReadModel = sourceAlias?.readModel ?? readmodel.name ?? readmodel.title;
        const sourcePath = `/sync/read-models/${kebab(sourceContext)}/${kebab(readmodel.name ?? readmodel.title)}`;
        const readModelPermission = permissionCode(readmodel.name ?? readmodel.title);
        const collectionAccess = collectionAuthority(readmodel, readModelPermission);

        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${resourceName}.kt`), `package ${packageName}

import org.springframework.data.domain.PageRequest
import org.springframework.security.access.prepost.PreAuthorize
import org.springframework.web.bind.annotation.CrossOrigin
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import com.fasterxml.jackson.core.type.TypeReference
import com.fasterxml.jackson.databind.ObjectMapper
import ${this.model.rootPackage}.shared.application.outbox.MedolOutboxRepository
${hasDataAccess ? `import ${this.model.rootPackage}.shared.application.access.ReadModelAccessPolicyFilter
import ${this.model.rootPackage}.shared.application.access.ReadModelAccessPolicy
import ${this.model.rootPackage}.shared.application.access.ReadModelAccessRule\n` : ''}
@CrossOrigin
@RestController
@RequestMapping("${sourcePath}")
class ${resourceName}(
    private val repository: ${repositoryName},
    private val outboxRepository: MedolOutboxRepository,
    private val objectMapper: ObjectMapper${hasDataAccess ? ',\n    private val accessPolicyFilter: ReadModelAccessPolicyFilter' : ''}
) {
    private val mapType = object : TypeReference<Map<String, Any?>>() {}

    @PreAuthorize("hasAuthority('*:*') or ${collectionAccess}")
    @GetMapping
    fun findAllForSync(
        @RequestParam(defaultValue = "200") size: Int,
        @RequestParam(required = false) cursor: String?,
        @RequestParam parameters: Map<String, String>
    ): Map<String, Any?> {
        val reserved = setOf("afterSequence", "size", "cursor")
        val filters = parameters.filterKeys { it !in reserved }
        val pageNumber = cursor?.toIntOrNull()?.coerceAtLeast(0) ?: 0
        val page = repository.findAllByCriteria(null, PageRequest.of(pageNumber, size.coerceIn(1, 1000)))
        val highWatermark = outboxRepository
            .findFirstBySourceContextAndSourceNameOrderBySequenceDesc("${sourceContext}", "${sourceReadModel}")
            ?.sequence ?: 0
        val items = page.content.mapNotNull { item ->
            val payload = objectMapper.convertValue(item, mapType)
            if (filters.any { (name, value) -> payload[name]?.toString() != value }) {
                null
            } else {
                payload
            }
        }
        return mapOf(
            "items" to items,
            "nextCursor" to if (page.hasNext()) (pageNumber + 1).toString() else null,
            "highWatermarkSequence" to highWatermark
        )
    }

    @PreAuthorize("hasAuthority('*:*') or ${collectionAccess}")
    @GetMapping("/deltas")
    fun findDeltasForSync(
        @RequestParam(defaultValue = "0") afterSequence: Long,
        @RequestParam(defaultValue = "200") size: Int,
        @RequestParam parameters: Map<String, String>
    ): Map<String, Any?> {
        val reserved = setOf("afterSequence", "size", "cursor")
        val filters = parameters.filterKeys { it !in reserved }
${hasDataAccess ? `        accessPolicyFilter.requireUnrestricted("${sourceContext}", "${sourceReadModel}", ${syncAccessLiteral})\n` : ''}
        val rows = outboxRepository
            .findBySourceContextAndSourceNameAndSequenceGreaterThanOrderBySequenceAsc(
                "${sourceContext}",
                "${sourceReadModel}",
                afterSequence,
                PageRequest.of(0, size.coerceIn(1, 1000))
            )
        val items = rows.mapNotNull { row ->
            val payload = objectMapper.readValue(row.payloadJson, mapType)
            if (filters.any { (name, value) -> payload[name]?.toString() != value }) {
                null
            } else {
                mapOf(
                    "sequence" to row.sequence,
                    "operation" to row.operation,
                    "channel" to row.channel,
                    "sourceContext" to row.sourceContext,
                    "sourceReadModel" to row.sourceName,
                    "readModelKey" to row.messageKey,
                    "eventId" to row.eventId,
                    "eventType" to row.eventType,
                    "occurredAt" to row.occurredAt,
                    "payload" to payload
                )
            }
        }
        return mapOf(
            "items" to items,
            "nextSequence" to (rows.lastOrNull()?.sequence ?: afterSequence)
        )
    }
}
`);
    },

    _syncSourceAliasForReadModel(slice, readmodel) {
        const currentContext = slice.context ?? slice.boundedContext ?? '';
        const currentReadModelNames = [
            readmodel.name,
            readmodel.title
        ].filter(Boolean);
        const fullModel = this.fullModel ?? this.model;
        const exact = (fullModel.slices ?? [])
            .flatMap((candidateSlice) => candidateSlice.readmodels ?? [])
            .find((candidateReadModel) =>
                candidateReadModel.sync
                && currentReadModelNames
                    .map((readModelName) => `${currentContext}.${readModelName}`)
                    .includes(candidateReadModel.syncSource)
            );
        const fallback = exact ?? (fullModel.slices ?? [])
            .flatMap((candidateSlice) => candidateSlice.readmodels ?? [])
            .find((candidateReadModel) =>
                candidateReadModel.sync
                && currentReadModelNames.includes(String(candidateReadModel.syncSource ?? '').split('.').filter(Boolean).at(-1))
            );
        const parts = String(fallback?.syncSource ?? '').split('.').filter(Boolean);
        if (parts.length === 0) {
            return undefined;
        }
        return {
            context: parts.length > 1 ? parts.slice(0, -1).join('.') : currentContext,
            readModel: parts.at(-1)
        };
    },

    _writeReadModelProjector(packageName, context, slicePackage, slice, readmodel, name, idFields) {
        const scoped = tenantScoped(this.model, slice.context);
        const archiveGuard = require('./archiving-writer').localArchiving(this) && slice.context !== this.model.archiving.context;
        const managementCapability = this.model.reporting?.context === slice.context ? 'reporting' : this.model.organizationManagement?.context === slice.context ? 'organization' : this.model.systemConfiguration?.context === slice.context ? 'configuration' : this.model.businessCalendar?.context === slice.context ? 'calendar' : null;
        const documentCatalogueGuard = this.model.documentGeneration?.context === slice.context && ['DocumentTemplateCatalog','GeneratedDocumentCatalog'].includes(readmodel.name);
        const extension = projectionExtension(readmodel);
        if (extension?.writeProjector) {
            return extension.writeProjector.call(this, packageName, context, slicePackage, readmodel, name, mergeKotlinImports);
        }

        const inboundEventIds = new Set((readmodel.dependencies ?? [])
            .filter((dependency) => dependency.direction === 'INBOUND' && dependency.elementType === 'EVENT')
            .map((dependency) => dependency.id));
        const events = this.model.slices
            .flatMap((candidate) => candidate.events ?? [])
            .filter((event) => inboundEventIds.has(event.id));
        if (events.length === 0) {
            return;
        }

        if (scoped && events.some((event) => {
            const owner = this.model.slices.find((candidate) => candidate.events?.some((item) => item.id === event.id));
            return !tenantScoped(this.model, owner?.context);
        })) throw new Error('A tenant-scoped projection cannot consume an unpartitioned control-plane event. Model a tenant-scoped delivery explicitly.');

        const repositoryName = `${name}Repository`;
        const keyName = `${name}Key`;
        const metadataFields = readModelMetadataFields(readmodel);
        const includeMetadata = metadataFields.length > 0;
        const syncSource = this._isSyncReadModelSource(slice, readmodel);
        const sourceAlias = this._syncSourceAliasForReadModel(slice, readmodel);
        const sourceContext = sourceAlias?.context ?? slice.context ?? slice.boundedContext ?? context;
        const sourceReadModel = sourceAlias?.readModel ?? readmodel.name ?? readmodel.title;
        const includeEventTime = events.some((event) =>
            this._readModelConventionalAssignments(readmodel, event, new Set()).some((assignment) => assignment.usesEventTime)
        );
        const metadataAssignments = readModelMetadataAssignments(metadataFields, '            ');
        const classNames = events.map(event => _eventTitle(event.title));
        const collision = event => classNames.indexOf(_eventTitle(event.title)) !== classNames.lastIndexOf(_eventTitle(event.title));
        const eventType = event => collision(event)
            ? `${this._eventPackage(event, slice)}.${_eventTitle(event.title)}` : _eventTitle(event.title);
        const eventImports = events.filter(event => !collision(event))
            .map(event => `import ${this._eventPackage(event, slice)}.${eventType(event)}`)
            .join('\n');
        const stateImports = uniqueBy(events
            .map((event) => {
                const ownerSlice = this.model.slices.find((candidate) =>
                    (candidate.events ?? []).some((item) => item.id === event.id)
                );
                const concept = ownerSlice?.concepts?.[0];
                return concept
                    && readmodel.fields.some((field) => ownsState(field, ownerSlice.context, concept))
                    ? `import ${this.model.rootPackage}.${contextPackage(ownerSlice.context)}.domain.states.${conceptStateEnumName(concept)}`
                    : undefined;
            })
            .filter(Boolean), (value) => value)
            .join('\n');
        const updaterHandlers = events.map((event) => {
            const {direct, explicit, keySource, keyValue} = projectionWrites(readmodel, event);
            const directFieldNames = new Set([...explicit, ...direct.map(({field}) => field)].map(field => field.name));
            const derivedAssignments = this._readModelDerivedAssignments(readmodel, event, directFieldNames);
            const conventionalAssignments = this._readModelConventionalAssignments(
                readmodel,
                event,
                new Set([...directFieldNames, ...derivedAssignments.map((assignment) => assignment.fieldName)])
            );
            const assignments = [
                ...direct.map(({field, source}) => `            ${projectionAssignment(field, source)}`),
                ...derivedAssignments.map((assignment) => `            ${assignment.code}`),
                ...conventionalAssignments.map((assignment) => `            ${assignment.code}`)
            ]
                .join('\n');
            const saveAssignments = [assignments, metadataAssignments].filter(Boolean).join('\n');
            const availableIds = idFields.filter(keySource);
            const appendOutbox = (keyExpression, indent = '        ') => syncSource
                ? `
${indent}outbox.appendReadModel(
${indent}    sourceContext = "${sourceContext}",
${indent}    sourceReadModel = "${sourceReadModel}",
${indent}    readModelKey = ${keyExpression}.toString(),
${indent}    operation = "UPSERT",
${indent}    payload = entity.toReadModel(),
${indent}    message = message
${indent})`
                : '';

            if (availableIds.length === idFields.length) {
                const rawKeyExpression = idFields.length > 1
                    ? `${keyName}(${idFields.map((field) => `${field.name} = ${keyValue(field)}`).join(', ')})`
                    : keyValue(idFields[0]);
                const singleKeyEventField = idFields.length === 1
                    ? keySource(idFields[0])
                    : undefined;
                const keyGuard = singleKeyEventField?.optional
                    ? `        val key = ${rawKeyExpression} ?: return\n`
                    : '';
                const keyExpression = singleKeyEventField?.optional ? 'key' : rawKeyExpression;
                checkProjectionKey(readmodel, event, idFields, keyExpression);
                const initializeIds = idFields
                    .map((field) => `                this.${field.name} = ${singleKeyEventField?.optional && field.name === idFields[0].name ? 'key' : keyValue(field)}`)
                    .join('\n');
                const healthGuard = hasBuiltinCapability(this.model, 'ModelIntegration') &&
                    slice.context === 'ModelIntegration' && readmodel.name === 'ModelServiceHealth'
                    ? '        if (entity.checkedAt?.isAfter(event.checkedAt) == true) return\n        entity.reasonCode = null\n' : '';
                const numberingVersionGuard = managementCapability ? '        if ((entity.revision ?: 0L) >= event.revision) return\n' : this.model.documentGeneration?.context === slice.context && ['DocumentTemplateCatalog','GeneratedDocumentCatalog'].includes(readmodel.name)
                    ? '        if ((entity.revision ?: 0L) >= event.revision) return\n'
                    : this.model.numbering?.context === slice.context && readmodel.name === 'NumberingRuleCatalog'
                    ? '        if ((entity.ruleVersion ?: 0L) >= event.ruleVersion) return\n'
                    : this.model.scheduling?.context === slice.context && readmodel.name === 'ScheduleCatalog'
                        ? '        if ((entity.planVersion ?: 0L) >= event.planVersion) return\n' : '';
                return `    @Transactional
    open override fun update(
        event: ${eventType(event)},
        message: EventMessage
    ) {
${keyGuard}
        val entity = repository.findProjectionById(${keyExpression}) ?: ${name}Projection().apply {
${initializeIds}
        }
${healthGuard}${numberingVersionGuard}${saveAssignments || '        // No read-model fields are present on this event.'}
        repository.save(entity)
${appendOutbox(keyExpression)}
    }`;
            }

            const override = extension?.renderEvent?.({contract: readmodel.projectionExtension, event,
                eventType: eventType(event), metadataAssignments, appendOutbox});
            if (override !== undefined) return override;

            if (availableIds.length === 1 && idFields.length > 1) {
                const lookupField = availableIds[0];
                const lookupEventField = keySource(lookupField);
                const rawLookupExpression = keyValue(lookupField);
                const lookupGuard = lookupEventField?.optional
                    ? `        val lookupValue = ${rawLookupExpression} ?: return\n`
                    : '';
                const lookupExpression = lookupEventField?.optional ? 'lookupValue' : rawLookupExpression;
                const readModelKey = idFields
                    .map((field) => `entity.${field.name}`)
                    .join(' + ":" + ');
                return `    @Transactional
    open override fun update(
        event: ${eventType(event)},
        message: EventMessage
    ) {
${lookupGuard}
        repository.findProjectionsBy${pascal(lookupField.name)}(${lookupExpression}).forEach { entity ->
${saveAssignments || '            // No read-model fields are present on this event.'}
            repository.save(entity)
${appendOutbox(readModelKey, '            ')}
        }
    }`;
            }

            const missingKeys = idFields.filter(field => !availableIds.includes(field)).map(field => field.name);
            console.warn(`[axon5:projection-skipped] ${slice.context ?? context}.${readmodel.name ?? name} <- ${event.name ?? event.title}: ` +
                `default updater cannot locate rows; missing key(s): ${missingKeys.join(', ')}. ` +
                'Check the subscription, key mapping or custom ProjectionUpdater.');
            return `    open override fun update(
        event: ${eventType(event)},
        message: EventMessage
    ) {
        // Skipped: ${eventType(event)} does not provide enough key fields to locate ${name}Projection.
    }`;
        }).join('\n\n');
        const scopedDataExchangeReadModel = hasBuiltinCapability(this.model, 'DataExchange')
            && isDeploymentScopedDataExchangeReadModel(context, readmodel);
        const interfaceMethods = events.map((event) => `    fun update(
        event: ${eventType(event)},
        message: EventMessage
    )`).join('\n\n');
        const eventHandlers = events.map((event) => `    @EventHandler
    fun on(
        event: ${eventType(event)},
        message: EventMessage
    ) {
${scopedDataExchangeReadModel ? '        if (!accepts(message)) return\n' : ''}${scoped ? `        tenantExecution.verifyEventTenant(event.medolTenantScope, message)
        tenantExecution.project(
            ${this.model.rootPackage}.shared.application.tenancy.TenantIdentity(event.medolTenantScope, message.metadata()["userId"] ?: "event-projector"), "${packageName}.${name}Projector", message.identifier(), message.metadata()["medol.eventSource"]
        ) { updater.update(event, message) }` : managementCapability ? `        management.locked("${managementCapability}") { updater.update(event, message) }` : documentCatalogueGuard ? `        documents.projectCatalogue(${readmodel.name === 'DocumentTemplateCatalog'}, event.${readmodel.name === 'DocumentTemplateCatalog' ? 'templateVersionId' : 'documentId'}) { updater.update(event, message) }` : archiveGuard ? `        archiving.project("${slice.context}", "${readmodel.name}", event) { updater.update(event, message) }` : '        updater.update(event, message)'}
    }`).join('\n\n');

        this.fs.write(this._kotlinPath(`${context}/${slicePackage}/${name}Projector.kt`), `package ${packageName}

import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.core.annotation.Namespace
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
${includeMetadata ? `import ${this.model.rootPackage}.shared.application.metadata.ProjectionMetadata\n` : ''}${scopedDataExchangeReadModel ? `import ${this.model.rootPackage}.shared.application.metadata.MetadataKeys\n` : ''}
${syncSource ? `import ${this.model.rootPackage}.shared.application.outbox.MedolOutboxAppender\n` : ''}
${eventImports}
${stateImports}
${includeEventTime ? 'import java.time.LocalDateTime\nimport java.time.ZoneOffset\n' : ''}

interface ${name}ProjectionUpdater {
${interfaceMethods}
}

open class Default${name}ProjectionUpdater(
    private val repository: ${repositoryName}${syncSource ? ',\n    private val outbox: MedolOutboxAppender' : ''}
) : ${name}ProjectionUpdater {
${updaterHandlers}
${includeEventTime ? `
    private fun eventTime(message: EventMessage): LocalDateTime =
        LocalDateTime.ofInstant(message.timestamp(), ZoneOffset.UTC)
` : ''}
}

@Configuration(proxyBeanMethods = false)
class ${name}ProjectionUpdaterConfiguration {
    @Bean
    @ConditionalOnMissingBean(${name}ProjectionUpdater::class)
    fun default${name}ProjectionUpdater(
        repository: ${repositoryName}${syncSource ? ',\n        outbox: MedolOutboxAppender' : ''}
    ): ${name}ProjectionUpdater =
        Default${name}ProjectionUpdater(repository${syncSource ? ', outbox' : ''})
}

@Namespace("${readModelProcessingGroupFor(this, context, readmodel)}")
@Component
class ${name}Projector(
    private val updater: ${name}ProjectionUpdater${managementCapability ? `,\n    private val management: ${this.model.rootPackage}.management.infrastructure.ManagementStore` : ''}${documentCatalogueGuard ? `,\n    private val documents: ${this.model.rootPackage}.documentgeneration.infrastructure.DocumentService` : ''}${archiveGuard ? `,\n    private val archiving: ${this.model.rootPackage}.archiving.infrastructure.ArchivingService` : ''}${scoped ? `,\n    private val tenantExecution: ${this.model.rootPackage}.shared.application.tenancy.TenantExecution = ${this.model.rootPackage}.shared.application.tenancy.TenantExecution()` : ''}
) {
${scopedDataExchangeReadModel ? `    private fun accepts(message: EventMessage): Boolean =
        message.metadata()[MetadataKeys.DEPLOYMENT_NAME]?.toString() == "${deploymentName(this)}"

` : ''}${eventHandlers}
}
`);
    },


    _readModelDerivedAssignments(readmodel, event, directFieldNames = new Set()) {
        const assignments = [];
        const assignedFieldNames = new Set(directFieldNames);
        const eventFields = event.fields ?? [];
        for (const field of readmodel.fields ?? []) {
            const lookup = field.source?.lookup;
            if (field.source?.kind !== 'derived' || !lookup) {
                continue;
            }
            const targetField = lastPathSegment(lookup.targetField) ?? field.name;
            if (targetField !== field.name || directFieldNames.has(field.name)) {
                continue;
            }
            const paths = eventPaths(field.source, event);
            if (paths ? !paths.length : !matchesLookupEvent(lookup, event, field.source.from)) {
                continue;
            }
            const sourceField = lastPathSegment(lookup.sourceField)
                ?? sourceFieldFromMappings(field.source.from, event)
                ?? field.name;
            const eventField = paths ? projectionSource(field, event)
                : eventFields.find((candidate) => candidate.name === sourceField);
            if (!eventField) {
                continue;
            }

            assignments.push({fieldName: field.name, code: projectionAssignment(field, eventField)});
            assignedFieldNames.add(field.name);
        }

        const ownerSlice = this.model.slices.find((slice) =>
            (slice.events ?? []).some((candidate) => candidate.id === event.id)
        );
        const stateChange = ownerSlice?.stateChange?.eventId === event.id ? ownerSlice.stateChange : undefined;
        const stateTransition = (this.model.transitions ?? []).find((transition) => transition.event?.id === event.id);
        const concept = ownerSlice?.concepts?.[0];
        if (!stateChange || !concept || !stateTransition || isSelfTransition(stateTransition)) {
            return assignments;
        }
        const field = readmodel.fields.find((candidate) => ownsState(candidate, ownerSlice.context, concept));
        if (field
            && !assignedFieldNames.has(field.name)
            && !eventFields.some((candidate) => candidate.name === field.name)
            && conceptHasState(this.model, ownerSlice.context, concept, stateChange.to)) {
            assignments.push({
                fieldName: field.name,
                code: `entity.${field.name} = ${conceptStateEnumName(concept)}.${stateEnumEntry(stateChange.to)}`
            });
        }

        return assignments;
    },

    _readModelConventionalAssignments(readmodel, event, assignedFieldNames = new Set()) {
        const assignments = [];
        const eventFields = event.fields ?? [];
        const ownerSlice = this.model.slices.find((slice) =>
            (slice.events ?? []).some((candidate) => candidate.id === event.id)
        );
        const stateChange = ownerSlice?.stateChange?.eventId === event.id ? ownerSlice.stateChange : undefined;
        const stateTransition = (this.model.transitions ?? []).find((transition) => transition.event?.id === event.id);

        const addAssignment = (field, code, usesEventTime = false) => {
            if (!field || assignedFieldNames.has(field.name)) {
                return;
            }
            assignments.push({fieldName: field.name, code, usesEventTime});
            assignedFieldNames.add(field.name);
        };

        for (const field of readmodel.fields ?? []) {
            const paths = eventPaths(field.source, event);
            if (field.type === 'DateTime' && (paths ? paths.some(p => p.join('.') === 'metadata.timestamp')
                : field.source?.from?.some(p => p === `${event.name}.metadata.timestamp` || p === `${event.modelContext}.${event.name}.metadata.timestamp`))) {
                assignments.push({fieldName: field.name, code: `entity.${field.name} = eventTime(message)`, usesEventTime: true});
                assignedFieldNames.add(field.name);
                continue;
            }
            if (field.source?.kind === 'direct') continue;
            if (field.cardinality !== 'Multiple' || assignedFieldNames.has(field.name)) {
                continue;
            }
            const eventField = singularFieldCandidates(field.name)
                .map((name) => eventFields.find((candidate) => candidate.name === name))
                .find((candidate) => candidate && conventionallyCompatibleReadModelField(field, candidate));
            if (!eventField) {
                continue;
            }
            if (eventField.optional) {
                addAssignment(
                    field,
                    `event.${eventField.name}?.let { entity.${field.name} = (entity.${field.name} + ${readModelStorageExpression({...field, cardinality: undefined}, 'it')}).distinct() }`
                );
            } else {
                addAssignment(
                    field,
                    `entity.${field.name} = (entity.${field.name} + ${readModelStorageExpression({...field, cardinality: undefined}, `event.${eventField.name}`)}).distinct()`
                );
            }
        }

        if (stateChange?.to && stateTransition && !isSelfTransition(stateTransition)) {
            for (const field of readmodel.fields ?? []) {
                if (assignedFieldNames.has(field.name) || field.type !== 'Boolean' || field.cardinality === 'Multiple') {
                    continue;
                }
                const stateName = lowerCamel(stateChange.to);
                if (field.name.toLowerCase() === stateName.toLowerCase()) {
                    addAssignment(field, `entity.${field.name} = true`);
                    continue;
                }
                if (field.name.toLowerCase() !== 'active') {
                    continue;
                }
                const stateWords = semanticWords(stateChange.to);
                if (stateWords.some((word) => ['active', 'registered', 'enabled', 'created'].includes(word))) {
                    addAssignment(field, `entity.${field.name} = true`);
                } else if (stateWords.some((word) => ['deactivated', 'inactive', 'disabled', 'archived', 'suspended', 'retired', 'deleted'].includes(word))) {
                    addAssignment(field, `entity.${field.name} = false`);
                }
            }
        }

        for (const eventField of eventFields) {
            if (eventField.name === 'failureReason') {
                continue;
            }
            const suffix = pascal(eventField.name);
            const candidates = (readmodel.fields ?? []).filter((field) =>
                !assignedFieldNames.has(field.name)
                && field.name !== eventField.name
                && field.name.endsWith(suffix)
                && conventionallyCompatibleReadModelField(field, eventField)
            );
            const field = bestSemanticFieldMatch(event, candidates, eventField.name);
            if (field) {
                addAssignment(field, projectionAssignment(field, eventField));
            }
        }

        if (stateChange?.to && stateTransition && !isSelfTransition(stateTransition)) {
            const statusField = bestSemanticFieldMatch(event, (readmodel.fields ?? []).filter((field) =>
                !assignedFieldNames.has(field.name)
                && isStringStatusField(field)
            ), stateChange.to);
            if (statusField) {
                addAssignment(statusField, `entity.${statusField.name} = "${escapeKotlin(stateChange.to)}"`);
            }

            const stateAtSuffix = `${lowerCamel(stateChange.to)}At`;
            const candidates = (readmodel.fields ?? []).filter((field) =>
                !assignedFieldNames.has(field.name)
                && field.type === 'DateTime'
                && field.name.toLowerCase().endsWith(stateAtSuffix.toLowerCase())
            );
            const field = bestSemanticFieldMatch(event, candidates, stateChange.to);
            if (field) {
                addAssignment(field, `entity.${field.name} = eventTime(message)`, true);
            }

        }

        if (isFailureEvent(event)) {
            const statusField = bestSemanticFieldMatch(event, (readmodel.fields ?? []).filter((field) =>
                !assignedFieldNames.has(field.name)
                && isStringStatusField(field)
            ), 'failed');
            if (statusField) {
                addAssignment(statusField, `entity.${statusField.name} = "Failed"`);
            }

            const failedAtField = bestSemanticFieldMatch(event, (readmodel.fields ?? []).filter((field) =>
                !assignedFieldNames.has(field.name)
                && field.type === 'DateTime'
                && field.name.endsWith('FailedAt')
            ), 'failedAt');
            if (failedAtField) {
                addAssignment(failedAtField, `entity.${failedAtField.name} = eventTime(message)`, true);
            }

            const failureReasonEventField = eventFields.find((field) => field.name === 'failureReason');
            const failureReasonField = failureReasonEventField ? bestSemanticFieldMatch(event, (readmodel.fields ?? []).filter((field) =>
                !assignedFieldNames.has(field.name)
                && field.type === failureReasonEventField.type
                && field.name.endsWith('FailureReason')
            ), 'failureReason') : undefined;
            if (failureReasonField) {
                addAssignment(failureReasonField, projectionAssignment(failureReasonField, failureReasonEventField));
            }

            const concept = ownerSlice?.concepts?.[0];
            const stateField = concept ? (readmodel.fields ?? []).find((field) =>
                !assignedFieldNames.has(field.name)
                && ownsState(field, ownerSlice.context, concept)
            ) : undefined;
            const failedState = concept ? bestSemanticStateMatch(event, conceptStates(this.model, ownerSlice.context, concept)
                .filter((state) => semanticWords(state).includes('failed'))) : undefined;
            if (stateField && failedState) {
                addAssignment(stateField, `entity.${stateField.name} = ${conceptStateEnumName(concept)}.${stateEnumEntry(failedState)}`);
            }
        }

        return assignments;
    },

    _eventPackage(event, fallbackSlice) {
        const owner = event.modelContext ?? this.model.slices.find(s => s.events?.some(e => e.id === event.id))?.context
            ?? fallbackSlice.context;
        return `${this.model.rootPackage}.${contextPackage(owner)}.events`;
    }
};

function projectionLookupFields(readmodel, ids) {
    const names = new Set(projectionExtension(readmodel)?.lookupFields);
    return [...new Set([...(ids.length > 1 ? ids : []), ...readmodel.fields.filter(f => names.has(f.name))])];
}

function readModelFilterFields(readmodel) {
    const dictionaryValueProvider = dictionaryValueProviderFor(readmodel);
    const providerFilterFields = [
        dictionaryValueProvider?.code,
        dictionaryValueProvider?.state,
        dictionaryValueProvider?.active
    ].filter(Boolean);
    const filterFieldNames = new Set([
        ...(readmodel.fields ?? [])
            .filter((field) => field.query)
            .map((field) => field.name),
        ...providerFilterFields
    ]);

    return uniqueBy(
        (readmodel.fields ?? [])
            .filter((field) => filterFieldNames.has(field.name))
            .filter((field) => field.cardinality !== 'Multiple'),
        (field) => field.name
    );
}

function dictionaryValueProviderFor(readmodel) {
    if (readmodel.dictionaryProvider?.code) return readmodel.dictionaryProvider;
    const provider = (readmodel.capabilityProviders ?? [])
        .find((item) => item?.kind === 'dictionaryValues' && item?.mappings?.code);
    return provider?.mappings;
}

function projectionAssignment(field, eventField) {
    const source = `event.${eventField.name}`;
    const clear = eventField.source?.calculation?.kind === 'clear'
        || String(field.source?.lookup?.missingValuePolicy ?? '').toLowerCase() === 'clear';
    if (eventField.optional && !clear) {
        return `${source}?.let { entity.${field.name} = ${readModelStorageExpression({...field, optional: false}, 'it')} }`;
    }
    const value = readModelStorageExpression({...field, optional: eventField.optional}, source);
    // Projection collections are stored as non-null lists.
    const fallback = eventField.optional && field.cardinality === 'Multiple' ? ' ?: emptyList()' : '';
    return `entity.${field.name} = ${value}${fallback}`;
}

function matchesLookupEvent(lookup, event, mappings = []) {
    const sourceEvent = lookup.sourceEvent ?? mappings
        .map((source) => String(source).split('.')[0])
        .find(Boolean);
    if (!sourceEvent) {
        return true;
    }
    const candidates = [
        `${event.modelContext}.${event.name}`,
        event.name,
        event.title,
        _eventTitle(event.title),
        pascal(event.name),
        pascal(event.title)
    ].filter(Boolean).map((value) => String(value).toLowerCase());
    return candidates.includes(String(sourceEvent).toLowerCase());
}

// Both preflight and the Kotlin writer must use the same resolved assignment
// and storage conversion, including any optional access or value unwrapping.
function projectionWrites(readmodel, event) {
    const eventFields = new Map((event.fields ?? []).map(field => [field.name, field]));
    const explicit = new Set(readmodel.fields.filter(field => field.source?.kind === 'direct' && field.source.from?.length));
    const direct = readmodel.fields.map(field => ({
        field,
        source: explicit.has(field) ? projectionSource(field, event) : eventFields.get(field.name)
    })).filter(({source}) => source);
    const keySource = field => direct.find(entry => entry.field.name === field.name)?.source;
    const keyValue = field => readModelStorageExpression(field, `event.${keySource(field).name}`);
    return {direct, explicit, keySource, keyValue};
}

function checkProjectionKey(readmodel, event, idFields, expression) {
    const policy = readmodel.sequencing;
    if (policy?.mode !== 'KEYED') return;
    const binding = policy.bindings.find(b => b.eventId === event.id);
    const expected = binding && 'event.' + binding.path[0];
    if (!binding || idFields.length !== 1 || idFields[0].name !== policy.target.field ||
        idFields[0].type !== binding.type || expression !== expected) {
        throw new Error(`Sequencing mismatch for ${readmodel.modelContext}.${readmodel.name} on ${event.modelContext}.${event.name}: projection writes ${expression}, expected ${expected}`);
    }
}

function projectionSource(field, event) {
    const paths = eventPaths(field.source, event);
    const parts = paths ? paths[0] : (field.source.from ?? []).map(path => {
        for (const owner of [`${event.modelContext}.${event.name}`, event.name]) {
            if (path.startsWith(owner + '.')) return path.slice(owner.length + 1).split('.');
        }
    }).find(Boolean);
    if (!parts) return paths ? undefined : event.fields.find(f => f.name === sourceFieldFromMappings(field.source.from, event));
    let member = event.fields.find(f => f.name === parts[0]);
    let name = parts[0];
    let optional = false;
    for (const part of parts.slice(1)) {
        if (!member || member.cardinality === 'Multiple') return;
        optional ||= member.optional;
        name += (optional ? '?.' : '.') + part;
        member = member.valueType?.fields?.find(f => f.name === part);
    }
    return member && {...member, name, optional: optional || member.optional};
}

function sourceFieldFromMappings(mappings = [], event) {
    const eventNames = new Set([
        event.name,
        event.title,
        _eventTitle(event.title),
        pascal(event.name),
        pascal(event.title)
    ].filter(Boolean).map((value) => String(value).toLowerCase()));
    return mappings
        .map((source) => String(source).split('.'))
        .find((parts) => (parts.length === 2 || (parts.length === 3 && parts[0] === event.modelContext))
            && eventNames.has(String(parts.at(-2)).toLowerCase()))
        ?.at(-1);
}

function lastPathSegment(value) {
    if (!value) {
        return undefined;
    }
    return String(value).split('.').filter(Boolean).at(-1);
}

function isStringStatusField(field) {
    return field.type === 'String'
        && field.cardinality !== 'Multiple'
        && /Status$/.test(field.name ?? '');
}

function lowerFirst(value) {
    const text = pascal(value);
    return text ? `${text.slice(0, 1).toLowerCase()}${text.slice(1)}` : 'syncTarget';
}

function syncSourceFieldName(field, sourceReadModel) {
    const source = field.source?.from?.[0];
    if (source) {
        return String(source).split('.').filter(Boolean).at(-1);
    }
    if (field.name === 'syncedAt' && field.type === 'DateTime') {
        return undefined;
    }
    const sourceFields = sourceReadModel?.fields ?? [];
    return sourceFields.some((candidate) => candidate.name === field.name) ? field.name : undefined;
}

function syncProjectionAssignment(field, sourceReadModel) {
    if (!field.source && field.name === 'syncedAt' && field.type === 'DateTime') {
        return `                projection.${field.name} = syncedAt`;
    }
    const source = syncSourceFieldName(field, sourceReadModel);
    if (!source) {
        return undefined;
    }
    return `                projection.${field.name} = ${syncValueExpression(field, `row["${source}"]`, 'targetName')}`;
}

function syncQueryParameters(readmodel) {
    return (readmodel.syncFilters ?? [])
        .map((filter) => {
            const target = String(filter.target ?? '').split('.').filter(Boolean).at(-1);
            const source = String(filter.source ?? '');
            const sourceParts = source.split('.').filter(Boolean);
            if (!target || sourceParts[0] !== 'sync' || !sourceParts[1]) {
                return undefined;
            }
            const parameter = sourceParts.slice(1).join('.');
            return `                    "${target}" to context.requiredParameter("${parameter}", targetName)`;
        })
        .filter(Boolean)
        .join(',\n');
}

function syncValueExpression(field, valueExpression, targetExpression) {
    const converted = syncOptionalValueExpression(field, valueExpression);
    if (field.optional || field.cardinality === 'Multiple') {
        return converted;
    }
    return `SyncValueConverters.required(${converted}, ${targetExpression}, "${field.name}")`;
}

function syncOptionalValueExpression(field, valueExpression) {
    if (field.cardinality === 'Multiple') {
        if (field.type === 'String') {
            return `SyncValueConverters.stringList(${valueExpression})`;
        }
        return `emptyList()`;
    }

    switch (field.type) {
        case 'UUID':
            return `SyncValueConverters.uuid(${valueExpression})`;
        case 'Int':
            return `SyncValueConverters.int(${valueExpression})`;
        case 'Long':
            return `SyncValueConverters.long(${valueExpression})`;
        case 'Decimal':
        case 'BigDecimal':
            return `SyncValueConverters.decimal(${valueExpression})`;
        case 'Boolean':
            return `SyncValueConverters.boolean(${valueExpression})`;
        case 'Date':
            return `SyncValueConverters.localDate(${valueExpression})`;
        case 'DateTime':
            return `SyncValueConverters.localDateTime(${valueExpression})`;
        default:
            return `SyncValueConverters.string(${valueExpression})`;
    }
}

module.exports = {projectionWrites, checkProjectionKey, readModelWriterMethods, isCriteriaField, criteriaFilterType};
