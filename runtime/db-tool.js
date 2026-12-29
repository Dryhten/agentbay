'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: wait } = require('node:timers/promises');

process.chdir(__dirname);
process.umask(0o077);

const configPath = path.join(__dirname, 'db-tool.json');
const fileConfig = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
const sshConfigFile = process.env.AGENTBAY_SSH_CONFIG || fileConfig.sshConfig || './ssh_config';
const sshHostAlias = process.env.AGENTBAY_SSH_HOST || fileConfig.sshHost || 'demo-app';
const dbFilename = process.env.DB_FILENAME || fileConfig.dbFilename || 'app.sqlite';
const maxBytes = Number.parseInt(process.env.DB_MAX_BYTES || String(fileConfig.maxBytes || 16 * 1024 * 1024), 10);
const pollIntervalMs = Number.parseInt(process.env.DB_POLL_INTERVAL_MS || String(fileConfig.pollIntervalMs || 10000), 10);
const timeoutMs = Number.parseInt(process.env.DB_TIMEOUT_MS || String(fileConfig.timeoutMs || 180000), 10);
const sqliteMagic = Buffer.from('SQLite format 3\0', 'ascii');

if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(dbFilename)) {
  throw Error(`非法的数据库文件名：${dbFilename}`);
}
if (!Number.isSafeInteger(maxBytes) || maxBytes < 4096) {
  throw Error('DB_MAX_BYTES 配置无效。');
}
if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 10) {
  throw Error('DB_POLL_INTERVAL_MS 配置无效。');
}
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000) {
  throw Error('DB_TIMEOUT_MS 配置无效。');
}

