# RPA Control beside the browser service, as two replicas: its image by the browser's tag, TLS in the pod behind a
# LoadBalancer Service whose source ranges are also the service listener's peers, the migration Job, the admin key, a
# ServiceMonitor admitted by the admin NetworkPolicy, audit delivery to a collector with a private CA and an
# Authorization value, and the console with single sign-on.
namespace         = "rpa"
token_secret_name = "rpa-browser-token"
image             = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
n8n_pod_selector  = { "app.kubernetes.io/component" = "worker" }
control = {
  replicas        = 2
  public_hosts    = ["rpa.example.com"]
  tls_secret_name = "rpa-control-tls"
  database_url    = { secret_name = "rpa-control-db-app" }
  database_ca     = { config_map_name = "rpa-control-db-ca" }
  migrate_url     = { secret_name = "rpa-control-db-owner" }
  admin_key       = { secret_name = "rpa-control-admin-key", expires = "2027-01-31T00:00:00Z" }
  metrics_token   = { secret_name = "rpa-control-metrics" }
  service_type    = "LoadBalancer"
  # No service_from: the chart takes these ranges for the service listener's NetworkPolicy.
  load_balancer_source_ranges = ["198.51.100.0/24"]
  admin_from                  = [{ namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" } }]
  database_to                 = [{ cidr = "10.20.0.0/24" }]
  service_monitor             = { enabled = true }
  audit = {
    url           = "https://siem.example.com:8443/rpa-audit"
    hmac_key      = { secret_name = "rpa-control-audit" }
    authorization = { secret_name = "rpa-control-audit" }
    ca            = { config_map_name = "rpa-control-audit-ca" }
    to            = [{ cidr = "192.0.2.10/32" }]
  }
  console = {
    issuer               = "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0"
    client_id            = "11111111-1111-1111-1111-111111111111"
    client_secret        = { secret_name = "rpa-console-oidc" }
    url                  = "https://rpa-admin.example.com"
    identity_provider_to = [{ cidr = "0.0.0.0/0" }]
  }
}
