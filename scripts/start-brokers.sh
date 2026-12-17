#!/usr/bin/env bash
# Starts the brokers the event publisher tests use (RabbitMQ 4, ActiveMQ Artemis, the Azure Service
# Bus emulator and its SQL, LocalStack for SQS and SNS) from docker-compose.test.yml, and waits until
# they answer.
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -f docker-compose.test.yml)
"${compose[@]}" up -d rabbitmq artemis sqledge servicebus localstack
for _ in $(seq 1 90); do
  if "${compose[@]}" logs servicebus 2>&1 | grep -q "Emulator Service is Successfully Up" \
    && "${compose[@]}" exec -T rabbitmq rabbitmq-diagnostics -q ping >/dev/null 2>&1 \
    && "${compose[@]}" logs artemis 2>&1 | grep -q "Server is now active" \
    && (exec 3<>/dev/tcp/127.0.0.1/56792) 2>/dev/null \
    && curl -sf http://127.0.0.1:4866/_localstack/health >/dev/null; then
    echo "brokers ready"
    exit 0
  fi
  sleep 2
done
echo "brokers did not come up in time" >&2
"${compose[@]}" logs --tail 30 servicebus artemis >&2
exit 1
