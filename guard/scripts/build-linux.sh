#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
. scripts/brand.sh
version="${GUARD_VERSION:-0.1.1}"
out="dist/linux"
package="$out/package"

rm -rf "$out"
for arch in amd64 arm64; do
  mkdir -p "$package/$arch"
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -ldflags "-s -w $guard_ldflags -X main.version=$version" -o "$package/$arch/guard" ./cmd/guard
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -ldflags "-s -w $guard_ldflags" -o "$package/$arch/guard-helper" ./helper-linux
done

if tar --version | grep -q GNU; then
  tar -C "$package" --owner=0 --group=0 --numeric-owner -czf "$out/guard-linux.tar.gz" amd64 arm64
else
  COPYFILE_DISABLE=1 tar -C "$package" --no-xattrs --uid 0 --gid 0 --uname root --gname root -czf "$out/guard-linux.tar.gz" amd64 arm64
fi
sha256sum "$out/guard-linux.tar.gz" 2>/dev/null || shasum -a 256 "$out/guard-linux.tar.gz"
