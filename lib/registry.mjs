import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DB_EXCHANGE_IMAGE,
  SUPPORTED_DB_MODES,
  SUPPORTED_RUNTIMES,
  isValidDomain,
  isValidIpv4,
  parseSizeToMiB,
  resolveAndValidateConfig
} from './render.mjs';

export const RESOURCE_PROFILES = {
  micro: {
    DATA_IMAGE_SIZE: '512M',
    DROP_IMAGE_SIZE: '64M',
    SLICE_CPU_QUOTA: '40%',
    SLICE_MEMORY_MAX: '256M',
    SLICE_TASKS_MAX: '96',
    SLICE_IO_READ_MAX: '10M',
    SLICE_IO_WRITE_MAX: '4M',
    APP_CPUS: '0.3',
    APP_MEMORY: '192m',
    APP_PIDS_LIMIT: '64',
    APP_HEAP_MB: '128',
    BACKUP_MAX_SIZE: '64M',
    DB_MAX_BYTES: '16777216',
    REQUEST_BODY_MAX_BYTES: '10485760',
    REQUEST_BODY_MAX_NGINX: '10m',
    WEB_RATE_LIMIT: '10r/s',
    WEB_RATE_BURST: '20',
    LOGIN_RATE_REGEX: '^/api/.*/login$',
    LOGIN_RATE_LIMIT: '10r/m',
    LOGIN_RATE_BURST: '5'
  },
  small: {
    DATA_IMAGE_SIZE: '2G',
    DROP_IMAGE_SIZE: '96M',
    SLICE_CPU_QUOTA: '70%',
    SLICE_MEMORY_MAX: '576M',
    SLICE_TASKS_MAX: '192',
    SLICE_IO_READ_MAX: '15M',
    SLICE_IO_WRITE_MAX: '5M',
    APP_CPUS: '0.5',
    APP_MEMORY: '384m',
    APP_PIDS_LIMIT: '128',
    APP_HEAP_MB: '224',
    BACKUP_MAX_SIZE: '128M',
    DB_MAX_BYTES: '33554432',
    REQUEST_BODY_MAX_BYTES: '20971520',
    REQUEST_BODY_MAX_NGINX: '20m',
    WEB_RATE_LIMIT: '12r/s',
    WEB_RATE_BURST: '24',
    LOGIN_RATE_REGEX: '^/api/.*/login$',
    LOGIN_RATE_LIMIT: '12r/m',
    LOGIN_RATE_BURST: '5'
  },
  medium: {
    DATA_IMAGE_SIZE: '4G',
    DROP_IMAGE_SIZE: '192M',
    SLICE_CPU_QUOTA: '100%',
    SLICE_MEMORY_MAX: '1024M',
    SLICE_TASKS_MAX: '256',
    SLICE_IO_READ_MAX: '25M',
    SLICE_IO_WRITE_MAX: '10M',
    APP_CPUS: '0.8',
    APP_MEMORY: '768m',
    APP_PIDS_LIMIT: '192',
    APP_HEAP_MB: '512',
    BACKUP_MAX_SIZE: '256M',
    DB_MAX_BYTES: '67108864',
    REQUEST_BODY_MAX_BYTES: '31457280',
    REQUEST_BODY_MAX_NGINX: '30m',
    WEB_RATE_LIMIT: '20r/s',
    WEB_RATE_BURST: '40',
    LOGIN_RATE_REGEX: '^/api/.*/login$',
    LOGIN_RATE_LIMIT: '15r/m',
    LOGIN_RATE_BURST: '6'
  }
};

export const DEFAULT_IMAGES = {
  'node-uds': 'node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202'
};

function parseMemoryToMiB(spec) {
  return parseSizeToMiB(spec);
}

function parseCpuPercent(spec) {
  const match = /^([0-9]+)%$/.exec(String(spec).trim());
  return match ? Number.parseInt(match[1], 10) : 0;
}

export function loadRegistry(registryPath) {
  const resolvedPath = path.resolve(registryPath);
  const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !parsed.host || !Array.isArray(parsed.projects)) {
    throw Error(`注册表格式无效: ${resolvedPath}`);
  }
  return parsed;
}

