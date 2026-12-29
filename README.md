# AgentBay

面向共享 Linux VPS（无需 `/dev/kvm`）的**轻量独立沙箱托管与 AI 自主部署微平台**，支持在同一台服务器上为多个项目分别建立互不干扰的隔离环境。

无需 Git、无需开放宿主机 Shell 或 Docker 权限，即可让非技术协作者或其 AI 助手通过受限 SFTP 安全发布应用代码，并通过离线校验门禁安全编辑、迁移单文件 SQLite 数据库，同时确保租户无法影响宿主机及其他服务。

## 核心特性

- **强沙箱隔离（无需 KVM）**：基于 Google gVisor（`io.containerd.runsc.v1` / systrap）、`--network=none`、只读根文件系统与非特权固定 UID 运行业务容器。
- **多项目互不干扰扩展**：底座层（`agentbay.slice` 总预算 + `runsc` 封装 + `/etc/caddy/agentbay.d/*.caddy` 通配引入）一次初始化；项目层通过集中注册表 `projects.json` 自动分配 UID/GID、SFTP 端口与回环端口，新增、暂停或下线单个项目互不影响。
- **自动扩展公网 HTTPS（支持泛解析免配 DNS）**：每个项目自动生成独立的 `/etc/caddy/agentbay.d/<id>.caddy` 并热重载 Caddy 自动签发/续期证书，无需反复编辑主 `Caddyfile`；配合泛解析记录 `*.apps.example.com -> 服务器 IP` 与注册表 `host.baseDomain`，新增项目可省略 `--domain` 自动派生子域名。
- **多运行时与数据库模式可插拔**：支持 `node-uds`、`python-uds`、`custom-uds` 与轻量 `static`（独立受限 Nginx 静态站），数据库门禁按需选择 `sqlite` 或 `none`。
- **无外网流量桥接**：容器禁用全部网络协议栈，仅通过 Host Unix Domain Socket（`/socket/app.sock`）与受限 `systemd-socket-proxyd` 对接本地回环，再由独立 Nginx 限流网关与宿主机 Caddy 提供公网 HTTPS。
- **两级硬资源与磁盘配额**：父级 `agentbay.slice` 锁定所有托管项目的宿主机总天花板，各项目独享 `agentbay-<id>.slice` 与预分配嵌套 ext4 环回盘（数据盘 + SFTP 上传盘）。
- **零 Git / 零宿主机口令部署**：独立 OpenSSH 实例仅接受 Ed25519 公钥并 `ChrootDirectory` 至上传盘，强制 `internal-sftp` 禁用链接与权限修改；`systemd.path` 监听 `/publish` 触发停服、自动备份与重启就绪检查。
- **面向 AI 的 SQLite 安全维护门禁**：通过 `/db/in` 与 `/db/out` 双目录交换区和无网临时 gVisor 维护容器，提供 `export` / `apply` / `status` 工作流，内置 SHA-256 乐观锁、传输校验、SQLite 完整性与外键检查、应用层 `storage.js` 试读，以及自动保留 `before.sqlite`。
- **零外部依赖**：全部运行时脚本与配置渲染器仅依赖 Node.js 24 LTS 标准库（`node:sqlite`、`node:crypto`）与 Linux 原生工具链。

## 架构速览

```text
Web 访问:
  Browser --HTTPS:443--> Caddy (/etc/caddy/agentbay.d/<id>.caddy)
    ├── 动态应用: --> Nginx 限流 (127.0.0.1) --> systemd-socket-proxyd --> app.sock --> gVisor 无网容器 --> data.img (ext4)
    └── 静态站点: --> 独立受限 Nginx (127.0.0.1) --> drop.img/code (只读)

AI 发布与数据库维护:
  AI / 协作者 --Ed25519 SFTP--> 独立 Chroot sshd --> drop.img (/code, /publish, /db/{in,out})
                                                        └── /publish 变更 --> systemd.path --> 停服 -> 备份 -> 临时无网 gVisor SQLite 校验交换 -> 重启验活
```

## 快速开始

### 多项目模式（推荐）

1. 复制多项目注册表模板并填入宿主机 IP、可选泛解析根域名 `baseDomain` 与总资源上限：
   ```bash
   cp config/projects.example.json projects.json
   ```
2. 一次性初始化宿主机底座（总配额 `agentbay.slice`、`runsc` 封装与 `/etc/caddy/agentbay.d/*.caddy` 自动引入，支持 `--dry-run` 预览）：
   ```bash
   node bin/agentbay.mjs host-init --registry projects.json --out rendered --dry-run
   sudo node bin/agentbay.mjs host-init --registry projects.json --out rendered --apply
   ```
3. 登记新项目（自动分配不冲突的 UID/GID、SFTP 端口与本地回环端口；已配 `baseDomain` 时可省略 `--domain` 自动生成 `<id>.<baseDomain>`）：
   ```bash
   node bin/agentbay.mjs add shop --registry projects.json --runtime node-uds --db sqlite --profile small
   node bin/agentbay.mjs add api --registry projects.json --runtime python-uds --db sqlite --image python@sha256:<digest>
   node bin/agentbay.mjs add docs --registry projects.json --runtime static --domain docs.example.org
   node bin/agentbay.mjs doctor --registry projects.json
   ```
4. 一键渲染并安装指定项目（自动写入 `/etc/caddy/agentbay.d/<id>.caddy` 并平滑重载 Caddy）：
   ```bash
   node bin/agentbay.mjs install shop /path/to/friend.pub --registry projects.json --out rendered --dry-run
   sudo node bin/agentbay.mjs install shop /path/to/friend.pub --registry projects.json --out rendered --skip-runsc-wrapper
   ```
5. 日常运维与独立下线：
   ```bash
   node bin/agentbay.mjs list --registry projects.json
   sudo node bin/agentbay.mjs pause shop --registry projects.json
   sudo node bin/agentbay.mjs remove shop --registry projects.json --out rendered
   ```

### 单项目 `.env` 模式与本地测试

依然兼容单个 `.env` 渲染（`node bin/render-tenant.mjs config/tenant.example.env rendered/demo-app`），并可通过 `npm test` 运行全部本地端到端测试。

## 本地体验示例应用

```bash
node examples/node-sqlite-app/storage.js init
PORT=3000 node examples/node-sqlite-app/server.js
```

随后访问 `http://127.0.0.1:3000/health` 与 `http://127.0.0.1:3000/` 即可查看示例接口输出。

## 适用前提与安全边界

- 适用于希望在现有共享 VPS 上安全托管中小型单文件 SQLite Web 应用、且协作者不熟悉 Git 或依赖 AI 部署的场景。
- **无重型多租户控制面，原生支持同机多项目独立隔离**：所有项目共享宿主机底座总配额 `agentbay.slice`，但各自独享子级 `agentbay-<id>.slice`、UID/GID、环回盘、SFTP 端口、独立网关与独立 Caddy 站点片段；新增或下线项目互不干扰。
- 租户上传的后端代码在容器内拥有该租户 `/data` 目录的读写权；持有部署私钥者可通过 `/db/in` 与 `/db/out` 读写该租户完整 SQLite。
- 共享宿主机仍存在内核、Docker 守护进程与磁盘页缓存层面的底层共享，严格的多租户故障隔离仍应使用独立主机或虚拟机。
