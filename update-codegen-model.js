#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const {createHash} = require("node:crypto");

const DEFAULT_BASE_URL = "http://host.docker.internal:5172";

function usage() {
  console.error(`Usage: update [workspace-id] [options]

Options:
      --base-url <url>       Medol service base URL. Default: ${DEFAULT_BASE_URL}
      --url <url>            Full CodegenModel endpoint URL.
      --workspace-id <id>    Medol workspace id. Omit to export the current workspace.
      --version-id <id>      Medol workspace version id.
      --locale <locale>      Refresh one locale instead of all available locales.
      --language <locale>    Alias for --locale.
      --translations <path>  Overlay a local translation bundle on the sync output.
  -o, --output <path>        Output file. Default: /workspace/.medol/codegen-model.json
      --source-output <path> MEDOL source output file. Default: alongside --output as source.medol
      --no-source            Do not download the MEDOL source document.
      --stdout               Print only the model to stdout, without writing files.
      --list-workspaces      List workspaces from the Medol service.
  -h, --help                 Show this help.

Environment:
  MEDOL_BASE_URL             Default --base-url.
  MEDOL_WORKSPACE_ID         Default --workspace-id.
  MEDOL_VERSION_ID           Default --version-id.
  CODEGEN_MODEL_LOCALE       Default --locale.
  CODEGEN_TRANSLATIONS_PATH  Default --translations.
  CODEGEN_MODEL_OUTPUT       Default --output.
  MEDOL_SOURCE_OUTPUT        Default --source-output.
`);
}

function requireValue(argv, index, option) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${option}`);
  }
  return value;
}

function parseArgs(argv) {
  const args = argv[0] === "update" ? argv.slice(1) : argv;
  const options = {
    baseUrl: process.env.MEDOL_BASE_URL || DEFAULT_BASE_URL,
    url: process.env.CODEGEN_MODEL_URL,
    workspaceId: process.env.MEDOL_WORKSPACE_ID || process.env.CODEGEN_WORKSPACE_ID,
    versionId: process.env.MEDOL_VERSION_ID || process.env.CODEGEN_MODEL_VERSION_ID,
    locale: process.env.CODEGEN_MODEL_LOCALE || process.env.MEDOL_LOCALE,
    translationsPath: process.env.CODEGEN_TRANSLATIONS_PATH || process.env.MEDOL_TRANSLATIONS_PATH,
    output: process.env.CODEGEN_MODEL_OUTPUT || "/workspace/.medol/codegen-model.json",
    sourceOutput: process.env.MEDOL_SOURCE_OUTPUT,
    source: process.env.MEDOL_SOURCE_OUTPUT !== "false",
    stdout: false,
    listWorkspaces: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--base-url") {
      options.baseUrl = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--base-url=")) {
      options.baseUrl = arg.slice("--base-url=".length);
    } else if (arg === "--url") {
      options.url = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--url=")) {
      options.url = arg.slice("--url=".length);
    } else if (arg === "--workspace-id") {
      options.workspaceId = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--workspace-id=")) {
      options.workspaceId = arg.slice("--workspace-id=".length);
    } else if (arg === "--version-id") {
      options.versionId = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--version-id=")) {
      options.versionId = arg.slice("--version-id=".length);
    } else if (arg === "--locale" || arg === "--language") {
      options.locale = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--locale=") || arg.startsWith("--language=")) {
      options.locale = arg.slice(arg.indexOf("=") + 1);
    } else if (arg === "--translations" || arg === "--translation-file") {
      options.translationsPath = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--translations=") || arg.startsWith("--translation-file=")) {
      options.translationsPath = arg.slice(arg.indexOf("=") + 1);
    } else if (arg === "-o" || arg === "--output") {
      options.output = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--output=")) {
      options.output = arg.slice("--output=".length);
    } else if (arg === "--source-output") {
      options.sourceOutput = requireValue(args, index, arg);
      options.source = true;
      index += 1;
    } else if (arg.startsWith("--source-output=")) {
      options.sourceOutput = arg.slice("--source-output=".length);
      options.source = true;
    } else if (arg === "--no-source") {
      options.source = false;
    } else if (arg === "--stdout") {
      options.stdout = true;
    } else if (arg === "--list-workspaces") {
      options.listWorkspaces = true;
    } else if (!arg.startsWith("-") && !options.workspaceId) {
      options.workspaceId = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

function endpointUrl(options) {
  const url = options.url ? new URL(options.url) : new URL(
    options.listWorkspaces ? "/api/modeling/workspaces" : "/api/modeling/codegen-model",
    options.baseUrl
  );
  if (!options.listWorkspaces) {
    url.searchParams.set("translationBundle", "true");
    if (options.workspaceId) url.searchParams.set("workspaceId", options.workspaceId);
    if (options.versionId) url.searchParams.set("versionId", options.versionId);
    if (options.locale) url.searchParams.set("locale", options.locale);
  }
  return url;
}

async function readJson(url) {
  return (await readJsonResponse(url)).json;
}

async function readJsonResponse(url) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}: ${body}`);
  }
  try {
    return {
      json: JSON.parse(body),
      headers: response.headers,
    };
  } catch (error) {
    throw new Error(`GET ${url} did not return valid JSON: ${error.message}`);
  }
}

