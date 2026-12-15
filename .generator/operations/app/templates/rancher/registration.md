## Register independent participants

1. Install each participant's own single-node K3s; never join it to another participant's cluster.
2. Ensure its nodes and pods resolve the Rancher HTTPS hostname, trust the CA and can reach the HTTPS/WebSocket endpoint. Use the complete server URL before creating registration tokens.
3. Create an imported Generic cluster in Rancher. Download its registration manifest with trusted CA verification and save it outside source control. Apply it once using that participant's local kubeconfig. Do not generate or commit registration tokens.
4. Wait for Active, not merely a ready Pod. Confirm the certificate policy (strict for a private CA).
5. Download the Rancher proxy kubeconfig. Its server must use /k8s/clusters/<clusterId>. Use it to query nodes and create/read/delete a temporary ConfigMap in a temporary namespace. Direct access to the participant's API is not this management-channel test.

Rancher management traffic is initiated by the participant over HTTPS/WSS. It does not require inbound SSH or exposing the participant's Kubernetes API to cloud operators. Business application HTTPS connections and image pulls are separate network flows. Grant each participant access only to its own cluster and grant cloud operators the intended management roles.

## Verification

Use the trusted CA with curl to check /healthz and the UI. An untrusted CA or incorrect hostname must fail. Check cattle-cluster-agent, Rancher webhook and CAPI, then perform the proxy-kubectl test. Keep original admission failure policies; never use insecure-skip-tls-verify to declare success. Certificate changes require updating browser, node and agent trust as appropriate.
