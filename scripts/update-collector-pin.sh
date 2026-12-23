#!/usr/bin/env bash
# Update src/collector-pin.json to a pse-data-collector release (S-1).
#
# Usage: IR_TOKEN=<token> [IR_URL=https://app.invisirisk.com] scripts/update-collector-pin.sh <version>
#
# For each supported OS/arch this downloads the versioned collector binary through
# the InvisiRisk download API, computes its SHA-256 and writes the version and
# digests to src/collector-pin.json.
#
# Before committing the result, cross-check every digest against the release
# build's log for the same version (pse-data-collector buildspec). Do not pin a
# digest you have not cross-checked.
set -euo pipefail

VERSION="${1:-}"
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]]; then
  echo "usage: $0 <version>   (for example 1.4.2, without a leading v)" >&2
  exit 2
fi
if [ -z "${IR_TOKEN:-}" ]; then
  echo "IR_TOKEN must be set" >&2
  exit 2
fi
IR_URL="${IR_URL:-https://app.invisirisk.com}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PIN_FILE="$ROOT/src/collector-pin.json"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

DIGESTS=()
for platform in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
  os="${platform%-*}"
  arch="${platform#*-}"
  response="$WORK/$platform.json"
  curl -sSf -o "$response" -H "x-api-key: ${IR_TOKEN}" \
    "${IR_URL}/ingestionapi/v1/pse-data-collector/download?arch=${arch}&os=${os}&version=${VERSION}"
  url="$(node -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!p.download_url) process.exit(1); process.stdout.write(p.download_url);' "$response")"
  curl -sSf -o "$WORK/$platform.bin" "$url"
  digest="$(sha256_of "$WORK/$platform.bin")"
  echo "$platform $digest"
  DIGESTS+=("$platform=$digest")
done

node -e '
const fs = require("fs");
const [file, version, ...pairs] = process.argv.slice(1);
const sha256 = {};
for (const pair of pairs) {
  const [platform, digest] = pair.split("=");
  sha256[platform] = digest;
}
fs.writeFileSync(file, JSON.stringify({ version, sha256 }, null, 2) + "\n");
' "$PIN_FILE" "$VERSION" "${DIGESTS[@]}"

echo "Updated $PIN_FILE to pse-data-collector $VERSION. Cross-check the digests above against the release build log before committing."
