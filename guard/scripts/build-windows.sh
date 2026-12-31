#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
. scripts/brand.sh
version="${GUARD_VERSION:-0.1.1}"
out="dist/windows"
package="$out/package"

rm -rf "$out"
mkdir -p "$package"
identity="$(guard_identity windows)"
pipe="$(guard_value "$identity" SocketPath)"
sed "s/ITSupportGuard\.Helper/$(guard_value "$identity" DaemonLabel).Helper/" helper-windows/app.manifest > "$out/app.manifest"

go run ./scripts/winicon ../assets/it-support-icon.png "$out/app.ico"
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w $guard_ldflags -X main.version=$version" -o "$package/guard.exe" ./cmd/guard
dotnet publish helper-windows/GuardHelper.csproj -c Release -r win-x64 --self-contained \
  -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true -p:DebugType=none \
  -p:GuardVersion="$version" -p:GuardIcon="$PWD/$out/app.ico" -p:GuardManifest="$PWD/$out/app.manifest" \
  -p:GuardName="$GUARD_NAME" -p:GuardProduct="$GUARD_PRODUCT" -p:GuardCompany="$GUARD_COMPANY" \
  -p:GuardApprovalKeyName="$(guard_value "$identity" ApprovalKeyName)" -p:GuardPipeName="${pipe##*\\}" \
  -o "$package/helper"

(cd "$package" && zip -qr ../guard-windows.zip guard.exe helper)
shasum -a 256 "$out/guard-windows.zip"
