# 宿主机初始化与运维手册

## 1. 宿主机前置条件

- Ubuntu 24.04 LTS（或兼容 systemd 的现代 Linux 发行版）
- Docker（已拉取目标固定摘要镜像，确保 `--pull=never` 可用）
- Google gVisor（将原始 `runsc` 放在 `RUNSC_BINARY`，安装 `containerd-shim-runsc-v1` 至 `/usr/local/bin/`，并在 `/etc/docker/daemon.json` 注册 `io.containerd.runsc.v1` 运行时，不动默认 `runc`）
- Caddy（作为公网 HTTPS 入口）与 Nginx（仅用于独立受限回环网关，无需启用系统默认 `nginx.service`）
- OpenSSH Server（用于启动独立 `sshd` 实例）

### Docker 注册 gVisor 运行时参考

在 `/etc/docker/daemon.json` 中增加运行时条目（合并到已有配置，不覆盖默认运行时）：

```json
{
  "runtimes": {
    "io.containerd.runsc.v1": {
      "runtimeType": "io.containerd.runsc.v1"
    }
  }
}
```

注意：渲染产出的 `/usr/local/bin/runsc` 封装脚本为宿主机全局生效，会影响所有使用 `io.containerd.runsc.v1` 的容器（不影响默认 `runc`）。多租户场景可在第二个租户执行安装时传入 `--skip-runsc-wrapper`。

## 2. 初始化单个租户

### 方式 A：多项目统一 CLI（推荐）

1. 在宿主机准备 `projects.json`（参考 `config/projects.example.json`），如需免手动添加 DNS 记录，在域名服务商处一次性添加一条泛解析 A 记录：
   ```text
   *.apps.example.com  ->  <宿主机公网 IPv4>
   ```
   并在 `projects.json` 中设置 `"baseDomain": "apps.example.com"`。
2. 一次性初始化宿主机底座（安装 `runsc` 封装、`agentbay.slice` 总配额与 `/etc/caddy/agentbay.d/*.caddy` 通配引入）：
   ```bash
   node bin/agentbay.mjs host-init --registry projects.json --out rendered --dry-run
   sudo node bin/agentbay.mjs host-init --registry projects.json --out rendered --apply
   ```
3. 登记项目并审计无冲突（已配 `baseDomain` 时可省略 `--domain`；也可随时通过 `--domain` 指定独立域名）：
   ```bash
   node bin/agentbay.mjs add demo-app --registry projects.json --runtime node-uds --db sqlite --profile small
   node bin/agentbay.mjs add api --registry projects.json --runtime python-uds --db sqlite --image python@sha256:<digest>
   node bin/agentbay.mjs add landing --registry projects.json --runtime static
   node bin/agentbay.mjs doctor --registry projects.json
   ```
4. 安装单个项目（自动写入 `/etc/caddy/agentbay.d/<id>.caddy` 并平滑重载 Caddy，不修改主 `Caddyfile`）：
   ```bash
   sudo node bin/agentbay.mjs install demo-app /path/to/collaborator.pub --registry projects.json --out rendered --skip-runsc-wrapper
   ```
5. 独立暂停或下线单个项目（默认保留环回镜像，加 `--purge-data` 彻底清除；非 dry-run 下线成功后会同步从注册表移除该项目）：
   ```bash
   sudo node bin/agentbay.mjs pause demo-app --registry projects.json
   sudo node bin/agentbay.mjs remove demo-app --registry projects.json --out rendered
   ```

### 方式 B：单项目 `.env` + 幂等安装脚本

1. 准备配置并渲染：
   ```bash
   cp config/tenant.example.env tenant.env
   node bin/render-tenant.mjs tenant.env rendered/<tenant>
   ```
2. 将 `rendered/<tenant>` 与协作者的 Ed25519 公钥传至宿主机，先 `--dry-run` 预览再执行安装：
   ```bash
   bash bin/install-tenant.sh rendered/<tenant> /path/to/collaborator.pub --dry-run
   sudo bash bin/install-tenant.sh rendered/<tenant> /path/to/collaborator.pub
   ```
3. 将初始应用源码放入 `<DROP_MOUNT_DIR>/code`（属主 `<SFTP_UID>:<SFTP_GID>`），并初始化 `<DATA_MOUNT_DIR>/data/<DB_FILENAME>`（属主 `<APP_UID>:<APP_GID>`），然后启动应用：
   ```bash
   sudo systemctl enable --now <tenant>-app.service
   ```
4. 将 `rendered/<tenant>/client/`（含脚本自动生成的 `known_hosts`）打包交付给协作者或其 AI。

### 方式 C：手动逐步安装

1. 在本机准备 `tenant.env` 并渲染配置：
   ```bash
   node bin/render-tenant.mjs tenant.env rendered/<tenant>
   ```
2. 在宿主机创建隔离账号与固定目录（确保 UID/GID 与 `tenant.env` 一致）：
   ```bash
   groupadd -g <APP_GID> <tenant>-app
   useradd -u <APP_UID> -g <APP_GID> -M -s /usr/sbin/nologin <tenant>-app
   groupadd -g <SFTP_GID> <SFTP_USER>
   useradd -u <SFTP_UID> -g <SFTP_GID> -M -s /usr/sbin/nologin <SFTP_USER>
   mkdir -p <HOST_CONFIG_DIR> <DATA_MOUNT_DIR>
   ```
