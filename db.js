const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'stealth_chat.db');

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const db = new Database(DB_FILE);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      raw_recipient TEXT,
      sender TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      is_sync INTEGER NOT NULL DEFAULT 0,
      pending_device_ids TEXT,
      delivered_devices TEXT,
      delivered INTEGER NOT NULL DEFAULT 0,
      delivered_at INTEGER,
      delivered_device_id TEXT,
      read_at INTEGER,
      envelope_json TEXT NOT NULL,
      PRIMARY KEY (id, recipient)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_delivered ON messages (delivered, timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages (recipient, delivered);
    CREATE INDEX IF NOT EXISTS idx_messages_id_sync ON messages (id, is_sync, delivered);
  `);

  // Safe migration for existing databases missing read_at
  try {
    db.exec('ALTER TABLE messages ADD COLUMN read_at INTEGER');
  } catch (_) {}

  db.exec(`

    CREATE TABLE IF NOT EXISTS statuses (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL,
      raw_target TEXT,
      timestamp INTEGER NOT NULL,
      pending_device_ids TEXT,
      envelope_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_statuses_target ON statuses (target, seq);

    CREATE TABLE IF NOT EXISTS reactions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL,
      raw_target TEXT,
      timestamp INTEGER NOT NULL,
      pending_device_ids TEXT,
      envelope_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reactions_target ON reactions (target, seq);

    CREATE TABLE IF NOT EXISTS users (
      mobile TEXT PRIMARY KEY,
      nickname TEXT NOT NULL,
      registered_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS devices (
      mobile TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT NOT NULL,
      registered_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      PRIMARY KEY (mobile, device_id)
    );

    CREATE TABLE IF NOT EXISTS vault_items (
      id TEXT PRIMARY KEY,
      owner_mobile TEXT NOT NULL,
      uploader_device_id TEXT,
      media_type TEXT NOT NULL,
      file_name TEXT,
      file_size INTEGER NOT NULL,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_vault_owner ON vault_items (owner_mobile, created_at DESC);
  `);

  dbInstance = db;
  return dbInstance;
}

function getDbFilePath() {
  return DB_FILE;
}

function closeDb() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

module.exports = {
  getDb,
  getDbFilePath,
  closeDb
};
