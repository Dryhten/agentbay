import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '..');
const cliPath = path.join(repoRoot, 'bin/agentbay.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
}

test('agentbay CLI manages host-init, wildcard baseDomain auto-allocation, multi-runtime render, install and remove dry-runs', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbay-multi-'));
  try {
    const registryPath = path.join(tempDir, 'projects.json');
    fs.copyFileSync(path.join(repoRoot, 'config/projects.example.json'), registryPath);
    const renderedRoot = path.join(tempDir, 'rendered');

    const hostInit = runCli(['host-init', '--registry', registryPath, '--out', renderedRoot, '--dry-run']);
    assert.equal(hostInit.status, 0, hostInit.stderr);
    assert.match(hostInit.stdout, /import \/etc\/caddy\/agentbay\.d\/\*\.caddy/);
    const hostSlice = fs.readFileSync(path.join(renderedRoot, '_host/etc/systemd/system/agentbay.slice'), 'utf8');
    assert.match(hostSlice, /MemoryMax=2G/);
    assert.match(hostSlice, /CPUQuota=150%/);

    const addWildcard = runCli([
      'add', 'shop-api',
      '--registry', registryPath,
      '--runtime', 'python-uds',
      '--db', 'none',
      '--profile', 'small',
      '--image', 'python@sha256:1111111111111111111111111111111111111111111111111111111111111111'
    ]);
    assert.equal(addWildcard.status, 0, addWildcard.stderr);
    assert.match(addWildcard.stdout, /https:\/\/shop-api\.apps\.example\.com\//);

    const addCustomDomain = runCli([
      'add', 'docs-portal',
      '--registry', registryPath,
      '--domain', 'docs.custom-example.org',
      '--runtime', 'static'
    ]);
    assert.equal(addCustomDomain.status, 0, addCustomDomain.stderr);
    assert.match(addCustomDomain.stdout, /https:\/\/docs\.custom-example\.org\//);

    const duplicateDomain = runCli([
      'add', 'conflict-site',
      '--registry', registryPath,
      '--domain', 'docs.custom-example.org',
      '--runtime', 'static'
    ]);
    assert.notEqual(duplicateDomain.status, 0, 'duplicate domain must be rejected');

    const invalidStaticSqlite = runCli([
      'add', 'bad-static',
      '--registry', registryPath,
      '--runtime', 'static',
      '--db', 'sqlite'
    ]);
    assert.notEqual(invalidStaticSqlite.status, 0, 'static runtime with sqlite must be rejected');

    const updatedRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    assert.equal(updatedRegistry.projects.length, 4);
    const shopProject = updatedRegistry.projects.find(item => item.id === 'shop-api');
    assert.equal(shopProject.domain, 'shop-api.apps.example.com');
    assert.equal(shopProject.appUid, 30004);
    assert.equal(shopProject.sftpUid, 30005);
    assert.equal(shopProject.sftpPort, 26002);
    assert.equal(shopProject.gatewayLoopbackPort, 19004);
    assert.equal(shopProject.proxyLoopbackPort, 19005);

    const doctor = runCli(['doctor', '--registry', registryPath]);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /注册表审计通过（共 4 个项目/);
    assert.match(doctor.stdout, /\*\.apps\.example\.com -> 203\.0\.113\.10/);
    assert.match(doctor.stdout, /预留环回磁盘合计 5120 MiB/);

    const pythonWithoutImage = runCli([
      'add', 'py-missing-image',
      '--registry', registryPath,
      '--runtime', 'python-uds',
      '--db', 'none'
    ]);
    assert.notEqual(pythonWithoutImage.status, 0, 'python-uds without --image must be rejected');

    const listOut = runCli(['list', '--registry', registryPath]);
    assert.equal(listOut.status, 0, listOut.stderr);
    assert.match(listOut.stdout, /shop-api/);
    assert.match(listOut.stdout, /docs-portal/);

    const renderAll = runCli(['render', '--all', '--registry', registryPath, '--out', renderedRoot]);
    assert.equal(renderAll.status, 0, renderAll.stderr);

    const pythonAppUnit = fs.readFileSync(
      path.join(renderedRoot, 'shop-api/host/etc/systemd/system/shop-api-app.service'),
      'utf8'
    );
    assert.match(pythonAppUnit, /--cgroup-parent=agentbay-shop_api\.slice/);
    assert.match(pythonAppUnit, /python3 app\.py/);
    assert.equal(fs.existsSync(path.join(renderedRoot, 'shop-api/host/config/db-exchange.js')), false);
    assert.equal(fs.existsSync(path.join(renderedRoot, 'shop-api/client/db-tool.js')), false);

    const staticCaddy = fs.readFileSync(
      path.join(renderedRoot, 'docs-portal/host/etc/caddy/agentbay.d/docs-portal.caddy'),
      'utf8'
    );
    assert.match(staticCaddy, /^docs\.custom-example\.org \{/);
    const staticSshd = fs.readFileSync(path.join(renderedRoot, 'docs-portal/host/config/sshd_config'), 'utf8');
    assert.match(staticSshd, /AllowTcpForwarding no/);
    const staticGateway = fs.readFileSync(path.join(renderedRoot, 'docs-portal/host/config/gateway.conf'), 'utf8');
    assert.match(staticGateway, /proxy_temp_path \/run\/docs-portal-gateway\/proxy;/);
    const staticAccess = fs.readFileSync(
      path.join(renderedRoot, 'docs-portal/host/etc/systemd/system/docs-portal-access.service'),
      'utf8'
    );
    assert.match(staticAccess, /Slice=agentbay-docs_portal\.slice/);
    assert.equal(fs.existsSync(path.join(renderedRoot, 'docs-portal/host/etc/systemd/system/docs-portal-app.service')), false);

    const pubkeyPath = path.join(tempDir, 'friend.pub');
    fs.writeFileSync(pubkeyPath, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyForMultiProjectTest friend@example\n');

    const installStatic = runCli(['install', 'docs-portal', pubkeyPath, '--registry', registryPath, '--out', renderedRoot, '--dry-run']);
    assert.equal(installStatic.status, 0, installStatic.stderr);
    assert.match(installStatic.stdout, /\/etc\/caddy\/agentbay\.d\/docs-portal\.caddy/);
    assert.doesNotMatch(installStatic.stdout, /docs-portal-app\.service/);

    const pauseShop = runCli(['pause', 'shop-api', '--registry', registryPath, '--dry-run']);
    assert.equal(pauseShop.status, 0, pauseShop.stderr);
    assert.match(pauseShop.stdout, /systemctl stop shop-api-update\.path shop-api-app\.service shop-api-access\.service shop-api-gateway\.service/);

    const removeStatic = runCli(['remove', 'docs-portal', '--registry', registryPath, '--out', renderedRoot, '--dry-run']);
    assert.equal(removeStatic.status, 0, removeStatic.stderr);
    assert.match(removeStatic.stdout, /rm -f \/etc\/caddy\/agentbay\.d\/docs-portal\.caddy/);
    assert.match(removeStatic.stdout, /项目 docs-portal 已独立下线/);
    assert.match(removeStatic.stdout, /将从注册表移除项目 docs-portal/);
    const registryAfterDryRemove = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    assert.equal(registryAfterDryRemove.projects.some(item => item.id === 'docs-portal'), true);

    const addPythonDb = runCli([
      'add', 'py-db',
      '--registry', registryPath,
      '--runtime', 'python-uds',
      '--db', 'sqlite',
      '--profile', 'micro',
      '--image', 'python@sha256:1111111111111111111111111111111111111111111111111111111111111111'
    ]);
    assert.equal(addPythonDb.status, 0, addPythonDb.stderr);
    const renderPythonDb = runCli(['render', 'py-db', '--registry', registryPath, '--out', renderedRoot]);
    assert.equal(renderPythonDb.status, 0, renderPythonDb.stderr);
    const pythonExchange = fs.readFileSync(path.join(renderedRoot, 'py-db/host/config/db-exchange.sh'), 'utf8');
    assert.match(pythonExchange, /node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202/);
    assert.doesNotMatch(pythonExchange, /python@sha256:1111111111111111111111111111111111111111111111111111111111111111/);
    assert.match(pythonExchange, /--memory=96m/);
    assert.match(pythonExchange, /--cpus=0\.3/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
