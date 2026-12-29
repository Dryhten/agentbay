#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' "用法: $0 <rendered-tenant-dir> <collaborator-ed25519-pubkey> [--dry-run] [--skip-runsc-wrapper]" >&2
}

if [ "$#" -lt 2 ]; then
  usage
  exit 1
fi

RENDERED_DIR="$1"
PUBKEY_FILE="$2"
shift 2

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

MANIFEST_FILE="${RENDERED_DIR}/host/manifest.env"
if [ ! -f "$MANIFEST_FILE" ]; then
  printf '未找到渲染清单: %s\n' "$MANIFEST_FILE" >&2
  exit 1
fi
if [ ! -f "$PUBKEY_FILE" ]; then
  printf '未找到协作者公钥文件: %s\n' "$PUBKEY_FILE" >&2
  exit 1
fi

if grep -Ev "^[A-Z0-9_]+='[^']*'$|^$" "$MANIFEST_FILE" >/dev/null; then
  printf 'manifest.env 包含非法格式，拒绝执行。\n' >&2
  exit 1
fi

PUBKEY_LINE_COUNT=$(grep -c '[^[:space:]]' "$PUBKEY_FILE")
if [ "$PUBKEY_LINE_COUNT" -ne 1 ]; then
  printf '公钥文件必须仅包含一行 Ed25519 公钥，实际非空行数: %s\n' "$PUBKEY_LINE_COUNT" >&2
  exit 1
fi
PUBKEY_CONTENT=$(grep -m 1 '[^[:space:]]' "$PUBKEY_FILE")
case "$PUBKEY_CONTENT" in
  ssh-ed25519\ *)
    ;;
  *)
    printf '仅允许 ssh-ed25519 公钥（切勿传入私钥文件）。\n' >&2
    exit 1
    ;;
esac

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

ensure_group() {
  local group_name="$1"
  local expected_gid="$2"
  if [ "$DRY_RUN" -eq 1 ] && ! command -v getent >/dev/null 2>&1; then
    run_cmd groupadd -g "$expected_gid" "$group_name"
    return
  fi
  if getent group "$group_name" >/dev/null 2>&1; then
    local actual_gid
    actual_gid=$(getent group "$group_name" | cut -d: -f3)
    if [ "$actual_gid" != "$expected_gid" ]; then
      printf '组 %s 已存在但 GID 不匹配（期望 %s，实际 %s）。\n' "$group_name" "$expected_gid" "$actual_gid" >&2
      exit 1
    fi
  elif getent group "$expected_gid" >/dev/null 2>&1; then
    printf 'GID %s 已被其他系统组占用。\n' "$expected_gid" >&2
    exit 1
  else
    run_cmd groupadd -g "$expected_gid" "$group_name"
  fi
}

ensure_user() {
  local user_name="$1"
  local expected_uid="$2"
  local expected_gid="$3"
  if [ "$DRY_RUN" -eq 1 ] && ! command -v getent >/dev/null 2>&1; then
    run_cmd useradd -u "$expected_uid" -g "$expected_gid" -M -s /usr/sbin/nologin "$user_name"
    return
  fi
  if getent passwd "$user_name" >/dev/null 2>&1; then
    local actual_uid actual_gid
    actual_uid=$(getent passwd "$user_name" | cut -d: -f3)
    actual_gid=$(getent passwd "$user_name" | cut -d: -f4)
    if [ "$actual_uid" != "$expected_uid" ] || [ "$actual_gid" != "$expected_gid" ]; then
      printf '用户 %s 已存在但 UID/GID 不匹配（期望 %s:%s，实际 %s:%s）。\n' "$user_name" "$expected_uid" "$expected_gid" "$actual_uid" "$actual_gid" >&2
      exit 1
    fi
  elif getent passwd "$expected_uid" >/dev/null 2>&1; then
    printf 'UID %s 已被其他系统用户占用。\n' "$expected_uid" >&2
    exit 1
  else
    run_cmd useradd -u "$expected_uid" -g "$expected_gid" -M -s /usr/sbin/nologin "$user_name"
  fi
}

