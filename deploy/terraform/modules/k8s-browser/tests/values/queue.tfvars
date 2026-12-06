# RPA Queue beside RPA Control and the browser service, each with a database, certificate and admin key of its own:
# RPA Queue by the browser's tag, at its default address (the Service in the cluster), n8n's main instance admitted
# beside the workers, the migration Job, a ServiceMonitor admitted by the admin NetworkPolicy, audit delivery, and
# following the machines of a Windows pool through RPA Control's pods of the same release (no to).
namespace         = "rpa"
token_secret_name = "rpa-browser-token"
image             = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
n8n_pod_selector  = { "app.kubernetes.io/component" = "worker" }
control = {
  public_hosts    = ["rpa.example.com"]
  tls_secret_name = "rpa-control-tls"
  database_url    = { secret_name = "rpa-control-db-app" }
  migrate_url     = { secret_name = "rpa-control-db-owner" }
  admin_key       = { secret_name = "rpa-control-admin-key", expires = "2027-01-31T00:00:00Z" }
  service_from    = [{ cidr = "198.51.100.0/24" }]
  database_to     = [{ cidr = "10.20.0.0/24" }]
}
queue = {
  replicas        = 2
  tls_secret_name = "rpa-queue-tls"
  database_url    = { secret_name = "rpa-queue-db-app" }
  database_ca     = { config_map_name = "rpa-queue-db-ca" }
  migrate_url     = { secret_name = "rpa-queue-db-owner" }
  admin_key       = { secret_name = "rpa-queue-admin-key", expires = "2027-01-31T00:00:00Z" }
  metrics_token   = { secret_name = "rpa-queue-metrics" }
  service_from    = [{ pod_selector = { "app.kubernetes.io/component" = "main" } }]
  admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
  database_to     = [{ cidr = "10.20.1.0/24" }]
  service_monitor = { enabled = true }
  audit = {
    url      = "https://siem.example.com:8443/rpa-audit"
    hmac_key = { secret_name = "rpa-queue-audit" }
    to       = [{ cidr = "192.0.2.10/32" }]
  }
  control = {
    url = "https://rpa.example.com"
    key = { secret_name = "rpa-queue-control-key" }
  }
}
