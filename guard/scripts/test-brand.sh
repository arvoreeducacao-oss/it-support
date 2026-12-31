#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."

export GUARD_NAME="Northwind Access Guard"
export GUARD_ID="com.example.northwind.guard"
export GUARD_PRODUCT="Northwind Access"
export GUARD_HELPER_NAME="Northwind Help"
export GUARD_COMPANY="Northwind Traders"
export GUARD_AGENT_NAME="NorthwindAgent"

fail() {
  echo "$1" >&2
  exit 1
}

expected() {
  printf '%s\n' "Name=Northwind Access Guard" "Product=Northwind Access" "Company=Northwind Traders"
  case "$1" in
    mac)
      printf '%s\n' \
        "HelperExecutable=/Library/Application Support/Northwind Access Guard/Helper.app/Contents/MacOS/Northwind Help" \
        "SocketPath=/var/run/northwind-access-guard/helper.sock" \
        "DaemonLabel=com.example.northwind.guard"
      ;;
    windows)
      printf '%s\n' \
        'BinaryPath=C:\Program Files\Northwind Access Guard\guard.exe' \
        'SocketPath=\\.\pipe\northwind-access-guard-helper' \
        "DaemonLabel=NorthwindAccessGuard" \
        "ApprovalKeyName=NorthwindAccessGuardApproval" \
        "AgentNames=MeshAgent.exe,NorthwindAgent.exe"
      ;;
    linux)
      printf '%s\n' \
        "BinaryPath=/opt/northwind-access-guard/guard" \
        "DaemonLabel=northwind-access-guard.service" \
        "PolkitAction=com.example.northwind.guard.approve"
      ;;
  esac
}

read_guard() {
  local system identity line
  for system in mac windows linux; do
    identity="$("$1" identity "$system")"
    while IFS= read -r line; do
      grep -Fxq -- "$line" <<< "$identity" || fail "$1 identity $system has no line $line, it printed:
$identity"
    done <<< "$(expected "$system")"
    if grep -Eiq 'it.?support' <<< "$identity"; then
      fail "$1 identity $system still has a default name, it printed:
$identity"
    fi
  done
  echo "$1 has the names it was built with"
}

case "${1:-}" in
  linux)
    bash scripts/build-linux.sh
    read_guard dist/linux/package/amd64/guard
    usage="$(dist/linux/package/amd64/guard-helper -h 2>&1)"
    grep -Fq '"/run/northwind-access-guard/helper.sock"' <<< "$usage" || fail "the Linux helper looks for another socket: $usage"
    ;;
  macos)
    bash scripts/build-macos.sh
    read_guard dist/macos/package/guard
    test -x "dist/macos/package/Helper.app/Contents/MacOS/Northwind Help" || fail "the macOS helper has another name"
    ;;
  windows)
    bash scripts/build-windows.sh
    grep -Fq 'name="NorthwindAccessGuard.Helper"' dist/windows/app.manifest || fail "the Windows helper has another name"
    ;;
  read)
    read_guard "$2"
    ;;
  *)
    fail "usage: test-brand.sh linux | macos | windows | read <guard binary>"
    ;;
esac
