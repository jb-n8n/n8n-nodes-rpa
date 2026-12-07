# The module call of the example eks-managed-terraform-aws-n8n (deploy/terraform/examples), with its variables filled in.
# Keep it in step with the example's main.tf. The browser service scales with KEDA on the Prometheus the example
# installs (kube-prometheus-stack), which scrapes it through a PodMonitor. RPA Queue and RPA Control run two replicas
# each, with their admin keys, audit delivery and a ServiceMonitor each. RPA Control serves TLS in the pod behind an
# internal network load balancer of the AWS Load Balancer Controller in the machines' subnets. The browser's gate serves
# TLS too.
namespace         = "rpa-browser"
token_secret_name = "rpa-browser-token"
image             = { repository = "ghcr.io/example/rpa-browser", tag = "1.63.0" }
n8n_pod_selector = {
  "app.kubernetes.io/name"      = "n8n"
  "app.kubernetes.io/instance"  = "n8n"
  "app.kubernetes.io/component" = "worker-group"
  "n8n.io/worker-pool"          = "rpa"
}
n8n_namespace_selector = { "kubernetes.io/metadata.name" = "n8n" }
allowed_egress_cidrs   = ["0.0.0.0/0"]
egress_except_cidrs    = ["10.0.0.0/16", "10.100.0.0/16", "172.20.0.0/16"]
autoscaling = {
  min               = 1
  max               = 10
  prometheus_server = "http://kube-prometheus-stack-prometheus.monitoring.svc.cluster.local:9090"
}
metrics_from = [{
  namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
  pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
}]
pod_monitor_enabled = true
pod_monitor_labels  = { release = "kube-prometheus-stack" }

metrics_token_secret_name = "rpa-browser-metrics"
# TLS on the gate: wss:// for n8n's workers, and the PodMonitor scrapes over HTTPS with the operator's CA.
tls_secret_name           = "rpa-browser-tls"
pod_monitor_ca_config_map = { name = "rpa-ca" }

n8n_url = "https://n8n.example.com"
control = {
  replicas        = 2
  public_hosts    = ["rpa.example.com"]
  tls_mode        = "pod"
  tls_secret_name = "rpa-control-tls"
  database_url    = { secret_name = "rpa-control-database" }
  migrate_url     = { secret_name = "rpa-control-database", key = "owner-url" }
  database_ca     = { config_map_name = "rpa-control-database-ca" }
  database_to     = [{ cidr = "10.0.48.0/24" }]
  admin_key       = { secret_name = "rpa-control", expires = "2027-01-31T18:00:00Z" }
  metrics_token   = { secret_name = "rpa-control-metrics" }

  approve_new_machines = true
  service_type         = "LoadBalancer"
  service_annotations = {
    "service.beta.kubernetes.io/aws-load-balancer-type"                    = "external"
    "service.beta.kubernetes.io/aws-load-balancer-scheme"                  = "internal"
    "service.beta.kubernetes.io/aws-load-balancer-nlb-target-type"         = "ip"
    "service.beta.kubernetes.io/aws-load-balancer-subnets"                 = "subnet-0ccccccccccccccc1,subnet-0ccccccccccccccc2"
    "service.beta.kubernetes.io/aws-load-balancer-target-group-attributes" = "preserve_client_ip.enabled=true"
    "service.beta.kubernetes.io/aws-load-balancer-healthcheck-protocol"    = "TCP"
    "service.beta.kubernetes.io/aws-load-balancer-healthcheck-port"        = "traffic-port"
  }
  load_balancer_source_ranges = ["10.0.64.0/24", "10.0.65.0/24"]
  service_from = [
    { cidr = "10.0.64.0/24" },
    { cidr = "10.0.65.0/24" },
    {
      pod_selector       = { "app.kubernetes.io/name" = "n8n", "app.kubernetes.io/instance" = "n8n", "app.kubernetes.io/component" = "main" }
      namespace_selector = { "kubernetes.io/metadata.name" = "n8n" }
    },
  ]
  admin_from = [{
    namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
    pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
  }]
  service_monitor = { enabled = true, labels = { release = "kube-prometheus-stack" }, ca_config_map = { name = "rpa-ca" } }
  audit = {
    url      = "https://siem.example.com/rpa-audit"
    hmac_key = { secret_name = "rpa-control" }
    to       = [{ cidr = "203.0.113.10/32" }]
  }
}
queue = {
  replicas        = 2
  tls_secret_name = "rpa-queue-tls"
  database_url    = { secret_name = "rpa-queue-database" }
  migrate_url     = { secret_name = "rpa-queue-database", key = "owner-url" }
  database_ca     = { config_map_name = "rpa-queue-database-ca" }
  database_to     = [{ cidr = "10.0.48.0/24" }]
  admin_key       = { secret_name = "rpa-queue", expires = "2027-01-31T18:00:00Z" }
  metrics_token   = { secret_name = "rpa-queue-metrics" }
  service_from = [{
    pod_selector       = { "app.kubernetes.io/name" = "n8n", "app.kubernetes.io/instance" = "n8n", "app.kubernetes.io/component" = "main" }
    namespace_selector = { "kubernetes.io/metadata.name" = "n8n" }
  }]
  admin_from = [{
    namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
    pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
  }]
  service_monitor = { enabled = true, labels = { release = "kube-prometheus-stack" }, ca_config_map = { name = "rpa-ca" } }
  audit = {
    url      = "https://siem.example.com/rpa-audit"
    hmac_key = { secret_name = "rpa-queue" }
    to       = [{ cidr = "203.0.113.10/32" }]
  }
}
