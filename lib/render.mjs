import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(currentDir, '..');

export const SUPPORTED_RUNTIMES = ['node-uds', 'python-uds', 'static', 'custom-uds'];
export const SUPPORTED_DB_MODES = ['sqlite', 'none'];
export const DEFAULT_DB_EXCHANGE_IMAGE = 'node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202';
const IMAGE_DIGEST_PATTERN = /^[a-zA-Z0-9._:/-]+@sha256:[0-9a-f]{64}$/;
const PLACEHOLDER_DIGEST_PATTERN = /@sha256:0{64}$/;

export function parseSizeToMiB(spec) {
  const match = /^([0-9]+)([MGT])$/i.exec(String(spec).trim());
  if (!match) {
    return 0;
  }
  const amount = Number.parseInt(match[1], 10);
  const unit = match[2].toUpperCase();
  if (unit === 'M') return amount;
  if (unit === 'G') return amount * 1024;
  if (unit === 'T') return amount * 1024 * 1024;
  return 0;
}

function assertPinnedImage(config, key) {
  assertPattern(config, key, IMAGE_DIGEST_PATTERN, '必须使用固定 @sha256 摘要镜像');
  if (PLACEHOLDER_DIGEST_PATTERN.test(config[key])) {
    throw Error(`${key} 不能使用全零占位摘要，请填写真实镜像 digest`);
  }
}

export function parseEnvFile(content) {
  const values = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) {
      throw Error(`无效的配置行: ${line}`);
    }
    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) {
      throw Error(`非法的变量名: ${key}`);
    }
    values[key] = value;
  }
  return values;
}

export function assertPattern(config, key, pattern, message) {
  if (!pattern.test(config[key])) {
    throw Error(`${key} 格式非法（${message}）: ${config[key]}`);
  }
}

export function parsePositiveInt(config, key, minValue, maxValue) {
  assertPattern(config, key, /^[0-9]+$/, '必须为非负整数');
  const parsed = Number.parseInt(config[key], 10);
  if (!Number.isSafeInteger(parsed) || parsed < minValue || parsed > maxValue) {
    throw Error(`${key} 超出允许范围 (${minValue}..${maxValue}): ${config[key]}`);
  }
  return parsed;
}

export function isValidIpv4(value) {
  const octets = value.split('.');
  if (octets.length !== 4) {
    return false;
  }
  return octets.every(part => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number.parseInt(part, 10) <= 255);
}

export function isValidDomain(value) {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(value);
}

export function systemdEscapeMountUnit(absPath) {
  const trimmed = absPath.replace(/^\/+|\/+$/g, '');
  const bytes = Buffer.from(trimmed, 'utf8');
  let escaped = '';
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    const char = String.fromCharCode(byte);
    if (char === '/') {
      escaped += '-';
    } else if (index === 0 && char === '.') {
      escaped += '\\x2e';
    } else if (/^[0-9A-Za-z:_.]$/.test(char)) {
      escaped += char;
    } else {
      escaped += `\\x${byte.toString(16).padStart(2, '0')}`;
    }
  }
  return `${escaped}.mount`;
}

export function validateAbsolutePath(config, key) {
  const value = config[key];
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(value) || value.endsWith('/') || value.includes('//') || value.split('/').includes('..')) {
    throw Error(`${key} 必须为不含空格、尾部斜杠或 .. 的绝对路径: ${value}`);
  }
}

