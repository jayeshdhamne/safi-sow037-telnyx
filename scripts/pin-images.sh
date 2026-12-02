#!/usr/bin/env bash
# Pins every image in docker-compose.yml that is still on a bare tag to its
# exact digest (tag@sha256:...), then prints all images + versions for
# release-manifest.json. Run once after the first `docker compose pull`.
set -euo pipefail
cd "$(dirname "$0")/.."
FILE=docker-compose.yml

grep -E '^\s+image:' "$FILE" | awk '{print $2}' | sort -u | while read -r img; do
  if [[ "$img" == *@sha256:* ]]; then
    continue
  fi
  echo "Pinning $img ..."
  docker pull -q "$img" >/dev/null
  digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "$img" | cut -d@ -f2)
  sed -i "s|image: ${img}\$|image: ${img}@${digest}|" "$FILE"
done

echo
echo "=== Pinned images (copy into release-manifest.json) ==="
grep -E '^\s+image:' "$FILE" | awk '{print $2}' | sort -u | while read -r ref; do
  ver=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$ref" 2>/dev/null || true)
  printf '%-90s version=%s\n' "$ref" "${ver:-n/a}"
done