export function saveRegistry(registryPath, registry) {
  const resolvedPath = path.resolve(registryPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  const tempPath = `${resolvedPath}.tmp.${process.pid}`;
  fs.writeFileSync(tempPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  fs.renameSync(tempPath, resolvedPath);
}

export function projectToEnvConfig(registry, project) {
  const host = registry.host;
  const profileName = project.profile || 'small';
  const profile = RESOURCE_PROFILES[profileName];
  if (!profile) {
    throw Error(`项目 ${project.id} 使用了未知的资源档位: ${profileName}`);
  }
  const baseConfigDir = (host.baseConfigDir || '/srv/agentbay').replace(/\/+$/, '');
  const baseDataDir = (host.baseDataDir || '/srv/agentbay-data').replace(/\/+$/, '');
  const runtime = project.runtime || 'node-uds';
  const dbMode = project.dbMode || (runtime === 'static' ? 'none' : 'sqlite');

  const envConfig = {
    TENANT_ID: project.id,
    RUNTIME_PRESET: runtime,
    DB_MODE: dbMode,
    CADDY_MODE: 'directory',
    SLICE_NAME: project.sliceName || '',
    HOST_CONFIG_DIR: project.hostConfigDir || `${baseConfigDir}/${project.id}`,
    DATA_MOUNT_DIR: project.dataMountDir || `${baseDataDir}/${project.id}`,
    DROP_MOUNT_DIR: project.dropMountDir || `${baseDataDir}/${project.id}/drop`,
    HOST_DISK_DEVICE: host.diskDevice || '/dev/vda',
    APP_UID: String(project.appUid),
    APP_GID: String(project.appGid),
    SFTP_USER: project.sftpUser,
    SFTP_UID: String(project.sftpUid),
    SFTP_GID: String(project.sftpGid),
    SITE_DOMAIN: project.domain,
    LEGACY_HTTPS_PORT: project.legacyHttpsPort ? String(project.legacyHttpsPort) : '',
    PUBLIC_IPV4: host.publicIpv4,
    SFTP_LISTEN_ADDRESS: host.sftpListenAddress || '0.0.0.0',
    SFTP_PORT: String(project.sftpPort),
    GATEWAY_LOOPBACK_PORT: String(project.gatewayLoopbackPort),
    PROXY_LOOPBACK_PORT: String(project.proxyLoopbackPort),
    RUNSC_BINARY: host.runscBinary || '/srv/agentbay/runtime/runsc',
    APP_IMAGE: project.appImage || '',
    DB_EXCHANGE_IMAGE: project.dbExchangeImage || host.dbExchangeImage || DEFAULT_DB_EXCHANGE_IMAGE,
    APP_ENTRY: project.appEntry || (runtime === 'python-uds' ? 'app.py' : runtime === 'node-uds' ? 'server.js' : ''),
    APP_COMMAND: project.appCommand || '',
    APP_HEALTH_PATH: project.healthPath || (runtime === 'static' ? '/' : '/health'),
    APP_TZ: project.tz || 'Asia/Shanghai',
    DB_FILENAME: project.dbFilename || 'app.sqlite',
    STORAGE_CHECK_MODULE: project.storageCheckModule || '',
    SSH_HOST_ALIAS: project.sshHostAlias || project.id,
    CLIENT_IDENTITY_FILE: project.clientIdentityFile || `~/.ssh/id_ed25519_${project.id.replace(/-/g, '_')}_deploy`,
    ...profile,
    ...(project.overrides || {})
  };

  return envConfig;
}

export function auditRegistry(registry) {
  const errors = [];
  const warnings = [];
  const host = registry.host || {};

  if (!isValidIpv4(String(host.publicIpv4 || ''))) {
    errors.push(`host.publicIpv4 非法: ${host.publicIpv4}`);
  }
  if (host.baseDomain && !isValidDomain(String(host.baseDomain))) {
    errors.push(`host.baseDomain 格式非法: ${host.baseDomain}`);
  }

  const seenIds = new Set();
  const seenDomains = new Set();
  const seenSftpUsers = new Set();
  const seenUids = new Map();
  const seenGids = new Map();
  const seenSftpPorts = new Map();
  const seenLoopbackPorts = new Map();
  const seenPaths = new Map();

  let totalSliceMemoryMiB = 0;
  let totalSliceCpuPct = 0;
  let totalReservedDiskMiB = 0;

  for (const project of registry.projects) {
    if (seenIds.has(project.id)) {
      errors.push(`重复的项目 ID: ${project.id}`);
    }
    seenIds.add(project.id);

    let resolved;
    try {
      const envConfig = projectToEnvConfig(registry, project);
      resolved = resolveAndValidateConfig(envConfig);
    } catch (error) {
      errors.push(`项目 ${project.id || '(未命名)'} 配置无效: ${error.message}`);
      continue;
    }

    const domainKey = resolved.SITE_DOMAIN.toLowerCase();
    if (seenDomains.has(domainKey)) {
      errors.push(`域名冲突: ${resolved.SITE_DOMAIN}`);
    }
    seenDomains.add(domainKey);

    if (seenSftpUsers.has(resolved.SFTP_USER)) {
      errors.push(`SFTP 用户名冲突: ${resolved.SFTP_USER}`);
    }
    seenSftpUsers.add(resolved.SFTP_USER);

    for (const [label, uid] of [
      [`${project.id}.appUid`, resolved.APP_UID],
      [`${project.id}.sftpUid`, resolved.SFTP_UID]
    ]) {
      if (seenUids.has(uid)) {
        errors.push(`UID 冲突 (${uid}): ${seenUids.get(uid)} 与 ${label}`);
      } else {
        seenUids.set(uid, label);
      }
    }
    for (const [label, gid] of [
      [`${project.id}.appGid`, resolved.APP_GID],
      [`${project.id}.sftpGid`, resolved.SFTP_GID]
    ]) {
      if (seenGids.has(gid)) {
        errors.push(`GID 冲突 (${gid}): ${seenGids.get(gid)} 与 ${label}`);
      } else {
        seenGids.set(gid, label);
      }
    }

    if (seenSftpPorts.has(resolved.SFTP_PORT)) {
      errors.push(`SFTP 端口冲突 (${resolved.SFTP_PORT}): ${seenSftpPorts.get(resolved.SFTP_PORT)} 与 ${project.id}`);
    } else {
      seenSftpPorts.set(resolved.SFTP_PORT, project.id);
    }

    for (const [label, port] of [
      [`${project.id}.gateway`, resolved.GATEWAY_LOOPBACK_PORT],
      [`${project.id}.proxy`, resolved.PROXY_LOOPBACK_PORT]
    ]) {
      if (seenLoopbackPorts.has(port)) {
        errors.push(`本地回环端口冲突 (${port}): ${seenLoopbackPorts.get(port)} 与 ${label}`);
      } else {
        seenLoopbackPorts.set(port, label);
      }
    }

    for (const dirPath of [resolved.HOST_CONFIG_DIR, resolved.DATA_MOUNT_DIR, resolved.DROP_MOUNT_DIR]) {
      if (seenPaths.has(dirPath)) {
        errors.push(`目录路径冲突 (${dirPath}): ${seenPaths.get(dirPath)} 与 ${project.id}`);
      } else {
        seenPaths.set(dirPath, project.id);
      }
    }

    totalSliceMemoryMiB += parseMemoryToMiB(resolved.SLICE_MEMORY_MAX);
    totalSliceCpuPct += parseCpuPercent(resolved.SLICE_CPU_QUOTA);
    totalReservedDiskMiB += parseSizeToMiB(resolved.DATA_IMAGE_SIZE);
  }

  const hostMemoryMiB = parseMemoryToMiB(host.budget?.memoryMax || '2G');
  const hostCpuPct = parseCpuPercent(host.budget?.cpuQuota || '150%');
  if (hostMemoryMiB > 0 && totalSliceMemoryMiB > hostMemoryMiB) {
    warnings.push(
      `所有项目 MemoryMax 之和（${totalSliceMemoryMiB} MiB）高于宿主机总上限 agentbay.slice（${hostMemoryMiB} MiB），高峰期将由父级 slice 限流保护宿主机`
    );
  }
  if (hostCpuPct > 0 && totalSliceCpuPct > hostCpuPct) {
    warnings.push(
      `所有项目 CPUQuota 之和（${totalSliceCpuPct}%）高于宿主机总上限 agentbay.slice（${hostCpuPct}%），高峰期将由父级 slice 统一兜底`
    );
  }

  const sftpPorts = [...seenSftpPorts.keys()].map(value => Number.parseInt(value, 10)).sort((a, b) => a - b);
  return {
    errors,
    warnings,
    summary: {
      projectCount: registry.projects.length,
      totalSliceMemoryMiB,
      hostMemoryMiB,
      totalSliceCpuPct,
      hostCpuPct,
      totalReservedDiskMiB,
      sftpPorts,
      baseDomain: host.baseDomain || null
    }
  };
}

function nextFreePair(startValue, usedSet) {
  let candidate = startValue;
  while (usedSet.has(candidate) || usedSet.has(candidate + 1)) {
    candidate += 2;
  }
  return [candidate, candidate + 1];
}

function nextFreeSingle(startValue, usedSet) {
  let candidate = startValue;
  while (usedSet.has(candidate)) {
    candidate += 1;
  }
  return candidate;
}

export function addProjectToRegistry(registry, options) {
  const id = String(options.id || '').trim();
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) {
    throw Error(`项目 ID 非法（仅允许小写字母、数字和连字符，且须以字母开头）: ${id}`);
  }
  if (registry.projects.some(item => item.id === id)) {
    throw Error(`项目 ID 已存在: ${id}`);
  }

  let domain = String(options.domain || '').trim();
  if (!domain) {
    const baseDomain = String(registry.host?.baseDomain || '').trim();
    if (!baseDomain) {
      throw Error('未指定 --domain，且注册表未配置 host.baseDomain，无法自动派生域名');
    }
    domain = `${id}.${baseDomain}`;
  }
  if (!isValidDomain(domain)) {
    throw Error(`域名格式非法: ${domain}`);
  }
  if (registry.projects.some(item => String(item.domain).toLowerCase() === domain.toLowerCase())) {
    throw Error(`域名已被其他项目占用: ${domain}`);
  }

  const runtime = options.runtime || 'node-uds';
  if (!SUPPORTED_RUNTIMES.includes(runtime)) {
    throw Error(`不支持的运行时: ${runtime}（可选 ${SUPPORTED_RUNTIMES.join(' | ')}）`);
  }
  const profile = options.profile || (runtime === 'static' ? 'micro' : 'small');
  if (!(profile in RESOURCE_PROFILES)) {
    throw Error(`不支持的资源档位: ${profile}（可选 ${Object.keys(RESOURCE_PROFILES).join(' | ')}）`);
  }
  const dbMode = options.dbMode || (runtime === 'static' ? 'none' : 'sqlite');
  if (!SUPPORTED_DB_MODES.includes(dbMode)) {
    throw Error(`不支持的数据库模式: ${dbMode}（可选 ${SUPPORTED_DB_MODES.join(' | ')}）`);
  }
  if (runtime === 'static' && dbMode !== 'none') {
    throw Error('static 运行时不支持 sqlite 数据库门禁，请将 --db 设为 none 或留空');
  }

  const usedUids = new Set();
  const usedSftpPorts = new Set();
  const usedLoopbackPorts = new Set();
  for (const item of registry.projects) {
    usedUids.add(Number(item.appUid));
    usedUids.add(Number(item.appGid));
    usedUids.add(Number(item.sftpUid));
    usedUids.add(Number(item.sftpGid));
    usedSftpPorts.add(Number(item.sftpPort));
    usedLoopbackPorts.add(Number(item.gatewayLoopbackPort));
    usedLoopbackPorts.add(Number(item.proxyLoopbackPort));
  }

  const ranges = registry.ranges || {};
  const [appUid, sftpUid] = nextFreePair(Number(ranges.uidStart || 30000), usedUids);
  const sftpPort = nextFreeSingle(Number(ranges.sftpPortStart || 26000), usedSftpPorts);
  const [gatewayLoopbackPort, proxyLoopbackPort] = nextFreePair(
    Number(ranges.loopbackPortStart || 19000),
    usedLoopbackPorts
  );

  const sanitizedUnderscore = id.replace(/-/g, '_');
  const sftpUser = `ab_${sanitizedUnderscore}`.slice(0, 32);
  const project = {
    id,
    domain,
    runtime,
    dbMode,
    profile,
    healthPath: options.healthPath || (runtime === 'static' ? '/' : '/health'),
    appUid,
    appGid: appUid,
    sftpUser,
    sftpUid,
    sftpGid: sftpUid,
    sftpPort,
    gatewayLoopbackPort,
    proxyLoopbackPort,
    sshHostAlias: options.sshHostAlias || id,
    clientIdentityFile: options.clientIdentityFile || `~/.ssh/id_ed25519_${sanitizedUnderscore}_deploy`
  };

  if (runtime !== 'static') {
    project.appImage = options.appImage || DEFAULT_IMAGES[runtime] || '';
    if (!project.appImage) {
      throw Error(`${runtime} 运行时必须通过 --image 指定固定 @sha256 摘要镜像`);
    }
    if (runtime === 'custom-uds') {
      project.appCommand = options.appCommand || '';
    } else {
      project.appEntry = options.appEntry || (runtime === 'python-uds' ? 'app.py' : 'server.js');
      if (options.appCommand) {
        project.appCommand = options.appCommand;
      }
    }
    if (dbMode === 'sqlite') {
      project.dbFilename = options.dbFilename || 'app.sqlite';
      if (options.storageCheckModule !== undefined) {
        project.storageCheckModule = options.storageCheckModule;
      }
    }
  }

  const candidateRegistry = {
    ...registry,
    projects: [...registry.projects, project]
  };
  const audit = auditRegistry(candidateRegistry);
  if (audit.errors.length > 0) {
    throw Error(`新增项目校验失败:\n- ${audit.errors.join('\n- ')}`);
  }
  return { registry: candidateRegistry, project, audit };
}

export function removeProjectFromRegistry(registry, projectId) {
  const project = registry.projects.find(item => item.id === projectId);
  if (!project) {
    throw Error(`注册表中未找到项目: ${projectId}`);
  }
  return {
    ...registry,
    projects: registry.projects.filter(item => item.id !== projectId)
  };
}
