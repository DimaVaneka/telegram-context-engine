#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
project="context-engine-check-$(date +%s)-$$"
compose=(docker compose --env-file /dev/null --project-name "$project" --file compose.quality.yaml)

cleanup() {
  local status=$?
  trap - EXIT
  if ! "${compose[@]}" down --volumes; then
    echo "Cleanup failed for Docker Compose project $project" >&2
    if (( status == 0 )); then status=1; fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
build_services=(tests)
if [[ -n ${QUALITY_POSTGRES_IMAGE:-} ]]; then
  docker image inspect "$QUALITY_POSTGRES_IMAGE" >/dev/null
else
  build_services+=(postgres)
fi
if [[ -n ${QUALITY_EMBEDDINGS_IMAGE:-} ]]; then
  docker image inspect "$QUALITY_EMBEDDINGS_IMAGE" >/dev/null
else
  build_services+=(embeddings)
fi
"${compose[@]}" build "${build_services[@]}"
"${compose[@]}" up --no-build --detach --wait --wait-timeout 120 postgres redis embeddings
"${compose[@]}" run --rm --no-deps -T tests