export function resolveAndValidateConfig(rawConfig) {
  const config = {};
  for (const [key, value] of Object.entries(rawConfig)) {
    config[key] = value === undefined || value === null ? '' : String(value);
  }

  config.RUNTIME_PRESET = config.RUNTIME_PRESET || 'node-uds';
  if (!SUPPORTED_RUNTIMES.includes(config.RUNTIME_PRESET)) {
    throw Error(`RUNTIME_PRESET 不受支持（可选 ${SUPPORTED_RUNTIMES.join(' | ')}）: ${config.RUNTIME_PRESET}`);
  }

  const isStatic = config.RUNTIME_PRESET === 'static';
  if (!config.DB_MODE) {
    config.DB_MODE = isStatic ? 'none' : 'sqlite';
  }
  if (!SUPPORTED_DB_MODES.includes(config.DB_MODE)) {
    throw Error(`DB_MODE 不受支持（可选 ${SUPPORTED_DB_MODES.join(' | ')}）: ${config.DB_MODE}`);
  }
  if (isStatic && config.DB_MODE !== 'none') {
    throw Error('static 运行时不支持 sqlite 数据库门禁，DB_MODE 必须为 none');
  }

  const baseRequiredKeys = [
    'TENANT_ID', 'HOST_CONFIG_DIR', 'DATA_MOUNT_DIR', 'DROP_MOUNT_DIR',
    'HOST_DISK_DEVICE', 'DATA_IMAGE_SIZE', 'DROP_IMAGE_SIZE',
    'APP_UID', 'APP_GID', 'SFTP_USER', 'SFTP_UID', 'SFTP_GID',
    'SITE_DOMAIN', 'PUBLIC_IPV4', 'SFTP_PORT',
    'GATEWAY_LOOPBACK_PORT', 'PROXY_LOOPBACK_PORT',
    'SLICE_CPU_QUOTA', 'SLICE_MEMORY_MAX', 'SLICE_TASKS_MAX',
    'SLICE_IO_READ_MAX', 'SLICE_IO_WRITE_MAX',
    'REQUEST_BODY_MAX_BYTES', 'REQUEST_BODY_MAX_NGINX',
    'WEB_RATE_LIMIT', 'WEB_RATE_BURST',
    'SSH_HOST_ALIAS', 'CLIENT_IDENTITY_FILE'
  ];
  const appRequiredKeys = isStatic
    ? []
    : [
        'RUNSC_BINARY', 'APP_IMAGE', 'APP_HEALTH_PATH', 'APP_TZ',
        'APP_CPUS', 'APP_MEMORY', 'APP_PIDS_LIMIT', 'APP_HEAP_MB',
        'BACKUP_MAX_SIZE', 'LOGIN_RATE_REGEX', 'LOGIN_RATE_LIMIT', 'LOGIN_RATE_BURST'
      ];
  const dbRequiredKeys = config.DB_MODE === 'sqlite' ? ['DB_FILENAME', 'DB_MAX_BYTES'] : [];

  for (const key of [...baseRequiredKeys, ...appRequiredKeys, ...dbRequiredKeys]) {
    if (!(key in config) || config[key] === '') {
      throw Error(`缺少必填配置项: ${key}`);
    }
  }
  for (const [key, value] of Object.entries(config)) {
    if (/[\r\n\0]/.test(value)) {
      throw Error(`${key} 包含非法控制字符`);
    }
  }

  assertPattern(config, 'TENANT_ID', /^[a-z][a-z0-9-]{1,31}$/, '仅允许小写字母、数字和连字符，且须以字母开头');
  assertPattern(config, 'SFTP_USER', /^[a-z_][a-z0-9_-]{1,31}$/, '必须为合法 Linux 用户名');
  assertPattern(config, 'SSH_HOST_ALIAS', /^[a-zA-Z0-9._-]{1,64}$/, '仅允许字母、数字、点、下划线和连字符');
  assertPattern(config, 'CLIENT_IDENTITY_FILE', /^[~a-zA-Z0-9._/-]+$/, '路径不能包含空格或特殊字符');

  validateAbsolutePath(config, 'HOST_CONFIG_DIR');
  validateAbsolutePath(config, 'DATA_MOUNT_DIR');
  validateAbsolutePath(config, 'DROP_MOUNT_DIR');
  validateAbsolutePath(config, 'HOST_DISK_DEVICE');
  if (!isStatic) {
    validateAbsolutePath(config, 'RUNSC_BINARY');
  } else {
    config.RUNSC_BINARY = config.RUNSC_BINARY || '/srv/agentbay/runtime/runsc';
  }

  if (!config.DROP_MOUNT_DIR.startsWith(`${config.DATA_MOUNT_DIR}/`)) {
    throw Error(`DROP_MOUNT_DIR 必须位于 DATA_MOUNT_DIR 之下: ${config.DROP_MOUNT_DIR}`);
  }

  const expectedDataUnit = systemdEscapeMountUnit(config.DATA_MOUNT_DIR);
  const expectedDropUnit = systemdEscapeMountUnit(config.DROP_MOUNT_DIR);
  if (!config.DATA_MOUNT_UNIT) {
    config.DATA_MOUNT_UNIT = expectedDataUnit;
  } else if (config.DATA_MOUNT_UNIT !== expectedDataUnit) {
    throw Error(`DATA_MOUNT_UNIT 与 DATA_MOUNT_DIR 不匹配（期望 ${expectedDataUnit}，实际 ${config.DATA_MOUNT_UNIT}）`);
  }
  if (!config.DROP_MOUNT_UNIT) {
    config.DROP_MOUNT_UNIT = expectedDropUnit;
  } else if (config.DROP_MOUNT_UNIT !== expectedDropUnit) {
    throw Error(`DROP_MOUNT_UNIT 与 DROP_MOUNT_DIR 不匹配（期望 ${expectedDropUnit}，实际 ${config.DROP_MOUNT_UNIT}）`);
  }

  const defaultSliceName = `agentbay-${config.TENANT_ID.replace(/-/g, '_')}.slice`;
  config.SLICE_NAME = config.SLICE_NAME || defaultSliceName;
  assertPattern(
    config,
    'SLICE_NAME',
    /^(agentbay-[a-z0-9_]+|[a-z][a-z0-9_]{1,47})\.slice$/,
    '必须为 agentbay-<无连字符标识>.slice 或顶层无连字符的 .slice 名称'
  );

  assertPattern(config, 'DATA_IMAGE_SIZE', /^[0-9]+[MGT]$/, '例如 2G 或 512M');
  assertPattern(config, 'DROP_IMAGE_SIZE', /^[0-9]+[MGT]$/, '例如 96M');
  if (parseSizeToMiB(config.DROP_IMAGE_SIZE) >= parseSizeToMiB(config.DATA_IMAGE_SIZE)) {
    throw Error(`DROP_IMAGE_SIZE 必须小于 DATA_IMAGE_SIZE，因为上传盘嵌套在数据盘内: ${config.DROP_IMAGE_SIZE} / ${config.DATA_IMAGE_SIZE}`);
  }

  const appUid = parsePositiveInt(config, 'APP_UID', 1000, 60000);
  const appGid = parsePositiveInt(config, 'APP_GID', 1000, 60000);
  const sftpUid = parsePositiveInt(config, 'SFTP_UID', 1000, 60000);
  const sftpGid = parsePositiveInt(config, 'SFTP_GID', 1000, 60000);
  if (appUid === sftpUid || appGid === sftpGid) {
    throw Error('APP_UID/APP_GID 与 SFTP_UID/SFTP_GID 必须互不相同以保证隔离');
  }

  if (!isValidDomain(config.SITE_DOMAIN)) {
    throw Error(`SITE_DOMAIN 格式非法: ${config.SITE_DOMAIN}`);
  }
  if (!isValidIpv4(config.PUBLIC_IPV4)) {
    throw Error(`PUBLIC_IPV4 必须为合法 IPv4 地址: ${config.PUBLIC_IPV4}`);
  }
  config.SFTP_LISTEN_ADDRESS = config.SFTP_LISTEN_ADDRESS || '0.0.0.0';
  if (!isValidIpv4(config.SFTP_LISTEN_ADDRESS)) {
    throw Error(`SFTP_LISTEN_ADDRESS 必须为合法 IPv4 地址: ${config.SFTP_LISTEN_ADDRESS}`);
  }

  const sftpPort = parsePositiveInt(config, 'SFTP_PORT', 1024, 65535);
  const gatewayPort = parsePositiveInt(config, 'GATEWAY_LOOPBACK_PORT', 1024, 65535);
  const proxyPort = parsePositiveInt(config, 'PROXY_LOOPBACK_PORT', 1024, 65535);
  if (new Set([sftpPort, gatewayPort, proxyPort]).size !== 3) {
    throw Error('SFTP_PORT、GATEWAY_LOOPBACK_PORT、PROXY_LOOPBACK_PORT 不可重复');
  }

  config.LEGACY_HTTPS_PORT = config.LEGACY_HTTPS_PORT || '';
  if (config.LEGACY_HTTPS_PORT !== '') {
    const legacyPort = parsePositiveInt(config, 'LEGACY_HTTPS_PORT', 1, 65535);
    if (legacyPort === 80 || legacyPort === 443 || legacyPort === sftpPort) {
      throw Error(`LEGACY_HTTPS_PORT 不可与 80、443 或 SFTP_PORT 冲突: ${legacyPort}`);
    }
    config.LEGACY_HTTPS_BLOCK = `\n\nhttps://${config.SITE_DOMAIN}:${config.LEGACY_HTTPS_PORT} {\n\tredir https://${config.SITE_DOMAIN}{uri} 308\n}`;
  } else {
    config.LEGACY_HTTPS_BLOCK = '';
  }

  if (!isStatic) {
    assertPinnedImage(config, 'APP_IMAGE');
    assertPattern(config, 'APP_HEALTH_PATH', /^\/[a-zA-Z0-9._/?=&-]*$/, '必须以 / 开头');
    assertPattern(config, 'APP_TZ', /^[A-Za-z0-9._+-]+(\/[A-Za-z0-9._+-]+)*$/, '必须为合法 IANA 时区');
    assertPattern(config, 'APP_CPUS', /^(0\.[1-9][0-9]*|[1-9][0-9]*(\.[0-9]+)?)$/, '例如 0.5 或 1');
    assertPattern(config, 'APP_MEMORY', /^[0-9]+[mMgG]$/, '例如 384m');
    parsePositiveInt(config, 'APP_PIDS_LIMIT', 16, 4096);
    parsePositiveInt(config, 'APP_HEAP_MB', 32, 4096);
    assertPattern(config, 'BACKUP_MAX_SIZE', /^[0-9]+[KMG]$/, '例如 128M');
    assertPattern(config, 'LOGIN_RATE_REGEX', /^[a-zA-Z0-9^$|()/_.*?+-]+$/, '不能包含空白、引号、花括号或分号');
    assertPattern(config, 'LOGIN_RATE_LIMIT', /^[0-9]+r\/[sm]$/, '例如 12r/m');
    parsePositiveInt(config, 'LOGIN_RATE_BURST', 1, 10000);

    if (config.RUNTIME_PRESET === 'custom-uds') {
      if (!config.APP_COMMAND) {
        throw Error('custom-uds 运行时必须指定 APP_COMMAND');
      }
      assertPattern(config, 'APP_COMMAND', /^[a-zA-Z0-9._/:=-]+( [a-zA-Z0-9._/:=-]+)*$/, 'APP_COMMAND 不允许包含 Shell 元字符');
    } else {
      if (!config.APP_ENTRY) {
        throw Error(`${config.RUNTIME_PRESET} 运行时必须指定 APP_ENTRY`);
      }
      assertPattern(config, 'APP_ENTRY', /^[a-zA-Z0-9._/-]+$/, '不能包含空白或 Shell 元字符');
      if (config.APP_ENTRY.startsWith('/') || config.APP_ENTRY.split('/').includes('..')) {
        throw Error(`APP_ENTRY 必须为 /app 下的相对路径: ${config.APP_ENTRY}`);
      }
      if (config.APP_COMMAND) {
        assertPattern(config, 'APP_COMMAND', /^[a-zA-Z0-9._/:=-]+( [a-zA-Z0-9._/:=-]+)*$/, 'APP_COMMAND 不允许包含 Shell 元字符');
      } else if (config.RUNTIME_PRESET === 'node-uds') {
        config.APP_COMMAND = `node --max-old-space-size=${config.APP_HEAP_MB} ${config.APP_ENTRY}`;
      } else if (config.RUNTIME_PRESET === 'python-uds') {
        config.APP_COMMAND = `python3 ${config.APP_ENTRY}`;
      }
    }
  } else {
    config.APP_IMAGE = '';
    config.APP_ENTRY = '';
    config.APP_COMMAND = '';
    config.APP_HEALTH_PATH = config.APP_HEALTH_PATH || '/';
    config.APP_TZ = config.APP_TZ || 'Asia/Shanghai';
  }

  if (config.DB_MODE === 'sqlite') {
    assertPattern(config, 'DB_FILENAME', /^[a-zA-Z0-9._-]{1,64}$/, '仅允许文件名，不含路径分隔符');
    if (config.DB_FILENAME === '.' || config.DB_FILENAME === '..') {
      throw Error(`DB_FILENAME 非法: ${config.DB_FILENAME}`);
    }
    parsePositiveInt(config, 'DB_MAX_BYTES', 1024, 512 * 1024 * 1024);
    config.STORAGE_CHECK_MODULE = config.STORAGE_CHECK_MODULE || '';
    if (config.STORAGE_CHECK_MODULE !== '') {
      validateAbsolutePath(config, 'STORAGE_CHECK_MODULE');
    }
    config.DB_EXCHANGE_IMAGE = config.DB_EXCHANGE_IMAGE || DEFAULT_DB_EXCHANGE_IMAGE;
    assertPinnedImage(config, 'DB_EXCHANGE_IMAGE');
  } else {
    config.DB_FILENAME = config.DB_FILENAME || 'app.sqlite';
    config.DB_MAX_BYTES = config.DB_MAX_BYTES || '33554432';
    config.STORAGE_CHECK_MODULE = '';
    config.DB_EXCHANGE_IMAGE = '';
  }

  assertPattern(config, 'SLICE_CPU_QUOTA', /^[0-9]+%$/, '例如 70%');
  assertPattern(config, 'SLICE_MEMORY_MAX', /^[0-9]+[MGT]$/, '例如 576M');
  parsePositiveInt(config, 'SLICE_TASKS_MAX', 32, 4096);
  assertPattern(config, 'SLICE_IO_READ_MAX', /^[0-9]+[KMG]$/, '例如 15M');
  assertPattern(config, 'SLICE_IO_WRITE_MAX', /^[0-9]+[KMG]$/, '例如 5M');
  parsePositiveInt(config, 'REQUEST_BODY_MAX_BYTES', 1024, 256 * 1024 * 1024);
  assertPattern(config, 'REQUEST_BODY_MAX_NGINX', /^[0-9]+[kKmMgG]$/, '例如 20m');
  assertPattern(config, 'WEB_RATE_LIMIT', /^[0-9]+r\/[sm]$/, '例如 12r/s');
  parsePositiveInt(config, 'WEB_RATE_BURST', 1, 10000);

  if (config.DB_MODE === 'sqlite') {
    const sliceMemoryMiB = parseSizeToMiB(config.SLICE_MEMORY_MAX);
    const reservedMiB = 160;
    const availableMiB = sliceMemoryMiB - reservedMiB;
    if (availableMiB < 96) {
      throw Error(`SLICE_MEMORY_MAX 过小，无法在保留网关与 SFTP 余量后运行 SQLite 维护容器: ${config.SLICE_MEMORY_MAX}`);
    }
    if (!config.DB_WORKER_MEMORY) {
      config.DB_WORKER_MEMORY = `${Math.min(320, availableMiB)}m`;
    }
    assertPattern(config, 'DB_WORKER_MEMORY', /^[0-9]+[mMgG]$/, '例如 160m');
    const workerMemoryMiB = /^[0-9]+[mM]$/.test(config.DB_WORKER_MEMORY)
      ? Number.parseInt(config.DB_WORKER_MEMORY, 10)
      : Number.parseInt(config.DB_WORKER_MEMORY, 10) * 1024;
    if (workerMemoryMiB > availableMiB) {
      throw Error(`DB_WORKER_MEMORY 超出项目 slice 可留给数据库维护容器的余量（最多 ${availableMiB}m）: ${config.DB_WORKER_MEMORY}`);
    }
    config.DB_WORKER_CPUS = config.DB_WORKER_CPUS || config.APP_CPUS || '0.50';
    assertPattern(config, 'DB_WORKER_CPUS', /^(0\.[1-9][0-9]*|[1-9][0-9]*(\.[0-9]+)?)$/, '例如 0.5');
    if (!config.DB_WORKER_HEAP_MB) {
      config.DB_WORKER_HEAP_MB = String(Math.max(32, Math.min(128, Math.floor(workerMemoryMiB * 0.5))));
    }
    parsePositiveInt(config, 'DB_WORKER_HEAP_MB', 32, 1024);
  } else {
    config.DB_WORKER_MEMORY = '';
    config.DB_WORKER_CPUS = '';
    config.DB_WORKER_HEAP_MB = '';
  }

  config.CADDY_MODE = config.CADDY_MODE || 'directory';
  if (!['directory', 'standalone'].includes(config.CADDY_MODE)) {
    throw Error(`CADDY_MODE 仅支持 directory 或 standalone: ${config.CADDY_MODE}`);
  }

  if (isStatic) {
    config.SFTP_FORWARD_DIRECTIVES = 'AllowTcpForwarding no';
    config.FIRST_CONNECT_EXTRA_LS = '';
    config.CLIENT_DEPLOY_STEPS = [
      '1. 在本机完成静态页面构建与预览检查。',
      '2. 将静态站点文件（如 `index.html`、资源目录）上传至 SFTP 的 `/code` 目录：',
      '   - 严禁上传私钥、`ssh_config`、`known_hosts` 或说明文档。',
      `3. 上传完成后直接刷新 \`https://${config.SITE_DOMAIN}/\` 即可生效，无需重启容器。`
    ].join('\n');
    config.CLIENT_DB_SECTION = '';
  } else {
    config.SFTP_FORWARD_DIRECTIVES = `AllowTcpForwarding local\nPermitOpen 127.0.0.1:${config.PROXY_LOOPBACK_PORT}`;
    config.FIRST_CONNECT_EXTRA_LS = config.DB_MODE === 'sqlite' ? '   ls /db/out\n' : '';
    const runtimeHint =
      config.RUNTIME_PRESET === 'node-uds'
        ? 'Node.js 24 LTS'
        : config.RUNTIME_PRESET === 'python-uds'
          ? 'Python 3'
          : '目标容器运行时';
    config.CLIENT_DEPLOY_STEPS = [
      `1. 在本机完成改动并通过本地测试（${runtimeHint}）。`,
      '2. 仅将应用源码上传至 SFTP 的 `/code` 目录：',
      '   - 严禁上传私钥、数据库文件、`db-*` 工作目录、`ssh_config`、`known_hosts` 或说明文档。',
      '3. 上传完成后，向 `/publish` 目录写入一个新名称的空触发文件（例如 `put trigger.txt /publish/release-YYYYMMDD-HHMM`）。',
      `4. 等待约 30 秒（最多 2 分钟），访问 \`https://${config.SITE_DOMAIN}${config.APP_HEALTH_PATH}\` 及核心业务页面确认生效。`,
      '5. 切勿在 2 分钟内连续触发超过 4 次发布，以免触发服务端限流。'
    ].join('\n');
    config.CLIENT_DB_SECTION =
      config.DB_MODE === 'sqlite'
        ? [
            '',
            '',
            '## 数据库编辑与迁移',
            '',
            '专用密钥已获本项目 SQLite 副本的受控读写权限。请按 `DB_MAINTENANCE.md` 使用 `node db-tool.js export`、`apply`、`status` 操作。',
            '',
            '- 数据库工具只在本机运行。',
            '- 修改数据库与发布代码请串行执行，避免交叉触发。',
            '- 严禁把 `db-*` 目录、数据库导出文件或凭据提交到 Git、打包分享或上传至 `/code`。'
          ].join('\n')
        : '';
  }

  return config;
}

