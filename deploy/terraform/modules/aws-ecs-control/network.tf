# Network: the load balancer on 443 (the one address), and security groups.
#
# Path: machines and n8n -> load balancer 443 -> task 8080 (the service listener). Only 443 is open on the load
# balancer; the task admits 8080 from the load balancer's security group only, and 8081 (the admin listener) only from
# admin_security_group_ids and, with two tasks, from the other task (the admin hop), never from the load balancer.
# - network: a TCP listener passes TLS through to RPA Control, which serves it with the certificate in Secrets Manager.
#   Client IP preservation is on, so RPA Control's per-address limits count each machine. The task's rule still
#   references the load balancer's security group, which admits the traffic with client IP preservation on.
# - application: an HTTPS listener ends TLS with the ACM certificate and forwards plain HTTP. The load balancer appends
#   the address it saw to X-Forwarded-For (xff_header_processing_mode append); RPA Control reads the header from the
#   right and takes the first address outside its trusted ranges, which are the load balancer's own subnets (main.tf).
#   Those subnets must hold the load balancer only (variables.tf refuses the task's subnets, and refuses none): a
#   client inside them would count as a proxy, and the hops it wrote itself would be read. Nothing else reaches 8080.
# Terraform removes the default allow-all outbound rule from the security groups it creates: the rules below are all.

# The VPC of the subnets given: the task's, the load balancer's and (with rds) the database's, which must all be in one.
# A vpc_id given is used as it is (so a plan does not wait on the subnets) and must be theirs.
data "aws_subnet" "given" {
  for_each = toset(concat(var.subnet_ids, local.lb_subnet_ids, var.rds == null ? [] : coalesce(var.rds.subnet_ids, var.subnet_ids)))
  id       = each.value
}

locals {
  subnet_vpc_ids = distinct([for s in data.aws_subnet.given : s.vpc_id])
  vpc_id         = var.vpc_id != null ? var.vpc_id : local.subnet_vpc_ids[0]
}

data "aws_vpc" "this" {
  id = local.vpc_id

  lifecycle {
    precondition {
      condition     = length(local.subnet_vpc_ids) == 1 && (var.vpc_id == null || var.vpc_id == local.subnet_vpc_ids[0])
      error_message = "subnet_ids, load_balancer.subnet_ids and rds.subnet_ids must all be in one VPC, and vpc_id, when set, must be that VPC."
    }
  }
}

data "aws_subnet" "lb" {
  for_each = local.tls_in_task ? toset([]) : toset(var.load_balancer.subnet_ids)
  id       = each.value
}

locals {
  # The port of audit_url (https://host[:port]/path), 443 when it names none.
  audit_port    = var.audit_url == null ? null : tonumber(try(regex("^https://[^/:]+:([0-9]+)", var.audit_url)[0], "443"))
  vpc_dns_cidrs = var.vpc_dns_cidrs != null ? var.vpc_dns_cidrs : ["${cidrhost(data.aws_vpc.this.cidr_block, 2)}/32"]
  dns_egress = {
    for pair in setproduct(local.vpc_dns_cidrs, ["tcp", "udp"]) : "${pair[0]} ${pair[1]}" => {
      cidr     = pair[0]
      protocol = pair[1]
    }
  }
  # The port of RPA Control's address when RPA Queue follows pools (https://host[:port]), 443 when it names none.
  control_port = local.follow == null ? null : tonumber(try(regex("^https://[^/:]+:([0-9]+)", local.follow.url)[0], "443"))
}

resource "aws_security_group" "lb" {
  name        = "${var.name}-lb"
  description = local.queue ? "RPA Queue load balancer: 443 from n8n" : "RPA Control load balancer: 443 from the machines and n8n"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "${var.name}-lb" })
}

resource "aws_security_group" "task" {
  name        = "${var.name}-task"
  description = "${local.product} task: 8080 from the load balancer, database, platform and DNS out"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "${var.name}-task" })
}

resource "aws_vpc_security_group_ingress_rule" "lb_from_machines" {
  for_each = toset(var.load_balancer.allowed_cidrs)

  security_group_id = aws_security_group.lb.id
  description       = "Machines to RPA Control"
  cidr_ipv4         = strcontains(each.value, ":") ? null : each.value
  cidr_ipv6         = strcontains(each.value, ":") ? each.value : null
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  tags              = var.tags
}