function printWorkspaces(payload) {
  const workspaces = Array.isArray(payload.workspaces) ? payload.workspaces : [];
  if (workspaces.length === 0) {
    console.log("No Medol workspaces found.");
    return;
  }
  for (const workspace of workspaces) {
    console.log(`${workspace.id}\t${workspace.name ?? ""}\t${workspace.updatedAt ?? ""}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  if (!options.stdout && !options.listWorkspaces && (fs.existsSync(".medol/medol.lock") || fs.existsSync(".medol/adoption/review.json"))) {
    throw new Error("Locked project: export the local source with MEDOL project export instead of update.");
  }
  const url = endpointUrl(options);
  const response = await readJsonResponse(url);
  if (options.listWorkspaces) {
    printWorkspaces(response.json);
    return;
  }

  const { model, translationBundle } = response.json;
  if (!model || !Array.isArray(model.slices) || !translationBundle?.translations
      || typeof translationBundle.sourceHash !== "string") {
    throw new Error("The MEDOL server did not return a separate translation bundle. Upgrade MEDOL before running update.");
  }
  const expectedModelHash = model.metadata?.source?.sha256;
  if (expectedModelHash && expectedModelHash !== translationBundle.sourceHash) {
    throw new Error("MEDOL model and translations refer to different sources.");
  }
  const { translations: _translations, locales: _locales, defaultLocale: _defaultLocale, ...cleanModel } = model;
  const content = stringify(cleanModel);
  if (options.stdout) {
    process.stdout.write(content);
    return;
  }

  const output = path.resolve(process.cwd(), options.output);
  const translationOutput = path.join(path.dirname(output), "model-translations.json");
  const sourceOutput = path.resolve(process.cwd(), options.sourceOutput || path.join(path.dirname(output), "source.medol"));
  const requestedLocale = url.searchParams.get("locale") ?? url.searchParams.get("language");
  const translations = { ...translationBundle.translations };

  if (fs.existsSync(translationOutput)) {
    const previous = readFileJson(translationOutput);
    for (const [locale, entries] of Object.entries(previous.translations ?? {})) {
      if ((!requestedLocale || requestedLocale === locale) && Object.keys(entries).length
          && !Object.keys(translations[locale] ?? {}).length) {
        throw new Error(`MEDOL returned no ${locale} translations. Refusing to overwrite existing translations; no outputs were written.`);
      }
    }
    if (requestedLocale) {
      const otherLocales = Object.entries(previous.translations ?? {}).filter(([locale]) => locale !== requestedLocale);
      if (otherLocales.length && previous.sourceHash !== translationBundle.sourceHash) {
        throw new Error("Source changed since the last translation sync. Run update without --locale to refresh all languages together.");
      }
      for (const [locale, entries] of otherLocales) translations[locale] = entries;
    }
  }

  if (options.translationsPath) {
    const local = readFileJson(path.resolve(options.translationsPath));
    const overrides = (local.codegen ?? local).translations;
    if (!overrides || typeof overrides !== "object") throw new Error("Invalid translation override bundle.");
    for (const [locale, entries] of Object.entries(overrides)) {
      translations[locale] = { ...translations[locale], ...entries };
    }
  }
  const synchronized = { sourceHash: translationBundle.sourceHash, locales: Object.keys(translations), translations };

  // Finish both downloads and validate the exact UTF-8 bytes before changing either file.
  const source = options.source ? await readMedolSource(options, response.headers) : undefined;
  const expectedHash = expectedModelHash ?? translationBundle.sourceHash;
  if (source !== undefined && expectedHash !== undefined
      && createHash('sha256').update(source, 'utf8').digest('hex') !== expectedHash) {
    throw new Error('MEDOL source SHA-256 does not match exported model metadata; no outputs were written.');
  }
  const files = [[translationOutput, stringify(synchronized)]];
  if (options.source) files.push([sourceOutput, source]);
  files.push([output, content]);
  if (new Set(files.map(([file]) => file)).size !== files.length) throw new Error("Model, source and translation paths must differ.");
  writeOutputs(files);
  for (const [locale, entries] of Object.entries(translations)) {
    console.error(`Included ${Object.keys(entries).length} ${locale} translations.`);
  }
  if (!Object.keys(translations).length) console.error("No stored translations matched the exported model.");

}

async function readMedolSource(options, codegenHeaders) {
  const workspaceId = options.workspaceId || codegenHeaders.get("x-medol-workspace-id");
  const versionId = options.versionId || codegenHeaders.get("x-medol-version-id");
  if (!workspaceId) {
    throw new Error("Could not resolve Medol workspace id for source download. Pass --workspace-id or --no-source.");
  }

  const payload = await readJson(sourceEndpointUrl(options, workspaceId, versionId));
  const source = versionId ? payload.version?.dsl : payload.workspace?.dsl;
  if (typeof source !== "string") {
    throw new Error("MEDOL source endpoint did not return a dsl string.");
  }
  return source;
}

function sourceEndpointUrl(options, workspaceId, versionId) {
  const workspaceSegment = encodeURIComponent(workspaceId);
  const path = versionId
    ? `/api/modeling/workspaces/${workspaceSegment}/versions/${encodeURIComponent(versionId)}`
    : `/api/modeling/workspaces/${workspaceSegment}`;
  return new URL(path, options.baseUrl);
}

const stringify = (value) => `${JSON.stringify(value, null, 2)}\n`;

function readFileJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeOutputs(files) {
  const staged = [];
  try {
    for (const [file, content] of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, content, { flag: "wx" });
      staged.push([temp, file]);
    }
    for (const [temp, file] of staged) {
      fs.renameSync(temp, file);
      console.error(`Wrote ${file}`);
    }
  } finally {
    for (const [temp] of staged) fs.rmSync(temp, { force: true });
  }
}

main().catch((error) => {
  console.error(error?.stack || error?.message || error);
  process.exit(1);
});
