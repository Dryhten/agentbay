'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const rootDir = process.env.EXCHANGE_ROOT || '/';
const inputDir = path.join(rootDir, 'db/in');
const outputDir = path.join(rootDir, 'db/out');
const dataDir = path.join(rootDir, 'data');
const dbFilename = process.env.DB_FILENAME || 'app.sqlite';
const storageCheckModule = process.env.STORAGE_CHECK_MODULE || '';
const maxBytes = Number.parseInt(process.env.DB_MAX_BYTES || String(16 * 1024 * 1024), 10);
const sqliteMagic = Buffer.from('SQLite format 3\0', 'ascii');

if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(dbFilename)) {
  throw Error('invalid_db_filename');
}
if (!Number.isSafeInteger(maxBytes) || maxBytes < 4096) {
  throw Error('invalid_max_bytes');
}

const liveDatabase = path.join(dataDir, dbFilename);
const requestFile = path.join(inputDir, 'request.json');
const candidateFile = path.join(inputDir, 'candidate.sqlite');
const sha256Hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
let requestId = null;

function unlinkIfExists(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function readBounded(filePath, limitBytes) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > limitBytes) {
      throw Error('size_or_type');
    }
    const chunks = [];
    const buffer = Buffer.allocUnsafe(Math.min(limitBytes + 1, 65536));
    let totalBytes = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > limitBytes) {
        throw Error('size_or_type');
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    fs.closeSync(fd);
  }
}

function saveAtomic(filename, bytes) {
  const targetPath = path.join(outputDir, filename);
  const tempPath = targetPath + '.tmp';
  fs.writeFileSync(tempPath, bytes, { mode: 0o640, flush: true });
  fs.chmodSync(tempPath, 0o640);
  fs.renameSync(tempPath, targetPath);
}

function reportResult(status, revision) {
  const payload = { id: requestId, status };
  if (revision !== undefined) {
    payload.revision = revision;
  }
  saveAtomic('result.json', JSON.stringify(payload) + '\n');
}

function runStorageCheck(stagedDir) {
  if (!storageCheckModule) {
    return;
  }
  if (!/^\/app\/[a-zA-Z0-9._/-]+$/.test(storageCheckModule) || storageCheckModule.split('/').includes('..')) {
    throw Error('storage_check_failed');
  }
  const resolvedModule = rootDir === '/'
    ? storageCheckModule
    : path.join(rootDir, storageCheckModule.replace(/^\/+/, ''));
  process.env.DATA_DIR = stagedDir;
  process.env.DB_FILENAME = dbFilename;
  try {
    const loadedModule = require(resolvedModule);
    if (!loadedModule || typeof loadedModule.open !== 'function') {
      throw Error('missing_open');
    }
    const store = loadedModule.open();
    try {
      store.load();
    } finally {
      store.close();
    }
  } catch {
    throw Error('storage_check_failed');
  }
}

function processRequest() {
  let rawRequest;
  try {
    rawRequest = readBounded(requestFile, 2048);
  } finally {
    unlinkIfExists(requestFile);
  }

  const spec = JSON.parse(rawRequest);
  if (typeof spec.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(spec.id)) {
    return reportResult('invalid_id');
  }
  requestId = spec.id;

  if (['-wal', '-journal', '-shm'].some(suffix => fs.existsSync(liveDatabase + suffix))) {
    return reportResult('sidecar_present');
  }

  const originalBytes = readBounded(liveDatabase, maxBytes);
  const currentRevision = sha256Hex(originalBytes);

  if (spec.action === 'export') {
    saveAtomic('snapshot.sqlite', originalBytes);
    return reportResult('exported', currentRevision);
  }
  if (spec.action !== 'apply') {
    return reportResult('unknown_action');
  }

  try {
    if (spec.base !== currentRevision) {
      return reportResult('stale_base', currentRevision);
    }

    const candidateBytes = readBounded(candidateFile, maxBytes);
    if (sha256Hex(candidateBytes) !== spec.sha256) {
      return reportResult('upload_mismatch');
    }
    if (
      candidateBytes.length < 512 ||
      !candidateBytes.subarray(0, 16).equals(sqliteMagic) ||
      candidateBytes[18] !== 1 ||
      candidateBytes[19] !== 1
    ) {
      return reportResult('invalid_database');
    }

    const stagingDir = fs.mkdtempSync(path.join(dataDir, '.migration-'));
    const stagedFile = path.join(stagingDir, dbFilename);
    try {
      fs.writeFileSync(stagedFile, candidateBytes, { mode: 0o600, flag: 'wx', flush: true });
      try {
        const database = new DatabaseSync(stagedFile, { readOnly: true });
        try {
          database.exec('PRAGMA trusted_schema=OFF');
          const integrityRows = database.prepare('PRAGMA integrity_check').all();
          const foreignKeyIssue = database.prepare('PRAGMA foreign_key_check').get();
          if (integrityRows.length !== 1 || integrityRows[0].integrity_check !== 'ok' || foreignKeyIssue) {
            return reportResult('invalid_database');
          }
        } finally {
          database.close();
        }
      } catch {
        return reportResult('invalid_database');
      }

      runStorageCheck(stagingDir);

      if (sha256Hex(readBounded(stagedFile, maxBytes)) !== spec.sha256 || fs.readdirSync(stagingDir).length !== 1) {
        return reportResult('validation_changed_database');
      }
      if (currentRevision === spec.sha256) {
        return reportResult('unchanged', currentRevision);
      }

      saveAtomic('before.sqlite', originalBytes);
      reportResult('applying', currentRevision);
      fs.renameSync(stagedFile, liveDatabase);
      reportResult('applied', spec.sha256);
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  } finally {
    unlinkIfExists(candidateFile);
  }
}

const knownErrors = new Set(['size_or_type', 'invalid_database', 'storage_check_failed']);

try {
  processRequest();
} catch (error) {
  reportResult(knownErrors.has(error.message) ? error.message : 'check_required');
}