if [ "$DRY_RUN" -eq 0 ]; then
  if [ "$(id -u)" -ne 0 ]; then
    printf '请使用 root 权限执行安装脚本（或加 --dry-run 预览操作）。\n' >&2
    exit 1
  fi
  REQUIRED_BINS=(nginx sshd caddy mkfs.ext4 truncate systemctl ssh-keygen install mountpoint getent)
  if [ "${RUNTIME_PRESET:-node-uds}" != "static" ]; then
    REQUIRED_BINS+=(docker)
  fi
  for cmd in "${REQUIRED_BINS[@]}"; do
    require_bin "$cmd"
  done
  if [ "${RUNTIME_PRESET:-node-uds}" != "static" ]; then
    if [ ! -x "$RUNSC_BINARY" ]; then
      printf '未找到可执行的 runsc 二进制: %s\n' "$RUNSC_BINARY" >&2
      exit 1
    fi
    if ! docker image inspect "$APP_IMAGE" >/dev/null 2>&1; then
      printf '宿主机尚未预拉取固定镜像 %s，请先执行 docker pull。\n' "$APP_IMAGE" >&2
      exit 1
    fi
    if [ "${DB_MODE:-sqlite}" = "sqlite" ] && [ "${DB_EXCHANGE_IMAGE:-}" != "$APP_IMAGE" ]; then
      if [ -z "${DB_EXCHANGE_IMAGE:-}" ]; then
        printf 'SQLite 维护模式缺少 DB_EXCHANGE_IMAGE。\n' >&2
        exit 1
      fi
      if ! docker image inspect "$DB_EXCHANGE_IMAGE" >/dev/null 2>&1; then
        printf '宿主机尚未预拉取数据库维护镜像 %s，请先执行 docker pull。\n' "$DB_EXCHANGE_IMAGE" >&2
        exit 1
      fi
    fi
  fi
  case "${SLICE_NAME:-}" in
    agentbay-*)
      if [ ! -f /etc/systemd/system/agentbay.slice ]; then
        printf '未找到 /etc/systemd/system/agentbay.slice，请先执行 agentbay host-init。\n' >&2
        exit 1
      fi
      ;;
  esac
fi

IS_STATIC=0
if [ "${RUNTIME_PRESET:-node-uds}" = "static" ]; then
  IS_STATIC=1
fi
HAS_SQLITE=0
if [ "${DB_MODE:-sqlite}" = "sqlite" ]; then
  HAS_SQLITE=1
fi

APP_USER="${TENANT_ID}-app"
ensure_group "$APP_USER" "$APP_GID"
ensure_user "$APP_USER" "$APP_UID" "$APP_GID"
ensure_group "$SFTP_USER" "$SFTP_GID"
ensure_user "$SFTP_USER" "$SFTP_UID" "$SFTP_GID"

if [ "$IS_STATIC" -eq 0 ] && [ "$SKIP_RUNSC_WRAPPER" -eq 0 ] && [ -f "${RENDERED_DIR}/host/usr/local/bin/runsc" ]; then
  run_cmd install -o root -g root -m 0755 "${RENDERED_DIR}/host/usr/local/bin/runsc" /usr/local/bin/runsc
fi

run_cmd install -d -o root -g root -m 0755 "$HOST_CONFIG_DIR" "$DATA_MOUNT_DIR"
run_cmd install -o root -g root -m 0644 "${RENDERED_DIR}/host/config/gateway.conf" "${HOST_CONFIG_DIR}/gateway.conf"
run_cmd install -o root -g root -m 0644 "${RENDERED_DIR}/host/config/sshd_config" "${HOST_CONFIG_DIR}/sshd_config"
if [ "$HAS_SQLITE" -eq 1 ]; then
  run_cmd install -o root -g root -m 0755 "${RENDERED_DIR}/host/config/db-exchange.sh" "${HOST_CONFIG_DIR}/db-exchange.sh"
  run_cmd install -o root -g root -m 0644 "${RENDERED_DIR}/host/config/db-exchange.js" "${HOST_CONFIG_DIR}/db-exchange.js"
fi

if [ ! -f "${HOST_CONFIG_DIR}/data.img" ]; then
  run_cmd truncate -s "$DATA_IMAGE_SIZE" "${HOST_CONFIG_DIR}/data.img"
  run_cmd chmod 0600 "${HOST_CONFIG_DIR}/data.img"
  run_cmd mkfs.ext4 -F "${HOST_CONFIG_DIR}/data.img"
fi

UNIT_FILES=(
  "${SLICE_NAME}" \
  "${DATA_MOUNT_UNIT}" \
  "${DROP_MOUNT_UNIT}" \
  "${TENANT_ID}-gateway.service" \
  "${TENANT_ID}-access.service"
)
if [ "$IS_STATIC" -eq 0 ]; then
  UNIT_FILES+=(
    "${TENANT_ID}-app.service"
    "${TENANT_ID}-web.socket"
    "${TENANT_ID}-web.service"
    "${TENANT_ID}-update.path"
    "${TENANT_ID}-update.service"
  )
