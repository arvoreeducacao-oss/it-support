#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

for name in good evil; do
  for arch in amd64 arm64; do
    mkdir -p "$work/$name/$arch"
    printf '#!/bin/bash\nif [ "$1" = identity ]; then echo "Dir=/var/lib/test-guard"; exit; fi\necho %s > "$MARK"\n' "$name" > "$work/$name/$arch/guard"
    chmod 0755 "$work/$name/$arch/guard"
  done
  tar -C "$work/$name" -czf "$work/$name.tar.gz" amd64 arm64
done
if command -v sha256sum >/dev/null; then
  checksum="$(command -v sha256sum)"
else
  checksum="$(command -v shasum) -a 256"
fi
expected="$($checksum "$work/good.tar.gz" | cut -d' ' -f1)"
echo '{}' > "$work/config.json"

mkdir "$work/bin" "$work/staging"
cat > "$work/bin/id" <<'EOF'
#!/bin/bash
echo 0
EOF
cat > "$work/bin/mktemp" <<EOF
#!/bin/bash
mkdir -p "$work/staging/one"
echo "$work/staging/one"
EOF
cat > "$work/bin/install" <<'EOF'
#!/bin/bash
directory=false
for argument in "$@"; do
  [ "$argument" = -d ] && directory=true
  target="$argument"
done
if $directory && [ "$target" != /var/lib/test-guard ]; then
  mkdir -p "$target"
fi
EOF
cat > "$work/bin/sha256sum" <<EOF
#!/bin/bash
status=0
$checksum "\$@" || status=\$?
cp "\$EVIL" "\$PACKAGE"
exit "\$status"
EOF
chmod 0755 "$work/bin/"*

run() {
  PATH="$work/bin:$PATH" MARK="$work/mark" EVIL="$work/evil.tar.gz" PACKAGE="$work/package.tar.gz" \
    bash scripts/install-linux.sh "$@"
}

cp "$work/good.tar.gz" "$work/package.tar.gz"
run "$work/package.tar.gz" "$work/config.json" "$expected" >/dev/null
ran="$(cat "$work/mark")"
if [ "$ran" != good ]; then
  echo "FAIL: the package swapped after the sha256 check was installed ($ran)" >&2
  exit 1
fi

rm -f "$work/mark"
cp "$work/evil.tar.gz" "$work/package.tar.gz"
if run "$work/package.tar.gz" "$work/config.json" "$expected" >/dev/null 2>&1 || [ -e "$work/mark" ]; then
  echo "FAIL: a package with another sha256 was installed" >&2
  exit 1
fi

rm -f "$work/mark"
cp "$work/good.tar.gz" "$work/package.tar.gz"
if run "$work/package.tar.gz" "$work/config.json" >/dev/null 2>&1 || [ -e "$work/mark" ]; then
  echo "FAIL: a package was installed with no sha256 to check" >&2
  exit 1
fi
echo "install script tests passed"
