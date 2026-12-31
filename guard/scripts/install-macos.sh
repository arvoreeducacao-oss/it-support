#!/bin/bash
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: install-macos.sh <guard-macos.tar.gz> <config.json> [sha256]" >&2
  exit 2
fi
if [ "$(id -u)" != 0 ]; then
  echo "run this as root" >&2
  exit 1
fi

package="$1"
config="$2"
expected="${3:-}"

staging="$(mktemp -d /private/tmp/guard-install.XXXXXX)"
trap 'rm -rf "$staging"' EXIT
chmod 0700 "$staging"
cp "$package" "$staging/guard-macos.tar.gz"
if [ -n "$expected" ]; then
  echo "$expected  $staging/guard-macos.tar.gz" | shasum -a 256 -c - >/dev/null
fi
install -d -m 0700 "$staging/package"
tar --no-same-owner -xzf "$staging/guard-macos.tar.gz" -C "$staging/package"

dir="$("$staging/package/guard" identity mac | sed -n 's/^Dir=//p')"
[ -n "$dir" ] || { echo "this package does not say where it installs" >&2; exit 1; }

install -d -o root -g wheel -m 0755 "$dir"
install -o root -g wheel -m 0644 "$config" "$dir/config.json"

"$staging/package/guard" install