3. 预分配外层数据盘与内层上传盘并格式化为 `ext4`：
   ```bash
   truncate -s 2G <HOST_CONFIG_DIR>/data.img
   chmod 0600 <HOST_CONFIG_DIR>/data.img
   mkfs.ext4 -F <HOST_CONFIG_DIR>/data.img
   # 挂载数据盘后在其中创建上传盘
   truncate -s 96M <DATA_MOUNT_DIR>/drop.img
   chmod 0600 <DATA_MOUNT_DIR>/drop.img
   mkfs.ext4 -F <DATA_MOUNT_DIR>/drop.img
   ```
4. 挂载两个环回盘后，按权限矩阵初始化目录：
   - `<HOST_CONFIG_DIR>`：归属 `root:root`，权限 `0755`（其中 `host_ed25519` 与 `data.img` 必须保持 `0600`）
   - `<DATA_MOUNT_DIR>`：归属 `root:root`，权限 `0755`
   - `<DATA_MOUNT_DIR>/{data,snapshots}`：归属 `<APP_UID>:<APP_GID>`，权限 `0700`
   - `<DATA_MOUNT_DIR>/socket`：归属 `<APP_UID>:<APP_GID>`，权限 `0750`
   - `<DROP_MOUNT_DIR>`：归属 `root:root`，权限 `0755`（OpenSSH `ChrootDirectory` 硬性要求）
   - `<DROP_MOUNT_DIR>/{code,publish}`：归属 `<SFTP_UID>:<SFTP_GID>`，权限 `0755`
   - `<DROP_MOUNT_DIR>/db`：归属 `root:root`，权限 `0755`
   - `<DROP_MOUNT_DIR>/db/in`：归属 `<SFTP_UID>:<APP_GID>`，权限 `2770`
   - `<DROP_MOUNT_DIR>/db/out`：归属 `<APP_UID>:<SFTP_GID>`，权限 `2750`
5. 生成独立 SFTP 主机密钥并写入协作者公钥：
   ```bash
   ssh-keygen -t ed25519 -N '' -f <HOST_CONFIG_DIR>/host_ed25519
   chmod 0600 <HOST_CONFIG_DIR>/host_ed25519
   install -o root -g root -m 0644 /path/to/collaborator.pub <HOST_CONFIG_DIR>/authorized_keys
   ```
   将 `[<PUBLIC_IPV4>]:<SFTP_PORT> <host_ed25519.pub内容>` 写入客户端交付包的 `known_hosts`。
6. 安装 `rendered/<tenant>/host/` 中的全部 systemd 单元、配置脚本与 Caddy 片段，在 `/etc/caddy/Caddyfile` 追加 `import /etc/caddy/<tenant>.caddy`，执行校验与启用：
   ```bash
   caddy validate --config /etc/caddy/Caddyfile
   systemctl reload caddy
   systemctl daemon-reload
   systemctl enable --now <DATA_MOUNT_UNIT> <DROP_MOUNT_UNIT>
   systemctl enable --now <tenant>-web.socket <tenant>-app.service <tenant>-gateway.service <tenant>-update.path <tenant>-access.service
   ```

## 3. 日常运维命令

```bash
# 查看核心服务状态
systemctl status <tenant>-app <tenant>-gateway <tenant>-access <tenant>-update.path <tenant>-web.socket

# 查看发布与服务生命周期日志
journalctl -u <tenant>-update -u <tenant>-app -n 50 --no-pager

# 查看应用容器标准输出日志（因 app.service 已禁用 journald 透传，日志由 Docker local 驱动按 1m×2 轮转）
docker logs --tail 50 <tenant>-app

# 检查环回磁盘占用
df -h <DATA_MOUNT_DIR> <DROP_MOUNT_DIR>

# 频繁发布触发限流后复位
systemctl reset-failed <tenant>-update.path <tenant>-app.service
systemctl start <tenant>-app.service <tenant>-update.path
```

## 4. 仅撤下数据库维护功能

1. 确认当前无在途发布请求；
2. 移出 `/etc/systemd/system/<tenant>-update.service.d/exchange.conf` 并执行 `systemctl daemon-reload`；
3. 收回 `<DROP_MOUNT_DIR>/db` 对 SFTP 账号的读写权限。

## 5. 暂停与永久下线

- **暂停全部服务**（保留数据镜像）：
  ```bash
  systemctl stop <tenant>-access.service <tenant>-gateway.service <tenant>-update.path <tenant>-update.service <tenant>-web.socket <tenant>-web.service <tenant>-app.service
  ```
- **永久下线**：
  1. 停止并禁用上述全部单元及两个 `.mount` 单元；
  2. 从当前 `/etc/caddy/Caddyfile` 中仅删除本租户的 `import` 行，校验后平滑 `systemctl reload caddy`；
  3. 精确移除防火墙与云安全组中为该租户开放的 SFTP 端口与可选兼容端口，不动共享的 `80/443`、Caddy 与 Docker。
