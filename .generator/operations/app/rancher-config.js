const {createHash} = require('node:crypto');
const keys = new Set(['enabled', 'mode', 'site', 'version', 'hostname', 'privateCA', 'tlsTermination',
    'replicas', 'image', 'systemDefaultRegistry', 'httpsPort', 'apiPort', 'k3sImage', 'clusterName', 'nodePort', 'ingressClassName']);

function rancherConfig(raw) {
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('rancher must be a configuration mapping');
    for (const key of Object.keys(raw)) if (!keys.has(key)) throw new Error(`Unsupported rancher setting: ${key}. Credentials and local paths belong in runtime inputs.`);
    return {...raw};
}

function resolveRancher(model, environmentName) {
    const environment = model.environments.find(e => e.name === environmentName);
    const raw = {...rancherConfig(model.rancher), ...rancherConfig(environment?.rancher)};
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new Error('rancher.enabled must be boolean');
    if (!raw.enabled) return undefined;
    if (!/^v2\.\d+\.\d+$/.test(raw.version ?? '')) throw new Error('rancher.version requires a pinned version such as v2.13.1');
    const mode = raw.mode ?? 'helm';
    // Only opt-in environments delegate Rancher routing to the shared controller.
    if (mode === 'helm' && environment?.traefik) {
        if (environment.traefik.enabled) {
            Object.assign(raw, {tlsTermination: 'ingress', ingressClassName: 'traefik', httpsPort: environment.traefik.httpsPort});
        } else if (raw.ingressClassName === 'traefik' || !raw.tlsTermination) {
            raw.tlsTermination = 'external';
            delete raw.ingressClassName;
        }
    }
    if (!['helm', 'docker'].includes(mode)) throw new Error('rancher.mode must be helm or docker');
    if (mode === 'docker' && !['local', 'dev', 'test'].includes(environmentName)) throw new Error('Rancher Docker mode is limited to local/dev/test');
    const hostname = raw.hostname ?? (mode === 'docker' ? 'rancher.k3d.test' : undefined);
    if (typeof hostname !== 'string' || hostname.length > 253 || !hostname.includes('.')
        || !hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) throw new Error('rancher.hostname must be a DNS hostname without scheme, port or path');
    if (mode === 'docker' && (hostname === 'localhost' || hostname.endsWith('.localhost'))) throw new Error('Rancher agents cannot use a localhost hostname');
    const site = raw.site;
    if (site && !model.networkTopology?.sites.some(s => s.name === site)) throw new Error(`Unknown Rancher management site: ${site}`);
    const privateCA = raw.privateCA ?? true;
    if (typeof privateCA !== 'boolean') throw new Error('rancher.privateCA must be boolean');
    if (mode === 'docker' && !privateCA) throw new Error('Rancher Docker test mode requires privateCA: true');
    const tlsTermination = raw.tlsTermination ?? 'ingress';
    if (!['ingress', 'external'].includes(tlsTermination)) throw new Error('rancher.tlsTermination must be ingress or external');
    const port = (key, fallback) => {
        const value = raw[key] ?? fallback;
        if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`Invalid rancher.${key}`);
        return value;
    };
    const httpsPort = port('httpsPort', mode === 'docker' ? 24443 : 443), apiPort = port('apiPort', 26443), nodePort = port('nodePort', 30090);
    if (raw.ingressClassName !== undefined && (typeof raw.ingressClassName !== 'string' ||
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(raw.ingressClassName))) throw new Error('Invalid rancher.ingressClassName');
    if (mode === 'docker' && httpsPort === apiPort) throw new Error('Rancher HTTPS and k3d API ports must differ');
    if (nodePort < 30000 || nodePort > 32767) throw new Error('rancher.nodePort must be in 30000..32767');
    const replicas = raw.replicas ?? 1;
    if (!Number.isInteger(replicas) || replicas < 1) throw new Error('rancher.replicas must be a positive integer');
    const registry = raw.systemDefaultRegistry ?? '';
    if (registry && !/^[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._-]+)*$/i.test(registry)) throw new Error('rancher.systemDefaultRegistry must be a registry prefix without credentials or scheme');
    const image = raw.image ?? `${registry ? registry + '/' : ''}rancher/rancher:${raw.version}`;
    const k3sImage = raw.k3sImage ?? 'rancher/k3s:v1.33.5-k3s1';
    for (const ref of [image, k3sImage]) if (typeof ref !== 'string' || /\s|\$|["'`]/.test(ref) || (!/@sha256:[a-f0-9]{64}$/i.test(ref) && !/:[a-z0-9][a-z0-9._-]+$/i.test(ref)) || /:latest$/i.test(ref)) throw new Error('Rancher images must use a fixed tag or digest');
    if (!image.includes('@sha256:') && !image.endsWith(':' + raw.version)) throw new Error('rancher.image tag must match rancher.version');
    const defaultName = `${model.name}-rancher-${environmentName}`;
    const name = raw.clusterName ?? (defaultName.length <= 46 ? defaultName : defaultName.slice(0, 37) + '-' + createHash('sha256').update(defaultName).digest('hex').slice(0, 8));
    if (!/^[a-z][a-z0-9-]{0,45}$/.test(name)) throw new Error('rancher.clusterName must be a DNS name of at most 46 characters');
    return {enabled: true, mode, site, version: raw.version, hostname, privateCA, tlsTermination, replicas,
        ...(mode === 'helm' && tlsTermination === 'ingress' && raw.ingressClassName ? {ingressClassName: raw.ingressClassName} : {}),
        image, systemDefaultRegistry: registry, httpsPort, apiPort, k3sImage, name, nodePort};
}
module.exports = {rancherConfig, resolveRancher};
