const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const {resolveRancher} = require('../rancher-config');
const managedBy = 'medol-codegen/operations/rancher';
const managedFiles = ['.gitignore', 'configuration.json', 'rancher.mjs', 'README.md', 'values.yaml', 'service.nodeport.yaml', 'nginx.conf.example', 'docker-compose.yml', 'k3d.yaml', 'api-extension-watch.yaml'];
const yaml = value => YAML.stringify(value, {lineWidth: 0});
const template = name => fs.readFileSync(path.join(__dirname, '../templates/rancher', name), 'utf8');

function rancherFiles(model, environment) {
    const config = resolveRancher(model, environment);
    if (!config) return {};
    const root = `operations/rancher/${environment}`;
    const profile = config.version === 'v2.13.1' && config.mode === 'docker' ? {
        version: 'v2.13.1',
        capiCrds: 'https://raw.githubusercontent.com/rancher/rancher/v2.13.1/pkg/crds/provisioningv2/capi-crds.yaml',
        turtlesChart: 'rancher-turtles-108.0.1+up0.25.1.tgz',
        capiChart: 'rancher-provisioning-capi-108.0.0+up0.9.0.tgz',
        capiImageRepository: `${config.systemDefaultRegistry ? config.systemDefaultRegistry + '/' : ''}rancher/cluster-api-controller`,
        capiImageTag: 'v1.10.6',
        apiExtensionSecretWatch: true
    } : undefined;
    const files = {
        [`${root}/.gitignore`]: '/.work/\n.env\n*.private.yaml\n*.private.json\n*.kubeconfig\n',
        [`${root}/configuration.json`]: JSON.stringify({managedBy, ...config, environment, compatibility: profile}, null, 2) + '\n',
        [`${root}/rancher.mjs`]: template('rancher.mjs'),
        [`${root}/README.md`]: readme(config, environment, profile)
    };
    if (config.mode === 'helm') {
        files[`${root}/values.yaml`] = yaml({hostname: config.hostname, replicas: config.replicas,
            privateCA: config.privateCA, agentTLSMode: config.privateCA ? 'strict' : 'system-store',
            ...(config.systemDefaultRegistry ? {systemDefaultRegistry: config.systemDefaultRegistry} : {}),
            ...(config.tlsTermination === 'external'
                ? {tls: 'external', ingress: {enabled: false}}
                : {ingress: {enabled: true, tls: {source: 'secret'},
                    ...(config.ingressClassName ? {ingressClassName: config.ingressClassName} : {})}})});
        if (config.tlsTermination === 'external') {
            files[`${root}/service.nodeport.yaml`] = yaml({apiVersion: 'v1', kind: 'Service', metadata: {name: 'rancher-external', namespace: 'cattle-system'},
                spec: {type: 'NodePort', selector: {app: 'rancher'}, ports: [{name: 'http', port: 80, targetPort: 80, nodePort: config.nodePort}]}});
            files[`${root}/nginx.conf.example`] = template('nginx.conf.example').replaceAll('__HOSTNAME__', config.hostname)
                .replaceAll('__NODE_PORT__', String(config.nodePort)).replaceAll('__HTTPS_PORT__', String(config.httpsPort));
        }
    } else {
        const proxy = '${RANCHER_OUTBOUND_PROXY:-}';
        const noProxy = `\${RANCHER_NO_PROXY:-localhost,127.0.0.1,${config.hostname},.svc,.cluster.local,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16}`;
        files[`${root}/docker-compose.yml`] = yaml({services: {rancher: {
            image: config.image, container_name: config.name, privileged: true, restart: 'unless-stopped',
            ports: [`127.0.0.1:${config.httpsPort}:${config.httpsPort}`], command: [`--https-listen-port=${config.httpsPort}`],
            environment: {CATTLE_BOOTSTRAP_PASSWORD: '${RANCHER_BOOTSTRAP_PASSWORD:?Run node rancher.mjs prepare}',
                CATTLE_SERVER_URL: `https://${config.hostname}:${config.httpsPort}`, CATTLE_AGENT_TLS_MODE: 'strict',
                ...(config.systemDefaultRegistry ? {CATTLE_SYSTEM_DEFAULT_REGISTRY: config.systemDefaultRegistry} : {}),
                HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
                NO_PROXY: noProxy, no_proxy: noProxy},
            volumes: ['rancher-data:/var/lib/rancher', './.work/cert.pem:/etc/rancher/ssl/cert.pem:ro', './.work/key.pem:/etc/rancher/ssl/key.pem:ro', './.work/ca.crt:/etc/rancher/ssl/cacerts.pem:ro'],
            extra_hosts: [`${config.hostname}:127.0.0.1`], networks: {management: {aliases: [config.hostname]}}
        }}, volumes: {'rancher-data': {}}, networks: {management: {external: true, name: config.name}}});
        files[`${root}/k3d.yaml`] = yaml({apiVersion: 'k3d.io/v1alpha5', kind: 'Simple', metadata: {name: config.name},
            servers: 1, agents: 0, image: config.k3sImage, network: config.name,
            kubeAPI: {hostIP: '127.0.0.1', hostPort: String(config.apiPort)},
            options: {k3d: {wait: true, timeout: '120s'}, kubeconfig: {updateDefaultKubeconfig: false, switchCurrentContext: false},
                k3s: {extraArgs: ['traefik', 'servicelb'].map(component => ({arg: `--disable=${component}`, nodeFilters: ['server:*']}))}}});
        if (profile) files[`${root}/api-extension-watch.yaml`] = template('api-extension-watch.yaml');
    }
    const record = JSON.parse(files[`${root}/configuration.json`]);
    record.generatedFiles = Object.keys(files).map(file => file.slice(root.length + 1));
    files[`${root}/configuration.json`] = JSON.stringify(record, null, 2) + '\n';
    return files;
}