fi
for unit_file in "${UNIT_FILES[@]}"; do
  run_cmd install -o root -g root -m 0644 "${RENDERED_DIR}/host/etc/systemd/system/${unit_file}" "/etc/systemd/system/${unit_file}"
done
if [ "$IS_STATIC" -eq 0 ]; then
  run_cmd install -d -o root -g root -m 0755 "/etc/systemd/system/${TENANT_ID}-app.service.d"
  run_cmd install -o root -g root -m 0644 "${RENDERED_DIR}/host/etc/systemd/system/${TENANT_ID}-app.service.d/ready.conf" "/etc/systemd/system/${TENANT_ID}-app.service.d/ready.conf"
  if [ "$HAS_SQLITE" -eq 1 ]; then
    run_cmd install -d -o root -g root -m 0755 "/etc/systemd/system/${TENANT_ID}-update.service.d"
    run_cmd install -o root -g root -m 0644 "${RENDERED_DIR}/host/etc/systemd/system/${TENANT_ID}-update.service.d/exchange.conf" "/etc/systemd/system/${TENANT_ID}-update.service.d/exchange.conf"
  fi
fi

run_cmd systemctl daemon-reload
run_cmd systemctl enable --now "$DATA_MOUNT_UNIT"

if [ ! -f "${DATA_MOUNT_DIR}/drop.img" ]; then
  run_cmd truncate -s "$DROP_IMAGE_SIZE" "${DATA_MOUNT_DIR}/drop.img"
  run_cmd chmod 0600 "${DATA_MOUNT_DIR}/drop.img"
  run_cmd mkfs.ext4 -F "${DATA_MOUNT_DIR}/drop.img"
fi

run_cmd install -d -o root -g root -m 0755 "$DROP_MOUNT_DIR"
run_cmd systemctl enable --now "$DROP_MOUNT_UNIT"

run_cmd chown root:root "$DATA_MOUNT_DIR"
run_cmd chmod 0755 "$DATA_MOUNT_DIR"
if [ "$IS_STATIC" -eq 0 ]; then
  run_cmd install -d -o "$APP_UID" -g "$APP_GID" -m 0700 "${DATA_MOUNT_DIR}/data" "${DATA_MOUNT_DIR}/snapshots"
  run_cmd install -d -o "$APP_UID" -g "$APP_GID" -m 0750 "${DATA_MOUNT_DIR}/socket"
fi
run_cmd chown root:root "$DROP_MOUNT_DIR"
run_cmd chmod 0755 "$DROP_MOUNT_DIR"
run_cmd install -d -o "$SFTP_UID" -g "$SFTP_GID" -m 0755 "${DROP_MOUNT_DIR}/code"
if [ "$IS_STATIC" -eq 0 ]; then
  run_cmd install -d -o "$SFTP_UID" -g "$SFTP_GID" -m 0755 "${DROP_MOUNT_DIR}/publish"
fi
if [ "$HAS_SQLITE" -eq 1 ]; then
  run_cmd install -d -o root -g root -m 0755 "${DROP_MOUNT_DIR}/db"
  run_cmd install -d -o "$SFTP_UID" -g "$APP_GID" -m 2770 "${DROP_MOUNT_DIR}/db/in"
  run_cmd install -d -o "$APP_UID" -g "$SFTP_GID" -m 2750 "${DROP_MOUNT_DIR}/db/out"
fi

if [ ! -f "${HOST_CONFIG_DIR}/host_ed25519" ]; then
  run_cmd ssh-keygen -t ed25519 -N '' -f "${HOST_CONFIG_DIR}/host_ed25519"
  run_cmd chmod 0600 "${HOST_CONFIG_DIR}/host_ed25519"
fi
run_cmd install -o root -g root -m 0644 "$PUBKEY_FILE" "${HOST_CONFIG_DIR}/authorized_keys"

if [ "$DRY_RUN" -eq 0 ]; then
  HOST_PUB_KEY=$(awk '{print $1 " " $2}' "${HOST_CONFIG_DIR}/host_ed25519.pub")
  printf '[%s]:%s %s\n' "$PUBLIC_IPV4" "$SFTP_PORT" "$HOST_PUB_KEY" > "${RENDERED_DIR}/client/known_hosts"
  chmod 0644 "${RENDERED_DIR}/client/known_hosts"