resource "aws_vpc_security_group_ingress_rule" "lb_from_n8n" {
  # Keyed by position, so security group IDs only known after apply (created in the same root) work.
  for_each = { for i, id in var.n8n_security_group_ids : tostring(i) => id }

  security_group_id            = aws_security_group.lb.id
  description                  = local.queue ? "n8n to RPA Queue" : "n8n workers to RPA Control"
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  tags                         = var.tags
}

resource "aws_vpc_security_group_egress_rule" "lb_to_task" {
  security_group_id            = aws_security_group.lb.id
  description                  = "To the service listener and its health check"
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
  tags                         = var.tags
}

resource "aws_vpc_security_group_ingress_rule" "task_from_lb" {
  security_group_id            = aws_security_group.task.id
  description                  = "Service listener from the load balancer"
  referenced_security_group_id = aws_security_group.lb.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
  tags                         = var.tags
}

resource "aws_vpc_security_group_ingress_rule" "task_admin" {
  for_each = { for i, id in var.admin_security_group_ids : tostring(i) => id }

  security_group_id            = aws_security_group.task.id
  description                  = "Admin listener (admin API, metrics) from admin hosts"
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
  tags                         = var.tags
}

# With two tasks and the admin listener on the task's address (admin_security_group_ids): the tasks reach each other's
# admin listener, and no other port of each other, so the task that does not lead passes admin requests on to the one
# that leads (an encrypted hop, images/control/src/admin-forward.mjs). With the admin listener on the loopback nothing
# reaches it, the hop included, and no rule is made.
resource "aws_vpc_security_group_ingress_rule" "task_admin_hop" {
  count = var.desired_count == 2 && length(var.admin_security_group_ids) > 0 ? 1 : 0

  security_group_id            = aws_security_group.task.id
  description                  = "Admin listener from the other ${local.product} task (admin hop to the leader)"
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
  tags                         = var.tags
}

resource "aws_vpc_security_group_egress_rule" "task_admin_hop" {
  count = var.desired_count == 2 && length(var.admin_security_group_ids) > 0 ? 1 : 0

  security_group_id            = aws_security_group.task.id
  description                  = "To the other ${local.product} task's admin listener (admin hop to the leader)"
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
  tags                         = var.tags
}

resource "aws_vpc_security_group_egress_rule" "task_database" {
  # Keyed by position: with rds the one entry is the database's security group, known only after apply.
  for_each = var.rds != null ? { "0" = { sg = aws_security_group.db[0].id, cidr = null } } : {
    for i, c in var.database_cidrs : tostring(i) => { sg = null, cidr = c }
  }

  security_group_id            = aws_security_group.task.id
  description                  = "${local.product}'s database"
  referenced_security_group_id = each.value.sg
  cidr_ipv4                    = each.value.cidr == null ? null : (strcontains(each.value.cidr, ":") ? null : each.value.cidr)
  cidr_ipv6                    = each.value.cidr == null ? null : (strcontains(each.value.cidr, ":") ? each.value.cidr : null)
  ip_protocol                  = "tcp"
  from_port                    = var.database_port
  to_port                      = var.database_port
  tags                         = var.tags
}

resource "aws_vpc_security_group_egress_rule" "task_audit" {
  # Only with audit_url: the collector's ranges, on the address's port.
  for_each = var.audit_url == null ? toset([]) : toset(var.audit_cidrs)

  security_group_id = aws_security_group.task.id
  description       = "The audit collector (audit_url)"
  cidr_ipv4         = strcontains(each.value, ":") ? null : each.value
  cidr_ipv6         = strcontains(each.value, ":") ? each.value : null
  ip_protocol       = "tcp"
  from_port         = local.audit_port
  to_port           = local.audit_port
  tags              = var.tags
}

resource "aws_vpc_security_group_egress_rule" "task_control" {
  # RPA Queue only, and only when it follows pools (aws-ecs-queue's control_url): where RPA Control's load balancer is,
  # on the address's port. One way: nothing here lets RPA Control reach RPA Queue.
  for_each = local.follow == null ? toset([]) : toset(local.follow.cidrs)

  security_group_id = aws_security_group.task.id
  description       = "RPA Control's service listener (control_url)"
  cidr_ipv4         = strcontains(each.value, ":") ? null : each.value
  cidr_ipv6         = strcontains(each.value, ":") ? each.value : null
  ip_protocol       = "tcp"
  from_port         = local.control_port
  to_port           = local.control_port
  tags              = var.tags
}

