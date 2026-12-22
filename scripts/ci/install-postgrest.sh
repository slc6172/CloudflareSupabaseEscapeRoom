#!/usr/bin/env bash
# 安裝固定版本的 PostgREST(僅供測試堆疊使用),並驗證 sha256。
# 用法:scripts/ci/install-postgrest.sh [安裝目錄,預設 /opt/bin;無權限時用 sudo]
set -euo pipefail
VERSION="v14.18"
SHA256="98de1c0be7787aea5f5e11a25f303ea0077634d6fc1000b687bfa825fd27d299"
URL="https://github.com/PostgREST/postgrest/releases/download/${VERSION}/postgrest-${VERSION}-linux-static-x86-64.tar.xz"
DEST="${1:-/opt/bin}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

curl -fsSL -o "$TMP/pgrst.tar.xz" "$URL"
echo "$SHA256  $TMP/pgrst.tar.xz" | sha256sum -c - >/dev/null || { echo "PostgREST 雜湊不符,中止" >&2; exit 1; }
tar -xJf "$TMP/pgrst.tar.xz" -C "$TMP"
SUDO=""; [ -w "$(dirname "$DEST")" ] || [ -w "$DEST" ] 2>/dev/null || SUDO="sudo"
$SUDO mkdir -p "$DEST"
$SUDO install -m 0755 "$TMP/postgrest" "$DEST/postgrest"
"$DEST/postgrest" --version
