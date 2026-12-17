/*
 * Copyright (c) 2025 Nebulit GmbH
 * Licensed under the MIT License.
 */

const slugify = require('slugify');
const {fieldOptionsFor} = require("../../common/core/field-options");

function normalizeArray(value) {
    if (!value) {
        return [];
    }
    return Array.isArray(value) ? value : [value];
}

function findAggregate(command, title, aggregates) {
    const candidates = [
        command.aggregate,
        command.aggregateName,
        ...(command.aggregateDependencies ?? []),
        title
    ].filter(Boolean).map((value) => cleanTitle(value).toLowerCase());

    return aggregates.find((aggregate) => {
        const aggregateTitle = cleanTitle(aggregate.title ?? aggregate.name).toLowerCase();
        return candidates.includes(aggregateTitle);
    });
}

function contextName(value) {
    if (!value) {
        return null;
    }

    const title = cleanTitle(typeof value === 'string' ? value : value.title ?? value.name ?? value.label);
    if (!title) {
        return null;
    }

    return {
        name: kebab(title),
        label: titleCase(title)
    };
}

function uniqueChapters(chapters) {
    const byName = new Map();
    chapters.filter(Boolean).forEach((chapter) => {
        if (!byName.has(chapter.name)) {
            byName.set(chapter.name, chapter);
        }
    });
    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function buildI18nModel(source, chapters, resources, projectTitle, backendModules = [], languagePolicy = {}) {
    if (languagePolicy.enabled === false) {
        return { locales: ['en'], defaultLocale: 'en', messages: { en: {} } };
    }
    const entries = [
        ['resources.dashboard.label', 'Dashboard'],
        ['modelIntegration.directory', 'Use model directory'],
        ['modelIntegration.model', 'Published model revision'],
        ['modelIntegration.mode', 'Select execution mode first'],
        ['modelIntegration.choose', 'Select a compatible model'],
        ['modelIntegration.error', 'Could not load models'],
        ['modelIntegration.manual', 'Unconfirmed submissions require manual verification.'],
        ['header.switchModule', 'Switch backend module'],
        ['header.changeLanguage', 'Change language'],
        ['header.userMenu', 'Account menu'],
        ['header.logout', 'Sign out'],
        ["account.profile.title", "Personal profile"],
        ["account.profile.loading", "Loading account information…"],
        ["account.profile.loadError", "Could not load account information."],
        ["account.profile.details", "Account information"],
        ["account.profile.roles", "Roles"],
        ["account.profile.noRoles", "No roles assigned"],
        ["account.profile.displayName", "Display name"],
        ["account.profile.contactEmail", "Contact email"],
        ["account.profile.save", "Save changes"],
        ["account.profile.saved", "Account information updated."],
        ["account.profile.saveError", "Could not save account information. Check your entries and try again."],
        ["account.profile.password", "Change password"],
        ["account.profile.currentPassword", "Current password"],
        ["account.profile.newPassword", "New password"],
        ["account.profile.passwordTooLong", "Use at most 72 UTF-8 bytes."],
        ["account.profile.passwordRejected", "Check your current password and choose a different new password."],
        ["account.profile.passwordSaved", "Password changed."],
        ["account.profile.passwordError", "Could not change the password. Check the password requirements and try again."],
        ["account.profile.verificationCode", "Verification code (if required)"],
        ["account.profile.sendCode", "Send code"],
        ["account.profile.codeSent", "Verification code sent."],
        ["account.profile.codeError", "Could not send a verification code."],
        ["account.profile.codeRequired", "Request a verification code and enter it to continue."],
        ["account.profile.externalPassword", "Manage your password with your sign-in provider."],
        ['header.loggingOut', 'Signing out…'],
        ['header.toggleTheme', 'Toggle theme (Light → Dark → System)'],
        ['dashboard.summary', '{{services}} and {{resources}} available'],
        ['dashboard.service.one', '{{count}} service'],
        ['dashboard.service.other', '{{count}} services'],
        ['dashboard.resource.one', '{{count}} resource'],
        ['dashboard.resource.other', '{{count}} resources'],
        ['dashboard.services', 'Services'],
        ['dashboard.resources', 'Resources'],
        ['dashboard.open', 'Open'],
        ['dashboard.empty', 'No navigable resources are available for this service.'],
        ['form.placeholder.select', 'Select'],
        ['form.required', 'Required'],
        ['form.placeholder.search', 'Search…'],
        ['form.placeholder.loading', 'Loading…'],
        ['form.placeholder.noOptions', 'No options'],
        ['buttons.submit', 'Submit'],
        ['buttons.submitting', 'Submitting...'],
        ['buttons.cancel', 'Cancel'],
        ['buttons.add', 'Add'],
        ['buttons.show', 'Show'],
        ['buttons.search', 'Search'],
        ['buttons.querying', 'Searching'],
        ['buttons.reset', 'Reset'],
        ['auth.fields.email', 'Email'],
        ['auth.fields.password', 'Password'],
        ['auth.fields.username', 'Username'],
        ['auth.signIn.description', 'Welcome back'],
        ['auth.signIn.forgotPassword', 'Forgot password'],
        ['auth.signIn.needInitialization', 'Need initialization? '],
        ['auth.signIn.noAccount', 'No account? '],
        ['auth.signIn.or', 'or'],
        ['auth.signIn.rememberMe', 'Remember me'],
        ['auth.signIn.setupAdmin', 'Setup admin'],
        ["auth.adminSetup.notAvailable", "Administrator setup is complete or is disabled for this deployment."],
        ["auth.adminSetup.checkingStatus", "Checking administrator setup status…"],
        ["auth.adminSetup.statusUnavailable", "Could not check administrator setup status."],
        ["auth.adminSetup.retryStatus", "Retry"],
        ["auth.adminSetup.retryOriginalAccount", "Retry setup with the original administrator account."],
        ["auth.adminSetup.localDescription", "Initialize the local administrator account"],
        ["auth.adminSetup.supabaseDescription", "Sign in with your existing Supabase account to set it up as administrator"],
        ["auth.adminSetup.setupToken", "Setup token"],
        ["auth.adminSetup.confirmPassword", "Confirm password"],
        ["auth.adminSetup.submit", "Initialize admin"],
        ["auth.adminSetup.submitting", "Initializing…"],
        ["auth.adminSetup.haveAccount", "Have an account?"],
        ["auth.adminSetup.passwordMismatch", "Passwords don't match"],
        ["auth.adminSetup.passwordMismatchDescription", "Please make sure both password fields contain the same value."],
        ["auth.adminSetup.success", "Admin account initialized"],
        ["auth.adminSetup.localSuccess", "You can now sign in with the administrator account."],
        ["auth.adminSetup.supabaseRefreshPending", "The administrator is initialized. Sign in to continue."],
        ["auth.adminSetup.supabaseSuccess", "The current Supabase user is now the administrator."],
        ["auth.adminSetup.failed", "Admin setup failed"],
        ["auth.adminSetup.disabled", "Admin setup is disabled."],
        ["auth.adminSetup.alreadyInitialized", "Admin account is already initialized."],
        ["auth.adminSetup.invalidToken", "Invalid admin setup token."],
        ["auth.adminSetup.missingTokenConfig", "Admin setup token is not configured."],
        ["auth.adminSetup.invalidInput", "Check the administrator details and try again."],
        ["auth.adminSetup.tryAgain", "Please try again later."],
        ["auth.adminSetup.signInToSupabase", "Sign in with the Supabase administrator account first."],
        ["auth.fields.showPassword", "Show password"],
        ["auth.fields.hidePassword", "Hide password"],
        ['auth.signIn.signUp', 'Sign up'],
        ['auth.signIn.submit', 'Sign in'],
        ['auth.signIn.title', 'Sign in'],
        ['auth.signIn.using', 'Sign in using'],
        ['table.actions', 'Actions'],
        ['table.selectAll', 'Select all'],
        ['table.selectRow', 'Select row'],
        ['table.sort.asc', 'Asc'],
        ['table.sort.desc', 'Desc'],
        ['table.sort.reset', 'Reset'],
        ['table.sort.button', 'Sort'],
        ['table.sort.title', 'Sort by'],
        ['table.sort.emptyTitle', 'No sorting applied'],
        ['table.sort.description', 'Modify sorting to organize your rows.'],
        ['table.sort.emptyDescription', 'Add sorting to organize your rows.'],
        ['table.sort.add', 'Add sort'],
        ['table.sort.resetSorting', 'Reset sorting'],
        ['table.sort.searchFields', 'Search fields...'],
        ['table.sort.noFields', 'No fields found.'],
        ['table.sort.direction.asc', 'Asc'],
        ['table.sort.direction.desc', 'Desc'],
        ['table.view.button', 'View'],
        ['table.view.toggleColumns', 'Toggle columns'],
        ['table.view.searchColumns', 'Search columns...'],
        ['table.view.noColumns', 'No columns found.'],
        ['table.filter.button', 'Filter'],
        ['table.filter.title', 'Filters'],
        ['table.filter.filterBy', 'Filter by'],
        ['table.filter.emptyTitle', 'No filters applied'],
        ['table.filter.description', 'Modify filters to narrow down your data.'],
        ['table.filter.emptyDescription', 'Add filters to refine your rows.'],
        ['table.filter.add', 'Add filter'],
        ['table.filter.reset', 'Reset filters'],
        ['table.filter.resetAll', 'Reset all filters'],
        ['table.filter.openMenu', 'Open filter command menu'],
        ['table.filter.where', 'Where'],
        ['table.filter.and', 'And'],
        ['table.filter.joinOperator', 'Select join operator'],
        ['table.filter.searchFields', 'Search fields...'],
        ['table.filter.noFields', 'No fields found.'],
        ['table.filter.searchOptions', 'Search options...'],
        ['table.filter.noOptions', 'No options found.'],
        ['table.filter.selectOption', 'Select option...'],
        ['table.filter.selectOptions', 'Select options...'],
        ['table.filter.selectedCount', '{{count}} selected'],
        ['table.filter.value', 'Value'],
        ['table.filter.start', 'Start'],
        ['table.filter.end', 'End'],
        ['table.filter.pickDate', 'Pick a date'],
        ['table.filter.pickRange', 'Pick a range'],
        ['table.filter.selectDate', 'Select date'],
        ['table.filter.selectDateRange', 'Select date range'],
        ['table.filter.clearColumn', 'Clear {{column}} filter'],
        ['table.filter.columnDateFilter', '{{column}} date filter'],
        ['table.selection.selectAll', 'Select all'],
        ['table.selection.selectRow', 'Select row'],
        ['table.selection.selectRowNumber', 'Select row {{row}}'],
        ['table.column.hide', 'Hide'],
        ['table.pagination.selectedRows', '{{selected}} of {{total}} row(s) selected.'],
        ['table.pagination.totalRows', '{{total}} row(s)'],
        ['table.pagination.rowsPerPage', 'Rows per page'],
        ['table.pagination.pageOf', 'Page {{page}} of {{pageCount}}'],
        ['table.pagination.firstPage', 'Go to first page'],
        ['table.pagination.previousPage', 'Go to previous page'],
        ['table.pagination.nextPage', 'Go to next page'],
        ['table.pagination.lastPage', 'Go to last page'],
        ['table.empty.noResults', 'No results.'],
        ['grid.search.placeholder', 'Find in table...'],
        ['grid.search.previous', 'Previous match'],
        ['grid.search.next', 'Next match'],
        ['grid.search.close', 'Close search'],
        ['grid.search.position', '{{position}} of {{total}}'],
        ['grid.search.prompt', 'Type to search'],
        ['table.empty.noResultsFound', 'No results found.'],
        ['table.empty.noDataTitle', 'No data to display'],
        ['table.empty.noDataDescription', 'This table is empty for the time being.'],
        ['pagination.label', 'pagination'],
        ['pagination.previous', 'Previous'],
        ['pagination.next', 'Next'],
        ['pagination.morePages', 'More pages'],
        ['breadcrumb.actions.create', 'Create'],
        ['breadcrumb.actions.edit', 'Edit'],
        ['breadcrumb.actions.show', 'Show'],
        ['breadcrumb.actions.list', 'List'],
        ['values.boolean.true', 'True'],
        ['values.boolean.false', 'False'],
        ['errors.commandRejected', 'Command rejected'],
        ['errors.commandAssertionFailed', 'Command validation failed.'],
        ['errors.commandFailed', 'Command failed'],
        ['errors.validationFailed', 'Validation failed for {{fields}}.'],
        ['errors.http.400', 'Bad request.'],
        ['errors.http.401', 'Authentication is required.'],
        ['errors.http.403', 'You do not have permission to perform this action.'],
        ['errors.http.404', 'The requested resource was not found.'],
        ['errors.http.409', 'The request conflicts with the current state.'],
        ['errors.http.422', 'The request could not be processed.'],
        ['errors.http.500', 'The server encountered an error.'],
        ['errors.fileUploadCapabilityMissing', 'A file upload capability must be modeled before generated file fields can upload files.'],
        ['errors.fileUploadFailed', 'Failed to upload file: {{status}}'],
        ['errors.portalSignInFailed', 'Portal sign-in failed.'],
        ['errors.portalTokenMissing', 'Portal token is missing.'],
        ['errors.currentUserLoadFailed', 'Current user could not be loaded.'],
        ["reporting.workspace", "Report query and export"],
        ["reporting.required", "Required"],
        ["reporting.invalidNumber", "Invalid number"],
        ["reporting.query", "Query"],
        ["reporting.export", "Export CSV"],
        ["reporting.refresh", "Refresh my recent exports"],
        ["reporting.source", "Data source"],
        ["reporting.previous", "Previous"],
        ["reporting.next", "Next"],
        ["reporting.retry", "Retry failed or expired export"],
        ["reporting.retryNotice", "Retrying an export reads the source again and may produce newer results. The list shows your latest 50 exports."],
        ["reporting.states.Requested", "Requested"],
        ["reporting.states.Processing", "Processing"],
        ["reporting.states.Completed", "Completed"],
        ["reporting.states.Failed", "Failed"],
        ["reporting.consistency.EVENTUAL", "Eventually consistent"],
        ["reporting.consistency.SNAPSHOT", "Consistent snapshot"],
        ['download.started', 'Download started'],
        ['download.failed', 'Download failed'],
        ['download.tooltip', 'Download'],
        ['dataExport.export', 'Export'],
        ['dataExport.exporting', 'Exporting'],
        ['dataExport.downloadStarted', 'Export download started'],
        ['dataExport.jobCreated', 'Export job created'],
        ['dataExport.failed', 'Export failed'],
        ['dataImport.import', 'Import'],
        ['dataImport.importing', 'Importing'],
        ['dataImport.jobCreated', 'Import job created'],
        ['dataImport.failed', 'Import failed'],
        ['notifications.errors.genericTitle', 'Operation failed'],
        ['notifications.errors.httpTitle', 'Request failed (HTTP {{status}})'],
        ['notifications.errors.httpDescription', 'The server returned HTTP {{status}}.'],
        ['notifications.errors.networkTitle', 'Connection failed'],
        ['notifications.errors.networkDescription', 'Unable to connect to the service. Check that the backend is running and the gateway URL is reachable.'],
        ['systemNotification.new', 'New notification'],
        ['systemNotification.unreadCount', '{{count}} unread'],
        ['systemNotification.noneUnread', 'No unread notifications'],
        ['tenancy.select', 'Select tenant'],
        ['tenancy.controlPlane', 'Platform management'],
        ['tenancy.empty', 'No available tenants'],
        ['tenancy.retry', 'Retry'],
        ['tenancy.more', 'Load more'],
        ['tenancy.loading', 'Loading'],
        ['errors.downloadUriEmpty', 'Download URI is empty.'],
        ['errors.downloadUriUnavailable', 'Download URI is not available.'],
        ['errors.downloadHttpFailed', 'Download failed with HTTP {{status}}.'],
        ['sso.portal.title', 'Portal sign in'],
        ['sso.portal.description', 'Verifying your portal session.'],
        ['sso.portal.signingIn', 'Signing you in...'],
        ['sso.portal.awaitingPermissionsTitle', 'Account awaiting permissions'],
        ['sso.portal.awaitingPermissionsDescription', 'Please contact an administrator to assign permissions before using the system.'],
        ['sso.portal.failedTitle', 'Portal sign-in failed'],
        ['sso.portal.backToSignIn', 'Back to sign in'],
        ['dataGrid.clipboard.cellsCopied', '{{count}} cell(s) copied'],
        ['dataGrid.clipboard.cellsCut', '{{count}} cell(s) cut'],
        ['dataGrid.clipboard.cellsPasted', '{{count}} cell(s) pasted'],
        ['dataGrid.clipboard.cellsPastedWithSkipped', '{{count}} cell(s) pasted, {{skipped}} skipped'],
        ['dataGrid.clipboard.cellsSkippedInvalid', '{{count}} cell(s) skipped pasting for invalid data'],
        ['dataGrid.clipboard.copyFailed', 'Failed to copy to clipboard'],
        ['dataGrid.clipboard.cutFailed', 'Failed to cut to clipboard'],
        ['dataGrid.clipboard.pasteFailed', 'Failed to paste. Please try again.'],
        ['dataGrid.undo.noActions', 'No actions to undo'],
        ['dataGrid.undo.actionsUndone', '{{count}} action(s) undone'],
        ['dataGrid.redo.noActions', 'No actions to redo'],
        ['dataGrid.redo.actionsRedone', '{{count}} action(s) redone'],
        ['dataGrid.context.cellsCleared', '{{count}} cell(s) cleared'],
        ['dataGrid.context.rowsDeleted', '{{count}} row(s) deleted'],
        ['dataGrid.context.copy', 'Copy'],
        ['dataGrid.context.cut', 'Cut'],
        ['dataGrid.context.clear', 'Clear'],
        ['dataGrid.context.deleteRows', 'Delete rows'],
        ['dataGrid.pasteDialog.title', 'Do you want to add more rows?'],
        ['dataGrid.pasteDialog.description', 'We need {{count}} additional row(s) to paste everything from your clipboard.'],
        ['dataGrid.pasteDialog.createRows', 'Create new rows'],
        ['dataGrid.pasteDialog.createRowsDescription', 'Add {{count}} new row(s) to the table and paste all data'],
        ['dataGrid.pasteDialog.keepRows', 'Keep current rows'],
        ['dataGrid.pasteDialog.keepRowsDescription', 'Paste only what fits in the existing rows'],
        ['dataGrid.pasteDialog.cancel', 'Cancel'],
        ['dataGrid.pasteDialog.continue', 'Continue'],
        ['dataGrid.url.invalid', 'Invalid URL'],
        ['dataGrid.url.dangerousProtocol', 'URL contains a dangerous protocol.'],
        ['dataGrid.files.uploadFailed', 'Failed to upload {{count}} file(s)'],
        ['dataGrid.files.deleteFailed', 'Failed to delete {{name}}'],
        ['dataGrid.files.deleteFilesFailed', 'Failed to delete files']
    ].filter(([key]) => (languagePolicy.iamProfileEnabled || !key.startsWith('account.profile.'))
        && (languagePolicy.iamEnabled || !key.startsWith('auth.adminSetup.'))
        && (languagePolicy.notificationsEnabled || !key.startsWith('systemNotification.'))
        && (languagePolicy.reportingEnabled || !key.startsWith('reporting.')));

    chapters.forEach((chapter) => {
        entries.push([chapter.i18nKey, chapter.label]);
    });

    resources.forEach((resource) => {
        entries.push([resource.i18nKey, resource.label]);
        resource.fields.forEach((field) => addFieldI18nEntries(entries, field));
        resource.commands.forEach((command) => {
            entries.push([command.i18nKey, command.label]);
            command.fields.forEach((field) => addFieldI18nEntries(entries, field));
        });
    });

    if (projectTitle) entries.push(['app.brand.title', projectTitle]);
    for (const module of backendModules) {
        entries.push([`backendModules.${module.name}.label`, module.label]);
    }

    addDictionaryI18nEntries(entries, source);
    addGeneratedErrorI18nEntries(entries, source);

    const translations = normalizeTranslations(source.translations ?? source.i18n?.translations ?? {});
    addDictionaryTranslations(translations, source);
    for (const [key, label] of Object.entries(translations.en ?? {})) {
        if (key.startsWith('extensions.')) entries.push([key, label]);
    }
    const defaultLocale = languagePolicy.locale ?? languagePolicy.defaultLocale ?? source.defaultLocale ?? source.i18n?.defaultLocale ?? 'en';
    const locales = languagePolicy.locale
        ? [languagePolicy.locale]
        : unique(['en', defaultLocale, ...(source.locales ?? source.i18n?.locales ?? []), ...Object.keys(translations)]);
    const messages = Object.fromEntries(locales.map((locale) => {
        const overrides = translations[locale] ?? {};
        const localeTranslations = { ...builtinTranslations(locale), ...overrides };
        const localized = entries.map(([key, defaultValue]) => [
            key,
            key === 'app.brand.title' && languagePolicy.applicationTitleKey
                ? overrides[languagePolicy.applicationTitleKey] ?? defaultValue
                : locale === 'en'
                ? ((key === 'app.brand.title' || key.startsWith('backendModules.')) ? overrides[key] ?? defaultValue : defaultValue)
                : localeTranslations[key] ?? translatedDefaultValue(defaultValue, locale, localeTranslations) ?? defaultValue
        ]);
        return [locale, Object.fromEntries(localized)];
    }));

    for (const locale of locales) {
        for (const [key, value] of Object.entries(translations[locale] ?? {})) {
            if (/^resources\..+\.fields\..+\.placeholder(?:\.search)?$/.test(key)) {
                messages[locale][key] = value;
            }
        }
    }

    return {
        locales,
        defaultLocale,
        messages: Object.fromEntries(Object.entries(messages).map(([locale, values]) => [
            locale,
            Object.fromEntries(Object.entries(values).sort(([left], [right]) => left.localeCompare(right)))
        ]))
    };
}

function addGeneratedErrorI18nEntries(entries, source) {
    for (const slice of source.slices ?? []) {
        const uniqueRejection = (slice.specifications ?? []).find((spec) =>
            [...(spec.validates ?? []), ...(spec.expressions ?? [])].some((value) => /^unique\s/i.test(String(value)))
            && spec.then?.outcome === 'REJECT' && spec.then.description
        );
        if (!uniqueRejection) continue;
        for (const command of slice.commands ?? []) {
            entries.push([
                `errors.${i18nContextKey(slice.context ?? slice.chapter)}.${camel(command.title ?? command.name)}.uniqueViolation`,
                uniqueRejection.then.description
            ]);
        }
    }
    (source.transitions ?? []).forEach((transition) => {
        if (!(transition?.fromStates?.length || transition?.from) || transition.owner?.type !== 'concept') return;
        const commandName = transition.command?.name ?? transition.command?.title ?? 'Command';
        const ownerName = transition.owner.name;
        entries.push([
            `errors.${i18nContextKey(transition.context)}.${camel(commandName)}.requiresState`,
            `${titleCase(commandName)} requires ${titleCase(ownerName)} to be ${(transition.fromStates ?? [transition.from]).join(', ')}.`
        ]);
    });

    const commands = (source.slices ?? []).flatMap((slice) =>
        (slice.commands ?? []).map((command) => ({command, slice}))
    );
    (source.slices ?? []).forEach((slice) => {
        (slice.readmodels ?? []).forEach((readmodel) => {
            normalizeArray(readmodel.eligibility).forEach((eligibility) => {
                commands
                    .filter(({command, slice: commandSlice}) =>
                        commandUsesReadModel(command, readmodel)
                        && eligibilityMatchesCommand(eligibility, command, commandSlice)
                    )
                    .forEach(({command, slice: commandSlice}) => {
                        entries.push([
                            `errors.${i18nContextKey(commandSlice.context ?? commandSlice.chapter)}.${camel(command.title ?? command.name)}.${camel(readmodel.title ?? readmodel.name)}.notEligible`,
                            `${cleanTitle(readmodel.title ?? readmodel.name)} selection is not eligible${eligibility.profile ? ` for ${cleanTitle(eligibility.profile)}` : ''}.`
                        ]);
                    });
            });
        });
    });
}

function i18nContextKey(value) {
    const context = contextName(value)?.name;
    return context ? context.replace(/[-_]/g, '').toLowerCase() : 'eventmodel';
}

function eligibilityMatchesCommand(eligibility, command, commandSlice) {
    const commandRefs = normalizeArray(
        eligibility.command ?? eligibility.commands ?? eligibility.for ?? eligibility.useCase ?? eligibility.profile
    ).map((value) => String(value ?? '').toLowerCase());
    if (commandRefs.length === 0) return true;
    const candidates = [
        command.id,
        command.name,
        command.title,
        cleanTitle(command.name),
        cleanTitle(command.title),
        `${commandSlice.context}.${command.name}`,
        `${commandSlice.context}.${command.title}`
    ].filter(Boolean).map((value) => String(value).toLowerCase());
    return commandRefs.some((ref) => candidates.includes(ref));
}

function commandUsesReadModel(command, readmodel) {
    return (command.fields ?? []).some((field) =>
        field?.source?.kind === 'direct'
        && normalizeArray(field?.source?.from).some((source) => {
            const [sourceOwner] = String(source ?? '').split('.').filter(Boolean);
            return sourceOwner && readModelMatchesSource(readmodel, sourceOwner);
        })
    );
}

function readModelMatchesSource(readmodel, sourceOwner) {
    const sourceKey = normalizedEligibilityKey(sourceOwner);
    return [
        readmodel.name,
        readmodel.title,
        readmodel.label,
        cleanTitle(readmodel.name),
        cleanTitle(readmodel.title),
        cleanTitle(readmodel.label)
    ].filter(Boolean).some((value) => normalizedEligibilityKey(value) === sourceKey);
}

function normalizedEligibilityKey(value) {
    return String(value ?? '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

function addFieldI18nEntries(entries, field) {
    entries.push([field.i18nKey, field.label]);
    if (field.placeholder) entries.push([field.placeholderKey, field.placeholder]);
    entries.push([field.requiredKey, `${field.label} is required`]);
    (field.enumOptions ?? []).forEach((option) => {
        entries.push([option.i18nKey, option.label]);
    });
    (field.nestedFields ?? []).forEach((nestedField) => addFieldI18nEntries(entries, nestedField));
}

function addDictionaryI18nEntries(entries, source) {
    normalizeArray(source.dictionaries ?? source.i18n?.dictionaries).forEach((dictionary) => {
        const dictionaryCode = dictionary.dictionaryCode ?? dictionary.code ?? dictionary.name;
        if (!dictionaryCode) {
            return;
        }
        normalizeArray(dictionary.values ?? dictionary.dictionaryValues).forEach((value) => {
            const valueCode = value.valueCode ?? value.code ?? value.value ?? value.name;
            if (valueCode) {
                entries.push([`dictionaries.${dictionaryCode}.${valueCode}`, dictionaryEnglishLabel(value)]);
            }
        });
    });
    normalizeArray(source.dictionaryValues ?? source.i18n?.dictionaryValues).forEach((value) => {
        const dictionaryCode = value.dictionaryCode ?? value.dictionary ?? value.code;
        const valueCode = value.valueCode ?? value.value ?? value.name;
        if (dictionaryCode && valueCode) {
            entries.push([`dictionaries.${dictionaryCode}.${valueCode}`, dictionaryEnglishLabel(value)]);
        }
    });
}

function addDictionaryTranslations(translations, source) {
    const addTranslation = (dictionaryCode, value) => {
        const valueCode = value.valueCode ?? value.code ?? value.value ?? value.name;
        const label = value.displayNameZh ?? value.labelZh ?? value.displayName ?? value.label;
        if (!dictionaryCode || !valueCode || !label) {
            return;
        }
        translations['zh-CN'] = translations['zh-CN'] ?? {};
        translations['zh-CN'][`dictionaries.${dictionaryCode}.${valueCode}`] = String(label);
    };
    normalizeArray(source.dictionaries ?? source.i18n?.dictionaries).forEach((dictionary) => {
        const dictionaryCode = dictionary.dictionaryCode ?? dictionary.code ?? dictionary.name;
        normalizeArray(dictionary.values ?? dictionary.dictionaryValues).forEach((value) => addTranslation(dictionaryCode, value));
    });
    normalizeArray(source.dictionaryValues ?? source.i18n?.dictionaryValues).forEach((value) => {
        addTranslation(value.dictionaryCode ?? value.dictionary ?? value.code, value);
    });
}

function dictionaryEnglishLabel(value) {
    return String(value.displayNameEn ?? value.labelEn ?? value.titleEn ?? optionLabel(value.valueCode ?? value.code ?? value.value ?? value.name));
}

function normalizeTranslations(translations) {
    if (Array.isArray(translations)) {
        return translations.reduce((acc, item) => {
            const locale = item.locale ?? item.language;
            const key = item.key ?? item.i18nKey;
            const value = item.value ?? item.text ?? item.translation;
            if (!locale || !key || value === undefined) {
                return acc;
            }
            acc[locale] = acc[locale] ?? {};
            acc[locale][key] = String(value);
            return acc;
        }, {});
    }
    return translations;
}

function translatedDefaultValue(defaultValue, locale, translations) {
    if (translations[defaultValue]) {
        return translations[defaultValue];
    }
    if (locale !== 'zh-CN') {
        return undefined;
    }

    const enterMatch = /^Enter (.+)$/.exec(defaultValue);
    if (enterMatch && translations[enterMatch[1]]) {
        return `请输入${translations[enterMatch[1]]}`;
    }

    const selectMatch = /^Select (.+)$/.exec(defaultValue);
    if (selectMatch && translations[selectMatch[1]]) {
        return `请选择${translations[selectMatch[1]]}`;
    }

    const requiredMatch = /^(.+) is required$/.exec(defaultValue);
    if (requiredMatch && translations[requiredMatch[1]]) {
        return `${translations[requiredMatch[1]]}为必填项`;
    }

    const stateRequirementMatch = /^(.+) requires (.+) to be (.+)\.$/.exec(defaultValue);
    if (stateRequirementMatch) {
        const states = stateRequirementMatch[3].split(', ').map(state => translatedTerm(state, translations)).join('、');
        return `${translatedTerm(stateRequirementMatch[1], translations)}要求${translatedTerm(stateRequirementMatch[2], translations)}处于${states}状态。`;
    }

    const eligibilityMatch = /^(.+) selection is not eligible(?: for (.+))?\.$/.exec(defaultValue);
    if (eligibilityMatch) {
        const projection = translatedTerm(eligibilityMatch[1], translations);
        const profile = eligibilityMatch[2] ? translatedTerm(eligibilityMatch[2], translations) : undefined;
        return profile ? `${projection}当前不可用，不能用于${profile}。` : `${projection}当前不可用。`;
    }

    return undefined;
}

function translatedTerm(value, translations) {
    const text = cleanTitle(value);
    return translations[text] ?? translations[titleCase(text)] ?? titleCase(text);
}

function builtinTranslations(locale) {
    if (locale !== 'zh-CN') {
        return {};
    }
    return {
        'header.switchModule': '切换后端服务',
        'header.changeLanguage': '切换语言',
        'header.userMenu': '账号菜单',
        'header.logout': '退出登录',
        "account.profile.title": "个人中心",
        "account.profile.loading": "正在加载账号信息…",
        "account.profile.loadError": "无法加载账号信息。",
        "account.profile.details": "账号信息",
        "account.profile.roles": "角色",
        "account.profile.noRoles": "尚未分配角色",
        "account.profile.displayName": "显示名称",
        "account.profile.contactEmail": "联系邮箱",
        "account.profile.save": "保存修改",
        "account.profile.saved": "账号信息已更新。",
        "account.profile.saveError": "无法保存账号信息，请检查填写内容后重试。",
        "account.profile.password": "修改密码",
        "account.profile.currentPassword": "当前密码",
        "account.profile.newPassword": "新密码",
        "account.profile.passwordTooLong": "密码最多为 72 个 UTF-8 字节。",
        "account.profile.passwordRejected": "请检查当前密码，并设置一个不同的新密码。",
        "account.profile.passwordSaved": "密码已更新。",
        "account.profile.passwordError": "无法修改密码，请检查密码要求后重试。",
        "account.profile.verificationCode": "验证码（如需要）",
        "account.profile.sendCode": "发送验证码",
        "account.profile.codeSent": "验证码已发送。",
        "account.profile.codeError": "无法发送验证码。",
        "account.profile.codeRequired": "请先获取并输入验证码。",
        "account.profile.externalPassword": "请到你的登录服务中管理密码。",
        'header.loggingOut': '正在退出登录…',
        'header.toggleTheme': '切换主题（浅色 → 深色 → 跟随系统）',
        'dashboard.summary': '共有 {{services}}，{{resources}}可用',
        'dashboard.service.one': '{{count}} 个服务',
        'dashboard.service.other': '{{count}} 个服务',
        'dashboard.resource.one': '{{count}} 个资源',
        'dashboard.resource.other': '{{count}} 个资源',
        'dashboard.services': '服务',
        'dashboard.resources': '资源',
        'dashboard.open': '打开',
        'dashboard.empty': '此服务暂无可访问的资源。',
        'backendModules.default.label': '后端',
        'form.placeholder.select': '请选择',
        'form.required': '必填',
        'form.placeholder.search': '搜索…',
        'form.placeholder.loading': '加载中…',
        'form.placeholder.noOptions': '暂无选项',
        "auth.adminSetup.notAvailable": "管理员初始化已完成，或当前部署未启用初始化。",
        "auth.adminSetup.checkingStatus": "正在确认管理员初始化状态…",
        "auth.adminSetup.statusUnavailable": "暂时无法确认管理员初始化状态。",
        "auth.adminSetup.retryStatus": "重试",
        "auth.adminSetup.retryOriginalAccount": "请使用首次提交时的管理员账号重试。",
        "auth.adminSetup.localDescription": "初始化本地管理员账号",
        "auth.adminSetup.supabaseDescription": "登录已有的 Supabase 账号，并将该账号设为管理员",
        "auth.adminSetup.setupToken": "初始化口令",
        "auth.adminSetup.confirmPassword": "确认密码",
        "auth.adminSetup.submit": "初始化管理员",
        "auth.adminSetup.submitting": "正在初始化…",
        "auth.adminSetup.haveAccount": "已有账号？",
        "auth.adminSetup.passwordMismatch": "两次输入的密码不一致",
        "auth.adminSetup.passwordMismatchDescription": "请在两个密码框中输入相同的密码。",
        "auth.adminSetup.success": "管理员账号初始化成功",
        "auth.adminSetup.localSuccess": "现在可以使用管理员账号登录。",
        "auth.adminSetup.supabaseRefreshPending": "管理员已初始化，请登录后继续。",
        "auth.adminSetup.supabaseSuccess": "当前 Supabase 用户已设为管理员。",
        "auth.adminSetup.failed": "管理员初始化失败",
        "auth.adminSetup.disabled": "管理员初始化功能未启用。",
        "auth.adminSetup.alreadyInitialized": "管理员账号已初始化，请直接登录。",
        "auth.adminSetup.invalidToken": "初始化口令无效。",
        "auth.adminSetup.missingTokenConfig": "服务端尚未配置初始化口令。",
        "auth.adminSetup.invalidInput": "请检查管理员信息后重试。",
        "auth.adminSetup.tryAgain": "请稍后重试。",
        "auth.adminSetup.signInToSupabase": "请先登录 Supabase 管理员账号。",
        "auth.fields.showPassword": "显示密码",
        "auth.fields.hidePassword": "隐藏密码",
        'tenancy.select': '选择租户',
        'errors.commandAssertionFailed': '命令校验未通过。',
        'tenancy.controlPlane': '平台管理',
        'tenancy.empty': '暂无可用租户',
        'tenancy.retry': '重试',
        'tenancy.more': '加载更多',
        'tenancy.loading': '加载中',
        'Add': '新增',
        'Cancel': '取消',
        'Create': '创建',
        'Edit': '编辑',
        'Show': '查看',
        'Search': '搜索',
        'Searching': '搜索中',
        'Reset': '重置',
        'Email': '邮箱',
        'Password': '密码',
        'Username': '用户名',
        'Welcome back': '欢迎回来',
        'Forgot password': '忘记密码',
        'Need initialization? ': '需要初始化？',
        'No account? ': '没有账号？',
        'or': '或',
        'Remember me': '记住我',
        'Setup admin': '初始化管理员',
        'Sign up': '注册',
        'Sign in': '登录',
        'Sign in using': '使用以下方式登录',
        'List': '列表',
        'Submit': '提交',
        'Submitting...': '正在提交...',
        'Previous': '上一页',
        'Next': '下一页',
        'More pages': '更多页',
        'table.empty.noResults': '暂无数据。',
        'table.empty.noResultsFound': '未找到匹配结果。',
        'grid.search.placeholder': '在表格中查找…',
        'grid.search.previous': '上一个匹配项',
        'grid.search.next': '下一个匹配项',
        'grid.search.close': '关闭搜索',
        'grid.search.position': '第 {{position}} 项，共 {{total}} 项',
        'grid.search.prompt': '输入内容开始搜索',
        'No data to display': '暂无数据',
        'This table is empty for the time being.': '当前表格暂无数据。',
        'buttons.show': '查看明细',
        'buttons.search': '搜索',
        'buttons.querying': '搜索中',
        'buttons.reset': '重置',
        'Asc': '升序',
        'Desc': '降序',
        'Sort': '排序',
        'Sort by': '排序方式',
        'Use model directory': '使用模型目录',
        'Published model revision': '已发布的模型修订',
        'Select execution mode first': '请先选择执行模式',
        'Select a compatible model': '选择兼容的模型',
        'Could not load models': '模型列表加载失败',
        'Unconfirmed submissions require manual verification.': '提交状态不明时需人工核对。',
        'No sorting applied': '未设置排序',
        'Modify sorting to organize your rows.': '调整排序以组织数据行。',
        'Add sorting to organize your rows.': '添加排序以组织数据行。',
        'Add sort': '添加排序',
        'Reset sorting': '重置排序',
        'Search fields...': '搜索字段...',
        'No fields found.': '未找到字段。',
        'View': '视图',
        'Toggle columns': '切换列显示',
        'Search columns...': '搜索列...',
        'No columns found.': '未找到列。',
        'Filter': '筛选',
        'Filters': '筛选条件',
        'Filter by': '筛选依据',
        'No filters applied': '未设置筛选',
        'Modify filters to narrow down your data.': '调整筛选条件以缩小数据范围。',
        'Add filters to refine your rows.': '添加筛选条件以筛选数据行。',
        'Add filters to narrow down your data.': '添加筛选条件以缩小数据范围。',
        'Add filter': '添加筛选',
        'Reset filters': '重置筛选',
        'Reset all filters': '重置全部筛选',
        'Open filter command menu': '打开筛选命令菜单',
        'Where': '条件',
        'And': '并且',
        'Select join operator': '选择连接条件',
        'Search options...': '搜索选项...',
        'No options found.': '未找到选项。',
        'Select option...': '选择选项...',
        'Select options...': '选择选项...',
        '{{count}} selected': '已选择 {{count}} 项',
        'Value': '值',
        'Start': '开始',
        'End': '结束',
        'Pick a date': '选择日期',
        'Pick a range': '选择日期范围',
        'Select date': '选择日期',
        'Select date range': '选择日期范围',
        'Clear {{column}} filter': '清除{{column}}筛选',
        '{{column}} date filter': '{{column}}日期筛选',
        'Select all': '全选',
        'Select row': '选择行',
        'Select row {{row}}': '选择第 {{row}} 行',
        '{{selected}} of {{total}} row(s) selected.': '已选择 {{selected}} / {{total}} 行',
        '{{total}} row(s)': '共 {{total}} 行',
        'Rows per page': '每页行数',
        'Page {{page}} of {{pageCount}}': '第 {{page}} / {{pageCount}} 页',
        'Go to first page': '跳转到第一页',
        'Go to previous page': '跳转到上一页',
        'Go to next page': '跳转到下一页',
        'Go to last page': '跳转到最后一页',
        'Equals': '等于',
        'Not equals': '不等于',
        'Less than': '小于',
        'Greater than': '大于',
        'Less than or equal to': '小于等于',
        'Greater than or equal to': '大于等于',
        'Contains': '包含',
        'Does not contain': '不包含',
        'Starts with': '开头为',
        'Ends with': '结尾为',
        'Is null': '为空',
        'Is not null': '不为空',
        'True': '是',
        'False': '否',
        'values.boolean.true': '是',
        'values.boolean.false': '否',
        'pagination': '分页',
        'Validation failed for {{fields}}.': '{{fields}} 校验失败。',
        'Bad request.': '请求参数错误。',
        'Authentication is required.': '需要先登录。',
        'You do not have permission to perform this action.': '你没有执行该操作的权限。',
        'The requested resource was not found.': '请求的资源不存在。',
        'The request conflicts with the current state.': '请求与当前状态冲突。',
        'The request could not be processed.': '请求无法处理。',
        'The server encountered an error.': '服务器处理失败。',
        'A file upload capability must be modeled before generated file fields can upload files.': '需要先建模文件上传能力，生成的文件字段才能上传文件。',
        'Failed to upload file: {{status}}': '文件上传失败：{{status}}',
        'Portal sign-in failed.': '门户登录失败。',
        'Portal token is missing.': '缺少门户登录令牌。',
        'Current user could not be loaded.': '无法加载当前用户。',
        "reporting.workspace": "报表查询与导出",
        "reporting.required": "必填",
        "reporting.invalidNumber": "数值格式不正确",
        "reporting.query": "查询",
        "reporting.export": "导出 CSV",
        "reporting.refresh": "刷新我的最近导出",
        "reporting.source": "数据来源",
        "reporting.previous": "上一页",
        "reporting.next": "下一页",
        "reporting.retry": "重试失败或已超时的导出",
        "reporting.retryNotice": "重试会重新取数，结果可能更新。此处显示你最近的 50 条导出记录。",
        "reporting.states.Requested": "等待执行",
        "reporting.states.Processing": "正在生成",
        "reporting.states.Completed": "生成完成",
        "reporting.states.Failed": "生成失败",
        "reporting.consistency.EVENTUAL": "允许投影延迟",
        "reporting.consistency.SNAPSHOT": "一致快照",
        'Download started': '已开始下载',
        'Download failed': '下载失败',
        'Download': '下载',
        'Export': '导出',
        'Exporting': '正在导出',
        'Export download started': '导出下载已开始',
        'Export job created': '导出任务已创建',
        'Export failed': '导出失败',
        'Import': '导入',
        'Importing': '正在导入',
        'Import job created': '导入任务已创建',
        'Import failed': '导入失败',
        'Operation failed': '操作失败',
        'Request failed (HTTP {{status}})': '请求失败（HTTP {{status}}）',
        'The server returned HTTP {{status}}.': '服务返回 HTTP {{status}}。',
        'Connection failed': '连接失败',
        'Unable to connect to the service. Check that the backend is running and the gateway URL is reachable.': '无法连接到服务，请检查后端服务是否已启动，以及网关地址是否可访问。',
        'New notification': '新通知',
        '{{count}} unread': '{{count}} 条未读',
        'No unread notifications': '暂无未读通知',
        'Download URI is empty.': '下载地址为空。',
        'Download URI is not available.': '下载地址不可用。',
        'Download failed with HTTP {{status}}.': '下载失败，HTTP 状态码 {{status}}。',
        'Portal sign in': '门户登录',
        'Verifying your portal session.': '正在验证门户会话。',
        'Signing you in...': '正在登录...',
        'Account awaiting permissions': '账号等待分配权限',
        'Please contact an administrator to assign permissions before using the system.': '请联系管理员分配权限后再使用系统。',
        'Portal sign-in failed': '门户登录失败',
        'Back to sign in': '返回登录',
        '{{count}} cell(s) copied': '已复制 {{count}} 个单元格',
        '{{count}} cell(s) cut': '已剪切 {{count}} 个单元格',
        '{{count}} cell(s) pasted': '已粘贴 {{count}} 个单元格',
        '{{count}} cell(s) pasted, {{skipped}} skipped': '已粘贴 {{count}} 个单元格，跳过 {{skipped}} 个',
        '{{count}} cell(s) skipped pasting for invalid data': '因数据无效，已跳过 {{count}} 个单元格',
        'Failed to copy to clipboard': '复制到剪贴板失败',
        'Failed to cut to clipboard': '剪切到剪贴板失败',
        'Failed to paste. Please try again.': '粘贴失败，请重试。',
        'No actions to undo': '没有可撤销的操作',
        '{{count}} action(s) undone': '已撤销 {{count}} 个操作',
        'No actions to redo': '没有可重做的操作',
        '{{count}} action(s) redone': '已重做 {{count}} 个操作',
        '{{count}} cell(s) cleared': '已清空 {{count}} 个单元格',
        '{{count}} row(s) deleted': '已删除 {{count}} 行',
        'Copy': '复制',
        'Cut': '剪切',
        'Clear': '清空',
        'Delete rows': '删除行',
        'Do you want to add more rows?': '是否添加更多行？',
        'We need {{count}} additional row(s) to paste everything from your clipboard.': '需要新增 {{count}} 行才能粘贴剪贴板中的全部内容。',
        'Create new rows': '创建新行',
        'Add {{count}} new row(s) to the table and paste all data': '向表格新增 {{count}} 行并粘贴全部数据',
        'Keep current rows': '保留当前行',
        'Paste only what fits in the existing rows': '只粘贴当前行能容纳的数据',
        'Continue': '继续',
        'Invalid URL': 'URL 无效',
        'URL contains a dangerous protocol.': 'URL 包含危险协议。',
        'Failed to upload {{count}} file(s)': '{{count}} 个文件上传失败',
        'Failed to delete {{name}}': '删除 {{name}} 失败',
        'Failed to delete files': '删除文件失败'
    };
}

function uniqueElements(elements) {
    const byId = new Map();
    elements.filter(Boolean).forEach((element) => {
        const key = element.id ?? element.title;
        if (!byId.has(key)) {
            byId.set(key, element);
        }
    });
    return Array.from(byId.values());
}

function unique(values) {
    return Array.from(new Set(values.filter(Boolean)));
}

function uniqueFields(fields) {
    const byName = new Map();
    fields.filter((field) => field?.name).forEach((field) => {
        const existing = byName.get(field.name);
        if (!existing || (existing.generated && !field.generated)) {
            byName.set(field.name, field);
        }
    });
    return Array.from(byName.values());
}

function tableName(readModel, fallbackTitle) {
    if (readModel?.tableName) {
        return readModel.tableName;
    }
    if (readModel?.dbName) {
        return readModel.dbName;
    }
    if (readModel?.databaseName) {
        return readModel.databaseName;
    }

    const entityName = `${pascal(readModel?.title ?? fallbackTitle)}ReadModelEntity`;
    return snakeCase(entityName);
}

function idFieldName(element) {
    return element?.fields?.find((field) => field.idAttribute)?.name ?? element?.fields?.find((field) => field.name === 'id')?.name;
}

function identifierFields(fields = []) {
    return fields.filter((field) => field.idAttribute);
}

function rowIdExpression(fields = []) {
    if (fields.length === 0) {
        return 'String(row.id)';
    }
    if (fields.length === 1) {
        return `String(row.${fields[0].name})`;
    }
    return fields.map((field) => `String(row.${field.name})`).join(' + ":" + ');
}

function optionLabelField(readModel) {
    const fields = readModel?.fields ?? [];
    const id = idFieldName(readModel);
    const displayField = fields.find((field) => field.display);
    if (displayField?.name) {
        return displayField.name;
    }

    const candidates = fields.filter((field) => {
        const lower = field.name?.toLowerCase();
        return field.type?.toLowerCase() === 'string'
            && !field.idAttribute
            && !['state', 'status', 'type'].includes(lower)
            && !lower.endsWith('id');
    });
    if (candidates.length === 0) {
        return id;
    }

    const titleWords = cleanTitle(readModel?.title ?? readModel?.name ?? '')
        .split(/\s+/)
        .map((word) => word.toLowerCase())
        .filter(Boolean)
        .filter((word) => !['catalog', 'directory', 'overview', 'readiness', 'capability', 'latest', 'view', 'log'].includes(word));
    const primaryWord = titleWords[0];

    return candidates
        .map((field, index) => ({ field, index, score: optionLabelFieldScore(field.name, primaryWord) }))
        .sort((left, right) => right.score - left.score || left.index - right.index)[0]
        .field.name;
}

function optionLabelFieldScore(name, primaryWord) {
    const lower = name?.toLowerCase() ?? '';
    if (lower === 'displayname') return 100;
    if (primaryWord && lower === `${primaryWord}name`) return 95;
    if (['name', 'title', 'label'].includes(lower)) return 90;
    if (lower.endsWith('name')) return lower === 'organizationname' ? 70 : 80;
    if (lower.endsWith('code')) return 60;
    if (lower.includes('version')) return 50;
    return 10;
}

function dictionaryProviderFor(readModel) {
    if (readModel?.dictionaryProvider?.code && readModel?.dictionaryProvider?.value) {
        return readModel.dictionaryProvider;
    }

    const provider = (readModel?.capabilityProviders ?? [])
        .find((item) => item?.kind === 'dictionaryValues' && item?.mappings?.code && item?.mappings?.value);
    if (provider) {
        return {
            name: provider.source ?? readModel?.name,
            ...provider.mappings
        };
    }

    return null;
}

function dictionaryProviderField(readModel, role) {
    return dictionaryProviderFor(readModel)?.[role];
}

// A generated lifecycle state is readable on a projection, never a form input.
function normalizeReadModelFields(fields) {
    return normalizeFields(fields, {projection: true});
}

function normalizeFields(fields = [], {projection = false} = {}) {
    return fields
        .filter((field) => field?.name && !field.excludeFromApi &&
            (!field.generated || (projection && field.type?.endsWith('.State'))))
        .map((field) => decorateField({
            name: field.name,
            label: titleCase(field.name),
            placeholder: typeof field.placeholder === 'string' ? field.placeholder : undefined,
            type: field.type ?? 'String',
            dictionary: field.dictionary,
            optional: !!field.optional,
            generated: !!field.generated,
            excludeFromForm: !!field.excludeFromForm,
            hidden: !!field.hidden,
            readOnly: !!field.readOnly,
            technicalAttribute: !!field.technicalAttribute,
            portOutput: !!field.portOutput,
            selectionPrefill: !!field.selectionPrefill,
            idAttribute: !!field.idAttribute,
            display: !!field.display,
            uploadFile: !!field.uploadFile,
            file: !!field.file,
            cardinality: field.cardinality ?? 'Single',
            source: field.source,
            optionSet: field.optionSet,
            options: field.options,
            enumName: field.enumName,
            enumOptions: field.enumOptions,
            valueType: field.valueType
        }));
}

function decorateField(field) {
    const object = isObjectField(field);
    const list = isListField(field);
    const json = object;
    const longText = !object && !list
        && (field.valueType?.resolvedBaseType ?? field.type)?.toLowerCase() === 'text';
    const uploadFile = !!field.uploadFile;
    const file = !!field.file;
    const fileInput = uploadFile || file;
    const optionSet = !object ? optionSetForField(field) : undefined;
    const textArea = !object && (field.name.toLowerCase().includes('content')
        || field.name.toLowerCase().includes('description')
        || field.name.toLowerCase().includes('notes'));
    const boolean = isBooleanField(field);
    const nestedFields = object
        ? normalizeFields(field.valueType?.fields ?? []).map((nestedField) => ({
            ...nestedField,
            defaultValue: defaultValueExpression(nestedField)
        }))
        : [];

    return {
        ...field,
        tsType: tsType(field),
        filterable: isFilterable(field),
        filterVariant: filterVariant(field),
        filterOperator: filterOperator(field),
        cellValue: cellValue(field),
        inputComponent: textArea ? 'Textarea' : 'Input',
        inputType: fileInput ? 'file' : inputType(field),
        uploadFile,
        file,
        fileInput,
        boolean,
        enumName: optionSet?.enumName ?? null,
        enumOptions: optionSet?.values ?? [],
        object,
        list,
        scalarList: list && !object,
        json,
        longText,
        jsonEmptyValue: isListField(field) ? '[]' : '{}',
        placeholder: field.placeholder ?? (json ? jsonPlaceholder(field) : undefined),
        fieldArrayName: `${camel(field.name)}Fields`,
        defaultValue: defaultValueExpression(field),
        searchParamDefault: searchParamDefaultExpression(field),
        scalarListItemDefaultValue: scalarListItemDefaultExpression(field),
        nestedFields,
        rows: json ? 10 : textArea ? 8 : null,
        rules: field.optional || boolean ? '{}' : `{ required: "${escapeString(field.label)} is required" }`
    };
}

function optionSetForField(field) {
    const explicit = fieldOptionsFor(field);
    if (explicit) {
        return explicit;
    }
    if (field.valueType?.kind === 'enum' && (field.valueType.values ?? []).length > 0) {
        return optionSetFromValues(field.valueType.name, field.valueType.values, 'valueType');
    }
    const oneOf = (field.valueType?.resolvedConstraints ?? field.valueType?.constraints ?? [])
        .find((constraint) => constraint.kind === 'oneOf' && (constraint.values ?? []).length > 0);
    if (oneOf) {
        return optionSetFromValues(field.valueType.name, oneOf.values, 'oneOf');
    }
    return undefined;
}

function optionSetFromValues(enumName, values, source) {
    return {
        enumName,
        source,
        values: values.map((value) => {
            const stringValue = String(value);
            return {
                value: stringValue,
                label: optionLabel(stringValue),
                enumConstant: constant(stringValue)
            };
        })
    };
}

function optionLabel(value) {
    return String(value ?? '')
        .split(/[\s_-]+/)
        .filter(Boolean)
        .map((part) => {
            const upper = part.toUpperCase();
            if (/^[A-Z0-9]+$/.test(upper) && /\d/.test(upper)) return upper;
            if (['VM', 'GPU', 'CPU', 'HA', 'VPN', 'TLS', 'API', 'IP', 'URL', 'UUID', 'CIDR'].includes(upper)) {
                return upper;
            }
            return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
        })
        .join(' ');
}

function isReferenceSelectField(field) {
    const name = String(field.name ?? '');
    return !isJsonField(field) && /(^id$|Id$|id$)/.test(name);
}

function isJsonField(field) {
    return isObjectField(field);
}

function isObjectField(field) {
    return field.valueType?.kind === 'object';
}

function isListField(field) {
    return ['list', 'multiple', 'many'].includes(String(field.cardinality ?? '').toLowerCase());
}

function jsonPlaceholder(field) {
    if (!field.valueType?.fields?.length) {
        return isListField(field) ? 'Enter JSON array' : 'Enter JSON object';
    }
    const sample = Object.fromEntries(field.valueType.fields.map((nestedField) => [
        nestedField.name,
        sampleJsonValue(nestedField)
    ]));
    const value = isListField(field) ? [sample] : sample;
    return JSON.stringify(value, null, 2);
}

function sampleJsonValue(field) {
    if (isListField(field)) return [];
    const type = (field.valueType?.resolvedBaseType ?? field.type ?? 'String').toLowerCase();
    if (type === 'boolean') return false;
    if (['int', 'integer', 'long', 'double', 'float', 'decimal', 'bigdecimal', 'number'].includes(type)) return 0;
    return '';
}

function defaultValueExpression(field) {
    if (isListField(field)) {
        return isObjectField(field) ? `[${defaultObjectValueExpression(field.valueType)}]` : `[${scalarListItemDefaultExpression(field)}]`;
    }
    if (isObjectField(field)) {
        return defaultObjectValueExpression(field.valueType);
    }
    if (optionSetForField(field)) return 'undefined';
    const type = (field.valueType?.resolvedBaseType ?? field.type ?? 'String').toLowerCase();
    if (type === 'boolean') return 'false';
    if (['int', 'integer', 'long', 'double', 'float', 'decimal', 'bigdecimal', 'number'].includes(type)) return 'undefined';
    return '""';
}

function searchParamDefaultExpression(field) {
    const name = JSON.stringify(field.name);
    if (isListField(field)) {
        return `searchParams.get(${name})?.split(",").map((value) => value.trim()).filter(Boolean) ?? undefined`;
    }
    const type = (field.valueType?.resolvedBaseType ?? field.type ?? 'String').toLowerCase();
    if (type === 'boolean') {
        return `(() => { const value = searchParams.get(${name}); return value === null ? undefined : value === "true"; })()`;
    }
    if (['int', 'integer', 'long', 'double', 'float', 'decimal', 'bigdecimal', 'number'].includes(type)) {
        return `(() => { const value = searchParams.get(${name}); return value === null ? undefined : Number(value); })()`;
    }
    return `searchParams.get(${name}) ?? undefined`;
}

function defaultObjectValueExpression(valueType) {
    const fields = normalizeFields(valueType?.fields ?? []);
    const members = fields.map((field) => `  ${field.name}: ${defaultValueExpression(field)}`);
    return `{\n${members.join(',\n')}\n}`;
}

function hasNestedArrayField(field) {
    return isObjectField(field) && normalizeFields(field.valueType?.fields ?? []).some((nestedField) => nestedField.list);
}

function scalarListItemDefaultExpression(field) {
    const optionSet = optionSetForField(field);
    if (optionSet) return JSON.stringify(optionSet.values[0]?.value ?? '');
    const type = (field.valueType?.resolvedBaseType ?? field.type ?? 'String').toLowerCase();
    if (type === 'boolean') return 'false';
    if (['int', 'integer', 'long', 'double', 'float', 'decimal', 'bigdecimal', 'number'].includes(type)) return '0';
    return '""';
}

function isBooleanField(field) {
    return (field.valueType?.resolvedBaseType ?? field.type)?.toLowerCase() === 'boolean';
}

function isCreateCommand(command) {
    return /^(create|register|submit|add|new)/i.test(command.name);
}

function isDeleteCommand(command) {
    return /^(delete|remove|cancel|archive)/i.test(command.name);
}

function tsType(field) {
    if (field.valueType) {
        const valueType = field.valueType.tsName ?? field.valueType.name;
        return isListField(field) ? `${valueType}[]` : valueType;
    }
    const optionSet = optionSetForField(field);
    if (optionSet) {
        const type = optionSet.values.map((option) => JSON.stringify(option.value)).join(' | ');
        return isListField(field) ? `(${type})[]` : type;
    }
    const lower = field.type?.toLowerCase();
    const base = ['int', 'long', 'double', 'number'].includes(lower) ? 'number' : lower === 'boolean' ? 'boolean' : 'string';
    return isListField(field) ? `${base}[]` : base;
}

function tsValueType(valueType) {
    if (valueType.kind === 'object') {
        const fields = normalizeFields(valueType.fields ?? []);
        const members = fields.map((field) => `  ${field.name}${field.optional ? '?' : ''}: ${field.tsType};`);
        return `{\n${members.join('\n')}\n}`;
    }
    if (valueType.kind === 'enum' && (valueType.values ?? []).length > 0) {
        return (valueType.values ?? []).map((value) => JSON.stringify(String(value))).join(' | ');
    }
    return tsPrimitive(valueType.resolvedBaseType ?? valueType.baseType);
}

function tsPrimitive(type) {
    const lower = String(type ?? 'String').toLowerCase();
    if (['int', 'integer', 'long', 'double', 'float', 'decimal', 'bigdecimal', 'number'].includes(lower)) return 'number';
    if (lower === 'boolean') return 'boolean';
    return 'string';
}

function zodValueTypeExpression(valueType) {
    if (valueType.kind === 'object') {
        const fields = normalizeFields(valueType.fields ?? []);
        const members = fields.map((field) => `  ${field.name}: ${zodFieldExpression(field)}`);
        return `z.object({\n${members.join(',\n')}\n})`;
    }
    if (valueType.kind === 'enum' && (valueType.values ?? []).length > 0) {
        return `z.enum([${(valueType.values ?? []).map((value) => JSON.stringify(String(value))).join(', ')}])`;
    }
    let expression = zodPrimitive(valueType.resolvedBaseType ?? valueType.baseType);
    for (const constraint of valueType.resolvedConstraints ?? valueType.constraints ?? []) {
        switch (constraint.kind) {
            case 'format':
                if (constraint.format === 'email') expression += '.email()';
                else if (constraint.format === 'url') expression += '.url()';
                else if (constraint.format === 'uuid') expression += '.uuid()';
                break;
            case 'length':
                expression += `.min(${constraint.min}).max(${constraint.max})`;
                break;
            case 'range':
                expression += `.min(${constraint.min}).max(${constraint.max})`;
                break;
            case 'matches':
                expression += `.regex(new RegExp(${JSON.stringify(constraint.pattern)}))`;
                break;
            case 'oneOf':
                expression += `.refine((value) => ${JSON.stringify(constraint.values ?? [])}.includes(value), { message: "Invalid value" })`;
                break;
        }
    }
    return expression;
}

function zodFieldExpression(field) {
    const optionSet = optionSetForField(field);
    let expression = field.valueType
        ? `${field.valueType.tsName ?? field.valueType.name}Schema`
        : optionSet ? `z.enum([${optionSet.values.map((option) => JSON.stringify(option.value)).join(', ')}])` : zodPrimitive(field.type);
    if (isListField(field)) expression = `z.array(${expression})`;
    if (isJsonField(field)) {
        expression = `z.preprocess((value) => {
    if (typeof value !== "string") return value;
    if (!value.trim()) return ${isListField(field) ? '[]' : 'undefined'};
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }, ${expression})`;
    }
    if (field.optional) expression += '.optional().nullable()';
    return expression;
}

function zodPrimitive(type) {
    switch (String(type ?? 'String').toLowerCase()) {
        case 'int':
        case 'integer': return 'z.coerce.number().int()';
        case 'long':
        case 'double':
        case 'float':
        case 'decimal':
        case 'bigdecimal':
        case 'number': return 'z.coerce.number()';
        case 'boolean': return 'z.boolean()';
        case 'uuid': return 'z.string().uuid()';
        case 'date': return 'z.string().date()';
        case 'datetime': return 'dateTimeLocalSchema';
        default: return 'z.string()';
    }
}

function inputType(field) {
    const lower = (field.valueType?.resolvedBaseType ?? field.type)?.toLowerCase();
    if (['int', 'long', 'double', 'number'].includes(lower)) {
        return 'number';
    }
    if (lower === 'date') {
        return 'date';
    }
    if (lower === 'datetime') {
        return 'datetime-local';
    }
    return null;
}

function cellValue(field) {
    if (isListField(field) || isObjectField(field)) {
        return 'formatValue(getValue(), t, dictionaryLabel)';
    }
    const lower = (field.valueType?.resolvedBaseType ?? field.type)?.toLowerCase();
    if (lower === 'text') {
        return '<CopyableText value={getValue()} compact />';
    }
    if (lower === 'boolean') {
        return 'formatValue(getValue(), t, dictionaryLabel)';
    }
    if (lower === 'date' || lower === 'datetime') {
        return 'getValue() ? new Date(String(getValue())).toLocaleString() : "-"';
    }
    return 'String(getValue() ?? "-")';
}

function isFilterable(field) {
    return !isListField(field) && !isObjectField(field);
}

function filterVariant(field) {
    const lower = (field.valueType?.resolvedBaseType ?? field.type)?.toLowerCase();
    if (optionSetForField(field)) {
        return 'multiSelect';
    }
    if (lower === 'boolean') {
        return 'boolean';
    }
    if (['int', 'integer', 'long', 'double', 'float', 'decimal', 'bigdecimal', 'number'].includes(lower)) {
        return 'number';
    }
    if (['date', 'datetime', 'localdate', 'localdatetime'].includes(lower)) {
        return 'date';
    }
    return 'text';
}

function filterOperator(field) {
    const lower = (field.valueType?.resolvedBaseType ?? field.type)?.toLowerCase();
    if (optionSetForField(field)) {
        return 'inArray';
    }
    if (lower === 'boolean') {
        return 'eq';
    }
    if (['int', 'integer', 'long', 'double', 'float', 'decimal', 'bigdecimal', 'number'].includes(lower)) {
        return 'eq';
    }
    if (['date', 'datetime', 'localdate', 'localdatetime'].includes(lower)) {
        return 'eq';
    }
    if (!['string', 'uuid'].includes(lower)) {
        return 'eq';
    }
    return null;
}

function cleanTitle(value) {
    return String(value ?? '')
        .replace(/^(screen|slice|spec|command|readmodel|projection)\s*:\s*/i, '')
        .trim();
}

function titleCase(value) {
    return String(value ?? '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[\s_-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

function kebab(value) {
    return slugify(cleanTitle(value), { lower: true, strict: true });
}

function snake(value) {
    return kebab(value).replace(/-/g, '_');
}

function snakeCase(value) {
    return String(value ?? '')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[\s-]+/g, '_')
        .replace(/__+/g, '_')
        .toLowerCase();
}

function axonRoute(value) {
    return cleanTitle(value).replace(/[\s_-]+/g, '').toLowerCase();
}

function camel(value) {
    const pascalValue = pascal(value);
    return pascalValue.charAt(0).toLowerCase() + pascalValue.slice(1);
}

function pascal(value) {
    return titleCase(value).replace(/\s/g, '');
}

function constant(value) {
    return String(value ?? '')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replace(/([a-z])([A-Z])/g, '$1_$2')
        .replace(/([0-9])([A-Z][a-z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toUpperCase();
}

function escapeString(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

module.exports = {
    normalizeArray,
    findAggregate,
    contextName,
    uniqueChapters,
    buildI18nModel,
    addFieldI18nEntries,
    normalizeTranslations,
    uniqueElements,
    unique,
    uniqueFields,
    tableName,
    idFieldName,
    identifierFields,
    rowIdExpression,
    optionLabelField,
    dictionaryProviderFor,
    dictionaryProviderField,
    normalizeFields,
    normalizeReadModelFields,
    decorateField,
    optionSetForField,
    optionSetFromValues,
    optionLabel,
    isReferenceSelectField,
    isJsonField,
    isObjectField,
    isListField,
    jsonPlaceholder,
    sampleJsonValue,
    defaultValueExpression,
    searchParamDefaultExpression,
    defaultObjectValueExpression,
    hasNestedArrayField,
    scalarListItemDefaultExpression,
    isBooleanField,
    isCreateCommand,
    isDeleteCommand,
    tsType,
    tsValueType,
    tsPrimitive,
    zodValueTypeExpression,
    zodFieldExpression,
    zodPrimitive,
    inputType,
    cellValue,
    isFilterable,
    cleanTitle,
    titleCase,
    kebab,
    snake,
    snakeCase,
    axonRoute,
    camel,
    pascal,
    constant,
    escapeString
};