else
  printf '[dry-run] write known_hosts -> %s/client/known_hosts\n' "$RENDERED_DIR"
fi

if [ "${CADDY_MODE:-directory}" = "directory" ]; then
  CADDY_SOURCE="${RENDERED_DIR}/host/etc/caddy/agentbay.d/${TENANT_ID}.caddy"
  CADDY_TARGET="/etc/caddy/agentbay.d/${TENANT_ID}.caddy"
  CADDY_IMPORT='import /etc/caddy/agentbay.d/*.caddy'
  run_cmd install -d -o root -g root -m 0755 /etc/caddy/agentbay.d
else
  CADDY_SOURCE="${RENDERED_DIR}/host/etc/caddy/${TENANT_ID}.caddy"
  CADDY_TARGET="/etc/caddy/${TENANT_ID}.caddy"
  CADDY_IMPORT="import /etc/caddy/${TENANT_ID}.caddy"
fi

CADDY_SITE_BACKUP=""
if [ "$DRY_RUN" -eq 0 ] && [ -f "$CADDY_TARGET" ]; then
  install -d -o root -g root -m 0755 /etc/caddy/backups
  CADDY_SITE_BACKUP="/etc/caddy/backups/pre-${TENANT_ID}-site-$(date +%Y%m%d%H%M%S)"
  cp -a "$CADDY_TARGET" "$CADDY_SITE_BACKUP"
fi
run_cmd install -o root -g root -m 0644 "$CADDY_SOURCE" "$CADDY_TARGET"

if [ "$DRY_RUN" -eq 0 ]; then
  if [ ! -f /etc/caddy/Caddyfile ]; then
    printf '未找到 /etc/caddy/Caddyfile，请先配置宿主机 Caddy。\n' >&2
    exit 1
  fi
  CADDY_BACKUP=""
  if ! grep -Fxq "$CADDY_IMPORT" /etc/caddy/Caddyfile; then
    install -d -o root -g root -m 0755 /etc/caddy/backups
    CADDY_BACKUP="/etc/caddy/backups/pre-${TENANT_ID}-$(date +%Y%m%d%H%M%S)"
    cp -a /etc/caddy/Caddyfile "$CADDY_BACKUP"
    printf '\n%s\n' "$CADDY_IMPORT" >> /etc/caddy/Caddyfile
  fi
  if ! caddy validate --config /etc/caddy/Caddyfile; then
    if [ -n "$CADDY_SITE_BACKUP" ]; then
      cp -a "$CADDY_SITE_BACKUP" "$CADDY_TARGET"
    else
      rm -f "$CADDY_TARGET"
    fi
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

ENABLE_UNITS=("${TENANT_ID}-gateway.service" "${TENANT_ID}-access.service")
if [ "$IS_STATIC" -eq 0 ]; then
  ENABLE_UNITS=("${TENANT_ID}-web.socket" "${TENANT_ID}-update.path" "${ENABLE_UNITS[@]}")
fi
run_cmd systemctl enable --now "${ENABLE_UNITS[@]}"

printf '\n项目 %s（%s / db=%s）基础环境已就绪。\n' "$TENANT_ID" "${RUNTIME_PRESET:-node-uds}" "${DB_MODE:-sqlite}"
printf '下一步：\n'
if [ "$IS_STATIC" -eq 1 ]; then
  printf '  1. 将静态站点文件放入 %s/code（属主 %s:%s）。\n' "$DROP_MOUNT_DIR" "$SFTP_UID" "$SFTP_GID"
  printf '  2. 将 %s/client/ 目录（含已生成的 known_hosts）交付给协作者或其 AI。\n' "$RENDERED_DIR"
else
  if [ "$HAS_SQLITE" -eq 1 ]; then
    printf '  1. 将初始应用代码放入 %s/code（属主 %s:%s），并初始化 %s/data/%s（属主 %s:%s）。\n' \
      "$DROP_MOUNT_DIR" "$SFTP_UID" "$SFTP_GID" "$DATA_MOUNT_DIR" "$DB_FILENAME" "$APP_UID" "$APP_GID"
  else
    printf '  1. 将初始应用代码放入 %s/code（属主 %s:%s）。\n' "$DROP_MOUNT_DIR" "$SFTP_UID" "$SFTP_GID"
  fi
  printf '  2. 启动应用沙箱：systemctl enable --now %s-app.service\n' "$TENANT_ID"
  printf '  3. 将 %s/client/ 目录（含已生成的 known_hosts）交付给协作者或其 AI。\n' "$RENDERED_DIR"
fi
