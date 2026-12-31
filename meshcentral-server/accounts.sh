#!/bin/sh
set -eu

: "${MESH_ADMIN_USER:?MESH_ADMIN_USER is required}"
: "${MESH_ADMIN_PASSWORD:?MESH_ADMIN_PASSWORD is required}"
: "${MESH_BOT_USER:?MESH_BOT_USER is required}"
: "${MESH_BOT_PASSWORD:?MESH_BOT_PASSWORD is required}"
: "${MESH_SCREEN_USER:?MESH_SCREEN_USER is required}"
: "${MESH_SCREEN_PASSWORD:?MESH_SCREEN_PASSWORD is required}"

data_dir="${MESH_DATA_DIR:-/data}"
config_source="${MESH_CONFIG_FILE:-/etc/meshcentral/config.json}"
config_file="${TMPDIR:-/tmp}/meshcentral-accounts-config.json"

mkdir -p "$data_dir/meshcentral-data" "$data_dir/meshcentral-files" "$data_dir/meshcentral-backups"
node render-config.js "$config_source" "$config_file" --accounts

meshcentral() {
  node node_modules/meshcentral \
    --datapath "$data_dir/meshcentral-data" \
    --filespath "$data_dir/meshcentral-files" \
    --configfile "$config_file" \
    "$@"
}

ensure_account() {
  MESHCENTRAL_PASS="$2" meshcentral --createaccount "$1"
}

ensure_account "$MESH_ADMIN_USER" "$MESH_ADMIN_PASSWORD"
meshcentral --adminaccount "$MESH_ADMIN_USER"
ensure_account "$MESH_BOT_USER" "$MESH_BOT_PASSWORD"
MESHCENTRAL_PASS="$MESH_SCREEN_PASSWORD" meshcentral --createaccount "$MESH_SCREEN_USER" --name "${MESH_SCREEN_NAME:-IT Support}"

rm -f "$config_file"
echo "accounts ready"
