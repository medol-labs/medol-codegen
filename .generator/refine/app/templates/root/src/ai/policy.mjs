// Shared by the generator and runtime. Configuration can only narrow model policy.
export function resolveAssistant(manifest, profile) {
  if (!profile || !['chat', 'operator', 'bi'].includes(profile.mode)) throw new Error('Unsupported assistant mode');
  const declared = manifest.assistants.find(a => a.name === profile.id);
  if (!declared || declared.mode !== profile.mode) throw new Error('Assistant is not declared by the model');
  if (!Array.isArray(profile.capabilities) || new Set(profile.capabilities).size !== profile.capabilities.length) throw new Error('Invalid or duplicate assistant capabilities');
  const index = new Map(manifest.capabilities.map(c => [c.id, c]));
  return profile.capabilities.map(id => {
    const capability = index.get(id);
    if (!capability) throw new Error(`Unknown AI capability ${id}`);
    if (profile.mode !== 'operator' && capability.kind === 'command') throw new Error('Read-only assistant cannot expose commands');
    const candidates = declared.definition === 'custom' ? manifest.candidates : declared.bindings;
    const binding = candidates?.find(b => b.kind === capability.kind && b.context === capability.reference.context && b.element === capability.reference.element);
    if (!binding) throw new Error('Capability is outside the modeled assistant boundary');
    if (!['required', 'none'].includes(binding.confirmation) || (capability.kind === 'command' && binding.confirmation !== 'required')) throw new Error('Invalid modeled confirmation policy');
    if(declared.definition==='custom' && capability.kind==='query'){
      const fields=profile.queryFields?.[id];
      if(!Array.isArray(fields)||!fields.length||fields.some(f=>!binding.fields?.includes(f)))throw new Error('Invalid query field grant');
      return {...capability,analysisFields:fields,binding:{...capability.binding,meta:{...capability.binding?.meta,queryFields:(capability.binding?.meta?.queryFields??[]).filter(f=>fields.includes(f))}},confirmation:binding.confirmation,exposure:'enabled'};
    }
    return {...capability, confirmation: binding.confirmation, exposure: 'enabled'};
  });
}
export function resolveConfiguration(manifest, config) {
  if (!config || typeof config.enabled !== 'boolean' || !Array.isArray(config.profiles)) throw new Error('Invalid assistant configuration');
  if (Object.keys(config).some(k => !['enabled', 'profiles'].includes(k))) throw new Error('Unknown assistant configuration property');
  const seen = new Set();
  const profiles = config.profiles.map(profile => {
    if (seen.has(profile.id)) throw new Error('Duplicate assistant profile');
    seen.add(profile.id);
    if (Object.keys(profile).some(k => !['id', 'mode', 'capabilities','queryFields'].includes(k))) throw new Error('Unknown assistant profile property');
    return {...profile, capabilities: resolveAssistant(manifest, profile)};
  });
  return config.enabled ? profiles : [];
}
