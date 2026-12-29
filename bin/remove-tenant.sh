#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' "用法: $0 <rendered-tenant-dir> [--purge-data] [--dry-run]" >&2
}

if [ "$#" -lt 1 ]; then
  usage
  exit 1
fi

RENDERED_DIR="$1"
shift 1

PURGE_DATA=0
DRY_RUN=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --purge-data)
      PURGE_DATA=1
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
    *)
      printf '未知参数: %s\n' "$1" >&2
      usage
      exit 1
      ;;
  esac
  shift
done

MANIFEST_FILE="${RENDERED_DIR}/host/manifest.env"
if [ ! -f "$MANIFEST_FILE" ]; then
  printf '未找到渲染清单: %s\n' "$MANIFEST_FILE" >&2
  exit 1
fi
if grep -Ev "^[A-Z0-9_]+='[^']*'$|^$" "$MANIFEST_FILE" >/dev/null; then
  printf 'manifest.env 包含非法格式，拒绝执行。\n' >&2
  exit 1
fi

# shellcheck disable=SC1090
. "$MANIFEST_FILE"

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

disable_unit_if_present() {
  local unit="$1"
  if [ "$DRY_RUN" -eq 1 ]; then
    run_cmd systemctl disable --now "$unit"
    return
  fi
  if [ -f "/etc/systemd/system/${unit}" ]; then
    systemctl disable --now "$unit"
  fi
}

if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  printf '请使用 root 权限执行下线脚本（或加 --dry-run 预览操作）。\n' >&2
  exit 1
fi

SERVICES=("${TENANT_ID}-access.service" "${TENANT_ID}-gateway.service")
if [ "${RUNTIME_PRESET:-node-uds}" != "static" ]; then
  SERVICES=("${TENANT_ID}-update.path" "${TENANT_ID}-update.service" "${TENANT_ID}-app.service" "${TENANT_ID}-web.socket" "${TENANT_ID}-web.service" "${SERVICES[@]}")
fi

for unit in "${SERVICES[@]}"; do
  disable_unit_if_present "$unit"
done

if [ "${CADDY_MODE:-directory}" = "directory" ]; then
  CADDY_SITE_FILE="/etc/caddy/agentbay.d/${TENANT_ID}.caddy"
else
  CADDY_SITE_FILE="/etc/caddy/${TENANT_ID}.caddy"
fi
run_cmd rm -f "$CADDY_SITE_FILE"
if [ "$DRY_RUN" -eq 0 ]; then
  if [ -f /etc/caddy/Caddyfile ]; then
    if [ "${CADDY_MODE:-directory}" = "standalone" ]; then
      CADDY_IMPORT="import /etc/caddy/${TENANT_ID}.caddy"
      if grep -Fxq "$CADDY_IMPORT" /etc/caddy/Caddyfile; then
        install -d -o root -g root -m 0755 /etc/caddy/backups
        CADDY_BACKUP="/etc/caddy/backups/pre-${TENANT_ID}-remove-$(date +%Y%m%d%H%M%S)"
        cp -a /etc/caddy/Caddyfile "$CADDY_BACKUP"
        grep -Fxv "$CADDY_IMPORT" /etc/caddy/Caddyfile > /etc/caddy/Caddyfile.agentbay-tmp || true
        mv /etc/caddy/Caddyfile.agentbay-tmp /etc/caddy/Caddyfile
      fi
    fi
    caddy validate --config /etc/caddy/Caddyfile
    systemctl reload caddy
  fi
else
  if [ "${CADDY_MODE:-directory}" = "standalone" ]; then
    printf '[dry-run] remove import /etc/caddy/%s.caddy from /etc/caddy/Caddyfile\n' "$TENANT_ID"
  fi
  printf '[dry-run] caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy\n'
fi

disable_unit_if_present "$DROP_MOUNT_UNIT"
disable_unit_if_present "$DATA_MOUNT_UNIT"

for unit_file in \
  "${SLICE_NAME}" \
  "${DATA_MOUNT_UNIT}" \
  "${DROP_MOUNT_UNIT}" \
  "${TENANT_ID}-app.service" \
  "${TENANT_ID}-web.socket" \
  "${TENANT_ID}-web.service" \
  "${TENANT_ID}-gateway.service" \
  "${TENANT_ID}-access.service" \
  "${TENANT_ID}-update.path" \
  "${TENANT_ID}-update.service"
do
  run_cmd rm -f "/etc/systemd/system/${unit_file}"
done
run_cmd rm -rf "/etc/systemd/system/${TENANT_ID}-app.service.d" "/etc/systemd/system/${TENANT_ID}-update.service.d"
run_cmd systemctl daemon-reload

if [ "$PURGE_DATA" -eq 1 ]; then
  run_cmd rm -rf "$HOST_CONFIG_DIR" "$DATA_MOUNT_DIR"
else
  printf '已保留环回镜像与配置目录（%s 与 %s），如需彻底清除请加 --purge-data。\n' "$HOST_CONFIG_DIR" "$DATA_MOUNT_DIR"
fi

printf '\n项目 %s 已独立下线，未影响其他托管项目或宿主机底座。\n' "$TENANT_ID"
printf '如不再复用，可在防火墙/安全组回收 TCP 端口 %s。\n' "$SFTP_PORT"
