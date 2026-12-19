import {isIPv4} from 'node:net';

// K3s packaged Traefik v3. Install once per cluster, outside application overlays.
export function traefikConfig(httpsPort) {
    if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) throw new Error('Invalid ingress httpsPort');
    const ports = {web: {expose: {default: false}}, websecure: {expose: {default: true}, exposedPort: httpsPort}};
    return {apiVersion: 'helm.cattle.io/v1', kind: 'HelmChartConfig',
        metadata: {name: 'traefik', namespace: 'kube-system'}, spec: {valuesContent: JSON.stringify({ports})}};
}

export function siteIngress({domain, secretName, service, port, name, ingressClassName = 'traefik'}) {
    if (!secretName || !service || !name || !Number.isInteger(port) || port < 1 || port > 65535 ||
        typeof domain !== 'string' || domain.length > 253 || !domain.includes('.') ||
        !domain.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) {
        throw new Error('Invalid site Ingress domain, service, port or TLS secret');
    }
    const backend = {service: {name: service, port: {number: port}}};
    return {apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: {name},
        spec: {ingressClassName, tls: [{hosts: [domain], secretName}],
            rules: [{host: domain, http: {paths: [{path: '/', pathType: 'Prefix', backend}]}}]}};
}

export function externalHttpService(name, origin) {
    const url = new URL(origin);
    if (url.protocol !== 'http:' || !isIPv4(url.hostname) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash || /^(0|127|169\.254)\./.test(url.hostname) || url.port === '0') {
        throw new Error('Expected a reachable HTTP IPv4 origin for external service');
    }
    const port = Number(url.port || 80);
    return [
        {apiVersion: 'v1', kind: 'Service', metadata: {name}, spec: {ports: [{name: 'http', port, protocol: 'TCP'}]}},
        {apiVersion: 'discovery.k8s.io/v1', kind: 'EndpointSlice', metadata: {name: name + '-external',
            labels: {'kubernetes.io/service-name': name, 'endpointslice.kubernetes.io/managed-by': 'operations'}},
            addressType: 'IPv4', ports: [{name: 'http', protocol: 'TCP', port}], endpoints: [{addresses: [url.hostname]}]}
    ];
}
