# Outputs of the k8s-browser module. None holds the token: the credential settings name the Secret, and
# configure_command, the setup command, reads the API key and the token from the environment (the notes show how to
# export them).

locals {
  browser_host     = "${var.release_name}.${var.namespace}.svc.cluster.local"
  browser_endpoint = "${var.tls_secret_name == "" ? "ws" : "wss"}://${local.browser_host}:3000/"
  token_secret_ref = "${var.namespace}/${var.token_secret_name}"
  n8n_url          = coalesce(var.n8n_url, "<n8n URL>")
}

output "browser_endpoint" {
  description = "The browser service's in-cluster endpoint, for the RPA Browser credential (Browser Server mode)."
  value       = local.browser_endpoint
}

output "n8n_settings" {
  description = "What n8n needs: queue mode, the RPA Browser credential (mode, endpoint, token Secret reference), the node package, and notes."
  value = {
    executions_mode = "queue"
    rpa_browser_credential = {
      # The stored value of Browser Server mode in the RPA Browser credential.
      mode         = "playwright"
      endpoint     = local.browser_endpoint
      token_secret = local.token_secret_ref
    }
    node_package = var.node_package_name
    notes = compact([
      "Run n8n in queue mode (EXECUTIONS_MODE=queue) and install the community package ${var.node_package_name} on the main instance and the workers.",
      "RPA Browser credential: Browser Server mode, endpoint ${local.browser_endpoint}, token from the \"${var.token_secret_key}\" key of Secret ${local.token_secret_ref}.",
      var.tls_secret_name == "" ? "" : "The gate serves TLS with the certificate in Secret ${var.namespace}/${var.tls_secret_name}, which should name ${local.browser_host}. n8n trusts it by its CA (a public CA, or NODE_EXTRA_CA_CERTS on every n8n process), or by its SHA-256 fingerprint in the credential's Certificate Fingerprint field: add --browser-fingerprint <sha256> to configure_command for that. Restart the Deployment after renewing the certificate.",
      "configure_command runs the setup command, which creates that credential and the import form through n8n's public API. It reads both secrets from the environment; export them rather than pasting them (shell history): export RPA_BROWSER_TOKEN=\"$(kubectl -n ${var.namespace} get secret ${var.token_secret_name} -o jsonpath='{.data.${replace(var.token_secret_key, ".", "\\.")}}' | base64 -d)\" and read -rs N8N_API_KEY && export N8N_API_KEY (paste the key, then Enter; nothing is echoed). Add --project-id <id> to work in a project rather than your personal one. Never put the token in Terraform.",
      var.network_policy_enabled ? "The NetworkPolicy admits only pods matching n8n_pod_selector${length(var.n8n_namespace_selector) > 0 ? " in namespaces matching n8n_namespace_selector" : " in ${var.namespace}"}; it needs a CNI that enforces NetworkPolicy." : "",
      var.network_policy_enabled && length(var.allowed_egress_cidrs) == 0 && length(var.egress_fqdns) == 0 ? "allowed_egress_cidrs and egress_fqdns are empty, so the browser can reach no site." : "",
      var.network_policy_enabled && length(var.egress_except_cidrs) == 0 && length(var.allowed_egress_cidrs) > 0 ? "egress_except_cidrs is empty: list the VPC, pod and service ranges so a page can't reach in-cluster services on 80/443." : "",
      var.network_policy_enabled && length(var.metrics_from) == 0 && (local.autoscaling_mode == "keda" || var.pod_monitor_enabled) ? "metrics_from is empty, so Prometheus can't scrape port 9464 and KEDA sees no sessions." : "",
    ])
  }
}

output "configure_command" {
  description = "The setup command (npx, Node.js 22.12 or later) that creates the RPA Browser credential and the import form through n8n's public API. Put the version of the RPA node in your n8n in place of <version>. Export N8N_API_KEY and RPA_BROWSER_TOKEN first (n8n_settings.notes); the command never carries them. Add --project-id <id> for a project."
  value       = "npx '${var.node_package_name}@<version>' setup --url '${local.n8n_url}' --browser-url '${local.browser_endpoint}'"
}

output "autoscaling_mode" {
  description = "The scaling mode the chart uses: keda, hpa-cpu or none."
  value       = local.autoscaling_mode
}

output "control_address" {
  description = "RPA Control's one address, https://<first public host>: the machines' -ControlUrl and the RPA Control credential's URL in n8n. Null without control."
  value       = var.control == null ? null : "https://${var.control.public_hosts[0]}"
}

output "queue_address" {
  description = "The address n8n reaches RPA Queue at, https://<first public host>: the RPA Queue credential's URL in n8n. Without queue.public_hosts, the Service in the cluster. Null without queue."
  value       = var.queue == null ? null : "https://${try(var.queue.public_hosts[0], "${var.release_name}-queue.${var.namespace}.svc.cluster.local")}"
}

output "queue_service" {
  description = "The name of RPA Queue's Service (443, inside the cluster), in the release namespace. The queue-key command runs in its Deployment of the same name. Null without queue."
  value       = var.queue == null ? null : "${var.release_name}-queue"
}
