#!/usr/bin/env bash
# Builds the Java contract host, starts it on port 5399 (or $CONTRACT_PORT), runs the language-neutral
# contract suite against it, and stops it. Extra arguments go to the suite (e.g. --only "429").
# Exit code: the suite's.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
port="${CONTRACT_PORT:-5399}"

(cd "$here" && ./gradlew --no-daemon -q :contract-host:bootJar)
java -jar "$here/contract-host/build/libs/contract-host-$(cat "$here/version.txt").jar" \
  --server.port="$port" --server.address=127.0.0.1 --logging.level.root=WARN &
host=$!
trap 'kill $host 2>/dev/null || true; wait $host 2>/dev/null || true' EXIT

for _ in $(seq 1 120); do
  if curl -s -o /dev/null -X POST "http://127.0.0.1:$port/__contract/reset"; then break; fi
  sleep 0.5
done

node "$repo/contract/suite/run.mjs" --base-url "http://127.0.0.1:$port" "$@"
