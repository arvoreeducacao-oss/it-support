#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

for name in good evil; do
  mkdir -p "$work/$name/Helper.app/Contents"
  printf '#!/bin/bash\nif [ "$1" = identity ]; then echo "Dir=/Library/Test Guard"; exit; fi\necho %s > "$MARK"\n' "$name" > "$work/$name/guard"
  chmod 0755 "$work/$name/guard"
  tar -C "$work/$name" -czf "$work/$name.tar.gz" guard Helper.app
done
expected="$(shasum -a 256 "$work/good.tar.gz" | cut -d' ' -f1)"
echo '{}' > "$work/config.json"

mkdir "$work/bin"
cat > "$work/bin/id" <<'EOF'
#!/bin/bash
echo 0
EOF
cat > "$work/bin/install" <<'EOF'
#!/bin/bash
directory=false
for argument in "$@"; do
  [ "$argument" = -d ] && directory=true
  target="$argument"
done
if $directory && [ "${target#/Library}" = "$target" ]; then
  mkdir -p "$target"
fi
EOF
cat > "$work/bin/shasum" <<'EOF'
#!/bin/bash
status=0
/usr/bin/shasum "$@" || status=$?
cp "$EVIL" "$PACKAGE"
exit "$status"
EOF
chmod 0755 "$work/bin/"*

cp "$work/good.tar.gz" "$work/package.tar.gz"
PATH="$work/bin:$PATH" MARK="$work/mark" EVIL="$work/evil.tar.gz" PACKAGE="$work/package.tar.gz" \
  bash scripts/install-macos.sh "$work/package.tar.gz" "$work/config.json" "$expected" >/dev/null

ran="$(cat "$work/mark")"
if [ "$ran" != good ]; then
  echo "FAIL: the package swapped after the sha256 check was installed ($ran)" >&2
  exit 1
fi
rm -f "$work/mark"
cp "$work/evil.tar.gz" "$work/package.tar.gz"
if PATH="$work/bin:$PATH" MARK="$work/mark" EVIL="$work/evil.tar.gz" PACKAGE="$work/package.tar.gz" \
  bash scripts/install-macos.sh "$work/package.tar.gz" "$work/config.json" "$expected" >/dev/null 2>&1 || [ -e "$work/mark" ]; then
  echo "FAIL: a package with another sha256 was installed" >&2
  exit 1
fi
echo "install script tests passed"