resource "aws_vpc_security_group_egress_rule" "task_platform" {
  for_each = toset(var.platform_egress_cidrs)

  security_group_id = aws_security_group.task.id
  description       = "Image registry, Secrets Manager and CloudWatch Logs"
  cidr_ipv4         = strcontains(each.value, ":") ? null : each.value
  cidr_ipv6         = strcontains(each.value, ":") ? each.value : null
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  tags              = var.tags
}

resource "aws_vpc_security_group_egress_rule" "task_platform_prefix_list" {
  for_each = { for i, id in var.platform_egress_prefix_list_ids : tostring(i) => id }

  security_group_id = aws_security_group.task.id
  description       = "Image layers and other platform endpoints"
  prefix_list_id    = each.value
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  tags              = var.tags
}

resource "aws_vpc_security_group_egress_rule" "task_dns" {
  for_each = local.dns_egress

  security_group_id = aws_security_group.task.id
  description       = "DNS to the VPC resolver"
  cidr_ipv4         = strcontains(each.value.cidr, ":") ? null : each.value.cidr
  cidr_ipv6         = strcontains(each.value.cidr, ":") ? each.value.cidr : null
  ip_protocol       = each.value.protocol
  from_port         = 53
  to_port           = 53
  tags              = var.tags
}

resource "aws_lb" "this" {
  name                             = var.name
  internal                         = var.load_balancer.internal
  load_balancer_type               = var.load_balancer.type
  subnets                          = local.lb_subnet_ids
  security_groups                  = [aws_security_group.lb.id]
  enable_cross_zone_load_balancing = true
  # application only (ignored for network): drop requests with header names a proxy might read differently, append the
  # client's address to X-Forwarded-For as its rightmost hop (the one RPA Control reads), and allow the machines' and
  # workers' WebSockets to idle between their 20 s pings.
  drop_invalid_header_fields = local.tls_in_task ? null : true
  xff_header_processing_mode = local.tls_in_task ? null : "append"
  idle_timeout               = local.tls_in_task ? null : 300
  tags                       = var.tags
}

resource "aws_lb_target_group" "this" {
  name        = var.name
  vpc_id      = local.vpc_id
  port        = 8080
  protocol    = local.tls_in_task ? "TCP" : "HTTP"
  target_type = "ip"
  # network: the machines' own addresses reach RPA Control (its per-address limits).
  preserve_client_ip   = local.tls_in_task ? "true" : null
  deregistration_delay = 30
  # application: round robin, never least_outstanding_requests. The task that does not lead answers 503 at once and
  # holds no request, so a balancer by outstanding requests would send it every retry. (network: a hash of each
  # connection, which spreads them too.)
  load_balancing_algorithm_type = local.tls_in_task ? null : "round_robin"
  tags                          = var.tags

  # /healthz on the service listener: 200 while RPA Control runs and has its database, on both tasks: the one that does
  # not lead stays a healthy target (failing it would make ECS replace it, and the other could not take over). Over
  # HTTPS when the task serves TLS (the load balancer does not check the certificate).
  # Unhealthy after six failed checks 10 s apart, one minute, as the chart's liveness probe: ECS replaces an unhealthy
  # target, and /healthz also fails while the database is away. RPA Control recovers by itself within a second of its
  # database's return, so a database failover shorter than a minute replaces no task; a replacement would add a task
  # start and a new registration to the outage, for both tasks at once. The start grace period (60 s) and the
  # deregistration delay (30 s) do not depend on it.
  health_check {
    protocol            = local.tls_in_task ? "HTTPS" : "HTTP"
    port                = "traffic-port"
    path                = "/healthz"
    matcher             = "200"
    interval            = 10
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 6
  }
}

resource "aws_lb_listener" "this" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = local.tls_in_task ? "TCP" : "HTTPS"
  certificate_arn   = local.tls_in_task ? null : var.load_balancer.certificate_arn
  ssl_policy        = local.tls_in_task ? null : var.load_balancer.ssl_policy
  tags              = var.tags

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this.arn
  }
}
