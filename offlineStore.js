const fs = require('fs');
const path = require('path');
const cryptoVault = require('./cryptoVault');
const { getDb } = require('./db');
const { normalizePhone, phonesMatch } = require('./phoneUtils');

const DATA_DIR = path.join(__dirname, 'data');
const LEGACY_STORE_FILE = path.join(DATA_DIR, 'offline_vault.json');

class OfflineStore {
  constructor() {
    this.initialized = false;
    this.db = null;
    this.init();
  }

  init() {
    this.db = getDb();
    this.migrateLegacyJsonIfNeeded();
    this.initialized = true;
    const stats = this.getStats();
    console.log(
      `[OfflineStore] SQLite vault ready (WAL): ${stats.pendingMessagesCount} pending / ${stats.totalStoredMessagesCount} total messages retained, ${stats.pendingStatusesCount} status receipts, ${stats.pendingReactionsCount} reactions pending`
    );
  }

  migrateLegacyJsonIfNeeded() {
    const alreadyMigrated = this.db
      .prepare("SELECT value FROM meta WHERE key = 'migrated_offline_vault'")
      .get();
    if (alreadyMigrated) return;

    const existingCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get().cnt;
    if (existingCount === 0 && fs.existsSync(LEGACY_STORE_FILE)) {
      try {
        const raw = fs.readFileSync(LEGACY_STORE_FILE, 'utf8');
        const data = JSON.parse(raw);
        const messages = Array.isArray(data.messages) ? data.messages : [];
        const statuses = Array.isArray(data.statuses) ? data.statuses : [];
        const reactions = Array.isArray(data.reactions) ? data.reactions : [];

        const insertMsg = this.db.prepare(`
          INSERT OR IGNORE INTO messages (
            id, recipient, raw_recipient, sender, timestamp, is_sync,
            pending_device_ids, delivered_devices, delivered, delivered_at,
            delivered_device_id, envelope_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertStatus = this.db.prepare(`
          INSERT INTO statuses (target, raw_target, timestamp, pending_device_ids, envelope_json)
          VALUES (?, ?, ?, ?, ?)
        `);
        const insertReaction = this.db.prepare(`
          INSERT INTO reactions (target, raw_target, timestamp, pending_device_ids, envelope_json)
          VALUES (?, ?, ?, ?, ?)
        `);

        const runMigration = this.db.transaction(() => {
          for (const m of messages) {
            insertMsg.run(
              m.id,
              normalizePhone(m.recipient || m.rawRecipient || ''),
              m.rawRecipient || m.recipient || '',
              m.sender || '',
              m.timestamp || Date.now(),
              0,
              Array.isArray(m.pendingDeviceIds) ? JSON.stringify(m.pendingDeviceIds) : null,
              Array.isArray(m.deliveredDevices) ? JSON.stringify(m.deliveredDevices) : null,
              m.delivered ? 1 : 0,
              m.deliveredAt || null,
              m.deliveredDeviceId || null,
              JSON.stringify(m.envelope)
            );
          }
          for (const s of statuses) {
            insertStatus.run(
              normalizePhone(s.target || s.rawTarget || ''),
              s.rawTarget || s.target || '',
              s.timestamp || Date.now(),
              Array.isArray(s.pendingDeviceIds) ? JSON.stringify(s.pendingDeviceIds) : null,
              JSON.stringify(s.envelope)
            );
          }
          for (const r of reactions) {
            insertReaction.run(
              normalizePhone(r.target || r.rawTarget || ''),
              r.rawTarget || r.target || '',
              r.timestamp || Date.now(),
              Array.isArray(r.pendingDeviceIds) ? JSON.stringify(r.pendingDeviceIds) : null,
              JSON.stringify(r.envelope)
            );
          }
        });
        runMigration();
        console.log(`[OfflineStore] Migrated ${messages.length} messages, ${statuses.length} statuses, ${reactions.length} reactions from legacy JSON to SQLite.`);
      } catch (err) {
        console.error('[OfflineStore] Legacy JSON migration warning:', err.message);
      }
    }

    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_offline_vault', '1')").run();
  }

  _parseJsonArray(str) {
    if (!str) return null;
    try {
      const arr = JSON.parse(str);
      return Array.isArray(arr) ? arr : null;
    } catch {
      return null;
    }
  }

  /**
   * Encrypts and holds a relay message for a recipient until delivery is confirmed.
   * Guarantees: Undelivered messages are NEVER purged. Delivered messages are permanently retained at rest.
   */
  enqueueMessage(recipientMobile, relayPayload, targetDeviceIds = null) {
    try {
      const cleanMobile = normalizePhone(recipientMobile);
      const msgId = relayPayload.id || `msg_${Date.now()}`;
      const isSync = relayPayload.type === 'MSG_SYNC' ? 1 : 0;

      // Avoid duplicate enqueue if already in vault for this recipient & sync class
      const existingRows = this.db
        .prepare('SELECT recipient, raw_recipient, is_sync FROM messages WHERE id = ?')
        .all(msgId);
      if (existingRows.some(r =>
        r.is_sync === isSync &&
        (phonesMatch(r.recipient, cleanMobile) || (r.raw_recipient && phonesMatch(r.raw_recipient, cleanMobile)))
      )) {
        return true;
      }

      const envelope = cryptoVault.encryptEnvelope(relayPayload);
      const pendingDevicesJson = Array.isArray(targetDeviceIds) && targetDeviceIds.length > 0
        ? JSON.stringify(targetDeviceIds)
        : null;

      this.db.prepare(`
        INSERT OR IGNORE INTO messages (
          id, recipient, raw_recipient, sender, timestamp, is_sync,
          pending_device_ids, delivered_devices, delivered, delivered_at,
          delivered_device_id, envelope_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, ?)
      `).run(
        msgId,
        cleanMobile,
        recipientMobile,
        relayPayload.sender || '',
        relayPayload.timestamp || Date.now(),
        isSync,
        pendingDevicesJson,
        JSON.stringify(envelope)
      );

      console.log(`[OfflineStore] Encrypted & stored offline message ${msgId} for ${cleanMobile} (devices: ${pendingDevicesJson || 'all'})`);
      return true;
    } catch (err) {
      console.error('[OfflineStore] Failed to enqueue message:', err.message);
      return false;
    }
  }

  /**
   * Retrieves and decrypts pending messages for a recipient without deleting them.
   * Messages remain safely held in SQLite until delivery is confirmed.
   */
  getPendingMessages(recipientMobile, deviceId = null) {
    const cleanMobile = normalizePhone(recipientMobile);
    const toDeliver = [];
    // Use indexed recipient lookup for canonical matches, with raw match fallback for legacy rows
    let rows = this.db
      .prepare('SELECT * FROM messages WHERE delivered = 0 AND (recipient = ? OR raw_recipient = ?) ORDER BY timestamp ASC')
      .all(cleanMobile, String(recipientMobile || ''));

    // Fallback scan only if no exact normalized match and input is non-standard
    if (rows.length === 0 && cleanMobile !== String(recipientMobile || '').trim()) {
      rows = this.db
        .prepare('SELECT * FROM messages WHERE delivered = 0 ORDER BY timestamp ASC')
        .all();
    }

    for (const row of rows) {
      const isMatch = phonesMatch(row.recipient, recipientMobile) ||
                      (row.raw_recipient && phonesMatch(row.raw_recipient, recipientMobile));
      if (!isMatch) continue;

      const pendingDeviceIds = this._parseJsonArray(row.pending_device_ids);
      const deliveredDevices = this._parseJsonArray(row.delivered_devices);

      if (deviceId && deliveredDevices && deliveredDevices.includes(deviceId)) {
        continue;
      }

      let shouldDeliver = false;
      if (!deviceId || !pendingDeviceIds || pendingDeviceIds.includes(deviceId)) {
        shouldDeliver = true;
      } else if (!deliveredDevices || deliveredDevices.length === 0) {
        shouldDeliver = true;
      }

      if (shouldDeliver) {
        try {
          const envelope = JSON.parse(row.envelope_json);
          const decryptedPayload = cryptoVault.decryptEnvelope(envelope);
          toDeliver.push(decryptedPayload);
        } catch (err) {
          console.error(`[OfflineStore] Decryption failed for message ${row.id}:`, err.message);
        }
      }
    }

    if (toDeliver.length > 0) {
      console.log(`[OfflineStore] Retrieved ${toDeliver.length} pending vault messages for ${recipientMobile} (device: ${deviceId || 'any'})`);
    }

    return toDeliver;
  }

  /**
   * Confirms delivery (or read) of a message to the recipient's device.
   * Marks the message as delivered/read so it is not re-sent, while retaining it in SQLite without purging.
   */
  acknowledgeDelivery(messageId, deviceId = null, recipientMobile = null, status = 'DELIVERED') {
    const rows = this.db.prepare('SELECT * FROM messages WHERE id = ?').all(messageId);
    if (!rows || rows.length === 0) return false;

    const isRead = status === 'READ';
    const updateStmt = this.db.prepare(`
      UPDATE messages
      SET pending_device_ids = ?,
          delivered_devices = ?,
          delivered = ?,
          delivered_at = ?,
          delivered_device_id = ?,
          read_at = ?
      WHERE id = ? AND recipient = ?
    `);

    let anyUpdated = false;
    this.db.transaction(() => {
      for (const row of rows) {
        if (recipientMobile) {
          const isMatch = phonesMatch(row.recipient, recipientMobile) ||
                          (row.raw_recipient && phonesMatch(row.raw_recipient, recipientMobile));
          if (!isMatch) continue;
        }

        let pendingDeviceIds = this._parseJsonArray(row.pending_device_ids);
        let deliveredDevices = this._parseJsonArray(row.delivered_devices) || [];
        let delivered = row.delivered;
        let deliveredAt = row.delivered_at;
        let deliveredDeviceId = row.delivered_device_id;
        let readAt = row.read_at || null;

        if (isRead && !readAt && !row.is_sync) {
          readAt = Date.now();
        }

        if (pendingDeviceIds && deviceId) {
          if (!pendingDeviceIds.includes(deviceId)) {
            // Do not let an unrelated device acknowledge or clear another device's pending delivery
            continue;
          }
          if (!deliveredDevices.includes(deviceId)) {
            deliveredDevices.push(deviceId);
          }
          pendingDeviceIds = pendingDeviceIds.filter(id => id !== deviceId);
          if (pendingDeviceIds.length === 0) {
            delivered = 1;
            deliveredAt = deliveredAt || Date.now();
            deliveredDeviceId = deviceId;
            pendingDeviceIds = null;
          }
        } else {
          if (deviceId && !deliveredDevices.includes(deviceId)) {
            deliveredDevices.push(deviceId);
          }
          delivered = 1;
          deliveredAt = deliveredAt || Date.now();
          deliveredDeviceId = deviceId;
          pendingDeviceIds = null;
        }

        updateStmt.run(
          pendingDeviceIds ? JSON.stringify(pendingDeviceIds) : null,
          deliveredDevices.length > 0 ? JSON.stringify(deliveredDevices) : null,
          delivered,
          deliveredAt,
          deliveredDeviceId,
          readAt,
          row.id,
          row.recipient
        );
        anyUpdated = true;
      }
    })();

    if (anyUpdated) {
      console.log(`[OfflineStore] Confirmed ${status} of message ${messageId} to device ${deviceId || 'any'}. Safely retained in encrypted vault (server does NOT purge).`);
    }
    return anyUpdated;
  }

  getMessageDeliveryState(messageId) {
    const rows = this.db
      .prepare('SELECT delivered, read_at FROM messages WHERE id = ? AND is_sync = 0')
      .all(messageId);
    if (!rows || rows.length === 0) return null;
    if (rows.some(r => !!r.read_at)) return 'READ';
    if (rows.some(r => !!r.delivered)) return 'DELIVERED';
    return 'SENT';
  }

  hasPendingMessage(messageId, recipientMobile = null) {
    const rows = this.db
      .prepare('SELECT recipient, raw_recipient FROM messages WHERE id = ? AND is_sync = 0 AND delivered = 0')
      .all(messageId);
    if (!rows || rows.length === 0) return false;
    if (recipientMobile) {
      return rows.some(row =>
        phonesMatch(row.recipient, recipientMobile) ||
        (row.raw_recipient && phonesMatch(row.raw_recipient, recipientMobile))
      );
    }
    return true;
  }

  dequeueMessages(recipientMobile, deviceId = null) {
    return this.getPendingMessages(recipientMobile, deviceId);
  }

  enqueueStatus(targetMobile, statusPayload, targetDeviceIds = null) {
    try {
      const cleanMobile = normalizePhone(targetMobile);
      const envelope = cryptoVault.encryptEnvelope(statusPayload);
      const pendingJson = Array.isArray(targetDeviceIds) && targetDeviceIds.length > 0
        ? JSON.stringify(targetDeviceIds)
        : null;
      this.db.prepare(`
        INSERT INTO statuses (target, raw_target, timestamp, pending_device_ids, envelope_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(cleanMobile, targetMobile, Date.now(), pendingJson, JSON.stringify(envelope));
      return true;
    } catch (err) {
      console.error('[OfflineStore] Failed to enqueue status:', err.message);
      return false;
    }
  }

  dequeueStatuses(targetMobile, deviceId = null) {
    return this._dequeueQueueTable('statuses', targetMobile, deviceId);
  }

  enqueueReaction(targetMobile, reactionPayload, targetDeviceIds = null) {
    try {
      const cleanMobile = normalizePhone(targetMobile);
      const envelope = cryptoVault.encryptEnvelope(reactionPayload);
      const pendingJson = Array.isArray(targetDeviceIds) && targetDeviceIds.length > 0
        ? JSON.stringify(targetDeviceIds)
        : null;
      this.db.prepare(`
        INSERT INTO reactions (target, raw_target, timestamp, pending_device_ids, envelope_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(cleanMobile, targetMobile, Date.now(), pendingJson, JSON.stringify(envelope));
      console.log(`[OfflineStore] Encrypted & queued offline reaction for ${cleanMobile} (msg ${reactionPayload.id}: ${reactionPayload.reaction})`);
      return true;
    } catch (err) {
      console.error('[OfflineStore] Failed to enqueue reaction:', err.message);
      return false;
    }
  }

  dequeueReactions(targetMobile, deviceId = null) {
    return this._dequeueQueueTable('reactions', targetMobile, deviceId);
  }

  _dequeueQueueTable(tableName, targetMobile, deviceId) {
    const cleanMobile = normalizePhone(targetMobile);
    const toDeliver = [];
    let rows = this.db
      .prepare(`SELECT * FROM ${tableName} WHERE target = ? OR raw_target = ? ORDER BY seq ASC`)
      .all(cleanMobile, String(targetMobile || ''));
    if (rows.length === 0 && cleanMobile !== String(targetMobile || '').trim()) {
      rows = this.db.prepare(`SELECT * FROM ${tableName} ORDER BY seq ASC`).all();
    }
    const deleteStmt = this.db.prepare(`DELETE FROM ${tableName} WHERE seq = ?`);
    const updateStmt = this.db.prepare(`UPDATE ${tableName} SET pending_device_ids = ? WHERE seq = ?`);

    const runDequeue = this.db.transaction(() => {
      for (const row of rows) {
        const isMatch = phonesMatch(row.target, targetMobile) ||
                        (row.raw_target && phonesMatch(row.raw_target, targetMobile));
        if (!isMatch) continue;

        let pendingDeviceIds = this._parseJsonArray(row.pending_device_ids);
        let shouldDeliver = false;
        if (!deviceId || deviceId === 'default' || !pendingDeviceIds) {
          shouldDeliver = true;
          pendingDeviceIds = null;
        } else if (pendingDeviceIds.includes(deviceId)) {
          shouldDeliver = true;
          pendingDeviceIds = pendingDeviceIds.filter(id => id !== deviceId);
        }

        if (shouldDeliver) {
          try {
            const envelope = JSON.parse(row.envelope_json);
            const decryptedPayload = cryptoVault.decryptEnvelope(envelope);
            toDeliver.push(decryptedPayload);
          } catch (err) {
            console.error(`[OfflineStore] Decryption failed for ${tableName} record:`, err.message);
          }

          if (pendingDeviceIds && pendingDeviceIds.length > 0) {
            updateStmt.run(JSON.stringify(pendingDeviceIds), row.seq);
          } else {
            deleteStmt.run(row.seq);
          }
        }
      }
    });
    runDequeue();
    return toDeliver;
  }

  getStats() {
    const total = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get().cnt;
    const pending = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE delivered = 0').get().cnt;
    const recipients = this.db.prepare('SELECT COUNT(DISTINCT recipient) AS cnt FROM messages WHERE delivered = 0').get().cnt;
    const pendingStatuses = this.db.prepare('SELECT COUNT(*) AS cnt FROM statuses').get().cnt;
    const pendingReactions = this.db.prepare('SELECT COUNT(*) AS cnt FROM reactions').get().cnt;
    return {
      totalStoredMessagesCount: total,
      pendingMessagesCount: pending,
      deliveredMessagesCount: total - pending,
      pendingStatusesCount: pendingStatuses,
      pendingReactionsCount: pendingReactions,
      pendingRecipientsCount: recipients
    };
  }

  getPendingOverview() {
    const messages = this.db
      .prepare('SELECT id, recipient, raw_recipient, sender, timestamp, delivered FROM messages WHERE delivered = 0 ORDER BY timestamp ASC')
      .all()
      .map(m => ({
        id: m.id,
        recipient: m.recipient,
        rawRecipient: m.raw_recipient,
        sender: m.sender,
        timestamp: m.timestamp,
        delivered: !!m.delivered
      }));
    const statuses = this.db
      .prepare('SELECT target, raw_target, timestamp FROM statuses ORDER BY seq ASC')
      .all()
      .map(s => ({ target: s.target, rawTarget: s.raw_target, timestamp: s.timestamp }));
    const reactions = this.db
      .prepare('SELECT target, raw_target, timestamp FROM reactions ORDER BY seq ASC')
      .all()
      .map(r => ({ target: r.target, rawTarget: r.raw_target, timestamp: r.timestamp }));
    return { messages, statuses, reactions };
  }

  getAllMessagesOverview() {
    const rows = this.db
      .prepare('SELECT id, recipient, raw_recipient, sender, timestamp, delivered, delivered_at, delivered_device_id FROM messages ORDER BY timestamp ASC')
      .all();
    return {
      totalMessages: rows.length,
      messages: rows.map(m => ({
        id: m.id,
        recipient: m.recipient,
        rawRecipient: m.raw_recipient,
        sender: m.sender,
        timestamp: m.timestamp,
        delivered: !!m.delivered,
        deliveredAt: m.delivered_at || null,
        deliveredDeviceId: m.delivered_device_id || null
      }))
    };
  }

  clearAll() {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages').run();
      this.db.prepare('DELETE FROM statuses').run();
      this.db.prepare('DELETE FROM reactions').run();
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_offline_vault', '1')").run();
    })();
  }
}

module.exports = new OfflineStore();
