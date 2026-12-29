# 技术架构与安全边界

## 1. 流量与控制拓扑

### 公网 Web 访问链路

```text
公网客户端
  │  HTTPS :443 (可选配置 LEGACY_HTTPS_PORT 返回 308 重定向)
  ▼
宿主机 Caddy (/etc/caddy/Caddyfile -> import /etc/caddy/agentbay.d/*.caddy)
  │  每个项目独立一份 /etc/caddy/agentbay.d/<id>.caddy（自动 ACME 签发 HTTPS，不动主配置）
  │  自动 TLS / 安全响应头 / 20 MiB 请求体限制 / 透传 X-Real-IP
  ▼
127.0.0.1:<GATEWAY_LOOPBACK_PORT>  <tenant>-gateway.service (受限 Nginx)
  │  登录接口与全站双层限流 (HTTP 429 JSON)；static 运行时直接只读服务 /code
  ▼
127.0.0.1:<PROXY_LOOPBACK_PORT>  <tenant>-web.socket -> <tenant>-web.service
  │  systemd-socket-proxyd (PrivateNetwork=yes, AF_UNIX only, SupplementaryGroups=<APP_GID>)
  ▼
<DATA_MOUNT_DIR>/socket/app.sock
  │  Host UDS (--host-uds=create)
  ▼
<tenant>-app 容器 (gVisor runsc / systrap, --network=none, 只读根文件系统)
  ▼
<DATA_MOUNT_DIR>/data/<DB_FILENAME>
```

### AI 代码发布与 SQLite 维护链路

```text
协作者本机 / AI (OpenSSH SFTP + node db-tool.js)
  │  仅 Ed25519 公钥, ChrootDirectory=<DROP_MOUNT_DIR>
  ▼
<tenant>-access.service (独立 sshd, <SFTP_USER>)
  ├── /code/*        -> 应用源码（只读挂载到容器 /app）
  ├── /db/in/*       -> 数据库维护请求 (request.json / candidate.sqlite)
  ├── /db/out/*      -> 维护结果与快照 (result.json / snapshot.sqlite / before.sqlite)
  └── /publish/*     -> 触发 <tenant>-update.path
                          │
                          ▼
                     <tenant>-update.service (oneshot)
                       1. 停止 <tenant>-app.service
                       2. 以 APP_UID 打包 /data -> snapshots/previous.tar
                       3. 执行 db-exchange.sh（如有请求则起临时无网 gVisor 容器）
                       4. 启动 <tenant>-app.service 并通过 ready.conf 校验健康路径
```

## 2. 纵深隔离设计

1. **用户态内核沙箱（gVisor systrap）**：无需宿主机 KVM 支持，拦截容器系统调用；通过 `/usr/local/bin/runsc` 强制 `--network=none --host-uds=create --directfs=false`。
2. **网络零出站**：业务容器与临时数据库维护容器均运行在 `--network=none` 下，彻底阻断反弹 Shell、横向内网探测与外联泄密；应用通过 `<DATA_MOUNT_DIR>/socket`（`0750`，`<APP_UID>:<APP_GID>`）暴露 UDS，仅带 `SupplementaryGroups=<APP_GID>` 的 `systemd-socket-proxyd` 可连接。
3. **双层嵌套环回磁盘配额**：
   - 外层数据盘 `<HOST_CONFIG_DIR>/data.img` 挂载至 `<DATA_MOUNT_DIR>`；
   - 内层上传盘 `<DATA_MOUNT_DIR>/drop.img` 挂载至 `<DROP_MOUNT_DIR>`；
   - 均以 `loop,nosuid,nodev,noexec,noatime,nodiscard` 挂载，防止上传区写满影响数据区，也防止租户写爆宿主机系统盘。
4. **两级资源与日志硬约束**：宿主机底座定义总配额父组 `agentbay.slice`，各项目归入独立子组 `agentbay-<tenant_underscored>.slice`（自动受父组总预算约束），配合容器 `local` 日志轮转（`1m × 2`）与 `StandardOutput=null` 避免撑爆宿主机 journald。
5. **SFTP 最小权限**：独立 `sshd` 禁用密码认证、TTY、Agent/X11/Tunnel 转发与符号链接/硬链接/属性修改（`internal-sftp -P symlink,hardlink,setstat,fsetstat,lsetstat`），仅允许本地转发至本租户回环代理端口。
6. **SQLite 离线交换门禁**：
   - 目录权限隔离：`/db/in` 为 `SFTP_UID:APP_GID (2770)`，`/db/out` 为 `APP_UID:SFTP_GID (2750)`；
   - 仅在业务容器停服后启动临时维护容器执行交换，杜绝并发锁冲突与 WAL 残留；
   - 校验链：乐观锁 `base` 哈希 -> 上传 `sha256` -> SQLite 魔数与文件头（DELETE 模式） -> `PRAGMA integrity_check` & `foreign_key_check` -> 可选应用 `STORAGE_CHECK_MODULE` 只读试读校验 -> 备份 `before.sqlite` -> 原子 `rename` 替换 -> 清理 `/db/in/candidate.sqlite`。

## 3. `result.json` 状态码契约

| 状态码 | 含义 | 是否修改线上库 |
|---|---|---|
| `exported` | 导出成功，快照已写入 `/db/out/snapshot.sqlite` | 否 |
| `applying` | 已完成校验并备份 `before.sqlite`，正在原子替换 | 进行中 |
| `applied` | 校验通过并完成原子替换，`revision` 为新库 SHA-256 | 是 |
| `unchanged` | 候选库与线上库字节完全一致，跳过覆盖 | 否 |
| `stale_base` | `base` 与线上库当前哈希不一致，拒绝覆盖 | 否 |
| `upload_mismatch` | `candidate.sqlite` 实际哈希与请求声明的 `sha256` 不符 | 否 |
| `invalid_database` | 非法 SQLite 文件、非 DELETE 模式、完整性或外键校验失败 | 否 |
| `storage_check_failed` | 应用层 `STORAGE_CHECK_MODULE` 试读报错（如 schema/版本不匹配） | 否 |
| `validation_changed_database` | 应用层试读修改了数据库文件或生成了伴随文件 | 否 |
| `sidecar_present` | 线上库存在 `-wal` / `-shm` / `-journal` 伴随文件，拒绝操作 | 否 |
| `size_or_type` | 文件类型非法或超出 `DB_MAX_BYTES` 上限 | 否 |
| `invalid_id` / `unknown_action` | 请求参数格式错误或动作不支持 | 否 |
| `check_required` | 其他未分类异常，需管理员检查宿主机状态 | 否 |

## 4. 应用接入契约

运行在 AgentBay 内的应用需满足以下约定：

- 支持通过环境变量 `APP_SOCKET` 监听 Unix Domain Socket（设置权限 `0660` 即可，亦兼容 `0666`）；
- 支持通过 `DATA_DIR` 与 `DB_FILENAME` 定位可写 SQLite 文件（应用目录 `/app` 为只读）；
- 提供轻量健康检查路径（如 `/health`），返回 HTTP 2xx 供 `ready.conf` 验收；
- 若启用 `STORAGE_CHECK_MODULE`，对应模块需导出 `open()` 并返回 `{ load(), close() }`，且 `load()` 不得修改数据库文件或产生旁路文件。
