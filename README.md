# AgentBay

面向共享 Linux VPS（无需 `/dev/kvm`）的**轻量独立沙箱托管与 AI 自主部署微平台**，支持在同一台服务器上为多个项目分别建立互不干扰的隔离环境。

无需 Git、无需开放宿主机 Shell 或 Docker 权限，即可让非技术协作者或其 AI 助手通过受限 SFTP 安全发布应用代码，并通过离线校验门禁安全编辑、迁移单文件 SQLite 数据库，同时确保租户无法影响宿主机及其他服务。

## 核心特性

- **强沙箱隔离（无需 KVM）**：基于 Google gVisor（`io.containerd.runsc.v1` / systrap）、`--network=none`、只读根文件系统与非特权固定 UID 运行业务容器。
- **无外网流量桥接**：容器禁用全部网络协议栈，仅通过 Host Unix Domain Socket（`/socket/app.sock`）与受限 `systemd-socket-proxyd` 对接本地回环，再由独立 Nginx 限流网关与宿主机 Caddy 提供公网 HTTPS。
- **硬资源与磁盘配额**：通过 `systemd.slice` 限制 CPU、内存、进程数与磁盘 IO；通过预分配的嵌套 ext4 环回镜像（数据盘 + SFTP 上传盘）在不重分区的前提下实现硬容量边界。
- **零 Git / 零宿主机口令部署**：独立 OpenSSH 实例仅接受 Ed25519 公钥并 `ChrootDirectory` 至上传盘，强制 `internal-sftp` 禁用链接与权限修改；`systemd.path` 监听 `/publish` 触发停服、自动备份与重启就绪检查。
- **面向 AI 的 SQLite 安全维护门禁**：通过 `/db/in` 与 `/db/out` 双目录交换区和无网临时 gVisor 维护容器，提供 `export` / `apply` / `status` 工作流，内置 SHA-256 乐观锁、传输校验、SQLite 完整性与外键检查、应用层 `storage.js` 试读，以及自动保留 `before.sqlite`。
- **零外部依赖**：全部运行时脚本与配置渲染器仅依赖 Node.js 24 LTS 标准库（`node:sqlite`、`node:crypto`）与 Linux 原生工具链。

## 架构速览

```text
Web 访问:
  Browser --HTTPS:443--> Caddy --> Nginx 限流 (127.0.0.1) --> systemd-socket-proxyd --> app.sock --> gVisor 无网容器 --> data.img (ext4)

AI 发布与数据库维护:
  AI / 协作者 --Ed25519 SFTP--> 独立 Chroot sshd --> drop.img (/code, /publish, /db/{in,out})
                                                        └── /publish 变更 --> systemd.path --> 停服 -> 备份 -> 临时无网 gVisor SQLite 校验交换 -> 重启验活
```

## 目录结构

```text
agentbay/
├── bin/render-tenant.mjs        # 根据 .env 配置生成服务端与客户端全套文件
├── bin/install-tenant.sh        # 宿主机幂等初始化与安装脚本（支持 --dry-run）
├── config/tenant.example.env    # 单个项目的独立环境参数模板
├── templates/host/              # systemd、gVisor、Nginx、Caddy、SSHD 宿主机模板
├── templates/client/            # 协作者 / AI 侧 SSH 配置与操作规范模板
├── runtime/db-exchange.js       # 服务端无网 SQLite 校验与原子交换引擎
├── runtime/db-tool.js           # 客户端 SQLite 导出/提交/状态查询 CLI
├── examples/node-sqlite-app/    # 最小可运行 Node.js 24 + SQLite + UDS 示例应用
├── docs/architecture.md         # 完整技术架构与安全边界
├── docs/operations.md           # 宿主机初始化、运维、恢复与下线手册
├── package.json                 # 零依赖 Node.js 24 元数据与测试入口
└── test/smoke.test.mjs          # 模板渲染 + SQLite 门禁 + OpenSSH SFTP + UDS 闭环测试
```

## 快速开始

1. 复制并修改租户配置文件：
   ```bash
   cp config/tenant.example.env tenant.env
   ```
2. 渲染服务端与客户端配置：
   ```bash
   node bin/render-tenant.mjs tenant.env rendered/demo-app
   ```
3. 运行本地端到端测试，验证渲染器、SQLite 校验引擎与 SFTP 工具链：
   ```bash
   npm test
   ```
4. 在 Ubuntu 24.04 宿主机上按 `docs/operations.md` 完成前置环境准备，使用 `--dry-run` 预览后执行安装：
   ```bash
   bash bin/install-tenant.sh rendered/demo-app /path/to/collaborator.pub --dry-run
   sudo bash bin/install-tenant.sh rendered/demo-app /path/to/collaborator.pub
   ```
5. 按脚本提示放入初始应用代码与 SQLite 文件、启动 `<tenant>-app.service`，并将包含自动生成 `known_hosts` 的 `rendered/<tenant>/client/` 交付给协作者或其 AI。

## 本地体验示例应用

```bash
node examples/node-sqlite-app/storage.js init
PORT=3000 node examples/node-sqlite-app/server.js
```

随后访问 `http://127.0.0.1:3000/health` 与 `http://127.0.0.1:3000/` 即可查看示例接口输出。

## 适用前提与安全边界

- 适用于希望在现有共享 VPS 上安全托管中小型单文件 SQLite Web 应用、且协作者不熟悉 Git 或依赖 AI 部署的场景。
- **无多租户控制面，支持同机并排部署多项目**：一份 `tenant.env` 对应一套完全独立的运行环境（独立 UID/GID、环回盘、配额组、SFTP 端口与容器）；同一台 VPS 可按需部署多个项目，只需错开标识、UID/GID、端口、目录与域名（第二个项目起安装时附加 `--skip-runsc-wrapper`）。
- 租户上传的后端代码在容器内拥有该租户 `/data` 目录的读写权；持有部署私钥者可通过 `/db/in` 与 `/db/out` 读写该租户完整 SQLite。
- 共享宿主机仍存在内核、Docker 守护进程与磁盘页缓存层面的底层共享，严格的多租户故障隔离仍应使用独立主机或虚拟机。
