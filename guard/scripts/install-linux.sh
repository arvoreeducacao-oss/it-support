#!/bin/bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: install-linux.sh <guard-linux.tar.gz> <config.json> <sha256>" >&2
  exit 2
fi
if [ "$(id -u)" != 0 ]; then
  echo "run this as root" >&2
  exit 1
fi

package="$1"
config="$2"
expected="$3"

case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *)
    echo "this computer's processor is not supported" >&2
    exit 1
    ;;
esac

umask 077
staging="$(mktemp -d /opt/guard-install.XXXXXX)"
trap 'rm -rf "$staging"' EXIT
chmod 0700 "$staging"
cp "$package" "$staging/guard-linux.tar.gz"
echo "$expected  $staging/guard-linux.tar.gz" | sha256sum -c - >/dev/null
install -d -m 0700 "$staging/package"
tar --no-same-owner -xzf "$staging/guard-linux.tar.gz" -C "$staging/package"

dir="$("$staging/package/$arch/guard" identity linux | sed -n 's/^Dir=//p')"
[ -n "$dir" ] || { echo "this package does not say where it installs" >&2; exit 1; }

install -d -o root -g root -m 0700 "$dir"
install -o root -g root -m 0600 "$config" "$dir/config.json"

"$staging/package/$arch/guard" install