export function formatShellManifest(config) {
  const manifestKeys = [
    'TENANT_ID', 'RUNTIME_PRESET', 'DB_MODE', 'CADDY_MODE',
    'SLICE_NAME', 'HOST_CONFIG_DIR', 'DATA_MOUNT_DIR', 'DROP_MOUNT_DIR',
    'DATA_IMAGE_SIZE', 'DROP_IMAGE_SIZE', 'DATA_MOUNT_UNIT', 'DROP_MOUNT_UNIT',
    'APP_UID', 'APP_GID', 'SFTP_USER', 'SFTP_UID', 'SFTP_GID',
    'SITE_DOMAIN', 'LEGACY_HTTPS_PORT', 'PUBLIC_IPV4', 'SFTP_PORT',
    'RUNSC_BINARY', 'APP_IMAGE', 'DB_FILENAME', 'DB_EXCHANGE_IMAGE'
  ];
  return manifestKeys.map(key => `${key}='${config[key]}'`).join('\n') + '\n';
}

export function renderTemplate(templateContent, config, templateName) {
  const rendered = templateContent.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key) => {
    if (!(key in config)) {
      throw Error(`模板 ${templateName} 引用了未定义变量: ${key}`);
    }
    return config[key];
  });
  if (/\{\{[A-Z0-9_]+\}\}/.test(rendered)) {
    throw Error(`模板 ${templateName} 存在未替换的占位符`);
  }
  return rendered;
}

