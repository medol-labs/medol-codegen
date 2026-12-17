<%
// Bind leaf controls to React Hook Form paths, keeping the submitted object structure intact.
function inputFields(parent, prefix = '') {
  return parent.nestedFields.flatMap(child => {
    const name = prefix + child.name;
    if (child.object && !child.list && child.nestedFields.length) {
      return inputFields(child, name + '.');
    }
    return [{...child, name}];
  });
}
-%>
// Generated from config.json by the refine generator.
<% if (command.agentCapabilityId) { -%>
<% if (command.agentCapabilityId) { -%>
import { useAgentForm } from "@/ai/use-agent-form";
<% } -%>
<% } -%>
import { useParsed<% if (command.hasHistoryPrefillFields) { -%>, useList<% } -%> } from "@refinedev/core";
import { useTranslate } from "@refinedev/core";
<% if (command.hasFileFields) { -%>
import { useNotification } from "@refinedev/core";
<% } -%>
<% const reactImports = []; if (command.hasFileFields || command.hasResultFields || command.integratedBinding) reactImports.push('useState'); if (command.hasHistoryPrefillFields) reactImports.push('useEffect', 'useRef'); -%>
<% if (reactImports.length) { -%>
import { <%= reactImports.join(', ') %> } from "react";
<% } -%>
<% if (command.integratedBinding) { -%>
import { useEffect as useModelOptions } from "react";
import { backendModules } from "@/contexts/resources";
import { authFetch } from "@/providers/api-auth";
<% } -%>
import { useNavigate, useSearchParams } from "react-router";
<% if (command.hasArrayFields) { -%>
import type { Control } from "react-hook-form";
import { useFieldArray } from "react-hook-form";
<% } -%>
<% if (command.hasArrayFields) { -%>
import { Plus, Trash2 } from "lucide-react";
<% } -%>

