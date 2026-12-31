#!/bin/sh
set -eu

: "${MESH_ADMIN_USER:?MESH_ADMIN_USER is required}"
: "${MESH_BOT_USER:?MESH_BOT_USER is required}"
: "${MESH_SCREEN_USER:?MESH_SCREEN_USER is required}"

for secret in MESH_ADMIN_PASSWORD MESH_BOT_PASSWORD MESH_SCREEN_PASSWORD; do
  if [ -n "$(printenv "$secret" || true)" ]; then
    echo "$secret reached the running container; account passwords belong only to the accounts init container" >&2
    exit 1
  fi
done

data_dir="${MESH_DATA_DIR:-/data}"
config_source="${MESH_CONFIG_FILE:-/etc/meshcentral/config.json}"
config_file="${TMPDIR:-/tmp}/meshcentral-config.json"

mkdir -p "$data_dir/meshcentral-data" "$data_dir/meshcentral-files" "$data_dir/meshcentral-backups"
node render-config.js "$config_source" "$config_file"
node node_modules/meshcentral/signed-gate.js check

meshcentral() {
  node node_modules/meshcentral \
    --datapath "$data_dir/meshcentral-data" \
    --filespath "$data_dir/meshcentral-files" \
    --configfile "$config_file" \
    "$@"
}

users="$(meshcentral --showusers)"
for user in "$MESH_ADMIN_USER" "$MESH_BOT_USER" "$MESH_SCREEN_USER"; do
  user_id="user//$(printf '%s' "$user" | tr '[:upper:]' '[:lower:]')"
  case "$users" in
    *"\"_id\": \"$user_id\""*) ;;
    *)
      echo "account $user is missing; the accounts init container must run first. Refusing to start an open server" >&2
      exit 1
      ;;
  esac
done
unset users

admin_token="$(meshcentral --logintoken "user//$(printf '%s' "$MESH_ADMIN_USER" | tr '[:upper:]' '[:lower:]')" | tail -n 1)"
MESH_BOOTSTRAP_TOKEN="$admin_token" env -u MESH_BACKUP_ZIP_PASSWORD node bootstrap.js &
unset admin_token

exec env -u MESH_BACKUP_ZIP_PASSWORD \
  node node_modules/meshcentral \
  --datapath "$data_dir/meshcentral-data" \
  --filespath "$data_dir/meshcentral-files" \
  --configfile "$config_file"