export function writeRenderedFile(targetPath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, { mode });
  fs.chmodSync(targetPath, mode);
}

export function renderHostBase(hostConfig, outputDir) {
  const normalized = {
    RUNSC_BINARY: String(hostConfig.runscBinary || '/srv/agentbay/runtime/runsc'),
    HOST_DISK_DEVICE: String(hostConfig.diskDevice || '/dev/vda'),
    HOST_CPU_QUOTA: String(hostConfig.budget?.cpuQuota || '150%'),
    HOST_MEMORY_MAX: String(hostConfig.budget?.memoryMax || '2G'),
    HOST_TASKS_MAX: String(hostConfig.budget?.tasksMax ?? 512),
    HOST_IO_READ_MAX: String(hostConfig.budget?.ioReadMax || '30M'),
    HOST_IO_WRITE_MAX: String(hostConfig.budget?.ioWriteMax || '12M')
  };

  validateAbsolutePath(normalized, 'RUNSC_BINARY');
  validateAbsolutePath(normalized, 'HOST_DISK_DEVICE');
  assertPattern(normalized, 'HOST_CPU_QUOTA', /^[0-9]+%$/, '例如 150%');
  assertPattern(normalized, 'HOST_MEMORY_MAX', /^[0-9]+[MGT]$/, '例如 2G');
  parsePositiveInt(normalized, 'HOST_TASKS_MAX', 64, 65535);
  assertPattern(normalized, 'HOST_IO_READ_MAX', /^[0-9]+[KMG]$/, '例如 30M');
  assertPattern(normalized, 'HOST_IO_WRITE_MAX', /^[0-9]+[KMG]$/, '例如 12M');

  const outputRoot = path.resolve(outputDir);
  const hostFiles = [
    ['runsc-wrapper.sh.tmpl', 'usr/local/bin/runsc', 0o755],
    ['agentbay.slice.tmpl', 'etc/systemd/system/agentbay.slice', 0o644]
  ];
  for (const [templateFile, relativeTarget, mode] of hostFiles) {
    const sourcePath = path.join(repoRoot, 'templates/host', templateFile);
    const rendered = renderTemplate(fs.readFileSync(sourcePath, 'utf8'), normalized, templateFile);
    writeRenderedFile(path.join(outputRoot, relativeTarget), rendered, mode);
  }

  const manifest = Object.entries(normalized)
    .map(([key, value]) => `${key}='${value}'`)
    .join('\n') + '\n';
  writeRenderedFile(path.join(outputRoot, 'manifest.env'), manifest, 0o644);
  return { outputRoot, config: normalized };
}

