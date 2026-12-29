#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderHostBase, renderTenantConfig } from '../lib/render.mjs';
import {
  addProjectToRegistry,
  auditRegistry,
  loadRegistry,
  projectToEnvConfig,
  removeProjectFromRegistry,
  saveRegistry
} from '../lib/registry.mjs';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

function printUsage() {
  console.log(`用法:
  agentbay host-init --registry <projects.json> [--out <dir>] [--apply] [--dry-run] [--skip-runsc-wrapper]
  agentbay add <id> --registry <projects.json> [--domain <domain>] [--profile micro|small|medium] [--runtime node-uds|python-uds|static|custom-uds] [--db sqlite|none] [--image <ref@sha256:...>] [--entry <file>] [--command <cmd>] [--health <path>] [--storage-check <path>]
  agentbay list --registry <projects.json>
  agentbay doctor --registry <projects.json>
  agentbay render <id|--all> --registry <projects.json> [--out <dir>]
  agentbay install <id> <pubkey> --registry <projects.json> [--out <dir>] [--dry-run] [--skip-runsc-wrapper]
  agentbay pause <id|--all> --registry <projects.json> [--dry-run]
  agentbay remove <id> --registry <projects.json> [--out <dir>] [--purge-data] [--dry-run]`);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function requireRegistryPath(flags) {
  const registryPath = flags.registry;
  if (!registryPath || registryPath === true) {
    throw Error('缺少 --registry <projects.json> 参数');
  }
  return path.resolve(registryPath);
}

function findProject(registry, id) {
  const project = registry.projects.find(item => item.id === id);
  if (!project) {
    throw Error(`注册表中未找到项目: ${id}`);
  }
  return project;
}

function runHostScript(scriptName, args) {
  const scriptPath = path.join(currentDir, scriptName);
  const result = spawnSync('bash', [scriptPath, ...args], { stdio: 'inherit' });
  if (result.status !== 0) {
    throw Error(`${scriptName} 执行失败（退出码 ${result.status ?? 'unknown'}）`);
  }
}

function handleHostInit(flags) {
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const outBase = path.resolve(flags.out && flags.out !== true ? flags.out : 'rendered');
  const hostOut = path.join(outBase, '_host');
  renderHostBase(registry.host, hostOut);
  console.log(`已生成宿主机底座配置: ${hostOut}`);

  if (flags.apply || flags['dry-run']) {
    const scriptArgs = [hostOut];
    if (flags['dry-run']) scriptArgs.push('--dry-run');
    if (flags['skip-runsc-wrapper']) scriptArgs.push('--skip-runsc-wrapper');
    runHostScript('host-init.sh', scriptArgs);
  } else {
    console.log(`如需立即初始化宿主机，请执行: sudo bash ${path.join(currentDir, 'host-init.sh')} ${hostOut}`);
  }
}

function handleAdd(positionals, flags) {
  const projectId = positionals[0];
  if (!projectId) {
    throw Error('用法: agentbay add <id> --registry <projects.json> [选项]');
  }
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const { registry: updated, project, audit } = addProjectToRegistry(registry, {
    id: projectId,
    domain: typeof flags.domain === 'string' ? flags.domain : '',
    profile: typeof flags.profile === 'string' ? flags.profile : undefined,
    runtime: typeof flags.runtime === 'string' ? flags.runtime : undefined,
    dbMode: typeof flags.db === 'string' ? flags.db : undefined,
    appImage: typeof flags.image === 'string' ? flags.image : undefined,
    appEntry: typeof flags.entry === 'string' ? flags.entry : undefined,
    appCommand: typeof flags.command === 'string' ? flags.command : undefined,
    healthPath: typeof flags.health === 'string' ? flags.health : undefined,
    storageCheckModule: typeof flags['storage-check'] === 'string' ? flags['storage-check'] : undefined
  });
  saveRegistry(registryPath, updated);
  console.log(`已登记项目 ${project.id}:`);
  console.log(`  域名: https://${project.domain}/`);
  console.log(`  运行时: ${project.runtime} | 数据库: ${project.dbMode} | 档位: ${project.profile}`);
  console.log(`  UID/GID: app=${project.appUid}, sftp=${project.sftpUid} (${project.sftpUser})`);
  console.log(`  端口: SFTP=${project.sftpPort}, gateway=${project.gatewayLoopbackPort}, proxy=${project.proxyLoopbackPort}`);
  if (audit.warnings.length > 0) {
    for (const warning of audit.warnings) {
      console.warn(`提示: ${warning}`);
    }
  }
}

function handleList(flags) {
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const audit = auditRegistry(registry);
  if (registry.projects.length === 0) {
    console.log('当前注册表暂无项目。');
    return;
  }
  for (const project of registry.projects) {
    console.log(
      `${project.id}\thttps://${project.domain}/\truntime=${project.runtime || 'node-uds'}\tdb=${project.dbMode || 'sqlite'}\tprofile=${project.profile || 'small'}\tsftp=${project.sftpPort}\tuids=${project.appUid}/${project.sftpUid}`
    );
  }
  console.log(
    `\n总计 ${audit.summary.projectCount} 个项目 | 已分配内存之和 ${audit.summary.totalSliceMemoryMiB} MiB（宿主机上限 ${audit.summary.hostMemoryMiB} MiB）| CPU 之和 ${audit.summary.totalSliceCpuPct}%（宿主机上限 ${audit.summary.hostCpuPct}%）| 预留磁盘 ${audit.summary.totalReservedDiskMiB} MiB`
  );
}

function handleDoctor(flags) {
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const audit = auditRegistry(registry);
  if (audit.errors.length > 0) {
    console.error('注册表审计未通过:');
    for (const error of audit.errors) {
      console.error(`  - ${error}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`注册表审计通过（共 ${audit.summary.projectCount} 个项目，无 ID/域名/UID/端口/路径冲突）。`);
  if (audit.summary.baseDomain) {
    console.log(
      `泛解析模式已启用: *.${audit.summary.baseDomain} -> ${registry.host.publicIpv4}（新增项目可省略 --domain 自动派生子域名）`
    );
  }
  if (audit.summary.sftpPorts.length > 0) {
    console.log(`需放行的 SFTP TCP 端口: ${audit.summary.sftpPorts.join(', ')}`);
  }
  console.log(`预留环回磁盘合计 ${audit.summary.totalReservedDiskMiB} MiB（按各项目 DATA_IMAGE_SIZE 累计，上传盘嵌套在数据盘内）。`);
  for (const warning of audit.warnings) {
    console.warn(`注意: ${warning}`);
  }
}

function handleRender(positionals, flags) {
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const audit = auditRegistry(registry);
  if (audit.errors.length > 0) {
    throw Error(`注册表存在冲突，拒绝渲染:\n- ${audit.errors.join('\n- ')}`);
  }
  const outBase = path.resolve(flags.out && flags.out !== true ? flags.out : 'rendered');
  renderHostBase(registry.host, path.join(outBase, '_host'));

  const targets = flags.all ? registry.projects : [findProject(registry, positionals[0])];
  for (const project of targets) {
    const envConfig = projectToEnvConfig(registry, project);
    const targetDir = path.join(outBase, project.id);
    renderTenantConfig(envConfig, targetDir);
    console.log(`已渲染项目 ${project.id} -> ${targetDir}`);
  }
}

function handleInstall(positionals, flags) {
  const projectId = positionals[0];
  const pubkeyPath = positionals[1];
  if (!projectId || !pubkeyPath) {
    throw Error('用法: agentbay install <id> <pubkey> --registry <projects.json> [--out <dir>] [--dry-run] [--skip-runsc-wrapper]');
  }
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const audit = auditRegistry(registry);
  if (audit.errors.length > 0) {
    throw Error(`注册表存在冲突，拒绝安装:\n- ${audit.errors.join('\n- ')}`);
  }
  const project = findProject(registry, projectId);
  const outBase = path.resolve(flags.out && flags.out !== true ? flags.out : 'rendered');
  const targetDir = path.join(outBase, project.id);
  renderTenantConfig(projectToEnvConfig(registry, project), targetDir);

  const scriptArgs = [targetDir, path.resolve(pubkeyPath)];
  if (flags['dry-run']) scriptArgs.push('--dry-run');
  if (flags['skip-runsc-wrapper']) scriptArgs.push('--skip-runsc-wrapper');
  runHostScript('install-tenant.sh', scriptArgs);
}

function handlePause(positionals, flags) {
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const targets = flags.all ? registry.projects : [findProject(registry, positionals[0])];
  for (const project of targets) {
    const units = [`${project.id}-access.service`, `${project.id}-gateway.service`];
    if ((project.runtime || 'node-uds') !== 'static') {
      units.unshift(`${project.id}-update.path`, `${project.id}-app.service`);
    }
    if (flags['dry-run']) {
      console.log(`[dry-run] systemctl stop ${units.join(' ')}`);
    } else {
      const result = spawnSync('systemctl', ['stop', ...units], { stdio: 'inherit' });
      if (result.status !== 0) {
        throw Error(`暂停项目 ${project.id} 失败`);
      }
    }
  }
}

function handleRemove(positionals, flags) {
  const projectId = positionals[0];
  if (!projectId) {
    throw Error('用法: agentbay remove <id> --registry <projects.json> [--out <dir>] [--purge-data] [--dry-run]');
  }
  const registryPath = requireRegistryPath(flags);
  const registry = loadRegistry(registryPath);
  const project = findProject(registry, projectId);
  const outBase = path.resolve(flags.out && flags.out !== true ? flags.out : 'rendered');
  const targetDir = path.join(outBase, project.id);
  if (!fs.existsSync(path.join(targetDir, 'host/manifest.env'))) {
    renderTenantConfig(projectToEnvConfig(registry, project), targetDir);
  }
  const scriptArgs = [targetDir];
  if (flags['purge-data']) scriptArgs.push('--purge-data');
  if (flags['dry-run']) scriptArgs.push('--dry-run');
  runHostScript('remove-tenant.sh', scriptArgs);
  if (flags['dry-run']) {
    console.log(`[dry-run] 将从注册表移除项目 ${project.id}`);
    return;
  }
  saveRegistry(registryPath, removeProjectFromRegistry(registry, project.id));
  console.log(`已从注册表移除项目 ${project.id}。`);
}

function main() {
  const command = process.argv[2];
  if (!command || command === '-h' || command === '--help') {
    printUsage();
    return;
  }
  const { positionals, flags } = parseArgs(process.argv.slice(3));
  switch (command) {
    case 'host-init':
      handleHostInit(flags);
      break;
    case 'add':
      handleAdd(positionals, flags);
      break;
    case 'list':
      handleList(flags);
      break;
    case 'doctor':
      handleDoctor(flags);
      break;
    case 'render':
      handleRender(positionals, flags);
      break;
    case 'install':
      handleInstall(positionals, flags);
      break;
    case 'pause':
      handlePause(positionals, flags);
      break;
    case 'remove':
      handleRemove(positionals, flags);
      break;
    default:
      throw Error(`未知子命令: ${command}`);
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
