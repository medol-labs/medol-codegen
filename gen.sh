#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const DEFAULT_NAMESPACE = "event-modeling:app";
const localGeneratorRoot = path.join(__dirname, ".generator");
const generatorRoot = path.resolve(
  process.env.CODEGEN_GENERATOR_ROOT
    || (fs.existsSync(localGeneratorRoot) ? localGeneratorRoot : "/opt/codegen/.generator"),
);

function camelCaseFlag(flag) {
  return flag.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function parseArgs(argv) {
  const options = {};
  const positionals = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    const [rawName, inlineValue] = arg.slice(2).split(/=(.*)/s, 2);
    const name = camelCaseFlag(rawName);
    const next = argv[index + 1];

    if (inlineValue !== undefined) {
      options[name] = inlineValue;
    } else if (next && !next.startsWith("--")) {
      options[name] = next;
      index += 1;
    } else {
      options[name] = true;
    }
  }

  return { options, positionals };
}

function isPathLike(value) {
  return value.startsWith("/") || value.startsWith(".") || value.includes(path.sep);
}

function resolveGeneratorPath(value) {
  const resolved = path.resolve(process.cwd(), value);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    return path.join(resolved, "index.js");
  }
  return resolved;
}

async function main() {
  const input = process.argv.slice(2);
  if (input[0] === 'init') {
    if (input.length > 2) throw new Error('Expected gen init [DomainName]');
    return require(path.join(generatorRoot, 'common/core/project-generation')).initialize(process.cwd(), input[1]);
  }
  if (input[0] === 'context') {
    const {options, positionals} = parseArgs(input.slice(1));
    if (positionals.length > 1 || (options.json !== undefined && options.json !== true)
        || (options.base !== undefined && (typeof options.base !== 'string' || !options.base))
        || Object.keys(options).some(key => !['base', 'json'].includes(key))) {
      throw new Error('Expected gen context [Context[.Slice] | ID] [--base FILE] [--json]');
    }
    const {context} = require(path.join(generatorRoot, 'common/core/project-generation'));
    console.log(context(process.cwd(), positionals[0], options));
    return;
  }
  if (input[0] === 'diff') {
    const {options, positionals} = parseArgs(input.slice(1));
    if (positionals.length || typeof options.base !== 'string' || (options.json !== undefined && options.json !== true)
        || Object.keys(options).some(key => !['base', 'json'].includes(key))) {
      throw new Error('Expected gen diff --base <project-relative-export.json | -> [--json]');
    }
    const {diff} = require(path.join(generatorRoot, 'common/core/project-generation'));
    console.log(diff(process.cwd(), options.base, options.json));
    return;
  }
  if (input[0] === 'ownership') {
    if (input.length !== 2) throw new Error('Expected gen ownership <relative-file>');
    const {explainOwnership} = require(path.join(generatorRoot, 'common/core/project-generation'));
    console.log(JSON.stringify(explainOwnership(process.cwd(), input[1]), null, 2));
    return;
  }
  if (input[0] === 'adopt') {
    const flags = input.slice(1);
    if (flags.some(flag => !['--apply', '--dry-run', '--refresh'].includes(flag))
        || (flags.includes('--refresh') && flags.includes('--apply'))) {
      throw new Error('Expected gen adopt [--refresh | --apply] [--dry-run]');
    }
    const action = flags.includes('--apply') ? 'adopt-apply' : flags.includes('--refresh') ? 'adopt-refresh' : 'adopt';
    return require(path.join(generatorRoot, 'common/core/project-generation')).run(
      process.cwd(), action, flags.includes('--dry-run'), __filename
    );
  }
  if (input[0] === 'upgrade' && ['--review', '--apply', '--refresh'].includes(input[1])) {
    if (input.length !== 2 && (input[1] === '--apply' || input[2] !== '--revisit' || input.length < 4)) {
      throw new Error('Expected gen upgrade --review | --refresh [--revisit FILE...] | --apply');
    }
    return require(path.join(generatorRoot, 'common/core/project-generation')).run(
      process.cwd(), 'upgrade-' + input[1].slice(2), false, __filename, undefined, input.slice(3)
    );
  }
  if (['generate', 'upgrade', 'doctor', 'verify'].includes(input[0])) {
    const action = input.shift();
    const { options, positionals } = parseArgs(input);
    if (positionals.length || Object.keys(options).some(key => !['dryRun', 'target'].includes(key))
        || (options.dryRun !== undefined && options.dryRun !== true)
        || (options.target !== undefined && !/^[a-z][a-z0-9]*$/.test(options.target))) {
      throw new Error('Expected [--dry-run] [--target name]');
    }
    return require(path.join(generatorRoot, 'common/core/project-generation')).run(
      process.cwd(), action, !!options.dryRun, __filename, options.target
    );
  }
  if (fs.existsSync('.medol/medol.lock')) throw new Error('Locked project: use gen generate or gen upgrade');
  if (fs.existsSync('.medol/adoption/review.json')) throw new Error('Adoption review in progress');
  const target = input[0] && isPathLike(input[0])
    ? resolveGeneratorPath(input.shift())
    : path.join(generatorRoot, "app", "index.js");
  const { options, positionals } = parseArgs(input);

  if (!fs.existsSync(target)) {
    throw new Error(`Generator entry not found: ${target}`);
  }

  const { createEnv } = await import(
    pathToFileURL(path.join(generatorRoot, "node_modules", "yeoman-environment", "dist", "index.js")).href
  );
  const env = createEnv({ cwd: process.cwd() });
  env.registerGeneratorPath(target, DEFAULT_NAMESPACE, generatorRoot);
  await env.run([DEFAULT_NAMESPACE, ...positionals], options);
}

main().catch((error) => {
  console.error(error?.stack || error?.message || error);
  process.exit(1);
});
