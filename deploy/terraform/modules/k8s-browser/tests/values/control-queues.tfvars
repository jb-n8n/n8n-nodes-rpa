# RPA Control for work queues only beside the browser service: the machine side off, no public host (the one address is
# the service listener's Service in the cluster), TLS in the pod behind a ClusterIP Service, n8n's pods the only peer
# of the service listener, and the migration Job.
namespace         = "rpa"
token_secret_name = "rpa-browser-token"
image             = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
n8n_pod_selector  = { "app.kubernetes.io/component" = "worker" }
control = {
  machines        = false
  tls_secret_name = "rpa-control-tls"
  database_url    = { secret_name = "rpa-control-db-app" }
  migrate_url     = { secret_name = "rpa-control-db-owner" }
  admin_key       = { secret_name = "rpa-control-admin-key", expires = "2027-01-31T00:00:00Z" }
  database_to     = [{ cidr = "10.20.0.0/24" }]
}
