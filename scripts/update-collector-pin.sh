#!/usr/bin/env bash
# Update src/collector-pin.json to a pse-data-collector release (S-1).
#
# Usage:
#   IR_TOKEN=<token> [IR_URL=https://app.invisirisk.com] \
#     scripts/update-collector-pin.sh [--expect <sha256sums-file>] <version>
#
# For each supported OS/arch this downloads the versioned collector binary through
# the InvisiRisk download API, computes its SHA-256 and writes the version and
# digests to src/collector-pin.json. IR_TOKEN is read from the environment and is
# never placed on a command line.
#
# Before committing the result, cross-check every digest against the digests the
# collector's release build publishes for the same version. --expect does this:
# give it that list in sha256sum format ("<digest>  <file name>", file names like
# pse-data-collector-linux-amd64[-<version>] or pse-data-collector-mac-arm64[-<version>])
# and the script fails on any missing or different digest. The collector release
# build must publish these digests (tracked as S-1c). Do not pin a digest you have
# not cross-checked.
set -euo pipefail

usage() {
  echo "usage: $0 [--expect <sha256sums-file>] <version>   (for example 1.4.2, without a leading v)" >&2
  exit 2
}

EXPECT_FILE=""
VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --expect)
      [ $# -ge 2 ] || usage
      EXPECT_FILE="$2"
      shift 2
      ;;
    -*) usage ;;
    *)
      [ -z "$VERSION" ] || usage
      VERSION="$1"
      shift
      ;;
  esac
done

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]]; then
  usage
fi
if [ -n "$EXPECT_FILE" ] && [ ! -r "$EXPECT_FILE" ]; then
  echo "Cannot read --expect file: $EXPECT_FILE" >&2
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

# The API key goes to curl through a 0600 header file, not through argv.
AUTH_HEADER="$WORK/auth-header"
(umask 077 && printf 'x-api-key: %s\n' "$IR_TOKEN" > "$AUTH_HEADER")

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Prints the expected digest(s) for a platform from the --expect file.
expected_digest() {
  local os="$1" arch="$2" folder
  folder="$os"
  [ "$os" = "darwin" ] && folder="mac"
  awk -v a="pse-data-collector-${folder}-${arch}" -v b="pse-data-collector-${os}-${arch}" -v v="$VERSION" '
    NF >= 2 {
      name = $2; sub(/^\*/, "", name); n = split(name, parts, "/"); name = parts[n]
      if (name == a || name == a "-" v || name == b || name == b "-" v) print tolower($1)
    }' "$EXPECT_FILE" | sort -u
}

DIGESTS=()
MISMATCH=0
for platform in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
  os="${platform%-*}"
  arch="${platform#*-}"
  response="$WORK/$platform.json"
  curl -sSf -o "$response" -H @"$AUTH_HEADER" \
    "${IR_URL}/ingestionapi/v1/pse-data-collector/download?arch=${arch}&os=${os}&version=${VERSION}"
  url="$(node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (typeof p.download_url !== "string" || !p.download_url.startsWith("https://")) process.exit(1);
    process.stdout.write(p.download_url);
  ' "$response")" || { echo "No https download_url for $platform" >&2; exit 1; }
  curl -sSf -o "$WORK/$platform.bin" "$url"
  digest="$(sha256_of "$WORK/$platform.bin")"
  echo "$platform $digest"

  if [ -n "$EXPECT_FILE" ]; then
    expected="$(expected_digest "$os" "$arch")"
    if [ -z "$expected" ]; then
      echo "  MISMATCH: no digest for $platform in $EXPECT_FILE" >&2
      MISMATCH=1
    elif [ "$(printf '%s\n' "$expected" | wc -l | tr -d ' ')" != "1" ]; then
      echo "  MISMATCH: conflicting digests for $platform in $EXPECT_FILE" >&2
      MISMATCH=1
    elif [ "$expected" != "$digest" ]; then
      echo "  MISMATCH: $EXPECT_FILE lists $expected" >&2
      MISMATCH=1
    else
      echo "  matches $EXPECT_FILE"
    fi
  fi
  DIGESTS+=("$platform=$digest")
done

if [ "$MISMATCH" != "0" ]; then
  echo "Digests do not match $EXPECT_FILE; $PIN_FILE was not changed." >&2
  exit 1
fi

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

if [ -n "$EXPECT_FILE" ]; then
  echo "Updated $PIN_FILE to pse-data-collector $VERSION; all digests match $EXPECT_FILE."
else
  echo "Updated $PIN_FILE to pse-data-collector $VERSION. Cross-check the digests above against the release build's published digests (or rerun with --expect) before committing."
fi