function readme(c, environment, profile) {
    const heading = `# Rancher (${environment})\n\nGenerated optional management component. Mode: ${c.mode}; version: ${c.version}; management site: ${c.site ?? 'separate management cluster'}.\n\n`;
    const common = 'One Rancher management deployment per environment, outside business site manifests. Participants register their own independent K3s clusters; they do not install another Rancher server. Registration grants Rancher administrative access to that cluster.\n\nConfigure operations/config/common.yml and operations/config/<environment>.yml, then regenerate. Set rancher.enabled: false to stop emitting these assets. Obsolete generator-owned files are removed when changing mode/version or disabling generation; runtime .work/ and live deployments are preserved. Private keys, CA keys, passwords, registration tokens and kubeconfigs belong in ignored .work/ or external secure storage.\n\n';
    const helm = `## Install and upgrade\n\nRequires Helm and kubectl. Bring your own HTTPS certificate. Version is pinned in configuration.json; Helm uses the official stable chart repository. Select the management cluster explicitly:\n\n\`\`\`bash\nnode rancher.mjs install --context MANAGEMENT_CONTEXT${c.privateCA ? ' --ca-file /secure/ca.crt' : ''}${c.tlsTermination === 'ingress' ? ' --cert-file /secure/fullchain.pem --key-file /secure/tls.key' : ''} --dry-run\n# Remove --dry-run after reviewing the selected context and certificate paths.\n\`\`\`\n\nThe script creates cattle-system and the required TLS/CA Secrets from runtime files using stdin; no private values are generated into the repository. Repeat install for upgrades using the same context, version and reviewed values.yaml.\n\n${c.tlsTermination === 'external' ? 'TLS terminates at an external proxy. Use nginx.conf.example with actual certificate paths and node IP; apply service.nodeport.yaml only if the proxy needs NodePort. A proxy inside the management cluster can use rancher.cattle-system.svc.cluster.local:80 directly. Allow NodePort only from the proxy.\n\n' : 'TLS terminates at the Rancher Ingress with tls-rancher-ingress. An HTTPS-capable Ingress controller is required; cert-manager is not needed for the supplied secret.\n\n'}${c.privateCA ? 'privateCA: true and agentTLSMode: strict are generated. tls-ca contains the trusted CA chain, not a private key.\n\n' : 'agentTLSMode: system-store requires a certificate trusted by the agents.\n\n'}`;
    const docker = `## Local Docker + single-node k3d\n\nDocker is a test profile, not a production installation. Requires Docker Compose, OpenSSL, Node.js, k3d and kubectl.\n\n\`\`\`bash\nnode rancher.mjs prepare\nnode rancher.mjs up\nnode rancher.mjs check\nnode rancher.mjs cluster\n\`\`\`\n\nprepare generates a 30-day private CA, HTTPS certificate and random bootstrap password in .work/ with restricted permissions. Existing complete credentials are reused; partial certificate sets fail instead of replacing existing keys. Read .work/rancher.env for the admin bootstrap password; change it at first login. Browser trust of .work/ca.crt is a separate local action. HTTPS URL: https://${c.hostname}:${c.httpsPort}; localhost:${c.httpsPort} is also in the certificate.\n\nup creates the dedicated Docker network and starts Compose with a persistent named volume. Both uppercase and lowercase proxy variables are set explicitly to avoid inherited OrbStack proxies. Set RANCHER_OUTBOUND_PROXY and RANCHER_NO_PROXY in .work/rancher.env when an egress proxy is required; keep internal domains and networks excluded.\n\ncluster creates only one k3d server, preserves the default kubeconfig/context, saves .work/k3d.kubeconfig, and maps the Rancher hostname to its current container IP in CoreDNS. Re-run cluster after a Rancher container IP change. Do not use localhost/.localhost as the Agent server URL.\n\n${profile ? `### ${c.version} Docker management dependencies\n\nThis pinned compatibility profile preserves a Turtles-managed CAPI installation. Otherwise it installs Rancher Turtles with cluster-api-operator.cluster-api.enabled=false before the standalone CAPI chart so only one manager provisions CAPI. Never delete cattle-capi-system or transfer its ownership to resolve a conflict. The profile grants the API extension list/watch access only to its own CA Secret. Other versions do not receive these workarounds automatically. First download the Rancher local management cluster kubeconfig to secure storage:\n\n\`\`\`bash\nnode rancher.mjs dependencies --kubeconfig /secure/rancher-local.kubeconfig --context MANAGEMENT_CONTEXT --dry-run\n# Review then remove --dry-run. Helm is required.\n\`\`\`\n\nThe script verifies that the supplied context is this Docker Rancher's management cluster before installing anything. CAPI image: ${profile.capiImageRepository}:${profile.capiImageTag}. Rancher-managed images require registry access or an independently prepared official offline image bundle. The compatibility profile is not a complete air-gap image list.\n\n` : 'No automatic dependency workaround is defined for this version. Verify its management components before importing clusters.\n\n'}A webhook with no ready endpoints can block a Docker Rancher restart. Inspect internal webhook, CAPI and API extension health; do not automatically disable admission checks or TLS to mask the failure. This generator never relaxes admission policies.\n\n`;
    return heading + common + (c.mode === 'helm' ? helm : docker) + template('registration.md') + '\n## Sources\n\n- [Rancher installation](https://ranchermanager.docs.rancher.com/getting-started/installation-and-upgrade/)\n- [Docker test installation](https://ranchermanager.docs.rancher.com/getting-started/installation-and-upgrade/other-installation-methods/rancher-on-a-single-node-with-docker/)\n';
}
function obsoleteRancherFiles(previous, files, environment) {
    if (previous?.managedBy !== managedBy) return [];
    const root = `operations/rancher/${environment}/`;
    return (previous.generatedFiles ?? []).filter(name => managedFiles.includes(name) && name !== '.gitignore')
        .map(name => root + name).filter(name => !Object.hasOwn(files, name));
}
module.exports = {rancherFiles, obsoleteRancherFiles};
