'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function resolveDbPath() {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const dbFilename = process.env.DB_FILENAME || 'app.sqlite';
  return { dataDir, dbPath: path.join(dataDir, dbFilename) };
}

function connect(createIfMissing = false) {
  const { dataDir, dbPath } = resolveDbPath();
  if (createIfMissing) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } else if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).size) {
    throw Error('数据库文件不存在或为空，拒绝启动');
  }

  const database = new DatabaseSync(dbPath, { timeout: 5000 });
  database.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
  if (createIfMissing) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      PRAGMA user_version = 1;
    `);
  }

  const versionRow = database.prepare('PRAGMA user_version').get();
  const integrityRow = database.prepare('PRAGMA integrity_check').get();
  if (!versionRow || versionRow.user_version !== 1 || !integrityRow || integrityRow.integrity_check !== 'ok') {
    database.close();
    throw Error('数据库版本或完整性校验失败');
  }

  database.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');

  const listStatement = database.prepare('SELECT id, title, created_at FROM items ORDER BY created_at DESC');
  const insertStatement = database.prepare('INSERT INTO items (id, title, created_at) VALUES (?, ?, ?)');

  return {
    load() {
      return { items: listStatement.all() };
    },
    addItem(id, title, createdAt) {
      insertStatement.run(id, title, createdAt);
    },
    close() {
      database.close();
    }
  };
}

module.exports = {
  open: () => connect(false),
  init: () => connect(true)
};

if (require.main === module && process.argv[2] === 'init') {
  const store = connect(true);
  try {
    store.addItem('welcome', 'AgentBay 示例记录', new Date().toISOString());
  } finally {
    store.close();
  }
  console.log('示例 SQLite 初始化完成');
}
