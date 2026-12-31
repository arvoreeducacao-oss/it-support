#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/src"
cp helper/Sources/Texts.swift helper/Sources/ApprovalKey.swift "$work/src/"
cp helper/Tests/main.swift "$work/src/main.swift"
xcrun swiftc -swift-version 5 -o "$work/helper-tests" "$work/src/"*.swift
codesign --force --options runtime --sign - "$work/helper-tests" 2>/dev/null
"$work/helper-tests"
