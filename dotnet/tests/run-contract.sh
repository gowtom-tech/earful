#!/usr/bin/env bash
# Builds the .NET contract host, starts it on port 5299 (or $CONTRACT_PORT), runs the language-neutral
# contract suite against it, and stops it. Exit code: the suite's.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
port="${CONTRACT_PORT:-5299}"

dotnet build "$here/FeedbackRelay.ContractHost" -c Release --nologo -v quiet
dotnet run --project "$here/FeedbackRelay.ContractHost" -c Release --no-build -- --urls "http://127.0.0.1:$port" &
host=$!
trap 'kill $host 2>/dev/null || true; wait $host 2>/dev/null || true' EXIT

for _ in $(seq 1 60); do
  if curl -s -o /dev/null -X POST "http://127.0.0.1:$port/__contract/reset"; then break; fi
  sleep 0.5
done

node "$repo/contract/suite/run.mjs" --base-url "http://127.0.0.1:$port"
