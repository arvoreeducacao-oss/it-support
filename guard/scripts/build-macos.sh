#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
. scripts/brand.sh
version="${GUARD_VERSION:-0.1.2}"
out="dist/macos"
package="$out/package"
app="$package/Helper.app"
identity="$(guard_identity mac)"
identifier="$(guard_value "$identity" HelperLabel)"
executable="$(guard_value "$identity" HelperExecutable)"
executable="${executable##*/}"

rm -rf "$out"
mkdir -p "$package" "$app/Contents/MacOS" "$app/Contents/Resources"

export MACOSX_DEPLOYMENT_TARGET=13.0
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -target "$arch-apple-macos13.0" -o "$out/helper-$arch" helper/Sources/*.swift
done

iconset="$out/AppIcon.iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" ../assets/it-support-icon.png --out "$iconset/icon_${size}x${size}.png" >/dev/null
  if [ $((size * 2)) -le 512 ]; then
    sips -z $((size * 2)) $((size * 2)) ../assets/it-support-icon.png --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
  fi
done
iconutil -c icns "$iconset" -o "$app/Contents/Resources/AppIcon.icns"

lipo -create -output "$app/Contents/MacOS/$executable" "$out/helper-arm64" "$out/helper-x86_64"
sed -e "s|@VERSION@|$version|g" -e "s|@HELPER_NAME@|$executable|g" -e "s|@HELPER_ID@|$identifier|g" \
  -e "s|@PRODUCT_NAME@|$GUARD_PRODUCT|g" -e "s|@SOCKET_PATH@|$(guard_value "$identity" SocketPath)|g" helper/Info.plist > "$app/Contents/Info.plist"
codesign --force --options runtime --sign - --identifier "$identifier" "$app"

hashes=()
for arch in arm64 x86_64; do
  hashes+=("cdhash H\"$(codesign -dvvv --arch "$arch" "$app" 2>&1 | sed -n 's/^CDHash=//p')\"")
done
requirement="identifier \"$identifier\" and (${hashes[0]} or ${hashes[1]})"
codesign --verify --strict -R="$requirement" "$app"

for arch in arm64 amd64; do
  clang_arch="$arch"
  [ "$arch" = amd64 ] && clang_arch=x86_64
  CGO_ENABLED=1 GOOS=darwin GOARCH="$arch" CC="xcrun clang -arch $clang_arch" \
    go build -trimpath -ldflags "-s -w $guard_ldflags -X main.version=$version -X 'main.helperRequirement=$requirement'" -o "$out/guard-$arch" ./cmd/guard
done
lipo -create -output "$package/guard" "$out/guard-arm64" "$out/guard-amd64"
codesign --force --options runtime --sign - --identifier "$(guard_value "$identity" DaemonLabel)" "$package/guard"

tar -C "$package" --uid 0 --gid 0 --uname root --gname wheel -czf "$out/guard-macos.tar.gz" guard Helper.app
shasum -a 256 "$out/guard-macos.tar.gz"
