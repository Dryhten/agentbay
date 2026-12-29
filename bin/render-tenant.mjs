#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '..');

function parseEnvFile(content) {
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

function assertPattern(config, key, pattern, message) {
  if (!pattern.test(config[key])) {
    throw Error(`${key} 格式非法（${message}）: ${config[key]}`);
  }
}

function parsePositiveInt(config, key, minValue, maxValue) {
  assertPattern(config, key, /^[0-9]+$/, '必须为非负整数');
  const parsed = Number.parseInt(config[key], 10);
  if (!Number.isSafeInteger(parsed) || parsed < minValue || parsed > maxValue) {
    throw Error(`${key} 超出允许范围 (${minValue}..${maxValue}): ${config[key]}`);
  }
  return parsed;
}

function isValidIpv4(value) {
  const octets = value.split('.');
  if (octets.length !== 4) {
    return false;
  }
  return octets.every(part => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number.parseInt(part, 10) <= 255);
}

function systemdEscapeMountUnit(absPath) {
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

function validateAbsolutePath(config, key) {
  const value = config[key];
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(value) || value.endsWith('/') || value.includes('//') || value.split('/').includes('..')) {
    throw Error(`${key} 必须为不含空格、尾部斜杠或 .. 的绝对路径: ${value}`);
  }
}

function resolveAndValidateConfig(rawConfig) {
  const config = { ...rawConfig };
  const requiredKeys = [
    'TENANT_ID', 'HOST_CONFIG_DIR', 'DATA_MOUNT_DIR', 'DROP_MOUNT_DIR',
    'HOST_DISK_DEVICE', 'DATA_IMAGE_SIZE', 'DROP_IMAGE_SIZE',
    'APP_UID', 'APP_GID', 'SFTP_USER', 'SFTP_UID', 'SFTP_GID',
    'SITE_DOMAIN', 'PUBLIC_IPV4', 'SFTP_PORT',
    'GATEWAY_LOOPBACK_PORT', 'PROXY_LOOPBACK_PORT',
    'RUNSC_BINARY', 'APP_IMAGE', 'APP_ENTRY', 'APP_HEALTH_PATH', 'APP_TZ',
    'DB_FILENAME', 'DB_MAX_BYTES',
    'SLICE_CPU_QUOTA', 'SLICE_MEMORY_MAX', 'SLICE_TASKS_MAX',
    'SLICE_IO_READ_MAX', 'SLICE_IO_WRITE_MAX',
    'APP_CPUS', 'APP_MEMORY', 'APP_PIDS_LIMIT', 'APP_HEAP_MB',
    'BACKUP_MAX_SIZE', 'REQUEST_BODY_MAX_BYTES', 'REQUEST_BODY_MAX_NGINX',
    'WEB_RATE_LIMIT', 'WEB_RATE_BURST', 'LOGIN_RATE_REGEX',
    'LOGIN_RATE_LIMIT', 'LOGIN_RATE_BURST',
    'SSH_HOST_ALIAS', 'CLIENT_IDENTITY_FILE'
  ];
  for (const key of requiredKeys) {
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
  validateAbsolutePath(config, 'RUNSC_BINARY');

  if (!config.DROP_MOUNT_DIR.startsWith(`${config.DATA_MOUNT_DIR}/`)) {
    throw Error(`DROP_MOUNT_DIR 必须位于 DATA_MOUNT_DIR 之下: ${config.DROP_MOUNT_DIR}`);
  }

  const expectedDataUnit = systemdEscapeMountUnit(config.DATA_MOUNT_DIR);
  const expectedDropUnit = systemdEscapeMountUnit(config.DROP_MOUNT_DIR);
  if (!config.DATA_MOUNT_UNIT) {
    config.DATA_MOUNT_UNIT = expectedDataUnit;
  } else if (config.DATA_MOUNT_UNIT !== expectedDataUnit) {
    throw Error(`DATA_MOUNT_UNIT 与 DATA_MOUNT_DIR 不匹配，期望 ${expectedDataUnit}，实际 ${config.DATA_MOUNT_UNIT}`);
  }
  if (!config.DROP_MOUNT_UNIT) {
    config.DROP_MOUNT_UNIT = expectedDropUnit;
  } else if (config.DROP_MOUNT_UNIT !== expectedDropUnit) {
    throw Error(`DROP_MOUNT_UNIT 与 DROP_MOUNT_DIR 不匹配，期望 ${expectedDropUnit}，实际 ${config.DROP_MOUNT_UNIT}`);
  }

  if (!config.SLICE_NAME) {
    config.SLICE_NAME = `agentbay_${config.TENANT_ID.replace(/-/g, '_')}.slice`;
  }
  assertPattern(config, 'SLICE_NAME', /^[a-z][a-z0-9_]{1,47}\.slice$/, '建议使用不含连字符的顶层 .slice 名称');

  const appUid = parsePositiveInt(config, 'APP_UID', 1000, 65533);
  const appGid = parsePositiveInt(config, 'APP_GID', 1000, 65533);
  const sftpUid = parsePositiveInt(config, 'SFTP_UID', 1000, 65533);
  const sftpGid = parsePositiveInt(config, 'SFTP_GID', 1000, 65533);
  if (appUid === sftpUid || appGid === sftpGid) {
    throw Error('APP_UID/APP_GID 必须与 SFTP_UID/SFTP_GID 分离，否则会破坏交换区权限隔离');
  }

  assertPattern(config, 'SITE_DOMAIN', /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/, '必须为合法域名');
  if (!isValidIpv4(config.PUBLIC_IPV4)) {
    throw Error(`PUBLIC_IPV4 不是合法 IPv4 地址: ${config.PUBLIC_IPV4}`);
  }
  if (!config.SFTP_LISTEN_ADDRESS) {
    config.SFTP_LISTEN_ADDRESS = '0.0.0.0';
  }
  if (!isValidIpv4(config.SFTP_LISTEN_ADDRESS)) {
    throw Error(`SFTP_LISTEN_ADDRESS 不是合法 IPv4 地址: ${config.SFTP_LISTEN_ADDRESS}`);
  }

  const sftpPort = parsePositiveInt(config, 'SFTP_PORT', 1, 65535);
  const gatewayPort = parsePositiveInt(config, 'GATEWAY_LOOPBACK_PORT', 1024, 65535);
  const proxyPort = parsePositiveInt(config, 'PROXY_LOOPBACK_PORT', 1024, 65535);
  if (gatewayPort === proxyPort || sftpPort === gatewayPort || sftpPort === proxyPort) {
    throw Error('SFTP_PORT、GATEWAY_LOOPBACK_PORT 与 PROXY_LOOPBACK_PORT 不可重复');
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

  assertPattern(config, 'DATA_IMAGE_SIZE', /^[1-9][0-9]*[MGT]$/, '如 2G、512M');
  assertPattern(config, 'DROP_IMAGE_SIZE', /^[1-9][0-9]*[MGT]$/, '如 96M、256M');
  assertPattern(config, 'APP_IMAGE', /^[a-zA-Z0-9._:@/-]+$/, '镜像引用不可包含空格或特殊字符');
  assertPattern(config, 'APP_ENTRY', /^[a-zA-Z0-9._/-]+$/, '入口文件路径非法');
  if (config.APP_ENTRY.startsWith('/') || config.APP_ENTRY.split('/').includes('..')) {
    throw Error(`APP_ENTRY 必须为 /app 内的相对路径: ${config.APP_ENTRY}`);
  }
  assertPattern(config, 'APP_HEALTH_PATH', /^\/[a-zA-Z0-9._/?=&-]*$/, '健康检查路径须以 / 开头且不含空格');
  assertPattern(config, 'APP_TZ', /^[a-zA-Z0-9._/+-]+$/, '时区格式非法');
  assertPattern(config, 'DB_FILENAME', /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, '须以字母或数字开头');
  parsePositiveInt(config, 'DB_MAX_BYTES', 4096, 512 * 1024 * 1024);

  config.STORAGE_CHECK_MODULE = config.STORAGE_CHECK_MODULE || '';
  if (config.STORAGE_CHECK_MODULE !== '') {
    if (!/^\/app\/[a-zA-Z0-9._/-]+$/.test(config.STORAGE_CHECK_MODULE) || config.STORAGE_CHECK_MODULE.split('/').includes('..')) {
      throw Error(`STORAGE_CHECK_MODULE 必须为 /app 下的绝对路径或留空: ${config.STORAGE_CHECK_MODULE}`);
    }
  }

  assertPattern(config, 'SLICE_CPU_QUOTA', /^[1-9][0-9]*%$/, '如 70%');
  assertPattern(config, 'SLICE_MEMORY_MAX', /^[1-9][0-9]*[KMGT]$/, '如 576M');
  parsePositiveInt(config, 'SLICE_TASKS_MAX', 16, 65535);
  assertPattern(config, 'SLICE_IO_READ_MAX', /^[1-9][0-9]*[KMGT]$/, '如 12M');
  assertPattern(config, 'SLICE_IO_WRITE_MAX', /^[1-9][0-9]*[KMGT]$/, '如 4M');
  assertPattern(config, 'APP_CPUS', /^(?:0\.[0-9]+|[1-9][0-9]*(?:\.[0-9]+)?)$/, '如 0.50');
  assertPattern(config, 'APP_MEMORY', /^[1-9][0-9]*[kmgKMG]$/, '如 384m');
  parsePositiveInt(config, 'APP_PIDS_LIMIT', 16, 65535);
  parsePositiveInt(config, 'APP_HEAP_MB', 32, 8192);
  assertPattern(config, 'BACKUP_MAX_SIZE', /^[1-9][0-9]*[KMGT]$/, '如 128M');
  parsePositiveInt(config, 'REQUEST_BODY_MAX_BYTES', 1024, 1024 * 1024 * 1024);
  assertPattern(config, 'REQUEST_BODY_MAX_NGINX', /^[1-9][0-9]*[kmgKMG]$/, '如 20m');
  assertPattern(config, 'WEB_RATE_LIMIT', /^[1-9][0-9]*r\/[sm]$/, '如 12r/s');
  parsePositiveInt(config, 'WEB_RATE_BURST', 1, 10000);
  assertPattern(config, 'LOGIN_RATE_REGEX', /^[^\s;{}'"]+$/, '不可包含空白、引号、分号或花括号');
  assertPattern(config, 'LOGIN_RATE_LIMIT', /^[1-9][0-9]*r\/[sm]$/, '如 12r/m');
  parsePositiveInt(config, 'LOGIN_RATE_BURST', 1, 10000);

  return config;
}

function formatShellManifest(config) {
  const manifestKeys = [
    'TENANT_ID', 'SLICE_NAME', 'HOST_CONFIG_DIR', 'DATA_MOUNT_DIR', 'DROP_MOUNT_DIR',
    'DATA_IMAGE_SIZE', 'DROP_IMAGE_SIZE', 'DATA_MOUNT_UNIT', 'DROP_MOUNT_UNIT',
    'APP_UID', 'APP_GID', 'SFTP_USER', 'SFTP_UID', 'SFTP_GID',
    'SITE_DOMAIN', 'LEGACY_HTTPS_PORT', 'PUBLIC_IPV4', 'SFTP_PORT',
    'RUNSC_BINARY', 'APP_IMAGE', 'DB_FILENAME'
  ];
  return manifestKeys.map(key => `${key}='${config[key]}'`).join('\n') + '\n';
}

function renderTemplate(templateContent, config, templateName) {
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

function writeRenderedFile(targetPath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, { mode });
  fs.chmodSync(targetPath, mode);
}

function main() {
  const envPathArg = process.argv[2];
  const outputDirArg = process.argv[3];
  if (!envPathArg || !outputDirArg) {
    throw Error('用法: node bin/render-tenant.mjs <tenant.env> <output-dir>');
  }

  const rawConfig = parseEnvFile(fs.readFileSync(path.resolve(envPathArg), 'utf8'));
  const config = resolveAndValidateConfig(rawConfig);

  const outputRoot = path.resolve(outputDirArg);
  const tenantId = config.TENANT_ID;

  const hostMappings = [
    ['runsc-wrapper.sh.tmpl', 'host/usr/local/bin/runsc', 0o755],
    ['tenant.slice.tmpl', `host/etc/systemd/system/${config.SLICE_NAME}`, 0o644],
    ['data.mount.tmpl', `host/etc/systemd/system/${config.DATA_MOUNT_UNIT}`, 0o644],
    ['drop.mount.tmpl', `host/etc/systemd/system/${config.DROP_MOUNT_UNIT}`, 0o644],
    ['app.service.tmpl', `host/etc/systemd/system/${tenantId}-app.service`, 0o644],
    ['app-ready.conf.tmpl', `host/etc/systemd/system/${tenantId}-app.service.d/ready.conf`, 0o644],
    ['web.socket.tmpl', `host/etc/systemd/system/${tenantId}-web.socket`, 0o644],
    ['web.service.tmpl', `host/etc/systemd/system/${tenantId}-web.service`, 0o644],
    ['gateway.service.tmpl', `host/etc/systemd/system/${tenantId}-gateway.service`, 0o644],
    ['access.service.tmpl', `host/etc/systemd/system/${tenantId}-access.service`, 0o644],
    ['update.path.tmpl', `host/etc/systemd/system/${tenantId}-update.path`, 0o644],
    ['update.service.tmpl', `host/etc/systemd/system/${tenantId}-update.service`, 0o644],
    ['update-exchange.conf.tmpl', `host/etc/systemd/system/${tenantId}-update.service.d/exchange.conf`, 0o644],
    ['site.caddy.tmpl', `host/etc/caddy/${tenantId}.caddy`, 0o644],
    ['gateway.conf.tmpl', `host/config/gateway.conf`, 0o644],
    ['sshd_config.tmpl', `host/config/sshd_config`, 0o644],
    ['db-exchange.sh.tmpl', `host/config/db-exchange.sh`, 0o755]
  ];

  for (const [templateFile, relativeTarget, mode] of hostMappings) {
    const sourcePath = path.join(repoRoot, 'templates/host', templateFile);
    const rendered = renderTemplate(fs.readFileSync(sourcePath, 'utf8'), config, templateFile);
    writeRenderedFile(path.join(outputRoot, relativeTarget), rendered, mode);
  }

  const exchangeRuntime = fs.readFileSync(path.join(repoRoot, 'runtime/db-exchange.js'), 'utf8');
  writeRenderedFile(path.join(outputRoot, 'host/config/db-exchange.js'), exchangeRuntime, 0o644);
  writeRenderedFile(path.join(outputRoot, 'host/manifest.env'), formatShellManifest(config), 0o644);

  const clientMappings = [
    ['ssh_config.tmpl', 'client/ssh_config', 0o644],
    ['AGENTS.md.tmpl', 'client/AGENTS.md', 0o644],
    ['DB_MAINTENANCE.md.tmpl', 'client/DB_MAINTENANCE.md', 0o644],
    ['FIRST_CONNECT.md.tmpl', 'client/FIRST_CONNECT.md', 0o644]
  ];

  for (const [templateFile, relativeTarget, mode] of clientMappings) {
    const sourcePath = path.join(repoRoot, 'templates/client', templateFile);
    const rendered = renderTemplate(fs.readFileSync(sourcePath, 'utf8'), config, templateFile);
    writeRenderedFile(path.join(outputRoot, relativeTarget), rendered, mode);
  }

  const dbToolRuntime = fs.readFileSync(path.join(repoRoot, 'runtime/db-tool.js'), 'utf8');
  writeRenderedFile(path.join(outputRoot, 'client/db-tool.js'), dbToolRuntime, 0o644);

  const dbToolConfig = {
    sshConfig: './ssh_config',
    sshHost: config.SSH_HOST_ALIAS,
    dbFilename: config.DB_FILENAME,
    maxBytes: Number.parseInt(config.DB_MAX_BYTES, 10)
  };
  writeRenderedFile(path.join(outputRoot, 'client/db-tool.json'), JSON.stringify(dbToolConfig, null, 2) + '\n', 0o644);

  console.log(`已为租户 ${tenantId} 生成服务端与客户端配置：${outputRoot}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