import {
  CreateView,
  CreateViewHeader,
} from "@/components/refine-ui/views/create-view";
import { frontendComposition } from "@/app/composition/composition.resolved";
import { Button } from "@/components/ui/button";
<% if (command.hasResultFields) { -%>
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
<% } -%>
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useCommandForm } from "@/hooks/command/useCommandForm";
<% if (command.fields.some(f => f.longText)) { -%>
import { createElement, type ComponentType } from "react";
<% } -%>
import { runFormBehavior } from "@/platform/composition";
import { zodResolver } from "@hookform/resolvers/zod";
import { <%= command.schemaName %>, type <%= command.inputTypeName %> } from "@/contexts/domain/schemas";
<% command.fields.filter(f => f.longText).forEach(f => { -%>
const <%= f.name %>Editor = import.meta.glob<{ default: ComponentType }>(
  "/src/domain/command-fields/*/*.tsx", { eager: true },
)["/src/domain/command-fields/<%= command.name %>/<%= f.name %>.tsx"]?.default;
<% }) -%>
<% if (command.downloadCommand) { -%>
import { useFileDownload } from "@/components/download/file-download";
<% } -%>
<% if (command.hasSelectFields) { -%>
import { ResourceMultiSelect, ResourceSelect } from "@/components/refine-ui/form/resource-select";
<% } -%>
<% if (command.hasFileFields) { -%>
import { uploadFile, type PendingFileUpload } from "@/lib/upload-file";
<% } -%>
<% if (command.hasArrayFields) { -%>
type ScalarArrayFieldProps = {
  control: Control<any>;
  name: string;
  label: string;
  required?: boolean;
  inputType?: string | null;
  itemDefaultValue: string | number | boolean;
  options?: Array<{ value: string; label: string }>;
};

function ScalarArrayField({
  control,
  name,
  label,
  required,
  inputType,
  itemDefaultValue,
  options,
}: ScalarArrayFieldProps) {
  const t = useTranslate();
  const optionItems = options ?? [];

  return (
    <FormField
      control={control}
      name={name as never}
      render={({ field }) => {
        const values = (Array.isArray(field.value) ? field.value : []) as Array<string | number | boolean>;

        return (
          <FormItem>
            <div className="flex items-center justify-between gap-2">
              <FormLabel required={required}>{label}</FormLabel>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => field.onChange([...values, itemDefaultValue])}
              >
                <Plus className="size-4" />
              </Button>
            </div>
            <div className="space-y-2">
              {values.map((value, index) => (
                <div key={index} className="flex items-center gap-2">
<%_ /* Runtime branch: enum-like scalar arrays render each item as a Select. */ _%>
                  {optionItems.length > 0 ? (
                    <Select
                      value={value === undefined || value === null ? undefined : String(value)}
                      onValueChange={(nextValue) => {
                        const next = [...values];
                        next[index] = nextValue;
                        field.onChange(next);
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder={t("form.placeholder.select", "Select")} />
                      </SelectTrigger>
                      <SelectContent>
                        {optionItems.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                  <Input
                    type={inputType ?? undefined}
                    value={typeof value === "boolean" ? String(value) : value ?? ""}
                    onChange={(event) => {
                      const next = [...values];
                      next[index] = inputType === "number"
                        ? Number(event.target.value)
                        : event.target.value;
                      field.onChange(next);
                    }}
                  />
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => field.onChange(values.filter((_, itemIndex) => itemIndex !== index))}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ))}
            </div>
            <FormMessage />
          </FormItem>
        );
      }}
    />
  );
}
<% } -%>

export const <%= command.pageComponent %> = () => {
  const t = useTranslate();
<% if (command.hasFileFields) { -%>
  const { open } = useNotification();
<% } -%>
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { id } = useParsed();
<% if (command.hasFileFields) { -%>
  const [pendingFileUploads, setPendingFileUploads] = useState<Record<string, PendingFileUpload | undefined>>({});
<% } -%>
<% if (command.hasResultFields) { -%>
  const [commandResult, setCommandResult] = useState<Record<string, unknown> | null>(null);
<% } -%>
<% if (command.downloadCommand) { -%>
  const { download } = useFileDownload();
<% } -%>
  const defaultValues = {
<% command.defaultValueEntries.forEach((field) => { -%>
    <%= field.name %>: <%- field.value %>,
<% }) -%>
  } as unknown as Partial<<%= command.inputTypeName %>>;

<% if (command.integratedBinding) { -%>
  const [directory, setDirectory] = useState(false);
  const [revisionId, setRevisionId] = useState("");
  const [options, setOptions] = useState<{id:string; label:string; lookup:boolean}[]>([]);
  const [loadError, setLoadError] = useState(false);
<% } -%>
  const { refineCore: { onFinish }, ...form } = useCommandForm<<%= command.inputTypeName %>, <%= command.inputTypeName %>>({
    resource: "<%= resource.name %>",
    command: <% if (command.integratedBinding) { %>directory ? "<%= command.integratedBinding.entry %>" : <% } %>"<%= command.name %>",
    aggregateId: id?.toString(),
    redirect: <%- command.hasResultFields ? 'false' : '"list"' %>,
    dataProviderName: "<%= command.dataProviderName %>",
    queryDataProviderName: "<%= resource.dataProviderName %>",
    meta: {
      tableName: "<%= resource.tableName %>",
      idField: "<%= resource.idField %>",
      label: t("<%= resource.i18nKey %>", "<%= resource.label %>"),
      aggregateRoute: "<%= command.aggregateRoute %>",
      queryRoute: "<%= resource.queryRoute %>",
      dataProviderName: "<%= command.dataProviderName %>",
    },
    queryMeta: {
      tableName: "<%= resource.tableName %>",
      idField: "<%= resource.idField %>",
      label: t("<%= resource.i18nKey %>", "<%= resource.label %>"),
      aggregateRoute: "<%= resource.aggregateRoute %>",
      queryRoute: "<%= resource.queryRoute %>",
      dataProviderName: "<%= resource.dataProviderName %>",
    },
    formProps: {
      defaultValues,
<% if (command.fileUploadProducer) { -%>
      resolver: zodResolver(<%= command.schemaName %>.pick({
<% command.fields.forEach((field) => { -%>
        <%= field.name %>: true,
<% }) -%>
      })) as never,
<% } else if (command.integratedBinding) { -%>
      resolver: (directory ? zodResolver(<%= command.schemaName %>.pick({
        capabilityId: true, revision: true, executionMode: true, timeoutSeconds: true, maxAttempts: true,
      })) : zodResolver(<%= command.schemaName %>)) as never,
<% } else { -%>
      resolver: zodResolver(<%= command.schemaName %>) as never,
<% } -%>
    },
  });
<% if (command.agentCapabilityId) { -%>
  useAgentForm({
    capability: <%- JSON.stringify(command.agentCapabilityId) %>,
    writableFields: <%- JSON.stringify(command.agentWritableFields) %>,
    form, schema: <%= command.schemaName %>, defaultValues,
    composition: frontendComposition,
    behaviorTarget: "behavior:<%= resource.route %>:<%= command.name %>",
    submit: async (payload: <%= command.inputTypeName %>) => {
      const result = await onFinish(payload);
<% if (command.hasResultFields) { -%>
      const data = result && typeof result === 'object' && 'data' in result ? result.data : result;
      if (data && typeof data === 'object') setCommandResult(data as Record<string, unknown>);
<% } -%>
      return result;
    },
  });
<% } -%>
<% command.historyPrefillFields.forEach((field) => { -%>
  const <%= field.fieldName %>Target = form.watch("<%= field.contextField %>" as never) as unknown;
  const <%= field.fieldName %>PreviousTarget = useRef(<%= field.fieldName %>Target);
  const <%= field.fieldName %>History = useList<Record<string, unknown>>({
    resource: "<%= field.resource %>",
    dataProviderName: "<%= field.dataProviderName %>",
    pagination: { mode: "off" },
    sorters: [{ field: "<%= field.valueField %>", order: "asc" }],
    filters: <%= field.fieldName %>Target
      ? [{ field: "<%= field.contextField %>", operator: "eq", value: <%= field.fieldName %>Target }]
      : [],
    meta: {
      tableName: "<%= field.meta.tableName %>",
      idField: "<%= field.meta.idField %>",
      label: "<%= field.meta.label %>",
      aggregateRoute: "<%= field.meta.aggregateRoute %>",
      queryRoute: "<%= field.meta.queryRoute %>",
      queryFields: <%- JSON.stringify(field.meta.queryFields ?? []) %>,
    },
    queryOptions: {
      enabled: Boolean(<%= field.fieldName %>Target),
      placeholderData: () => undefined,
    },
  });

  useEffect(() => {
    const name = "<%= field.fieldName %>" as never;
    if (<%= field.fieldName %>PreviousTarget.current !== <%= field.fieldName %>Target) {
      <%= field.fieldName %>PreviousTarget.current = <%= field.fieldName %>Target;
      form.resetField(name, { defaultValue: [] as never });
    }
    if (!<%= field.fieldName %>Target || form.getFieldState(name).isDirty) return;

    const current = form.getValues(name) as unknown;
    if (Array.isArray(current) && current.length > 0) return;

    const values = (<%= field.fieldName %>History.result.data ?? [])
      .filter((item) => String(item.<%= field.contextField %>) === String(<%= field.fieldName %>Target))
      .map((item) => item.<%= field.valueField %>)
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (values.length > 0) {
      form.resetField(name, { defaultValue: Array.from(new Set(values)) as never });
    }
  }, [<%= field.fieldName %>Target, <%= field.fieldName %>History.result.data, form]);
<% }) -%>
<% command.fields.filter((field) => field.object && field.list).forEach((field) => { -%>
  const <%= field.fieldArrayName %> = useFieldArray({
    control: form.control,
    name: "<%= field.name %>" as never,
  });
<% }) -%>
<% if (command.hasFileFields) { -%>

  function setPendingFile(fieldName: string, file: File | undefined, onChange: (value: string) => void) {
    const uploadId = file ? crypto.randomUUID() : "";
    setPendingFileUploads((current) => ({
      ...current,
      [fieldName]: file ? { file, uploadId } : undefined,
    }));
    onChange(uploadId);
  }
<% } -%>

<% if (command.downloadCommand) { -%>
  const downloadClientEffectOptions = <%- JSON.stringify(command.clientEffect?.options ?? {}) %> as Record<string, string>;

  function readPath(value: unknown, path?: string): unknown {
    if (!path || !value || typeof value !== "object") return undefined;
    return path.split(".").reduce<unknown>((current, segment) => {
      if (!current || typeof current !== "object") return undefined;
      return (current as Record<string, unknown>)[segment];
    }, value);
  }

  function dataPath(path?: string): string | undefined {
    return path ? `data.${path}` : undefined;
  }

  function resolveDownloadUri(data: unknown) {
    const configured = readPath(data, downloadClientEffectOptions.uriField)
      ?? readPath(data, dataPath(downloadClientEffectOptions.uriField))
      ?? (downloadClientEffectOptions.uriField ? searchParams.get(downloadClientEffectOptions.uriField) : undefined);
    if (typeof configured === "string" && configured.trim()) return configured;

    const resultUri = findDownloadUri(data);
    if (resultUri) return resultUri;

    const searchKeys = Array.from(searchParams.keys());
    const uriKey = searchKeys.find((key) => {
      const normalized = key.toLowerCase();
      return normalized.endsWith("uri") || normalized.endsWith("url") || normalized.endsWith("location") || normalized.endsWith("path");
    });
    return uriKey ? searchParams.get(uriKey) : undefined;
  }

  function findDownloadUri(value: unknown): string | undefined {
    if (!value || typeof value !== "object") return undefined;
    const record = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(record)) {
      const normalized = key.toLowerCase();
      if (
        typeof item === "string" &&
        item.trim().length > 0 &&
        (normalized.endsWith("uri") || normalized.endsWith("url") || normalized.endsWith("location") || normalized.endsWith("path"))
      ) {
        return item;
      }
    }
    return findDownloadUri(record.data);
  }

  function downloadFilename(values: <%= command.inputTypeName %>, result?: unknown) {
    const configured = readPath(result, downloadClientEffectOptions.filenameField)
      ?? readPath(result, dataPath(downloadClientEffectOptions.filenameField))
      ?? readPath(values, downloadClientEffectOptions.filenameField)
      ?? (downloadClientEffectOptions.filenameField ? searchParams.get(downloadClientEffectOptions.filenameField) : undefined);
    if (configured) {
      const configuredFormat = readPath(result, downloadClientEffectOptions.extensionFrom)
        ?? readPath(result, dataPath(downloadClientEffectOptions.extensionFrom))
        ?? readPath(values, downloadClientEffectOptions.extensionFrom)
        ?? (downloadClientEffectOptions.extensionFrom ? searchParams.get(downloadClientEffectOptions.extensionFrom) : undefined);
      const configuredName = safeFilenamePart(String(configured));
      const configuredExtension = extensionByFormat(String(configuredFormat ?? ""));
      return configuredExtension && !configuredName.endsWith(configuredExtension)
        ? `${configuredName}${configuredExtension}`
        : configuredName;
    }

    const format = searchParams.get("modelFormat") ?? searchParams.get("format");
    const extension = extensionByFormat(format);
    const name =
      searchParams.get("modelName") ??
      searchParams.get("name") ??
      String((values as Record<string, unknown>).modelName ?? (values as Record<string, unknown>).name ?? "<%= resource.route %>");
    const version =
      searchParams.get("modelVersion") ??
      searchParams.get("version") ??
      String((values as Record<string, unknown>).modelVersion ?? (values as Record<string, unknown>).version ?? "");
    return [safeFilenamePart(name), safeFilenamePart(version)].filter(Boolean).join("-") + extension;
  }

  function extensionByFormat(format?: string | null) {
    const normalized = String(format ?? "").toUpperCase();
    if (normalized === "JSON") return ".json";
    if (normalized === "PYTORCH_STATE_DICT") return ".pt";
    if (normalized === "ONNX") return ".onnx";
    if (normalized === "CSV") return ".csv";
    return ".bin";
  }

  function safeFilenamePart(value: string) {
    return String(value || "download").replace(/[^A-Za-z0-9._-]+/gu, "-");
  }

<% } -%>
<% if (command.integratedBinding) { -%>
  const mode = form.watch("executionMode");
  useModelOptions(() => {
    setOptions([]);
    setRevisionId("");
    setLoadError(false);
    if (!directory || !mode) return;
    const abort = new AbortController();
    const base = backendModules.find(m => m.name === "<%= command.dataProviderName %>")?.apiUrl;
    authFetch(base + "/inferencebinding/models?mode=" + encodeURIComponent(mode), {signal: abort.signal})
      .then(r => { if (!r.ok) throw Error(); return r.json(); })
      .then(data => { if (!abort.signal.aborted) setOptions(data); })
      .catch(() => { if (!abort.signal.aborted) setLoadError(true); });
    return () => abort.abort();
  }, [directory, mode]);
<% } -%>
  async function onSubmit(values: <%= command.inputTypeName %>) {
<% if (command.integratedBinding) { -%>
    if (directory) {
      if (!options.some(o => o.id === revisionId)) return;
      const result = await onFinish({ ...values, modelRevisionId: revisionId } as <%= command.inputTypeName %>);
      navigate("/<%= resource.route %>");
      return result;
    }
<% } -%>
<% if (command.hasFileFields) { -%>
    const nextValues = {
      ...defaultValues,
      ...values,
    } as <%= command.inputTypeName %>;
<% command.fileFields.forEach((field) => { -%>
<% if (command.fileUploadProducer || !field.optional) { -%>
    if (!pendingFileUploads.<%= field.name %>) {
      open?.({
        type: "error",
        message: t("notifications.fileUpload.required", "File is required"),
        description: t("notifications.fileUpload.chooseFile", "Choose a file before submitting."),
      });
      return;
    }
<% } -%>
    if (pendingFileUploads.<%= field.name %>) {
      let uploadedId: string;
      try {
        uploadedId = await uploadFile({
          file: pendingFileUploads.<%= field.name %>!.file,
          uploadId: pendingFileUploads.<%= field.name %>!.uploadId,
          source: "<%= resource.name %>.<%= command.name %>.<%= field.name %>",
          values: {
            ...nextValues,
            <%= field.name %>: pendingFileUploads.<%= field.name %>!.uploadId,
          } as Record<string, unknown>,
        });
      } catch (error) {
        open?.({
          type: "error",
          message: t("notifications.fileUpload.failed", "File upload failed"),
          description: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      nextValues.<%= field.name %> = uploadedId as never;
<% if (command.fileUploadProducer) { -%>
      open?.({
        type: "success",
        message: t("notifications.fileUpload.staged", "File staged"),
        description: uploadedId,
      });
<% } -%>
    }
<% }) -%>
<% if (command.fileUploadProducer) { -%>
    navigate(-1);
    return;
<% } else { -%>
    const result = await runFormBehavior<<%= command.inputTypeName %>>(
      frontendComposition,
      "behavior:<%= resource.route %>:<%= command.name %>",
      nextValues,
      (payload) => onFinish(payload),
    );
<% if (command.downloadCommand) { -%>
    await download({
      uri: resolveDownloadUri(result),
      filename: downloadFilename(nextValues, result),
    });
<% } -%>
    navigate("/<%= resource.route %>");
    return result;
<% } -%>
<% } else { -%>
<% if (command.hasResultFields) { -%>
    const result = await runFormBehavior<<%= command.inputTypeName %>>(
      frontendComposition,
      "behavior:<%= resource.route %>:<%= command.name %>",
      {
      ...defaultValues,
      ...values,
      } as <%= command.inputTypeName %>,
      (payload) => onFinish(payload),
    ) as { data?: Record<string, unknown> } | Record<string, unknown> | void;
    const data = result && typeof result === "object" && "data" in result
      ? result.data
      : result;
    if (data && typeof data === "object") {
      setCommandResult(data as Record<string, unknown>);
    }
<% if (command.downloadCommand) { -%>
    await download({
      uri: resolveDownloadUri(data ?? result),
      filename: downloadFilename(values, data ?? result),
    });
<% } -%>
    return result;
<% } else { -%>
    const result = await runFormBehavior<<%= command.inputTypeName %>>(
      frontendComposition,
      "behavior:<%= resource.route %>:<%= command.name %>",
      {
      ...defaultValues,
      ...values,
      } as <%= command.inputTypeName %>,
      (payload) => onFinish(payload),
    );
<% if (command.downloadCommand) { -%>
    await download({
      uri: resolveDownloadUri(result),
      filename: downloadFilename(values, result),
    });
<% } -%>
    navigate("/<%= resource.route %>");
    return result;
<% } -%>
<% } -%>
  }

  return (
    <CreateView>
      <CreateViewHeader title={t("<%= command.i18nKey %>", "<%= command.label %>")} />
      <Form {...form}>
        <form onSubmit={form.handleSubmit(onSubmit, (errors) => console.error("<%= command.component %> validation failed", errors))} className="space-y-8">
<% command.hiddenPrefillFields.forEach((field) => { -%>
          {defaultValues.<%= field.name %> !== undefined && defaultValues.<%= field.name %> !== null ? (
            <input type="hidden" {...form.register("<%= field.name %>" as never)} />
          ) : null}
<% }) -%>
<% const hiddenPrefillFieldNames = new Set(command.hiddenPrefillFields.map((field) => field.name)); -%>
<% command.snapshotFields.filter((field) => !hiddenPrefillFieldNames.has(field.name)).forEach((field) => { -%>
          {defaultValues.<%= field.name %> !== undefined && defaultValues.<%= field.name %> !== null ? (
            <input type="hidden" {...form.register("<%= field.name %>" as never)} />
          ) : null}
<% }) -%>
<% if (command.integratedBinding) { -%>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={directory} onChange={e => { setDirectory(e.target.checked); form.clearErrors(); }} />
            {t("modelIntegration.directory", "Use model directory")}
          </label>
          {directory && <div className="space-y-2">
            <label htmlFor="modelRevisionId">{t("modelIntegration.model", "Published model revision")}</label>
            <select id="modelRevisionId" required className="block w-full rounded border p-2" value={revisionId} onChange={e => setRevisionId(e.target.value)}>
              <option value="">{mode ? t("modelIntegration.choose", "Select a compatible model") : t("modelIntegration.mode", "Select execution mode first")}</option>
              {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
            {loadError && <p role="alert">{t("modelIntegration.error", "Could not load models")}</p>}
            {options.find(o => o.id === revisionId)?.lookup === false &&
              <p>{t("modelIntegration.manual", "Unconfirmed submissions require manual verification.")}</p>}
          </div>}
<% } -%>
<% command.fields.forEach((field) => { -%>
<% const directOnly = command.integratedBinding && !command.integratedBinding.inputs.includes(field.name); if (directOnly) { -%>
          {!directory && <>
<% } -%>
<% if (field.selectWhenUnbound) { -%>
          {defaultValues.<%= field.name %> !== undefined && defaultValues.<%= field.name %> !== null && defaultValues.<%= field.name %> !== "" ? (
            <input type="hidden" {...form.register("<%= field.name %>" as never)} />
          ) : (
<% } -%>
<% if (field.object && field.list) { -%>
          <div className="space-y-4 rounded-md border p-4">
            <div className="flex items-center justify-between gap-2">
              <FormLabel<% if (!field.optional) { %> required<% } %>>{t("<%= field.i18nKey %>", "<%= field.label %>")}</FormLabel>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => <%= field.fieldArrayName %>.append(<%- field.defaultValue %> as never)}
              >
                <Plus className="size-4" />
              </Button>
            </div>
            {<%= field.fieldArrayName %>.fields.map((item, index) => (
              <div key={item.id} className="space-y-4 rounded-md border p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-medium">{t("<%= field.i18nKey %>", "<%= field.label %>")} {index + 1}</div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => <%= field.fieldArrayName %>.remove(index)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
                <div className="grid gap-4 md:grid-cols-2">
<% inputFields(field).forEach((nestedField) => { -%>
<% if (nestedField.scalarList) { -%>
                  <ScalarArrayField
                    control={form.control}
                    name={`<%= field.name %>.${index}.<%= nestedField.name %>`}
                    label={t("<%= nestedField.i18nKey %>", "<%= nestedField.label %>")}
<% if (!nestedField.optional) { -%>
                    required
<% } -%>
                    inputType={<%- nestedField.inputType ? JSON.stringify(nestedField.inputType) : 'null' %>}
                    itemDefaultValue={<%- nestedField.scalarListItemDefaultValue %>}
                    options={<% if (nestedField.enumOptions && nestedField.enumOptions.length) { -%>[
<% nestedField.enumOptions.forEach((option) => { -%>
                      { value: <%- JSON.stringify(option.value) %>, label: t("<%= option.i18nKey %>", <%- JSON.stringify(option.label) %>) },
<% }) -%>
                    ]<% } else { -%>undefined<% } -%>}
                  />
<% } else { -%>
                  <FormField
                    control={form.control}
                    name={`<%= field.name %>.${index}.<%= nestedField.name %>` as never}
                    rules={<%- nestedField.rules %>}
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel<% if (!nestedField.optional) { %> required<% } %>>{t("<%= nestedField.i18nKey %>", "<%= nestedField.label %>")}</FormLabel>
<% if (nestedField.boolean) { -%>
                        <Select
                          value={field.value === undefined || field.value === null ? undefined : String(field.value)}
                          onValueChange={(value) => field.onChange(value === "true")}
                        >
                          <FormControl>
                            <SelectTrigger>
                              <SelectValue placeholder={t("<%= nestedField.placeholderKey %>", t("form.placeholder.select", "Select"))} />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="true">{t("values.boolean.true", "True")}</SelectItem>
                            <SelectItem value="false">{t("values.boolean.false", "False")}</SelectItem>
                          </SelectContent>
                        </Select>
<% } else if (nestedField.enumOptions && nestedField.enumOptions.length) { -%>
                        <Select
                          value={field.value === undefined || field.value === null ? undefined : String(field.value)}
                          onValueChange={field.onChange}
                        >
                          <FormControl>
                            <SelectTrigger>
                              <SelectValue placeholder={t("<%= nestedField.placeholderKey %>", t("form.placeholder.select", "Select"))} />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
<% nestedField.enumOptions.forEach((option) => { -%>
                            <SelectItem value="<%= option.value %>">{t("<%= option.i18nKey %>", "<%= option.label %>")}</SelectItem>
<% }) -%>
                          </SelectContent>
                        </Select>
<% } else { -%>
                        <FormControl>
                          <<%= nestedField.inputComponent %>
<% if (nestedField.inputType) { -%>
                            type="<%= nestedField.inputType %>"
<% } -%>
                            {...field}
                            value={field.value ?? ""}
                            placeholder={t("<%= nestedField.placeholderKey %>", <%- JSON.stringify(nestedField.placeholder ?? "") %>)}
<% if (nestedField.rows) { -%>
                            rows={<%= nestedField.rows %>}
<% } -%>
                          />
                        </FormControl>
<% } -%>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
<% } -%>
<% }) -%>
                </div>
              </div>
            ))}
          </div>
<% } else if (field.object) { -%>
          <div className="space-y-4 rounded-md border p-4">
            <FormLabel<% if (!field.optional) { %> required<% } %>>{t("<%= field.i18nKey %>", "<%= field.label %>")}</FormLabel>
            <div className="grid gap-4 md:grid-cols-2">
<% inputFields(field).forEach((nestedField) => { -%>
<% if (nestedField.scalarList) { -%>
              <ScalarArrayField
                control={form.control}
                name="<%= field.name %>.<%= nestedField.name %>"
                label={t("<%= nestedField.i18nKey %>", "<%= nestedField.label %>")}
<% if (!nestedField.optional) { -%>
                required
<% } -%>
                inputType={<%- nestedField.inputType ? JSON.stringify(nestedField.inputType) : 'null' %>}
                itemDefaultValue={<%- nestedField.scalarListItemDefaultValue %>}
                options={<% if (nestedField.enumOptions && nestedField.enumOptions.length) { -%>[
<% nestedField.enumOptions.forEach((option) => { -%>
                  { value: <%- JSON.stringify(option.value) %>, label: t("<%= option.i18nKey %>", <%- JSON.stringify(option.label) %>) },
<% }) -%>
                ]<% } else { -%>undefined<% } -%>}
              />
<% } else { -%>
              <FormField
                control={form.control}
                name="<%= field.name %>.<%= nestedField.name %>"
                rules={<%- nestedField.rules %>}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel<% if (!nestedField.optional) { %> required<% } %>>{t("<%= nestedField.i18nKey %>", "<%= nestedField.label %>")}</FormLabel>
<% if (nestedField.boolean) { -%>
                    <Select
                      value={field.value === undefined || field.value === null ? undefined : String(field.value)}
                      onValueChange={(value) => field.onChange(value === "true")}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder={t("<%= nestedField.placeholderKey %>", t("form.placeholder.select", "Select"))} />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="true">{t("values.boolean.true", "True")}</SelectItem>
                        <SelectItem value="false">{t("values.boolean.false", "False")}</SelectItem>
                      </SelectContent>
                    </Select>
<% } else if (nestedField.enumOptions && nestedField.enumOptions.length) { -%>
                    <Select
                      value={field.value === undefined || field.value === null ? undefined : String(field.value)}
                      onValueChange={field.onChange}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder={t("<%= nestedField.placeholderKey %>", t("form.placeholder.select", "Select"))} />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
<% nestedField.enumOptions.forEach((option) => { -%>
                        <SelectItem value="<%= option.value %>">{t("<%= option.i18nKey %>", "<%= option.label %>")}</SelectItem>
<% }) -%>
                      </SelectContent>
                    </Select>
<% } else { -%>
                    <FormControl>
                      <<%= nestedField.inputComponent %>
<% if (nestedField.inputType) { -%>
                        type="<%= nestedField.inputType %>"
<% } -%>
                        {...field}
                        value={field.value ?? ""}
                        placeholder={t("<%= nestedField.placeholderKey %>", <%- JSON.stringify(nestedField.placeholder ?? "") %>)}
<% if (nestedField.rows) { -%>
                        rows={<%= nestedField.rows %>}
<% } -%>
                      />
                    </FormControl>
<% } -%>
                    <FormMessage />
                  </FormItem>
                )}
              />
<% } -%>
<% }) -%>
            </div>
          </div>
<% } else if (field.select && field.scalarList) { -%>
          <FormField
            control={form.control}
            name="<%= field.name %>"
            rules={<%- field.rules %>}
            render={({ field }) => (
              <FormItem>
                <FormLabel<% if (!field.optional) { %> required<% } %>>{t("<%= field.i18nKey %>", "<%= field.label %>")}</FormLabel>
                <ResourceMultiSelect
                  withFormControl
                  resource="<%= field.select.resource %>"
                  dataProviderName="<%= field.select.dataProviderName %>"
                  optionLabel="<%= field.select.optionLabel %>"
                  optionValue="<%= field.select.optionValue %>"
<% if (field.select.optionI18nPrefix) { -%>
                  optionI18nPrefix="<%= field.select.optionI18nPrefix %>"
<% } -%>
                  value={Array.isArray(field.value) ? field.value : []}
                  onValueChange={field.onChange}
                  placeholder={t("<%= field.placeholderKey %>", t("form.placeholder.select", "Select"))}
                  searchPlaceholder={t("<%= field.placeholderKey %>.search", t("form.placeholder.search", "Search…"))}
<% if (field.select.filters?.length) { -%>
                  filters={<%- JSON.stringify(field.select.filters) %>}
<% } -%>
<% if (field.select.sorters?.length) { -%>
                  sorters={<%- JSON.stringify(field.select.sorters) %>}
<% } -%>
<% if (field.select.pagination) { -%>
                  pagination={<%- JSON.stringify(field.select.pagination) %>}
<% } -%>
                  meta={{
                    idField: "<%= field.select.meta.idField %>",
                    label: t("<%= field.i18nKey %>", "<%= field.select.meta.label %>"),
                    aggregateRoute: "<%= field.select.meta.aggregateRoute %>",
                    queryRoute: "<%= field.select.meta.queryRoute %>",
<% if (field.select.meta.queryFields?.length) { -%>
                    queryFields: <%- JSON.stringify(field.select.meta.queryFields) %>,
<% } -%>
                  }}
                />
                <FormMessage />
              </FormItem>
            )}
          />
<% } else if (field.scalarList) { -%>
          <ScalarArrayField
            control={form.control}
            name="<%= field.name %>"
            label={t("<%= field.i18nKey %>", "<%= field.label %>")}
<% if (!field.optional) { -%>
            required
<% } -%>
            inputType={<%- field.inputType ? JSON.stringify(field.inputType) : 'null' %>}
            itemDefaultValue={<%- field.scalarListItemDefaultValue %>}
            options={<% if (field.enumOptions && field.enumOptions.length) { -%>[
<% field.enumOptions.forEach((option) => { -%>
              { value: <%- JSON.stringify(option.value) %>, label: t("<%= option.i18nKey %>", <%- JSON.stringify(option.label) %>) },
<% }) -%>
            ]<% } else { -%>undefined<% } -%>}
          />
<% } else { -%>
<% if (field.longText) { -%>
          {<%= field.name %>Editor ? createElement(<%= field.name %>Editor) : (
<% } -%>
          <FormField
            control={form.control}
            name="<%= field.name %>"
            rules={<%- field.rules %>}
            render={({ field }) => (
              <FormItem>
                <FormLabel<% if (!field.optional) { %> required<% } %>>{t("<%= field.i18nKey %>", "<%= field.label %>")}</FormLabel>
<% if (field.select) { -%>
                <ResourceSelect
                  withFormControl
                  resource="<%= field.select.resource %>"
                  dataProviderName="<%= field.select.dataProviderName %>"
                  optionLabel="<%= field.select.optionLabel %>"
                  optionValue="<%= field.select.optionValue %>"
<% if (field.select.optionI18nPrefix) { -%>
                  optionI18nPrefix="<%= field.select.optionI18nPrefix %>"
<% } -%>
                  value={field.value || ""}
                  onValueChange={(value<% if (field.select.snapshots?.length) { -%>, option<% } -%>) => {
                    field.onChange(value);
<% if (field.select.snapshots?.length) { -%>
<% field.select.snapshots.forEach((snapshot) => { -%>
                    form.setValue(
                      "<%= snapshot.fieldName %>" as never,
                      String(option?.record?.["<%= snapshot.sourceField %>"] ?? option?.label ?? "") as never,
                      { shouldDirty: true, shouldValidate: true },
                    );
<% }) -%>
<% } -%>
                  }}
                  placeholder={t("<%= field.placeholderKey %>", t("form.placeholder.select", "Select"))}
<% if (field.select.filters?.length) { -%>
                  filters={<%- JSON.stringify(field.select.filters) %>}
<% } -%>
<% if (field.select.sorters?.length) { -%>
                  sorters={<%- JSON.stringify(field.select.sorters) %>}
<% } -%>
<% if (field.select.pagination) { -%>
                  pagination={<%- JSON.stringify(field.select.pagination) %>}
<% } -%>
                  meta={{
                    idField: "<%= field.select.meta.idField %>",
                    label: t("<%= field.i18nKey %>", "<%= field.select.meta.label %>"),
                    aggregateRoute: "<%= field.select.meta.aggregateRoute %>",
                    queryRoute: "<%= field.select.meta.queryRoute %>",
<% if (field.select.meta.queryFields?.length) { -%>
                    queryFields: <%- JSON.stringify(field.select.meta.queryFields) %>,
<% } -%>
                  }}
                />
<% } else if (field.enumOptions && field.enumOptions.length) { -%>
                <Select
                  value={field.value === undefined || field.value === null ? undefined : String(field.value)}
                  onValueChange={field.onChange}
                >
                  <FormControl>
                    <SelectTrigger>
                      <SelectValue placeholder={t("<%= field.placeholderKey %>", t("form.placeholder.select", "Select"))} />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
<% field.enumOptions.forEach((option) => { -%>
                    <SelectItem value="<%= option.value %>">{t("<%= option.i18nKey %>", "<%= option.label %>")}</SelectItem>
<% }) -%>
                  </SelectContent>
                </Select>
<% } else if (field.boolean) { -%>
                <Select
                  value={field.value === undefined || field.value === null ? undefined : String(field.value)}
                  onValueChange={(value) => field.onChange(value === "true")}
                >
                  <FormControl>
                    <SelectTrigger>
                      <SelectValue placeholder={t("<%= field.placeholderKey %>", t("form.placeholder.select", "Select"))} />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    <SelectItem value="true">{t("values.boolean.true", "True")}</SelectItem>
                    <SelectItem value="false">{t("values.boolean.false", "False")}</SelectItem>
                  </SelectContent>
                </Select>
<% } else { -%>
                <FormControl>
<% if (field.fileInput) { -%>
                  <Input
                    type="file"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      setPendingFile("<%= field.name %>", file, field.onChange);
                    }}
                  />
<% } else { -%>
                  <<%= field.inputComponent %>
<% if (field.inputType) { -%>
                    type="<%= field.inputType %>"
<% } -%>
                    {...field}
<% if (field.json) { -%>
                    value={typeof field.value === "string" ? field.value : JSON.stringify(field.value ?? <%- field.jsonEmptyValue %>, null, 2)}
                    onChange={(event) => field.onChange(event.target.value)}
<% } else { -%>
                    value={field.value || ""}
<% } -%>
                    placeholder={t("<%= field.placeholderKey %>", <%- JSON.stringify(field.placeholder ?? "") %>)}
<% if (field.rows) { -%>
                    rows={<%= field.rows %>}
<% } -%>
                  />
<% } -%>
                </FormControl>
<% } -%>
                <FormMessage />
              </FormItem>
            )}
          />
<% if (field.longText) { -%>
          )}
<% } -%>
<% } -%>
<% if (field.selectWhenUnbound) { -%>
          )}
<% } -%>
<% if (directOnly) { -%>
          </>}
<% } -%>
<% }) -%>
          <div className="flex gap-2">
            <Button
              type="submit"
              disabled={form.formState.isSubmitting}
            >
              {form.formState.isSubmitting ? t("buttons.submitting", "Submitting...") : t("buttons.submit", "Submit")}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => navigate(-1)}
            >
              {t("buttons.cancel", "Cancel")}
            </Button>
          </div>
        </form>
      </Form>
<% if (command.hasResultFields) { -%>
      <Dialog open={commandResult !== null} onOpenChange={(open) => {
        if (!open) {
          setCommandResult(null);
          navigate(-1);
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("<%= command.i18nKey %>.result.title", "<%= command.label %> Result")}</DialogTitle>
            <DialogDescription>
              {t("<%= command.i18nKey %>.result.description", "Copy the returned values now. Sensitive values may not be shown again.")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
<% command.resultFields.forEach((field) => { -%>
            <div className="space-y-1">
              <div className="text-sm font-medium">{t("<%= field.i18nKey %>", "<%= field.label %>")}</div>
              <div className="rounded-md border bg-muted/40 px-3 py-2 font-mono text-sm break-all">
                {commandResult?.<%= field.name %> == null ? "-" : String(commandResult.<%= field.name %>)}
              </div>
            </div>
<% }) -%>
          </div>
          <DialogFooter>
            <Button type="button" onClick={() => {
              setCommandResult(null);
              navigate(-1);
            }}>
              {t("buttons.done", "Done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
<% } -%>
    </CreateView>
  );
};
