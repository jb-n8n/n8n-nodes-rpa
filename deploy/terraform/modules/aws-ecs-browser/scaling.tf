# Scaling on demand: target tracking holds 100 * (SUM(active) + SUM(refused) / 60) / SUM(capacity) at
# target_utilization_percent, from the gate's EMF metrics (namespace RPA/Browser, dimension ServiceName only):
# sessions in use plus runs waiting, over capacity. A run that finds every session in use asks again about once a
# second, and the gate counts each ask it refuses as busy, so the refusals in a minute over 60 are about the runs
# waiting. The figure goes above 100 while runs wait, so one step can add the tasks they need.
#
# How the sum across tasks is made: every task writes one EMF line a minute with SessionsActive, SessionsCapacity and
# CapacityRefusals under the same single dimension, so each metric is one series shared by all tasks. The statistic
# Sum over the policy's 1-minute period then adds up every task's datapoints, and the expression combines the three
# sums. The metric math SUM() function is not used for this: on a single series it returns one scalar for the whole
# query window, not a series (CloudWatch metric math). SessionsActive and SessionsCapacity are the task's state when it
# writes; CapacityRefusals is the count since the task's previous line, so each refusal is in exactly one line.
#
# A task whose line falls twice into a minute adds its sessions and capacity twice and the refusals of two lines; a
# task whose line falls into no minute adds none of the three. All three move together, so the figure stays true as
# long as the refusals spread over the tasks about evenly (the load balancer spreads the asks, and while runs wait
# every task is full); otherwise that minute is off by that one task's share. No refusal is lost or counted twice: a
# minute without the line moves its count to the next one.
#
# Missing data: metric math treats a missing value as 0 and drops a datapoint that divides by zero. A gate image older
# than this release writes no CapacityRefusals, so its refusals read 0 and, with only such tasks, the figure is the
# session utilisation it was before. When no task writes in a minute, or every task is draining (0 capacity), capacity
# sums to 0 and the datapoint is dropped; target tracking then sees missing data and neither scales in nor out until a
# serving task reports again.
#
# Stopping tasks: ECS deregisters a task from the load balancer and sends SIGTERM only after the deregistration delay.
# Until SIGTERM the gate doesn't know it is leaving, so its SessionsCapacity still counts while it gets no new sessions.
# For that window the figure reads low: a second scale-in could overshoot, and scale-out lags a little. Hence the
# scale-in cooldown of max(300, deregistration delay + 180): the delay, plus a few minutes for the metric to catch up.
# After SIGTERM the gate reports 0, 0 and 0 while it drains, so it drops out of all three sums.

resource "aws_appautoscaling_target" "this" {
  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${local.cluster_name}/${aws_ecs_service.this.name}"
  min_capacity       = var.min_tasks
  max_capacity       = var.max_tasks
  tags               = var.tags
}

# The policy keeps the name it has always had: a new name would replace it.
resource "aws_appautoscaling_policy" "sessions" {
  name               = "${var.name}-session-utilisation"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.this.service_namespace
  scalable_dimension = aws_appautoscaling_target.this.scalable_dimension
  resource_id        = aws_appautoscaling_target.this.resource_id

  target_tracking_scaling_policy_configuration {
    target_value       = var.target_utilization_percent
    scale_out_cooldown = 60
    scale_in_cooldown  = max(300, local.deregistration_delay + 180)

    customized_metric_specification {
      metrics {
        id          = "active"
        label       = "Open browser sessions, all tasks"
        return_data = false

        metric_stat {
          stat = "Sum"

          metric {
            namespace   = "RPA/Browser"
            metric_name = "SessionsActive"

            dimensions {
              name  = "ServiceName"
              value = local.metric_service_name
            }
          }
        }
      }

      metrics {
        id          = "capacity"
        label       = "Browser session capacity, all serving tasks"
        return_data = false

        metric_stat {
          stat = "Sum"

          metric {
            namespace   = "RPA/Browser"
            metric_name = "SessionsCapacity"

            dimensions {
              name  = "ServiceName"
              value = local.metric_service_name
            }
          }
        }
      }

      metrics {
        id          = "refused"
        label       = "Sessions refused as busy, all serving tasks"
        return_data = false

        metric_stat {
          stat = "Sum"

          metric {
            namespace   = "RPA/Browser"
            metric_name = "CapacityRefusals"

            dimensions {
              name  = "ServiceName"
              value = local.metric_service_name
            }
          }
        }
      }

      metrics {
        id          = "demand"
        label       = "Sessions in use plus runs waiting, over capacity (%)"
        expression  = "100 * (active + refused / 60) / capacity"
        return_data = true
      }
    }
  }
}
