# RPA Control beside the browser service, as two replicas: TLS in the pod behind a LoadBalancer Service, the migration
# Job, the admin key, a ServiceMonitor admitted by the admin NetworkPolicy, audit delivery to a collector with a private
# CA.
namespace         = "rpa"
token_secret_name = "rpa-browser-token"
image             = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
n8n_pod_selector  = { "app.kubernetes.io/component" = "worker" }
control = {
  replicas        = 2
  image           = { repository = "ghcr.io/example/rpa-control", tag = "0.3.0" }
  public_hosts    = ["rpa.example.com"]
  tls_secret_name = "rpa-control-tls"
  database_url    = { secret_name = "rpa-control-db-app" }
  database_ca     = { config_map_name = "rpa-control-db-ca" }
  migrate_url     = { secret_name = "rpa-control-db-owner" }
  admin_key       = { secret_name = "rpa-control-admin-key", expires = "2027-01-31T00:00:00Z" }
  service_type    = "LoadBalancer"
  service_from    = [{ cidr = "198.51.100.0/24" }]
  admin_from      = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
  database_to     = [{ cidr = "10.20.0.0/24" }]
  service_monitor = { enabled = true }
  audit = {
    url      = "https://siem.example.com:8443/rpa-audit"
    hmac_key = { secret_name = "rpa-control-audit" }
    ca       = { config_map_name = "rpa-control-audit-ca" }
    to       = [{ cidr = "192.0.2.10/32" }]
  }
}
