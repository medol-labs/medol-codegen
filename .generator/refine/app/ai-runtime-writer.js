const path = require('node:path');
const fs = require('node:fs');

function bindRuntimeCapabilities(manifest, frontend) {
  for (const capability of manifest.capabilities) {
    if (capability.kind === 'query') {
      const resource = frontend.resources.find(r => r.readModelId === capability.reference.modelId);
      if (resource?.canList) capability.binding = {
        resource: resource.name, route: `/${resource.route}`, dataProviderName: resource.dataProviderName,
        meta: {aggregateRoute: resource.aggregateRoute, queryRoute: resource.queryRoute, idField: resource.idField, queryFields: resource.queryFields},
      };
    } else {
      for (const resource of frontend.resources) {
        const command = resource.commands.find(c => c.id === capability.reference.modelId);
        if (!command) continue;
        if (!command.requiresPage || command.interactionMode !== 'form' || command.hasFileFields || command.downloadCommand || command.fileUploadProducer) {
          capability.unavailableReason = 'This command needs a specialized UI adapter (custom action, file upload or download).';
          continue;
        }
        command.agentCapabilityId = capability.id;
        command.agentWritableFields = command.fields.filter(f => capability.fields.some(input => input.name === f.name) && !f.select && !f.fileInput).map(f => f.name);
        for (const sibling of [resource.createCommand,resource.editCommand,resource.deleteCommand,...resource.itemCommands,...resource.routedCommands]) {
          if(sibling?.id===command.id) {sibling.agentCapabilityId=command.agentCapabilityId;sibling.agentWritableFields=command.agentWritableFields;}
        }
        capability.binding ??= {
          resource: resource.name, command: command.name, dataProviderName: command.dataProviderName,
          route: command.id === resource.createCommand?.id ? `/${resource.route}/command/${command.route}` : `/${resource.route}/:id/command/${command.route}`,
          writableFields: command.agentWritableFields,
        };
      }
    }
    if (!capability.binding) capability.unavailableReason ??= 'No generated resource or form exposes this capability in the selected frontend.';
  }
  return manifest;
}

function agentRuntimeFiles(generator) {
  const source = generator.templatePath('agent-runtime');
  const files = new Map();
  for (const entry of fs.readdirSync(source, {recursive:true})) {
    if (!fs.statSync(path.join(source, entry)).isFile()) continue;
    files.set(entry, path.join(source, entry));
  }
  for (const name of ['policy.mjs','tools.mjs']) {
    const from = name === 'policy.mjs' ? 'root/src/ai/policy.mjs' : 'agent-runtime/src/ai/tools.mjs';
    files.set('agent-service/shared/'+name, generator.templatePath(from));
  }
  return files;
}

function writeAgentRuntime(generator, frontend) {
  for (const [file, template] of agentRuntimeFiles(generator)) generator.fs.copy(template, generator.destinationPath(file));
  const tenant = Boolean(frontend.frontendSource.tenancy?.enabled);
  generator.fs.write(generator.destinationPath('src/ai/scope.ts'),
    `import {cachedCurrentUser} from '@/providers/api-auth';\n${tenant ? "import {selectedTenant} from '@/lib/tenant-session';\n" : ''}export const currentAgentScope = () => ({user:cachedCurrentUser()?.id ?? '',tenant:${tenant ? "selectedTenant()?.id ?? ''" : "''"}});\n`);
}

function removeAgentRuntime(generator) {
  const manifest = generator.destinationPath('src/ai/capabilities.generated.json');
  if (!generator.fs.exists(manifest)) return;
  const files = agentRuntimeFiles(generator);
  for (const name of ['policy.mjs','policy.d.mts','execution.ts']) {
    files.set('src/ai/'+name, generator.templatePath('root/src/ai/'+name));
  }
  for (const [file, template] of files) {
    const target = generator.destinationPath(file);
    if (generator.fs.exists(target) && generator.fs.read(target) === fs.readFileSync(template,'utf8')) generator.fs.delete(target);
  }
  generator.fs.delete(manifest);
  generator.fs.delete(generator.destinationPath('agent-service/model-knowledge.generated.json'));
  generator.fs.delete(generator.destinationPath('src/ai/scope.ts'));
}

module.exports = {bindRuntimeCapabilities, writeAgentRuntime, removeAgentRuntime};
