#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { writeInitialWorkspaceFiles } = require(resolveGeneratorModule("common/core/workspace-templates"));

const DEFAULT_LANGUAGE = "zh-CN";
const DEFAULT_BASE_URL = "http://host.docker.internal:5172";

function usage() {
  console.error(`Usage: init [workspace-id] [options]

Options:
      --base-url <url>       Medol service base URL. Default: ${DEFAULT_BASE_URL}
      --workspace-id <id>    Medol workspace id. Omit to export the current workspace.
      --version-id <id>      Medol workspace version id.
      --language <locale>    Codegen model translation language. Default: ${DEFAULT_LANGUAGE}
      --locale <locale>      Alias for --language.
      --skip-update          Create local workspace files without fetching codegen-model.json and source.medol.
      --force                Overwrite generated workspace template files.
  -h, --help                 Show this help.

Environment:
  MEDOL_BASE_URL             Default --base-url.
  MEDOL_WORKSPACE_ID         Default --workspace-id.
  MEDOL_VERSION_ID           Default --version-id.
  CODEGEN_MODEL_LOCALE       Default --language.
`);
}

function parseArgs(argv) {
  const args = argv[0] === "init" ? argv.slice(1) : argv;
  const options = {
    baseUrl: process.env.MEDOL_BASE_URL || DEFAULT_BASE_URL,
    workspaceId: process.env.MEDOL_WORKSPACE_ID || process.env.CODEGEN_WORKSPACE_ID,
    versionId: process.env.MEDOL_VERSION_ID || process.env.CODEGEN_MODEL_VERSION_ID,
    language: process.env.CODEGEN_MODEL_LOCALE || process.env.MEDOL_LOCALE || DEFAULT_LANGUAGE,
    skipUpdate: false,
    force: false,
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
    } else if (arg === "--language" || arg === "--locale") {
      options.language = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--language=") || arg.startsWith("--locale=")) {
      options.language = arg.slice(arg.indexOf("=") + 1);
    } else if (arg === "--skip-update") {
      options.skipUpdate = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (!arg.startsWith("-") && !options.workspaceId) {
      options.workspaceId = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function requireValue(argv, index, option) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${option}`);
  }
  return value;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const root = process.cwd();
  if (fs.existsSync(path.join(root, '.medol/adoption/review.json'))) throw new Error('Adoption review in progress');
  if (fs.existsSync(path.join(root, '.medol/medol.lock'))) throw new Error('Locked project: init is disabled');
  const medolDirectory = path.join(root, ".medol");
  fs.mkdirSync(medolDirectory, { recursive: true });

  writeInitialWorkspaceFiles(root, { overwrite: options.force });

  if (!options.skipUpdate) {
    runUpdate(options);
  }

  console.error("Initialized Medol system workspace.");
}

function runUpdate(options) {
  const args = [
    "--base-url",
    options.baseUrl,
    "--language",
    options.language,
    "--output",
    "/workspace/.medol/codegen-model.json",
  ];
  if (options.workspaceId) {
    args.push("--workspace-id", options.workspaceId);
  }
  if (options.versionId) {
    args.push("--version-id", options.versionId);
  }

  const result = spawnSync("update", args, {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`update failed with exitCode=${result.status}`);
  }
}

function resolveGeneratorModule(relativeModule) {
  const generatorRoot = resolveGeneratorRoot(relativeModule);
  return path.join(generatorRoot, relativeModule);
}

function resolveGeneratorRoot(relativeModule) {
  const candidates = [
    process.env.CODEGEN_GENERATOR_ROOT,
    "/opt/codegen/.generator",
    path.join(__dirname, ".generator"),
  ].filter(Boolean);

  const found = candidates.find((candidate) => fs.existsSync(path.join(candidate, `${relativeModule}.js`)));
  if (!found) {
    throw new Error(`Cannot find .generator module ${relativeModule}. Checked: ${candidates.join(", ")}`);
  }
  return found;
}

main();
