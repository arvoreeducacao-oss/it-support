#!/usr/bin/env bash
set -euo pipefail

UPSTREAM_REPO="https://github.com/Ylianst/MeshCentralAndroidAgent.git"
UPSTREAM_COMMIT="5ba4560f749447afa4b90d52fc52f394c3c8ff40"
PATCHES="support-commands close-capture-request string-resources system-bars stop-sharing-button remove-firebase managed-device server-pin"

here="$(cd "$(dirname "$0")" && pwd)"
variant="${1:-debug}"
case "$variant" in
  debug) task="assembleDebug" ;;
  release) task="assembleRelease" ;;
  *) echo "usage: $0 [debug|release]" >&2; exit 2 ;;
esac

app_id="${APP_ID:-org.example.itsupport}"
app_name="${APP_NAME:-IT Support}"
organization_name="${ORGANIZATION_NAME:-Your organization}"
if ! printf '%s' "$app_id" | grep -Eqx '[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+'; then
  echo "APP_ID must be an Android package name such as com.example.support, not '$app_id'" >&2
  exit 2
fi
case "$app_name" in
  ""|*$'\n'*) echo "APP_NAME must be one line of text" >&2; exit 2 ;;
esac
case "$organization_name" in
  ""|*$'\n'*) echo "ORGANIZATION_NAME must be one line of text" >&2; exit 2 ;;
esac

: "${ANDROID_HOME:?set ANDROID_HOME to the Android SDK}"
: "${JAVA_HOME:?set JAVA_HOME to a JDK 17}"

android_string() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e "s/'/\\\\'/g" -e 's/"/\\"/g' -e 's/^[@?]/\\&/' \
    -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

sed_replacement() {
  printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g'
}

replace_line() {
  local file="$1" from="$2" to="$3"
  sed -i.bak "s|$(printf '%s' "$from" | sed -e 's/[][\.*^$|]/\\&/g')|$(sed_replacement "$to")|" "$file"
  rm -f "$file.bak"
  if ! grep -qF -- "$to" "$file"; then
    echo "could not set '$to' in $file" >&2
    exit 1
  fi
}

src="$here/build/src"
rm -rf "$src"
mkdir -p "$here/build"
git clone --quiet "$UPSTREAM_REPO" "$src"
git -C "$src" checkout --quiet "$UPSTREAM_COMMIT"
cp -R "$here/overlay/." "$src/"
if [ -n "${ALLOWED_SERVER_HOSTS:-}" ]; then
  hosts=""
  IFS=',' read -r -a requested_hosts <<<"$ALLOWED_SERVER_HOSTS"
  for host in "${requested_hosts[@]}"; do
    if ! printf '%s' "$host" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$'; then
      echo "ALLOWED_SERVER_HOSTS has an invalid host: $host" >&2
      exit 2
    fi
    hosts="$hosts${hosts:+, }\"$host\""
  done
  printf 'package com.meshcentral.agent\n\nobject ServerPinConfig {\n    val HOSTS: Set<String> = setOf(%s)\n}\n' "$hosts" > "$src/app/src/main/java/com/meshcentral/agent/ServerPinConfig.kt"
  echo "pairing only with: $ALLOWED_SERVER_HOSTS" >&2
fi
rm "$src/app/google-services.json" "$src/app/src/main/java/com/meshcentral/agent/MeshFirebaseMessagingService.kt"
for patch in $PATCHES; do
  git -C "$src" apply "$here/patches/$patch.patch"
done
replace_line "$src/app/build.gradle" \
  'applicationId "com.meshcentral.agent2"' \
  "applicationId \"$app_id\""
replace_line "$src/app/src/main/res/values/strings.xml" \
  '<string name="app_name" translatable="false">IT Support</string>' \
  "<string name=\"app_name\" translatable=\"false\">$(android_string "$app_name")</string>"
replace_line "$src/app/src/main/res/values/support_managed.xml" \
  '<string name="managed_organization" translatable="false">Your organization</string>' \
  "<string name=\"managed_organization\" translatable=\"false\">$(android_string "$organization_name")</string>"
echo "sdk.dir=$ANDROID_HOME" > "$src/local.properties"

(cd "$src" && sh ./gradlew --no-daemon --quiet "$task")

cp "$src/app/build/outputs/apk/$variant/app-$variant.apk" "$here/build/it-support-$variant.apk"
echo "$here/build/it-support-$variant.apk"