const action = process.argv[2];
const createUuid = () => crypto.randomUUID();
const sha256Hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function runSftpBatch(commands) {
  const result = spawnSync('sftp', ['-F', sshConfigFile, '-b', '-', sshHostAlias], {
    input: commands.join('\n') + '\nbye\n',
    stdio: ['pipe', 'ignore', 'inherit'],
    timeout: 90000
  });
  if (result.error) {
    throw Error(`无法启动 sftp 客户端：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw Error('SFTP 执行失败，请检查私钥权限、网络连通性和提交状态。');
  }
}

function validateSqliteFile(filePath) {
  const stats = fs.lstatSync(filePath);
  if (!stats.isFile() || stats.size < 512 || stats.size > maxBytes) {
    throw Error(`仅支持 ${Math.floor(maxBytes / (1024 * 1024))} MiB 以内的 SQLite 单文件。`);
  }
  if (['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(filePath + suffix))) {
    throw Error('检测到未合并的 SQLite 日志文件，请先关闭数据库并切换为 DELETE 模式。');
  }
  const bytes = fs.readFileSync(filePath);
  if (!bytes.subarray(0, 16).equals(sqliteMagic) || bytes[18] !== 1 || bytes[19] !== 1) {
    throw Error('文件不是有效的 DELETE 模式 SQLite 数据库。');
  }
  try {
    const database = new DatabaseSync(filePath, { readOnly: true });
    try {
      database.exec('PRAGMA trusted_schema=OFF');
      const journal = database.prepare('PRAGMA journal_mode').get();
      const integrityRows = database.prepare('PRAGMA integrity_check').all();
      const foreignKeyIssue = database.prepare('PRAGMA foreign_key_check').get();
      if (!journal || journal.journal_mode !== 'delete' || integrityRows.length !== 1 || integrityRows[0].integrity_check !== 'ok' || foreignKeyIssue) {
        throw Error('SQLite 校验失败，请确认 journal_mode=DELETE 且完整性与外键检查通过。');
      }
    } finally {
      database.close();
    }
  } catch (error) {
    if (error.message.startsWith('SQLite 校验失败')) {
      throw error;
    }
    throw Error(`SQLite 文件校验失败：${error.message}`);
  }
  return bytes;
}

async function main() {
  if (!['export', 'apply', 'status'].includes(action)) {
    throw Error('用法：node db-tool.js export | apply <db-工作目录> | status <db-工作目录>');
  }

  const workFolder = action === 'export' ? 'db-' + createUuid() : process.argv[3];
  if (!workFolder || !/^db-[a-f0-9-]{36}$/.test(workFolder)) {
    throw Error('请指定 export 返回的工作目录名（格式：db-<uuid>）。');
  }
  if (action === 'export') {
    fs.mkdirSync(workFolder, { mode: 0o700 });
  }
  if (!fs.lstatSync(workFolder).isDirectory()) {
    throw Error('工作目录无效。');
  }

  console.log('工作目录', workFolder);
  const metadataPath = path.join(workFolder, 'request.json');
  const baseFilePath = path.join(workFolder, 'base.sqlite');
  const editableFilePath = path.join(workFolder, dbFilename);
  const requestSpec = action === 'status'
    ? JSON.parse(fs.readFileSync(metadataPath, 'utf8'))
    : { id: createUuid(), action };

  if (action !== 'status') {
    const sftpCommands = [];
    if (action === 'apply') {
      requestSpec.base = sha256Hex(validateSqliteFile(baseFilePath));
      const candidateBytes = validateSqliteFile(editableFilePath);
      requestSpec.sha256 = sha256Hex(candidateBytes);
      const uploadPath = path.join(workFolder, 'upload.sqlite');
      fs.writeFileSync(uploadPath, candidateBytes);
      fs.chmodSync(uploadPath, 0o640);
      sftpCommands.push(
        `put ${workFolder}/upload.sqlite /db/in/${requestSpec.id}.sqlite`,
        `rename /db/in/${requestSpec.id}.sqlite /db/in/candidate.sqlite`
      );
    }
    fs.writeFileSync(metadataPath, JSON.stringify(requestSpec));
    fs.chmodSync(metadataPath, 0o640);
    sftpCommands.push(
      `put ${workFolder}/request.json /db/in/${requestSpec.id}.json`,
      `rename /db/in/${requestSpec.id}.json /db/in/request.json`,
      `put ${workFolder}/request.json /db/in/${requestSpec.id}.ready`,
      `rename /db/in/${requestSpec.id}.ready /publish/db-${requestSpec.id}`
    );
    runSftpBatch(sftpCommands);
    console.log('请求已提交。如中断可执行：', `node db-tool.js status ${workFolder}`);
  }

  const deadline = Date.now() + timeoutMs;
  const pollPath = path.join(workFolder, 'result.poll.json');
  const resultPath = path.join(workFolder, 'result.json');
  while (Date.now() < deadline) {
    if (action !== 'status') {
      await wait(pollIntervalMs);
    }
    if (fs.existsSync(pollPath)) {
      fs.unlinkSync(pollPath);
    }
    runSftpBatch([`-get /db/out/result.json ${workFolder}/result.poll.json`]);
    if (!fs.existsSync(pollPath)) {
      if (action === 'status') {
        throw Error('暂未查到本次请求的最终结果，请稍后重试或检查服务状态。');
      }
      continue;
    }
    fs.renameSync(pollPath, resultPath);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    if (result.id !== requestSpec.id || result.status === 'applying') {
      if (action === 'status') {
        throw Error('暂未查到本次请求的最终结果，请稍后重试或检查服务状态。');
      }
      continue;
    }

    if (requestSpec.action === 'export' && result.status === 'exported') {
      if (!fs.existsSync(baseFilePath)) {
        const downloadPath = path.join(workFolder, 'download.sqlite');
        runSftpBatch([`get /db/out/snapshot.sqlite ${downloadPath}`]);
        const snapshotBytes = validateSqliteFile(downloadPath);
        if (sha256Hex(snapshotBytes) !== result.revision) {
          throw Error('快照校验值已变化，请重新导出。');
        }
        fs.writeFileSync(baseFilePath, snapshotBytes, { flag: 'wx', mode: 0o400 });
        fs.writeFileSync(editableFilePath, snapshotBytes, { flag: 'wx' });
      }
      console.log('导出成功，可编辑副本：', editableFilePath);
      return;
    }

    if (requestSpec.action === 'apply' && ['applied', 'unchanged'].includes(result.status) && result.revision === requestSpec.sha256) {
      console.log(result.status, '已确认。请等待网站恢复并验证业务，下次修改前需重新导出。');
      return;
    }
    if (result.status === 'stale_base') {
      throw Error('线上数据库已变化，拒绝覆盖。请重新 export 并合并修改。');
    }
    throw Error(`服务端返回 ${result.status}，请查看 ${workFolder}/result.json 并核实线上状态。`);
  }

  throw Error('等待结果超时，请使用 status 命令查询，勿重复提交。');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
