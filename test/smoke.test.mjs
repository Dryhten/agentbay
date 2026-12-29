import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '..');

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function findSftpServer() {
  const candidates = ['/usr/libexec/sftp-server', '/usr/lib/openssh/sftp-server'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

test('render-tenant generates complete host and client bundles with auto-derived slice and mount units', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbay-render-'));
  try {
    const outputDir = path.join(tempDir, 'rendered');
    const envFile = path.join(repoRoot, 'config/tenant.example.env');
    const result = spawnSync(process.execPath, [path.join(repoRoot, 'bin/render-tenant.mjs'), envFile, outputDir], {
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);

    const expectedFiles = [
      'host/usr/local/bin/runsc',
      'host/etc/systemd/system/agentbay-demo_app.slice',
      'host/etc/systemd/system/srv-demo\\x2dapp.mount',
      'host/etc/systemd/system/srv-demo\\x2dapp-drop.mount',
      'host/etc/systemd/system/demo-app-app.service',
      'host/etc/systemd/system/demo-app-app.service.d/ready.conf',
      'host/etc/systemd/system/demo-app-web.socket',
      'host/etc/systemd/system/demo-app-web.service',
      'host/etc/systemd/system/demo-app-gateway.service',
      'host/etc/systemd/system/demo-app-access.service',
      'host/etc/systemd/system/demo-app-update.path',
      'host/etc/systemd/system/demo-app-update.service',
      'host/etc/systemd/system/demo-app-update.service.d/exchange.conf',
      'host/etc/caddy/agentbay.d/demo-app.caddy',
      'host/config/gateway.conf',
      'host/config/sshd_config',
      'host/config/db-exchange.sh',
      'host/config/db-exchange.js',
      'host/manifest.env',
      'client/ssh_config',
      'client/AGENTS.md',
      'client/DB_MAINTENANCE.md',
      'client/FIRST_CONNECT.md',
      'client/db-tool.js',
      'client/db-tool.json'
    ];

    for (const relativePath of expectedFiles) {
      const fullPath = path.join(outputDir, relativePath);
      assert.ok(fs.existsSync(fullPath), `missing rendered file: ${relativePath}`);
      const content = fs.readFileSync(fullPath, 'utf8');
      assert.ok(!/\{\{[A-Z0-9_]+\}\}/.test(content), `unresolved placeholder in ${relativePath}`);
    }

    const dataMount = fs.readFileSync(path.join(outputDir, 'host/etc/systemd/system/srv-demo\\x2dapp.mount'), 'utf8');
    assert.match(dataMount, /What=\/srv\/agentbay\/demo-app\/data\.img/);
    const webService = fs.readFileSync(path.join(outputDir, 'host/etc/systemd/system/demo-app-web.service'), 'utf8');
    assert.match(webService, /SupplementaryGroups=29417/);
    assert.match(webService, /Slice=agentbay-demo_app\.slice/);
    const sshdConfig = fs.readFileSync(path.join(outputDir, 'host/config/sshd_config'), 'utf8');
    assert.match(sshdConfig, /ListenAddress 0\.0\.0\.0/);
    const accessService = fs.readFileSync(path.join(outputDir, 'host/etc/systemd/system/demo-app-access.service'), 'utf8');
    assert.match(accessService, /Slice=agentbay-demo_app\.slice/);
    const dbExchange = fs.readFileSync(path.join(outputDir, 'host/config/db-exchange.sh'), 'utf8');
    assert.match(dbExchange, /node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202/);
    assert.match(dbExchange, /--memory=320m/);
    assert.doesNotMatch(dbExchange, /\{\{/);
    const caddyConfig = fs.readFileSync(path.join(outputDir, 'host/etc/caddy/agentbay.d/demo-app.caddy'), 'utf8');
    assert.ok(!caddyConfig.includes('redir https://'), 'legacy redirect block should be omitted when LEGACY_HTTPS_PORT is empty');

    for (const scriptFile of ['host/config/db-exchange.js', 'client/db-tool.js']) {
      const check = spawnSync(process.execPath, ['--check', path.join(outputDir, scriptFile)], { encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
    }
    for (const shellFile of ['host/config/db-exchange.sh', 'host/usr/local/bin/runsc']) {
      const shellCheck = spawnSync('sh', ['-n', path.join(outputDir, shellFile)], { encoding: 'utf8' });
      assert.equal(shellCheck.status, 0, shellCheck.stderr);
    }
    for (const hostScript of ['bin/host-init.sh', 'bin/install-tenant.sh', 'bin/remove-tenant.sh']) {
      const scriptSyntax = spawnSync('bash', ['-n', path.join(repoRoot, hostScript)], { encoding: 'utf8' });
      assert.equal(scriptSyntax.status, 0, scriptSyntax.stderr);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('render-tenant supports optional legacy port, empty storage module, and rejects unsafe configs', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbay-validate-'));
  try {
    const baseEnv = fs.readFileSync(path.join(repoRoot, 'config/tenant.example.env'), 'utf8');
    const customEnvPath = path.join(tempDir, 'custom.env');
    const customEnv = baseEnv
      .replace(/^LEGACY_HTTPS_PORT=$/m, 'LEGACY_HTTPS_PORT=28088')
      .replace(/^STORAGE_CHECK_MODULE=\/app\/storage\.js$/m, 'STORAGE_CHECK_MODULE=');
    fs.writeFileSync(customEnvPath, customEnv);

    const customOut = path.join(tempDir, 'out-custom');
    const customRun = spawnSync(process.execPath, [path.join(repoRoot, 'bin/render-tenant.mjs'), customEnvPath, customOut], {
      encoding: 'utf8'
    });
    assert.equal(customRun.status, 0, customRun.stderr);
    const caddyText = fs.readFileSync(path.join(customOut, 'host/etc/caddy/agentbay.d/demo-app.caddy'), 'utf8');
    assert.match(caddyText, /https:\/\/app\.example\.com:28088/);

    const invalidMutations = [
      ['same uid', baseEnv.replace(/^SFTP_UID=29418$/m, 'SFTP_UID=29417')],
      ['bad mount unit', baseEnv.replace(/^DATA_MOUNT_UNIT=$/m, 'DATA_MOUNT_UNIT=wrong.mount')],
      ['slice with hyphen', baseEnv.replace(/^SLICE_NAME=$/m, 'SLICE_NAME=bad-slice.slice')],
      ['duplicate port', baseEnv.replace(/^PROXY_LOOPBACK_PORT=18789$/m, 'PROXY_LOOPBACK_PORT=18790')],
      ['bad db filename', baseEnv.replace(/^DB_FILENAME=app\.sqlite$/m, 'DB_FILENAME=..')],
      ['drop outside data', baseEnv.replace(/^DROP_MOUNT_DIR=\/srv\/demo-app\/drop$/m, 'DROP_MOUNT_DIR=/tmp/drop')],
      ['shell injection image', baseEnv.replace(/^APP_IMAGE=.*$/m, 'APP_IMAGE=node;rm -rf /')],
      ['placeholder image', baseEnv.replace(/^APP_IMAGE=.*$/m, 'APP_IMAGE=node@sha256:0000000000000000000000000000000000000000000000000000000000000000')]
    ];

    for (const [label, brokenContent] of invalidMutations) {
      const badEnvPath = path.join(tempDir, `${label.replace(/\s+/g, '-')}.env`);
      fs.writeFileSync(badEnvPath, brokenContent);
      const badRun = spawnSync(process.execPath, [path.join(repoRoot, 'bin/render-tenant.mjs'), badEnvPath, path.join(tempDir, 'bad-out')], {
        encoding: 'utf8'
      });
      assert.notEqual(badRun.status, 0, `expected failure for invalid config: ${label}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('install-tenant.sh supports --dry-run and rejects non-ed25519 keys', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbay-install-'));
  try {
    const renderedDir = path.join(tempDir, 'rendered');
    const renderRun = spawnSync(process.execPath, [
      path.join(repoRoot, 'bin/render-tenant.mjs'),
      path.join(repoRoot, 'config/tenant.example.env'),
      renderedDir
    ], { encoding: 'utf8' });
    assert.equal(renderRun.status, 0, renderRun.stderr);

    const pubkeyPath = path.join(tempDir, 'deploy.pub');
    fs.writeFileSync(pubkeyPath, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyForDryRunValidationOnly test@example\n');
    const dryRun = spawnSync('bash', [
      path.join(repoRoot, 'bin/install-tenant.sh'),
      renderedDir,
      pubkeyPath,
      '--dry-run'
    ], { encoding: 'utf8' });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /\[dry-run\].*data\.img/);
    assert.match(dryRun.stdout, /\[dry-run\].*2770/);

    const invalidKeyLike = path.join(tempDir, 'invalid.key');
    fs.writeFileSync(invalidKeyLike, 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABMockUnsupportedKey test@example\n');
    const rejected = spawnSync('bash', [
      path.join(repoRoot, 'bin/install-tenant.sh'),
      renderedDir,
      invalidKeyLike,
      '--dry-run'
    ], { encoding: 'utf8' });
    assert.notEqual(rejected.status, 0, 'non-ed25519 key input must be rejected');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('db-exchange validates export, apply, unchanged, stale_base, upload_mismatch, invalid_database, storage_check_failed, validation_changed_database and sidecar_present', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbay-exchange-'));
  try {
    const incomingDir = path.join(tempDir, 'db/in');
    const outputDir = path.join(tempDir, 'db/out');
    const dataDir = path.join(tempDir, 'data');
    const appDir = path.join(tempDir, 'app');
    fs.mkdirSync(incomingDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });

    fs.copyFileSync(path.join(repoRoot, 'examples/node-sqlite-app/storage.js'), path.join(appDir, 'storage.js'));

    const initResult = spawnSync(process.execPath, [path.join(appDir, 'storage.js'), 'init'], {
      env: { ...process.env, DATA_DIR: dataDir, DB_FILENAME: 'app.sqlite' },
      encoding: 'utf8'
    });
    assert.equal(initResult.status, 0, initResult.stderr);

    const liveDbPath = path.join(dataDir, 'app.sqlite');
    const candidatePath = path.join(incomingDir, 'candidate.sqlite');

    function runExchange(payload, extraEnv = {}) {
      fs.writeFileSync(path.join(incomingDir, 'request.json'), JSON.stringify({ id: 'req-1', ...payload }));
      const run = spawnSync(process.execPath, [path.join(repoRoot, 'runtime/db-exchange.js')], {
        env: {
          ...process.env,
          EXCHANGE_ROOT: tempDir,
          DB_FILENAME: 'app.sqlite',
          STORAGE_CHECK_MODULE: '/app/storage.js',
          ...extraEnv
        },
        encoding: 'utf8'
      });
      assert.equal(run.status, 0, run.stderr);
      return JSON.parse(fs.readFileSync(path.join(outputDir, 'result.json'), 'utf8'));
    }

    const exported = runExchange({ action: 'export' });
    assert.equal(exported.status, 'exported');
    const originalBytes = fs.readFileSync(liveDbPath);
    assert.deepEqual(fs.readFileSync(path.join(outputDir, 'snapshot.sqlite')), originalBytes);

    fs.writeFileSync(candidatePath, originalBytes);
    const editor = new DatabaseSync(candidatePath);
    editor.prepare('INSERT INTO items (id, title, created_at) VALUES (?, ?, ?)').run('item-2', 'Updated', '2026-12-29T00:00:00Z');
    editor.close();
    const updatedBytes = fs.readFileSync(candidatePath);
    const updatedHash = sha256Hex(updatedBytes);

    assert.equal(runExchange({ action: 'apply', base: exported.revision, sha256: '0'.repeat(64) }).status, 'upload_mismatch');
    assert.equal(fs.existsSync(candidatePath), false, 'candidate.sqlite should be cleaned up after apply attempt');

    fs.writeFileSync(candidatePath, updatedBytes);
    assert.equal(runExchange({ action: 'apply', base: updatedHash, sha256: updatedHash }).status, 'stale_base');
    assert.deepEqual(fs.readFileSync(liveDbPath), originalBytes);

    fs.writeFileSync(candidatePath, updatedBytes);
    const applied = runExchange({ action: 'apply', base: exported.revision, sha256: updatedHash });
    assert.equal(applied.status, 'applied');
    assert.equal(applied.revision, updatedHash);
    assert.equal(fs.existsSync(candidatePath), false, 'candidate.sqlite should be cleaned up after apply');
    assert.deepEqual(fs.readFileSync(path.join(outputDir, 'before.sqlite')), originalBytes);
    assert.deepEqual(fs.readFileSync(liveDbPath), updatedBytes);

    fs.writeFileSync(candidatePath, updatedBytes);
    const unchanged = runExchange({ action: 'apply', base: updatedHash, sha256: updatedHash });
    assert.equal(unchanged.status, 'unchanged');

    fs.writeFileSync(candidatePath, updatedBytes);
    const withoutStorageCheck = runExchange({ action: 'apply', base: updatedHash, sha256: updatedHash }, { STORAGE_CHECK_MODULE: '' });
    assert.equal(withoutStorageCheck.status, 'unchanged');

    const corruptBytes = Buffer.from('corrupt sqlite bytes');
    fs.writeFileSync(candidatePath, corruptBytes);
    const invalid = runExchange({ action: 'apply', base: updatedHash, sha256: sha256Hex(corruptBytes) });
    assert.equal(invalid.status, 'invalid_database');

    const fakeHeaderBytes = Buffer.alloc(1024, 0);
    fakeHeaderBytes[18] = 1;
    fakeHeaderBytes[19] = 1;
    fs.writeFileSync(candidatePath, fakeHeaderBytes);
    const invalidMagic = runExchange({ action: 'apply', base: updatedHash, sha256: sha256Hex(fakeHeaderBytes) });
    assert.equal(invalidMagic.status, 'invalid_database');

    fs.writeFileSync(candidatePath, updatedBytes);
    const wrongVersionDb = new DatabaseSync(candidatePath);
    wrongVersionDb.exec('PRAGMA user_version = 99;');
    wrongVersionDb.close();
    const wrongVersionBytes = fs.readFileSync(candidatePath);
    const storageFailed = runExchange({ action: 'apply', base: updatedHash, sha256: sha256Hex(wrongVersionBytes) });
    assert.equal(storageFailed.status, 'storage_check_failed');

    const mutatingModule = path.join(appDir, 'mutating-storage.js');
    fs.writeFileSync(mutatingModule, `
      const fs = require('node:fs');
      const path = require('node:path');
      module.exports = {
        open() {
          return {
            load() { fs.writeFileSync(path.join(process.env.DATA_DIR, 'extra.tmp'), 'x'); },
            close() {}
          };
        }
      };
    `);
    fs.writeFileSync(candidatePath, updatedBytes);
    const mutated = runExchange({ action: 'apply', base: updatedHash, sha256: updatedHash }, { STORAGE_CHECK_MODULE: '/app/mutating-storage.js' });
    assert.equal(mutated.status, 'validation_changed_database');

    fs.writeFileSync(liveDbPath + '-wal', 'pending');
    const sidecarBlocked = runExchange({ action: 'export' });
    assert.equal(sidecarBlocked.status, 'sidecar_present');
    fs.unlinkSync(liveDbPath + '-wal');

    assert.equal(sha256Hex(fs.readFileSync(liveDbPath)), updatedHash);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('db-tool handles missing initial result.json and completes export, edit, apply and status over local OpenSSH sftp-server', (context) => {
  const sftpServerPath = findSftpServer();
  if (!sftpServerPath) {
    context.skip('OpenSSH sftp-server not found on this machine');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbay-sftp-'));
  try {
    for (const subDir of ['db/in', 'db/out', 'publish', 'data', 'app', 'client', 'bin']) {
      fs.mkdirSync(path.join(tempDir, subDir), { recursive: true });
    }

    fs.copyFileSync(path.join(repoRoot, 'examples/node-sqlite-app/storage.js'), path.join(tempDir, 'app/storage.js'));
    fs.copyFileSync(path.join(repoRoot, 'runtime/db-tool.js'), path.join(tempDir, 'client/db-tool.js'));
    fs.writeFileSync(path.join(tempDir, 'client/db-tool.json'), JSON.stringify({
      sshConfig: './ssh_config',
      sshHost: 'demo-app',
      dbFilename: 'app.sqlite',
      pollIntervalMs: 50,
      timeoutMs: 10000
    }));

    const sftpWrapper = path.join(tempDir, 'bin/sftp');
    fs.writeFileSync(sftpWrapper, `#!/bin/sh
set -eu
batch=$(sed -e "s|/db/in/|$EXCHANGE_ROOT/db/in/|g" -e "s|/db/out/|$EXCHANGE_ROOT/db/out/|g" -e "s|/publish/|$EXCHANGE_ROOT/publish/|g")
/usr/bin/sftp -D '${sftpServerPath} -u 0022 -P symlink,hardlink,setstat,fsetstat,lsetstat' -b - <<EOF
$batch
EOF
if [ -f "$EXCHANGE_ROOT/db/in/request.json" ] && [ ! -f "$EXCHANGE_ROOT/delay-first-poll" ]; then
  : > "$EXCHANGE_ROOT/delay-first-poll"
elif [ -f "$EXCHANGE_ROOT/db/in/request.json" ]; then
  "${process.execPath}" "$EXCHANGE_SCRIPT"
fi
`, { mode: 0o700 });

    const sharedEnv = {
      ...process.env,
      DATA_DIR: path.join(tempDir, 'data'),
      DB_FILENAME: 'app.sqlite',
      EXCHANGE_ROOT: tempDir,
      EXCHANGE_SCRIPT: path.join(repoRoot, 'runtime/db-exchange.js'),
      STORAGE_CHECK_MODULE: '/app/storage.js',
      PATH: `${path.join(tempDir, 'bin')}:${process.env.PATH}`
    };

    const initRun = spawnSync(process.execPath, [path.join(tempDir, 'app/storage.js'), 'init'], { env: sharedEnv, encoding: 'utf8' });
    assert.equal(initRun.status, 0, initRun.stderr);

    const exportRun = spawnSync(process.execPath, ['db-tool.js', 'export'], {
      cwd: path.join(tempDir, 'client'),
      env: sharedEnv,
      encoding: 'utf8'
    });
    assert.equal(exportRun.status, 0, exportRun.stderr);

    const workFolder = fs.readdirSync(path.join(tempDir, 'client')).find(entry => entry.startsWith('db-'));
    assert.ok(workFolder, 'expected db-<uuid> folder');

    const editedDb = path.join(tempDir, 'client', workFolder, 'app.sqlite');
    const database = new DatabaseSync(editedDb);
    database.prepare('INSERT INTO items (id, title, created_at) VALUES (?, ?, ?)').run('item-sftp', 'Via SFTP', '2026-12-29T01:00:00Z');
    database.close();

    const applyRun = spawnSync(process.execPath, ['db-tool.js', 'apply', workFolder], {
      cwd: path.join(tempDir, 'client'),
      env: sharedEnv,
      encoding: 'utf8'
    });
    assert.equal(applyRun.status, 0, applyRun.stderr);

    const statusRun = spawnSync(process.execPath, ['db-tool.js', 'status', workFolder], {
      cwd: path.join(tempDir, 'client'),
      env: sharedEnv,
      encoding: 'utf8'
    });
    assert.equal(statusRun.status, 0, statusRun.stderr);

    assert.deepEqual(fs.readFileSync(path.join(tempDir, 'data/app.sqlite')), fs.readFileSync(editedDb));
    assert.deepEqual(
      fs.readFileSync(path.join(tempDir, 'db/out/before.sqlite')),
      fs.readFileSync(path.join(tempDir, 'client', workFolder, 'base.sqlite'))
    );
    const uploadMode = fs.statSync(path.join(tempDir, 'client', workFolder, 'upload.sqlite')).mode & 0o777;
    assert.equal(uploadMode, 0o640);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('example node-sqlite-app serves /health and / over Unix domain socket and cleans up on SIGTERM', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbay-example-'));
  const dataDir = path.join(tempDir, 'data');
  const socketPath = path.join(tempDir, 'app.sock');
  let childProcess = null;
  try {
    const initRun = spawnSync(process.execPath, [path.join(repoRoot, 'examples/node-sqlite-app/storage.js'), 'init'], {
      env: { ...process.env, DATA_DIR: dataDir, DB_FILENAME: 'app.sqlite' },
      encoding: 'utf8'
    });
    assert.equal(initRun.status, 0, initRun.stderr);

    childProcess = spawn(process.execPath, [path.join(repoRoot, 'examples/node-sqlite-app/server.js')], {
      env: { ...process.env, DATA_DIR: dataDir, DB_FILENAME: 'app.sqlite', APP_SOCKET: socketPath },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const deadline = Date.now() + 5000;
    while (!fs.existsSync(socketPath) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(fs.existsSync(socketPath), 'expected Unix domain socket to be created');

    function requestUnix(urlPath) {
      return new Promise((resolve, reject) => {
        const req = http.request({ socketPath, path: urlPath, method: 'GET' }, response => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', chunk => {
            body += chunk;
          });
          response.on('end', () => {
            resolve({ statusCode: response.statusCode, body });
          });
        });
        req.on('error', reject);
        req.end();
      });
    }

    const health = await requestUnix('/health');
    assert.equal(health.statusCode, 200);
    assert.deepEqual(JSON.parse(health.body), { status: 'ok' });

    const index = await requestUnix('/?check=1');
    assert.equal(index.statusCode, 200);
    const parsed = JSON.parse(index.body);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].id, 'welcome');

    const missing = await requestUnix('/not-found');
    assert.equal(missing.statusCode, 404);

    const exitPromise = new Promise(resolve => childProcess.once('exit', (code, signal) => resolve({ code, signal })));
    childProcess.kill('SIGTERM');
    const exitResult = await exitPromise;
    childProcess = null;
    assert.equal(exitResult.code, 0);
    assert.equal(fs.existsSync(socketPath), false, 'Unix socket should be removed on graceful shutdown');
  } finally {
    if (childProcess && childProcess.exitCode === null) {
      childProcess.kill('SIGKILL');
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