export function renderTenantConfig(rawConfig, outputDir) {
  const config = resolveAndValidateConfig(rawConfig);
  const outputRoot = path.resolve(outputDir);
  const tenantId = config.TENANT_ID;
  const isStatic = config.RUNTIME_PRESET === 'static';
  const hasSqlite = config.DB_MODE === 'sqlite';
  const caddyRelPath =
    config.CADDY_MODE === 'directory'
      ? `host/etc/caddy/agentbay.d/${tenantId}.caddy`
      : `host/etc/caddy/${tenantId}.caddy`;

  const hostMappings = [
    ['tenant.slice.tmpl', `host/etc/systemd/system/${config.SLICE_NAME}`, 0o644],
    ['data.mount.tmpl', `host/etc/systemd/system/${config.DATA_MOUNT_UNIT}`, 0o644],
    ['drop.mount.tmpl', `host/etc/systemd/system/${config.DROP_MOUNT_UNIT}`, 0o644],
    ['access.service.tmpl', `host/etc/systemd/system/${tenantId}-access.service`, 0o644],
    ['site.caddy.tmpl', caddyRelPath, 0o644],
    ['sshd_config.tmpl', 'host/config/sshd_config', 0o644]
  ];

  if (isStatic) {
    hostMappings.push(
      ['gateway-static.service.tmpl', `host/etc/systemd/system/${tenantId}-gateway.service`, 0o644],
      ['gateway-static.conf.tmpl', 'host/config/gateway.conf', 0o644]
    );
  } else {
    hostMappings.push(
      ['runsc-wrapper.sh.tmpl', 'host/usr/local/bin/runsc', 0o755],
      ['app.service.tmpl', `host/etc/systemd/system/${tenantId}-app.service`, 0o644],
      ['app-ready.conf.tmpl', `host/etc/systemd/system/${tenantId}-app.service.d/ready.conf`, 0o644],
      ['web.socket.tmpl', `host/etc/systemd/system/${tenantId}-web.socket`, 0o644],
      ['web.service.tmpl', `host/etc/systemd/system/${tenantId}-web.service`, 0o644],
      ['gateway.service.tmpl', `host/etc/systemd/system/${tenantId}-gateway.service`, 0o644],
      ['update.path.tmpl', `host/etc/systemd/system/${tenantId}-update.path`, 0o644],
      ['update.service.tmpl', `host/etc/systemd/system/${tenantId}-update.service`, 0o644],
      ['gateway.conf.tmpl', 'host/config/gateway.conf', 0o644]
    );
    if (hasSqlite) {
      hostMappings.push(
        ['update-exchange.conf.tmpl', `host/etc/systemd/system/${tenantId}-update.service.d/exchange.conf`, 0o644],
        ['db-exchange.sh.tmpl', 'host/config/db-exchange.sh', 0o755]
      );
    }
  }

  for (const [templateFile, relativeTarget, mode] of hostMappings) {
    const sourcePath = path.join(repoRoot, 'templates/host', templateFile);
    const rendered = renderTemplate(fs.readFileSync(sourcePath, 'utf8'), config, templateFile);
    writeRenderedFile(path.join(outputRoot, relativeTarget), rendered, mode);
  }

  if (hasSqlite) {
    const exchangeRuntime = fs.readFileSync(path.join(repoRoot, 'runtime/db-exchange.js'), 'utf8');
    writeRenderedFile(path.join(outputRoot, 'host/config/db-exchange.js'), exchangeRuntime, 0o644);
  }
  writeRenderedFile(path.join(outputRoot, 'host/manifest.env'), formatShellManifest(config), 0o644);

  const clientMappings = [
    ['ssh_config.tmpl', 'client/ssh_config', 0o644],
    ['AGENTS.md.tmpl', 'client/AGENTS.md', 0o644],
    ['FIRST_CONNECT.md.tmpl', 'client/FIRST_CONNECT.md', 0o644]
  ];
  if (hasSqlite) {
    clientMappings.push(['DB_MAINTENANCE.md.tmpl', 'client/DB_MAINTENANCE.md', 0o644]);
  }

  for (const [templateFile, relativeTarget, mode] of clientMappings) {
    const sourcePath = path.join(repoRoot, 'templates/client', templateFile);
    const rendered = renderTemplate(fs.readFileSync(sourcePath, 'utf8'), config, templateFile);
    writeRenderedFile(path.join(outputRoot, relativeTarget), rendered, mode);
  }

  if (hasSqlite) {
    const dbToolRuntime = fs.readFileSync(path.join(repoRoot, 'runtime/db-tool.js'), 'utf8');
    writeRenderedFile(path.join(outputRoot, 'client/db-tool.js'), dbToolRuntime, 0o644);
    const dbToolConfig = {
      sshConfig: './ssh_config',
      sshHost: config.SSH_HOST_ALIAS,
      dbFilename: config.DB_FILENAME,
      maxBytes: Number.parseInt(config.DB_MAX_BYTES, 10)
    };
    writeRenderedFile(path.join(outputRoot, 'client/db-tool.json'), JSON.stringify(dbToolConfig, null, 2) + '\n', 0o644);
  }

  return { outputRoot, config };
}
