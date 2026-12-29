#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' "用法: $0 <rendered-host-base-dir> [--dry-run] [--skip-runsc-wrapper]" >&2
}

if [ "$#" -lt 1 ]; then
  usage
  exit 1
fi

HOST_BASE_DIR="$1"
shift 1

DRY_RUN=0
SKIP_RUNSC_WRAPPER=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    --skip-runsc-wrapper)
      SKIP_RUNSC_WRAPPER=1
      ;;
    *)
      printf '未知参数: %s\n' "$1" >&2
      usage
      exit 1
      ;;
  esac
  shift
done

MANIFEST_FILE="${HOST_BASE_DIR}/manifest.env"
if [ ! -f "$MANIFEST_FILE" ]; then
  printf '未找到底座清单: %s\n' "$MANIFEST_FILE" >&2
  exit 1
fi
if grep -Ev "^[A-Z0-9_]+='[^']*'$|^$" "$MANIFEST_FILE" >/dev/null; then
  printf '底座 manifest.env 包含非法格式，拒绝执行。\n' >&2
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

require_bin() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf '缺少宿主机依赖命令: %s\n' "$1" >&2
    exit 1
  fi
}

if [ "$DRY_RUN" -eq 0 ]; then
  if [ "$(id -u)" -ne 0 ]; then
    printf '请使用 root 权限执行底座初始化（或加 --dry-run 预览操作）。\n' >&2
    exit 1
  fi
  for cmd in systemctl caddy install; do
    require_bin "$cmd"
  done
  if [ "$SKIP_RUNSC_WRAPPER" -eq 0 ] && [ ! -x "$RUNSC_BINARY" ]; then
    printf '未找到可执行的 runsc 二进制: %s\n' "$RUNSC_BINARY" >&2
    exit 1
  fi
fi

if [ "$SKIP_RUNSC_WRAPPER" -eq 0 ]; then
  run_cmd install -o root -g root -m 0755 "${HOST_BASE_DIR}/usr/local/bin/runsc" /usr/local/bin/runsc
fi

run_cmd install -o root -g root -m 0644 "${HOST_BASE_DIR}/etc/systemd/system/agentbay.slice" /etc/systemd/system/agentbay.slice
run_cmd systemctl daemon-reload

run_cmd install -d -o root -g root -m 0755 /etc/caddy/agentbay.d
CADDY_IMPORT='import /etc/caddy/agentbay.d/*.caddy'
if [ "$DRY_RUN" -eq 0 ]; then
  if [ ! -f /etc/caddy/Caddyfile ]; then
    printf '未找到 /etc/caddy/Caddyfile，请先配置宿主机 Caddy。\n' >&2
    exit 1
  fi
  CADDY_BACKUP=""
  if ! grep -Fxq "$CADDY_IMPORT" /etc/caddy/Caddyfile; then
    install -d -o root -g root -m 0755 /etc/caddy/backups
    CADDY_BACKUP="/etc/caddy/backups/pre-agentbay-host-$(date +%Y%m%d%H%M%S)"
    cp -a /etc/caddy/Caddyfile "$CADDY_BACKUP"
    printf '\n%s\n' "$CADDY_IMPORT" >> /etc/caddy/Caddyfile
  fi
  if ! caddy validate --config /etc/caddy/Caddyfile; then
    if [ -n "$CADDY_BACKUP" ]; then
      cp -a "$CADDY_BACKUP" /etc/caddy/Caddyfile
      printf 'Caddyfile 校验失败，已自动回滚至 %s。\n' "$CADDY_BACKUP" >&2
    fi
    exit 1
  fi
  systemctl reload caddy
else
  printf "[dry-run] ensure '%s' in /etc/caddy/Caddyfile, validate and reload caddy\n" "$CADDY_IMPORT"
fi

printf '\nAgentBay 宿主机底座已初始化完成（总配额 agentbay.slice + /etc/caddy/agentbay.d/*.caddy）。\n'
printf '后续新增或下线项目不再修改主 /etc/caddy/Caddyfile。\n'
