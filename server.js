const express = require('express');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cryptoVault = require('./cryptoVault');
const { getDb } = require('./db');
const offlineStore = require('./offlineStore');
const { normalizePhone, phonesMatch } = require('./phoneUtils');

// Load optional .env file (e.g., TURN_SECRET on OCI VM) without extra dependencies
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (e) {
    console.warn('[Config] Failed to read .env file:', e.message);
  }
}

const TURN_SECRET = (process.env.TURN_SECRET || '').trim();
const TURN_HOST = (process.env.TURN_HOST || 'stealth-chat.duckdns.org').trim();
const TURN_UDP_PORT = parseInt(process.env.TURN_UDP_PORT || '3478', 10) || 3478;
const TURN_TLS_PORT = parseInt(process.env.TURN_TLS_PORT || '5349', 10) || 5349;
const TURN_TTL_SECONDS = parseInt(process.env.TURN_TTL_SECONDS || '3600', 10) || 3600;
const CALL_RING_TIMEOUT_MS = 45 * 1000;
const CALL_DISCONNECT_GRACE_MS = 10 * 1000;

const app = express();
app.use(cors());
app.use(express.json());
app.set('trust proxy', 1); // Trust Nginx reverse proxy on OCI

// Lightweight per-IP sliding-window rate limiter for REST API routes
const apiRateWindowMs = 60 * 1000;
const apiRateMax = 300;
const apiRateMaxEntries = 10000;
const apiRateMap = new Map();
app.use('/api', (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let bucket = apiRateMap.get(ip);
  if (!bucket || now - bucket.start > apiRateWindowMs) {
    if (!bucket && apiRateMap.size >= apiRateMaxEntries) {
      const oldestKey = apiRateMap.keys().next().value;
      if (oldestKey !== undefined) apiRateMap.delete(oldestKey);
    }
    bucket = { start: now, count: 0 };
    apiRateMap.set(ip, bucket);
  }
  bucket.count++;
  if (bucket.count > apiRateMax) {
    return res.status(429).json({ error: 'Too many requests, slow down.' });
  }
  next();
});
setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of apiRateMap.entries()) {
    if (now - b.start > apiRateWindowMs) apiRateMap.delete(ip);
  }
}, apiRateWindowMs).unref();

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function requireAdminTokenIfSet(req, res, next) {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return next();
  const provided = req.headers['x-admin-token'] || req.query.token;
  if (provided !== token) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

// Media Storage Directory for End-to-End Encrypted Blobs
const MEDIA_DIR = path.join(__dirname, 'data', 'media');
if (!fs.existsSync(MEDIA_DIR)) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

// Private Vault Media Directory for Zero-Disk Cloud Storage
const VAULT_MEDIA_DIR = path.join(__dirname, 'data', 'vault_media');
if (!fs.existsSync(VAULT_MEDIA_DIR)) {
  fs.mkdirSync(VAULT_MEDIA_DIR, { recursive: true });
}
const VAULT_METADATA_FILE = path.join(__dirname, 'data', 'vault_metadata.json');

const db = getDb();

// Memory caches backed by SQLite (users, devices, vault_items)
const vaultRegistry = new Map();
const activeClients = new Map();
const registeredDevices = new Map();
const registeredUsers = new Map();

// Ephemeral in-memory WebRTC call state (never persisted to SQLite/offline vault)
const activeCalls = new Map();

function normalizeVaultMediaType(rawType, fileName = '') {
  const t = String(rawType || '').trim().toUpperCase();
  if (t === 'VIDEO' || t === 'AUDIO' || t === 'PDF' || t === 'DOCX' || t === 'IMAGE') {
    return t;
  }
  if (t === 'DOC' || t === 'DOCUMENT' || t === 'WORD') {
    return 'DOCX';
  }
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'PDF';
  if (lower.endsWith('.docx') || lower.endsWith('.doc')) return 'DOCX';
  if (/\.(mp3|m4a|wav|ogg|aac|flac|opus)$/.test(lower)) return 'AUDIO';
  if (/\.(mp4|mkv|webm|mov|avi|3gp)$/.test(lower)) return 'VIDEO';
  return 'IMAGE';
}

function loadPersistentRegistries() {
  // 1. One-time migration from legacy vault_metadata.json into SQLite vault_items
  const migratedVault = db.prepare("SELECT value FROM meta WHERE key = 'migrated_vault_metadata'").get();
  if (!migratedVault) {
    const existingVaultCount = db.prepare('SELECT COUNT(*) AS cnt FROM vault_items').get().cnt;
    if (existingVaultCount === 0 && fs.existsSync(VAULT_METADATA_FILE)) {
      try {
        const data = JSON.parse(fs.readFileSync(VAULT_METADATA_FILE, 'utf8'));
        const insertItem = db.prepare(`
          INSERT OR IGNORE INTO vault_items (
            id, owner_mobile, uploader_device_id, media_type, file_name, file_size, duration_sec, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        db.transaction(() => {
          for (const [mobile, items] of Object.entries(data)) {
            if (!Array.isArray(items)) continue;
            const normMobile = normalizePhone(mobile);
            for (const it of items) {
              insertItem.run(
                it.id,
                normalizePhone(it.ownerMobile || normMobile),
                it.uploaderDeviceId || '',
                normalizeVaultMediaType(it.mediaType, it.fileName),
                it.fileName || '',
                it.fileSize || 0,
                it.durationSec || 0,
                it.createdAt || Date.now()
              );
            }
          }
        })();
      } catch (e) {
        console.error('[Vault] Error migrating vault metadata:', e.message);
      }
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_vault_metadata', '1')").run();
  }

  // 2. Load vault_items into memory cache
  for (const row of db.prepare('SELECT * FROM vault_items').all()) {
    if (!vaultRegistry.has(row.owner_mobile)) {
      vaultRegistry.set(row.owner_mobile, new Map());
    }
    vaultRegistry.get(row.owner_mobile).set(row.id, {
      id: row.id,
      ownerMobile: row.owner_mobile,
      uploaderDeviceId: row.uploader_device_id || '',
      mediaType: row.media_type,
      fileName: row.file_name || '',
      fileSize: row.file_size,
      durationSec: row.duration_sec,
      createdAt: row.created_at
    });
  }
  console.log(`[Vault] Loaded SQLite metadata for ${vaultRegistry.size} accounts`);

  // 3. Load users & devices into memory caches
  for (const u of db.prepare('SELECT * FROM users').all()) {
    registeredUsers.set(u.mobile, {
      mobile: u.mobile,
      nickname: u.nickname,
      registeredAt: u.registered_at
    });
  }
  for (const d of db.prepare('SELECT * FROM devices').all()) {
    if (!registeredDevices.has(d.mobile)) {
      registeredDevices.set(d.mobile, new Map());
    }
    registeredDevices.get(d.mobile).set(d.device_id, {
      deviceId: d.device_id,
      deviceName: d.device_name,
      registeredAt: d.registered_at,
      lastSeen: d.last_seen
    });
  }
  console.log(`[SQLite] Loaded ${registeredUsers.size} users and ${registeredDevices.size} device groups`);
}
loadPersistentRegistries();

function upsertUserRecord(user) {
  registeredUsers.set(user.mobile, user);
  db.prepare(`
    INSERT INTO users (mobile, nickname, registered_at)
    VALUES (?, ?, ?)
    ON CONFLICT(mobile) DO UPDATE SET nickname = excluded.nickname
  `).run(user.mobile, user.nickname, user.registeredAt);
}

function upsertDeviceRecord(mobile, dev) {
  if (!registeredDevices.has(mobile)) {
    registeredDevices.set(mobile, new Map());
  }
  registeredDevices.get(mobile).set(dev.deviceId, dev);
  db.prepare(`
    INSERT INTO devices (mobile, device_id, device_name, registered_at, last_seen)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(mobile, device_id) DO UPDATE SET
      device_name = excluded.device_name,
      last_seen = excluded.last_seen
  `).run(mobile, dev.deviceId, dev.deviceName, dev.registeredAt, dev.lastSeen);
}

function deleteDeviceRecord(mobile, deviceId) {
  const devMap = registeredDevices.get(mobile);
  if (devMap) devMap.delete(deviceId);
  db.prepare('DELETE FROM devices WHERE mobile = ? AND device_id = ?').run(mobile, deviceId);
}

function updateDeviceLastSeen(mobile, deviceId, timestamp) {
  const devMap = registeredDevices.get(mobile);
  if (devMap && devMap.has(deviceId)) {
    devMap.get(deviceId).lastSeen = timestamp;
  }
  db.prepare('UPDATE devices SET last_seen = ? WHERE mobile = ? AND device_id = ?').run(timestamp, mobile, deviceId);
}

function insertVaultItemRecord(item) {
  if (!vaultRegistry.has(item.ownerMobile)) {
    vaultRegistry.set(item.ownerMobile, new Map());
  }
  vaultRegistry.get(item.ownerMobile).set(item.id, item);
  db.prepare(`
    INSERT OR REPLACE INTO vault_items (
      id, owner_mobile, uploader_device_id, media_type, file_name, file_size, duration_sec, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    item.id,
    item.ownerMobile,
    item.uploaderDeviceId || '',
    item.mediaType,
    item.fileName || '',
    item.fileSize,
    item.durationSec || 0,
    item.createdAt
  );
}

function deleteVaultItemRecord(mobile, itemId) {
  if (vaultRegistry.has(mobile)) {
    vaultRegistry.get(mobile).delete(itemId);
  }
  db.prepare('DELETE FROM vault_items WHERE owner_mobile = ? AND id = ?').run(mobile, itemId);
}

// Render sets PORT automatically (e.g., 10000); default to 8080 locally
const PORT = process.env.PORT || 8080;
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, maxPayload: 2 * 1024 * 1024 });

// Helper to get all active device sessions for a phone
function getActiveDeviceSessions(phone) {
  if (!phone) return [];
  const norm = normalizePhone(phone);
  const sessions = [];

  for (const [clientMobile, deviceMap] of activeClients.entries()) {
    if (phonesMatch(clientMobile, norm)) {
      for (const [deviceId, session] of deviceMap.entries()) {
        if (session.ws && session.ws.readyState === WebSocket.OPEN) {
          sessions.push(session);
        }
      }
    }
  }
  return sessions;
}

// Helper to get a specific active device session for a phone
function getSessionByDevice(phone, deviceId) {
  if (!phone || !deviceId) return null;
  const norm = normalizePhone(phone);
  for (const [clientMobile, deviceMap] of activeClients.entries()) {
    if (phonesMatch(clientMobile, norm)) {
      const session = deviceMap.get(deviceId);
      if (session && session.ws && session.ws.readyState === WebSocket.OPEN) {
        return session;
      }
    }
  }
  return null;
}

function getCallRecordForParticipant(callId, mobile) {
  const call = activeCalls.get(callId);
  if (!call) return null;
  const isCaller = phonesMatch(call.callerMobile, mobile);
  const isCallee = phonesMatch(call.calleeMobile, mobile);
  if (!isCaller && !isCallee) return null;
  return { call, isCaller, isCallee };
}

function isUserBusyInCall(phone, excludeCallId = null) {
  const norm = normalizePhone(phone);
  for (const [cid, call] of activeCalls.entries()) {
    if (excludeCallId && cid === excludeCallId) continue;
    if (phonesMatch(call.callerMobile, norm) || phonesMatch(call.calleeMobile, norm)) {
      return cid;
    }
  }
  return null;
}

function cleanupCall(callId) {
  const call = activeCalls.get(callId);
  if (!call) return null;
  if (call.ringTimer) {
    clearTimeout(call.ringTimer);
    call.ringTimer = null;
  }
  if (call.callerDisconnectTimer) {
    clearTimeout(call.callerDisconnectTimer);
    call.callerDisconnectTimer = null;
  }
  if (call.calleeDisconnectTimer) {
    clearTimeout(call.calleeDisconnectTimer);
    call.calleeDisconnectTimer = null;
  }
  activeCalls.delete(callId);
  return call;
}

function clearDisconnectTimerForDevice(mobile, deviceId) {
  for (const call of activeCalls.values()) {
    if (phonesMatch(call.callerMobile, mobile) && call.callerDeviceId === deviceId && call.callerDisconnectTimer) {
      clearTimeout(call.callerDisconnectTimer);
      call.callerDisconnectTimer = null;
    }
    if (phonesMatch(call.calleeMobile, mobile) && call.calleeDeviceId === deviceId && call.calleeDisconnectTimer) {
      clearTimeout(call.calleeDisconnectTimer);
      call.calleeDisconnectTimer = null;
    }
  }
}

function scheduleCallDisconnectCleanup(mobile, deviceId) {
  for (const [callId, call] of activeCalls.entries()) {
    const isCallerMatch = phonesMatch(call.callerMobile, mobile) && call.callerDeviceId === deviceId;
    const isCalleeMatch = phonesMatch(call.calleeMobile, mobile) && call.calleeDeviceId === deviceId;
    if (!isCallerMatch && !isCalleeMatch) continue;

    // If callee has multiple ringing devices and only one dropped before answering, let the others keep ringing
    if (call.state === 'RINGING' && !isCallerMatch) continue;

    const timerKey = isCallerMatch ? 'callerDisconnectTimer' : 'calleeDisconnectTimer';
    if (call[timerKey]) continue;

    call[timerKey] = setTimeout(() => {
      const current = activeCalls.get(callId);
      if (!current) return;
      current[timerKey] = null;

      // Re-check whether device reconnected during grace period
      if (getSessionByDevice(mobile, deviceId)) return;

      console.log(`[RTC] Call ${callId} ended after disconnect grace (${mobile}/${deviceId})`);
      if (current.state === 'RINGING' && isCallerMatch) {
        for (const s of getActiveDeviceSessions(current.calleeMobile)) {
          safeWsSend(s.ws, {
            type: 'CALL_CANCEL',
            callId,
            from: current.callerMobile,
            reason: 'DISCONNECTED'
          });
        }
      } else {
        const peerMobile = isCallerMatch ? current.calleeMobile : current.callerMobile;
        const peerDeviceId = isCallerMatch ? current.calleeDeviceId : current.callerDeviceId;
        const peerSession = getSessionByDevice(peerMobile, peerDeviceId);
        if (peerSession) {
          safeWsSend(peerSession.ws, {
            type: 'CALL_HANGUP',
            callId,
            from: mobile,
            reason: 'DISCONNECTED'
          });
        } else {
          for (const s of getActiveDeviceSessions(peerMobile)) {
            safeWsSend(s.ws, {
              type: 'CALL_HANGUP',
              callId,
              from: mobile,
              reason: 'DISCONNECTED'
            });
          }
        }
      }
      cleanupCall(callId);
    }, CALL_DISCONNECT_GRACE_MS);
    if (call[timerKey].unref) call[timerKey].unref();
  }
}

function buildIceServersResponse(cleanMobile) {
  const safeUserSuffix = String(cleanMobile || 'user').replace(/:/g, '_');
  const iceServers = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
  ];
  if (TURN_HOST) {
    iceServers.push({ urls: [`stun:${TURN_HOST}:${TURN_UDP_PORT}`] });
  }
  if (TURN_SECRET && TURN_HOST) {
    const expiry = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
    const username = `${expiry}:${safeUserSuffix}`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    iceServers.push({
      urls: [
        `turn:${TURN_HOST}:${TURN_UDP_PORT}?transport=udp`,
        `turn:${TURN_HOST}:${TURN_UDP_PORT}?transport=tcp`,
        `turns:${TURN_HOST}:${TURN_TLS_PORT}?transport=tcp`
      ],
      username,
      credential
    });
  }
  return {
    iceServers,
    ttlSeconds: TURN_TTL_SECONDS,
    turnEnabled: !!(TURN_SECRET && TURN_HOST)
  };
}

function findReverseRingingCall(callerMobile, calleeMobile) {
  for (const call of activeCalls.values()) {
    if (
      call.state === 'RINGING' &&
      phonesMatch(call.callerMobile, calleeMobile) &&
      phonesMatch(call.calleeMobile, callerMobile)
    ) {
      return call;
    }
  }
  return null;
}

function isPairedSession(call, isCaller, deviceId) {
  if (call.state !== 'CONNECTED') return true;
  if (isCaller) return !call.callerDeviceId || call.callerDeviceId === deviceId;
  return !call.calleeDeviceId || call.calleeDeviceId === deviceId;
}

// Helper to find client session by exact or flexible phone match (backwards compatibility)
function findActiveClient(phone) {
  const sessions = getActiveDeviceSessions(phone);
  if (sessions.length > 0) {
    return { mobile: normalizePhone(phone), session: sessions[0] };
  }
  return null;
}

// Helper to get registered devices list with online status
function getRegisteredDevicesList(phone, currentDeviceId = null) {
  const norm = normalizePhone(phone);
  const list = [];
  for (const [userMobile, deviceMap] of registeredDevices.entries()) {
    if (phonesMatch(userMobile, norm)) {
      const activeMap = activeClients.get(userMobile);
      for (const [devId, devInfo] of deviceMap.entries()) {
        const isActive = activeMap && activeMap.has(devId) && activeMap.get(devId).ws.readyState === WebSocket.OPEN;
        list.push({
          deviceId: devId,
          deviceName: devInfo.deviceName || 'Android Device',
          registeredAt: devInfo.registeredAt || Date.now(),
          lastSeen: devInfo.lastSeen || Date.now(),
          isCurrent: currentDeviceId ? devId === currentDeviceId : false,
          isOnline: !!isActive
        });
      }
    }
  }
  return list;
}

// Helper to safely send JSON/text over WebSocket without throwing on closed sockets
function safeWsSend(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    ws.send(serialized, (err) => {
      if (err) {
        console.error('[WS] Async send error:', err.message);
      }
    });
    return true;
  } catch (err) {
    console.error('[WS] Send error:', err.message);
    return false;
  }
}

// Helper to get IDs of all registered devices for a phone
function getRegisteredDeviceIds(phone) {
  const norm = normalizePhone(phone);
  const ids = [];
  for (const [userMobile, deviceMap] of registeredDevices.entries()) {
    if (phonesMatch(userMobile, norm)) {
      for (const devId of deviceMap.keys()) {
        ids.push(devId);
      }
    }
  }
  return ids;
}

// Helper to get IDs of devices that are currently offline
function getOfflineDeviceIds(phone) {
  const norm = normalizePhone(phone);
  const offlineIds = [];
  for (const [userMobile, deviceMap] of registeredDevices.entries()) {
    if (phonesMatch(userMobile, norm)) {
      const activeMap = activeClients.get(userMobile);
      for (const devId of deviceMap.keys()) {
        const isOnline = activeMap && activeMap.has(devId) && activeMap.get(devId).ws.readyState === WebSocket.OPEN;
        if (!isOnline) {
          offlineIds.push(devId);
        }
      }
    }
  }
  return offlineIds;
}

// Helper to find registered user by exact or flexible phone match
function findRegisteredUser(phone) {
  if (!phone) return null;
  const norm = normalizePhone(phone);
  if (registeredUsers.has(norm)) {
    return registeredUsers.get(norm);
  }
  for (const [userMobile, user] of registeredUsers.entries()) {
    if (phonesMatch(userMobile, phone)) {
      return user;
    }
  }
  return null;
}

// Helper to flush all pending vault messages and delivery receipts for a device
function flushVaultForDevice(mobile, deviceId, ws) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return { deliveredMessages: 0, deliveredStatuses: 0, deliveredReactions: 0 };
  }

  const cleanMobile = normalizePhone(mobile);
  const queuedMessages = offlineStore.dequeueMessages(cleanMobile, deviceId);
  if (queuedMessages.length > 0) {
    console.log(`[WS] Delivering ${queuedMessages.length} queued offline messages from encrypted vault to ${cleanMobile} (device: ${deviceId || 'any'})`);
    for (const queuedMsg of queuedMessages) {
      safeWsSend(ws, queuedMsg);
    }
  }

  const queuedStatuses = offlineStore.dequeueStatuses(cleanMobile, deviceId);
  if (queuedStatuses.length > 0) {
    console.log(`[WS] Delivering ${queuedStatuses.length} queued status updates to ${cleanMobile} (device: ${deviceId || 'any'})`);
    for (const statusMsg of queuedStatuses) {
      safeWsSend(ws, statusMsg);
    }
  }

  const queuedReactions = offlineStore.dequeueReactions(cleanMobile, deviceId);
  if (queuedReactions.length > 0) {
    console.log(`[WS] Delivering ${queuedReactions.length} queued reaction updates to ${cleanMobile} (device: ${deviceId || 'any'})`);
    for (const reactionMsg of queuedReactions) {
      safeWsSend(ws, reactionMsg);
    }
  }

  return { deliveredMessages: queuedMessages.length, deliveredStatuses: queuedStatuses.length, deliveredReactions: queuedReactions.length };
}

function flushVaultForMobile(mobile, targetWs = null) {
  let ws = targetWs;
  if (!ws) {
    const client = findActiveClient(mobile);
    if (client && client.session.ws.readyState === WebSocket.OPEN) {
      ws = client.session.ws;
    }
  }
  return flushVaultForDevice(mobile, null, ws);
}

// REST Endpoints
app.get('/', (req, res) => {
  const host = req.headers.host || 'localhost:8080';
  const protocol = req.headers['x-forwarded-proto'] === 'https' ? 'wss' : 'ws';
  const wsUrl = escapeHtml(`${protocol}://${host}`);
  const vaultStats = offlineStore.getStats();

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Stealth Chat Server - Live</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    body { background-color: #0f111a; color: #f3f4f6; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; }
    .container { background: #1a1c29; border: 1px solid #282c3f; border-radius: 16px; padding: 32px; max-width: 540px; width: 100%; box-shadow: 0 10px 30px rgba(0,0,0,0.5); }
    .header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
    .title { font-size: 20px; font-weight: 700; color: #fff; }
    .status-badge { background: rgba(16, 185, 129, 0.15); border: 1px solid #10b981; color: #10b981; padding: 4px 12px; border-radius: 20px; font-size: 12px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; }
    .status-dot { width: 8px; height: 8px; border-radius: 50%; background: #10b981; animation: pulse 2s infinite; }
    @keyframes pulse { 0% { opacity: 1; } 50% { opacity: 0.4; } 100% { opacity: 1; } }
    .desc { color: #9ca3af; font-size: 14px; line-height: 1.5; margin-bottom: 20px; }
    .security-banner { background: rgba(99, 102, 241, 0.12); border: 1px solid rgba(99, 102, 241, 0.35); border-radius: 10px; padding: 12px 16px; margin-bottom: 20px; font-size: 13px; color: #c7d2fe; display: flex; justify-content: space-between; align-items: center; }
    .sec-tag { background: #4f46e5; color: #fff; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
    .section-title { font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #6366f1; font-weight: 700; margin-bottom: 8px; }
    .url-box { background: #12131e; border: 1px solid #2d314d; border-radius: 10px; padding: 14px; display: flex; align-items: center; justify-content: space-between; margin-bottom: 24px; word-break: break-all; }
    .url-text { font-family: monospace; font-size: 14px; color: #818cf8; font-weight: 600; }
    .stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 24px; }
    .stat-card { background: #12131e; border: 1px solid #23273c; border-radius: 10px; padding: 14px; text-align: center; }
    .stat-val { font-size: 24px; font-weight: 700; color: #fff; }
    .stat-lbl { font-size: 11px; color: #6b7280; text-transform: uppercase; margin-top: 4px; }
    .footer { text-align: center; font-size: 12px; color: #4b5563; }
    .footer a { color: #818cf8; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title">🔒 Stealth Chat Server</div>
      <div class="status-badge"><span class="status-dot"></span> Live & Ready</div>
    </div>
    <p class="desc">Real-time WebSocket backend with persistent offline message holding and server-side AES-256-GCM encryption at rest.</p>
    
    <div class="security-banner">
      <span>🛡️ Server Encryption: <strong>AES-256-GCM</strong> (Key ID: ${cryptoVault.getKeyFingerprint()})</span>
      <span class="sec-tag">ACTIVE</span>
    </div>

    <div class="section-title">App WebSocket Connection URL</div>
    <div class="url-box">
      <span class="url-text">${wsUrl}</span>
    </div>

    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-val" id="stat-active">${Array.from(activeClients.values()).reduce((sum, m) => sum + m.size, 0)}</div>
        <div class="stat-lbl">Active Phones Online</div>
      </div>
      <div class="stat-card">
        <div class="stat-val" id="stat-registered">${registeredUsers.size}</div>
        <div class="stat-lbl">Registered Devices</div>
      </div>
      <div class="stat-card">
        <div class="stat-val" id="stat-pending">${vaultStats.pendingMessagesCount}</div>
        <div class="stat-lbl">Offline Messages in Vault</div>
      </div>
      <div class="stat-card">
        <div class="stat-val" id="stat-receipts">${vaultStats.pendingStatusesCount}</div>
        <div class="stat-lbl">Queued Delivery Receipts</div>
      </div>
    </div>

    <div class="footer">
      JSON Health Probe: <a href="/health">/health</a> • Build: Production Ready
    </div>
  </div>
  <script>
    setInterval(async () => {
      try {
        const res = await fetch('/health');
        if (res.ok) {
          const data = await res.json();
          const activeEl = document.getElementById('stat-active');
          const regEl = document.getElementById('stat-registered');
          const pendingEl = document.getElementById('stat-pending');
          const receiptsEl = document.getElementById('stat-receipts');
          if (activeEl && data.activeConnections !== undefined) activeEl.textContent = data.activeConnections;
          if (regEl && data.registeredDevicesCount !== undefined) regEl.textContent = data.registeredDevicesCount;
          if (pendingEl && data.offlineMessagesCount !== undefined) pendingEl.textContent = data.offlineMessagesCount;
          if (receiptsEl && data.offlineStatusesCount !== undefined) receiptsEl.textContent = data.offlineStatusesCount;
        }
      } catch (_) {}
    }, 2500);
  </script>
</body>
</html>`);
});

app.get('/health', (req, res) => {
  const stats = offlineStore.getStats();
  let totalConnections = 0;
  for (const deviceMap of activeClients.values()) {
    totalConnections += deviceMap.size;
  }
  let totalDevices = 0;
  for (const deviceMap of registeredDevices.values()) {
    totalDevices += deviceMap.size;
  }

  res.json({
    status: 'ok',
    service: 'stealth-chat-backend',
    encryption: {
      type: 'AES-256-GCM',
      keyFingerprint: cryptoVault.getKeyFingerprint(),
      atRest: true
    },
    activeConnections: totalConnections,
    activeCallsCount: activeCalls.size,
    turnConfigured: !!(TURN_SECRET && TURN_HOST),
    registeredUsersCount: registeredUsers.size,
    registeredDevicesCount: totalDevices,
    offlineMessagesCount: stats.pendingMessagesCount,
    offlineStatusesCount: stats.pendingStatusesCount,
    timestamp: new Date().toISOString()
  });
});

// Ephemeral WebRTC ICE / TURN credentials endpoint (short-lived HMAC-SHA1)
app.get('/api/rtc/ice-servers', (req, res) => {
  const cleanMobile = normalizePhone(req.query.mobile || req.headers['x-mobile']);
  if (!cleanMobile) {
    return res.status(400).json({ error: 'Valid mobile number required' });
  }
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json(buildIceServersResponse(cleanMobile));
});

app.post('/api/users/register', (req, res) => {
  const { mobile, nickname } = req.body;
  const cleanMobile = normalizePhone(mobile);
  if (!cleanMobile) {
    return res.status(400).json({ error: 'Valid mobile number required' });
  }

  const user = {
    mobile: cleanMobile,
    nickname: nickname || `User-${cleanMobile.slice(-4)}`,
    registeredAt: Date.now()
  };
  upsertUserRecord(user);
  console.log(`[REST] User registered: ${user.mobile} (${user.nickname})`);
  res.json({ success: true, user });
});

app.get('/api/users/check', (req, res) => {
  const phone = req.query.mobile;
  const user = findRegisteredUser(phone);
  const clientInfo = findActiveClient(phone);

  res.json({
    exists: !!user,
    isOnline: !!clientInfo,
    user: user || null
  });
});

app.get('/api/users', (req, res) => {
  const users = Array.from(registeredUsers.values()).map(u => ({
    ...u,
    isOnline: !!findActiveClient(u.mobile)
  }));
  res.json(users);
});

// Multi-Device Management REST Endpoints
app.get('/api/devices', (req, res) => {
  const phone = req.query.mobile;
  if (!phone) return res.status(400).json({ error: 'Mobile required' });
  const norm = normalizePhone(phone);
  const currentDev = req.query.deviceId || null;
  res.json({
    mobile: norm,
    devices: getRegisteredDevicesList(norm, currentDev)
  });
});

app.delete('/api/devices/:deviceId', (req, res) => {
  const phone = req.query.mobile;
  const devId = req.params.deviceId;
  if (!phone || !devId) return res.status(400).json({ error: 'Mobile and deviceId required' });
  const norm = normalizePhone(phone);

  // Terminate socket if active
  const activeMap = activeClients.get(norm);
  if (activeMap && activeMap.has(devId)) {
    const session = activeMap.get(devId);
    session.ws.close(4001, 'Device unlinked by owner');
    activeMap.delete(devId);
    if (activeMap.size === 0) {
      activeClients.delete(norm);
    }
  }

  // Remove from registered devices (persisted in SQLite)
  deleteDeviceRecord(norm, devId);

  // Broadcast update to remaining active devices
  const remaining = getActiveDeviceSessions(norm);
  for (const s of remaining) {
    safeWsSend(s.ws, {
      type: 'DEVICE_LIST_UPDATE',
      linkedDevices: getRegisteredDevicesList(norm, s.deviceId)
    });
  }

  res.json({ success: true, remaining: getRegisteredDevicesList(norm) });
});

function streamEncryptedMediaFile(req, res, filePath, logPrefix = 'Media') {
  let meta;
  try {
    meta = cryptoVault.inspectMediaFile(filePath);
  } catch (err) {
    console.error(`[${logPrefix}] Inspect error:`, err.message);
    return res.status(500).json({ error: 'Failed to read media metadata' });
  }
  const { logicalSize } = meta;
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate'); // Zero persistence guarantee

  if (logicalSize === 0) {
    res.writeHead(200, {
      'Content-Length': 0,
      'Content-Type': 'application/octet-stream',
    });
    return res.end();
  }

  if (range) {
    if (!range.startsWith('bytes=') || range.includes(',')) {
      res.setHeader('Content-Range', `bytes */${logicalSize}`);
      return res.status(416).end();
    }

    const parts = range.slice(6).split('-');
    if (parts.length !== 2) {
      res.setHeader('Content-Range', `bytes */${logicalSize}`);
      return res.status(416).end();
    }

    let start;
    let end;
    if (parts[0] === '') {
      const suffixLen = Number(parts[1]);
      if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
        res.setHeader('Content-Range', `bytes */${logicalSize}`);
        return res.status(416).end();
      }
      start = Math.max(0, logicalSize - suffixLen);
      end = logicalSize - 1;
    } else {
      start = Number(parts[0]);
      end = parts[1] === '' ? logicalSize - 1 : Number(parts[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= logicalSize) {
        res.setHeader('Content-Range', `bytes */${logicalSize}`);
        return res.status(416).end();
      }
      end = Math.min(end, logicalSize - 1);
    }

    const chunksize = (end - start) + 1;
    const stream = cryptoVault.createDecryptedMediaStream(filePath, start, end, meta);
    stream.on('error', (err) => {
      console.error(`[${logPrefix}] Range stream error:`, err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to stream media' });
      else res.destroy();
    });
    res.on('close', () => {
      if (!res.writableEnded && !stream.destroyed) stream.destroy();
    });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${logicalSize}`,
      'Content-Length': chunksize,
      'Content-Type': 'application/octet-stream',
    });
    stream.pipe(res);
  } else {
    const stream = cryptoVault.createDecryptedMediaStream(filePath, 0, logicalSize - 1, meta);
    stream.on('error', (err) => {
      console.error(`[${logPrefix}] Stream error:`, err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to stream media' });
      else res.destroy();
    });
    res.on('close', () => {
      if (!res.writableEnded && !stream.destroyed) stream.destroy();
    });
    res.writeHead(200, {
      'Content-Length': logicalSize,
      'Content-Type': 'application/octet-stream',
    });
    stream.pipe(res);
  }
}

function sanitizeFileName(rawName, fallback) {
  let decoded = String(rawName || fallback);
  try {
    decoded = decodeURIComponent(decoded);
  } catch (_) {}
  return decoded.replace(/[\x00-\x1F\x7F\\/]+/g, '_').trim().slice(0, 255) || fallback;
}

// Encrypted Media Upload & Streaming REST Endpoints
app.post('/api/media/upload', express.raw({ type: '*/*', limit: '50mb' }), async (req, res) => {
  if (!req.body || req.body.length === 0) {
    return res.status(400).json({ error: 'No media payload provided' });
  }

  const mediaId = `med_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  const filePath = path.join(MEDIA_DIR, `${mediaId}.enc`);

  try {
    const writtenBytes = await cryptoVault.encryptMediaToFile(filePath, req.body);
    console.log(`[Media] Uploaded & OCI-encrypted blob ${mediaId} (${req.body.length} -> ${writtenBytes} bytes)`);
    res.json({
      success: true,
      mediaId,
      size: req.body.length
    });
  } catch (err) {
    console.error('[Media] Failed to encrypt/write media for OCI storage:', err.message);
    res.status(500).json({ error: 'Failed to encrypt media' });
  }
});

app.get('/api/media/:mediaId', (req, res) => {
  const rawId = req.params.mediaId || '';
  const sanitizedId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!sanitizedId) {
    return res.status(400).json({ error: 'Invalid media ID' });
  }

  const filePath = path.join(MEDIA_DIR, `${sanitizedId}.enc`);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Media not found' });
  }

  return streamEncryptedMediaFile(req, res, filePath, 'Media');
});

app.delete('/api/media/:mediaId', (req, res) => {
  const rawId = req.params.mediaId || '';
  const sanitizedId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!sanitizedId) {
    return res.status(400).json({ error: 'Invalid media ID' });
  }
  const filePath = path.join(MEDIA_DIR, `${sanitizedId}.enc`);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
      return res.json({ success: true, mediaId: sanitizedId });
    } catch (e) {
      console.error('[Media] Failed to delete media file:', e.message);
      return res.status(500).json({ error: 'Failed to delete media' });
    }
  }
  res.status(404).json({ error: 'Media not found' });
});

// ==============================================================================
// Personal Encrypted Private Vault REST Endpoints (Zero-Disk Cloud Storage)
// ==============================================================================
app.post('/api/vault/media/upload', express.raw({ type: '*/*', limit: '100mb' }), async (req, res) => {
  const mobile = req.headers['x-mobile'] || req.query.mobile;
  const cleanMobile = normalizePhone(mobile);
  if (!cleanMobile) {
    return res.status(400).json({ error: 'Valid mobile number required in x-mobile header or query' });
  }

  if (!req.body || req.body.length === 0) {
    return res.status(400).json({ error: 'No media payload provided' });
  }

  const deviceId = String(req.headers['x-device-id'] || req.query.deviceId || 'unknown').slice(0, 128);
  const mediaType = (req.headers['x-media-type'] || req.query.mediaType || 'IMAGE').toString().toUpperCase();
  const rawFileName = req.headers['x-file-name'] || req.query.fileName || `vault_${Date.now()}`;
  const fileName = sanitizeFileName(rawFileName, `vault_${Date.now()}`);
  const parsedDuration = parseInt(req.headers['x-duration-sec'] || req.query.durationSec || '0', 10);
  const durationSec = Number.isNaN(parsedDuration) ? 0 : Math.max(0, parsedDuration);

  const itemId = `vlt_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  const filePath = path.join(VAULT_MEDIA_DIR, `${itemId}.enc`);

  try {
    await cryptoVault.encryptMediaToFile(filePath, req.body);

    const item = {
      id: itemId,
      ownerMobile: cleanMobile,
      uploaderDeviceId: deviceId,
      mediaType: normalizeVaultMediaType(mediaType, fileName),
      fileName,
      fileSize: req.body.length,
      durationSec,
      createdAt: Date.now()
    };

    try {
      insertVaultItemRecord(item);
    } catch (dbErr) {
      await fs.promises.unlink(filePath).catch(() => {});
      throw dbErr;
    }

    console.log(`[Vault] New item stored: ${itemId} (${item.mediaType}, ${item.fileSize} bytes) by ${cleanMobile} [Device: ${deviceId}]`);

    // Broadcast real-time sync event to all active linked devices of this user
    const activeSessions = getActiveDeviceSessions(cleanMobile);
    for (const session of activeSessions) {
      safeWsSend(session.ws, {
        type: 'VAULT_ITEM_ADDED',
        item
      });
    }

    res.json({ success: true, item });
  } catch (err) {
    console.error('[Vault] Failed to encrypt/store vault media:', err.message);
    res.status(500).json({ error: 'Failed to store media in vault storage' });
  }
});

app.get('/api/vault/media/list', (req, res) => {
  const mobile = req.query.mobile || req.headers['x-mobile'];
  const cleanMobile = normalizePhone(mobile);
  if (!cleanMobile) {
    return res.status(400).json({ error: 'Valid mobile number required' });
  }

  const itemsMap = vaultRegistry.get(cleanMobile);
  const items = itemsMap ? Array.from(itemsMap.values()).sort((a, b) => b.createdAt - a.createdAt) : [];
  res.json({
    success: true,
    mobile: cleanMobile,
    count: items.length,
    items
  });
});

app.get('/api/vault/media/:mediaId', (req, res) => {
  const rawId = req.params.mediaId || '';
  const sanitizedId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!sanitizedId) {
    return res.status(400).json({ error: 'Invalid media ID' });
  }

  let filePath = path.join(VAULT_MEDIA_DIR, `${sanitizedId}.enc`);
  if (!fs.existsSync(filePath)) {
    // Fallback check in standard media dir
    const fallbackPath = path.join(MEDIA_DIR, `${sanitizedId}.enc`);
    if (fs.existsSync(fallbackPath)) {
      filePath = fallbackPath;
    } else {
      return res.status(404).json({ error: 'Vault media not found' });
    }
  }

  return streamEncryptedMediaFile(req, res, filePath, 'Vault');
});

app.delete('/api/vault/media/:mediaId', (req, res) => {
  const rawId = req.params.mediaId || '';
  const sanitizedId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const mobile = req.query.mobile || req.headers['x-mobile'] || req.body?.mobile;
  const cleanMobile = normalizePhone(mobile);

  const filePath = path.join(VAULT_MEDIA_DIR, `${sanitizedId}.enc`);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch (e) {
      console.error('[Vault] Error deleting file:', e.message);
    }
  }

  if (cleanMobile && vaultRegistry.has(cleanMobile)) {
    deleteVaultItemRecord(cleanMobile, sanitizedId);

    // Broadcast deletion to all linked devices
    const activeSessions = getActiveDeviceSessions(cleanMobile);
    for (const session of activeSessions) {
      safeWsSend(session.ws, {
        type: 'VAULT_ITEM_DELETED',
        itemId: sanitizedId
      });
    }
  } else {
    // Search all accounts if mobile not provided
    for (const [mob, itemMap] of vaultRegistry.entries()) {
      if (itemMap.has(sanitizedId)) {
        deleteVaultItemRecord(mob, sanitizedId);
        const activeSessions = getActiveDeviceSessions(mob);
        for (const session of activeSessions) {
          safeWsSend(session.ws, {
            type: 'VAULT_ITEM_DELETED',
            itemId: sanitizedId
          });
        }
        break;
      }
    }
  }

  res.json({ success: true, itemId: sanitizedId });
});

// Vault diagnostic and manual flush endpoints
app.get('/api/vault/pending', requireAdminTokenIfSet, (req, res) => {
  res.json(offlineStore.getPendingOverview());
});

app.get('/api/vault/all', requireAdminTokenIfSet, (req, res) => {
  res.json(offlineStore.getAllMessagesOverview());
});

app.get('/api/vault/flush', requireAdminTokenIfSet, (req, res) => {
  let totalMessages = 0;
  let totalStatuses = 0;
  let totalReactions = 0;
  for (const [clientMobile, deviceMap] of activeClients.entries()) {
    for (const [devId, session] of deviceMap.entries()) {
      const result = flushVaultForDevice(clientMobile, devId, session.ws);
      totalMessages += result.deliveredMessages;
      totalStatuses += result.deliveredStatuses;
      totalReactions += (result.deliveredReactions || 0);
    }
  }
  res.json({
    success: true,
    flushedMessages: totalMessages,
    flushedStatuses: totalStatuses,
    flushedReactions: totalReactions,
    remainingVaultStats: offlineStore.getStats()
  });
});

// WebSocket Real-time Messaging
wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  let authenticatedMobile = null;
  let authenticatedDeviceId = null;
  console.log(`[WS] New client connection from ${req.socket.remoteAddress}`);

  ws.on('message', (data) => {
    ws.isAlive = true;
    try {
      const msg = JSON.parse(data.toString());

      if (msg.type !== 'REGISTER' && msg.type !== 'PING' && !authenticatedMobile) {
        safeWsSend(ws, { type: 'ERROR', message: 'Not registered. Send REGISTER first.' });
        return;
      }

      switch (msg.type) {
        case 'REGISTER': {
          const cleanMobile = normalizePhone(msg.mobile);
          if (!cleanMobile) {
            safeWsSend(ws, { type: 'ERROR', message: 'Invalid mobile number' });
            return;
          }

          const deviceId = msg.deviceId || 'default';
          const deviceName = msg.deviceName || 'Android Device';
          authenticatedMobile = cleanMobile;
          authenticatedDeviceId = deviceId;

          // Register in registeredDevices (persisted in SQLite)
          const existingDev = registeredDevices.get(cleanMobile)?.get(deviceId) || {};
          upsertDeviceRecord(cleanMobile, {
            deviceId,
            deviceName,
            registeredAt: existingDev.registeredAt || Date.now(),
            lastSeen: Date.now()
          });

          // Add to active clients map (close any stale prior socket for this device)
          if (!activeClients.has(cleanMobile)) {
            activeClients.set(cleanMobile, new Map());
          }
          const userSockets = activeClients.get(cleanMobile);
          const prevSession = userSockets.get(deviceId);
          if (prevSession && prevSession.ws && prevSession.ws !== ws) {
            try { prevSession.ws.terminate(); } catch (_) {}
          }
          userSockets.set(deviceId, {
            ws,
            deviceId,
            deviceName,
            nickname: msg.nickname || cleanMobile,
            lastSeen: Date.now()
          });

          if (!registeredUsers.has(cleanMobile)) {
            upsertUserRecord({
              mobile: cleanMobile,
              nickname: msg.nickname || `User-${cleanMobile.slice(-4)}`,
              registeredAt: Date.now()
            });
          }

          console.log(`[WS] Client registered: ${cleanMobile} [Device: ${deviceName} (${deviceId})]`);
          const linkedDevices = getRegisteredDevicesList(cleanMobile, deviceId);

          safeWsSend(ws, {
            type: 'REGISTER_ACK',
            status: 'OK',
            mobile: cleanMobile,
            deviceId,
            linkedDevices
          });

          // Broadcast updated device list to all other active devices of this mobile
          const activeSessions = getActiveDeviceSessions(cleanMobile);
          for (const session of activeSessions) {
            if (session.deviceId !== deviceId) {
              safeWsSend(session.ws, {
                type: 'DEVICE_LIST_UPDATE',
                linkedDevices: getRegisteredDevicesList(cleanMobile, session.deviceId)
              });
            }
          }

          // Clear any disconnect grace timer for an in-progress call on this device
          clearDisconnectTimerForDevice(cleanMobile, deviceId);

          // Flush offline queued messages held in encrypted vault for this device
          flushVaultForDevice(cleanMobile, deviceId, ws);
          break;
        }

        case 'SEND_MSG': {
          if (msg.sender && !phonesMatch(msg.sender, authenticatedMobile)) {
            safeWsSend(ws, { type: 'ERROR', message: 'Sender mismatch with authenticated session' });
            return;
          }
          const sender = authenticatedMobile;
          const recipient = normalizePhone(msg.recipient);

          if (!recipient || !sender) {
            safeWsSend(ws, { type: 'ERROR', message: 'Sender and recipient required' });
            return;
          }

          const messageId = msg.id || `msg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const timestamp = msg.timestamp || Date.now();
          const senderDeviceId = msg.senderDeviceId || authenticatedDeviceId || 'dev_sender';
          const messageType = msg.messageType || 'TEXT';
          const mediaId = msg.mediaId || null;
          const isHd = !!msg.isHd;
          const mediaSize = Number.isFinite(Number(msg.mediaSize)) ? Math.max(0, Number(msg.mediaSize)) : 0;
          const durationSec = Number.isFinite(Number(msg.durationSec)) ? Math.max(0, Math.floor(Number(msg.durationSec))) : 0;
          const fileName = sanitizeFileName(msg.fileName || '', '').slice(0, 255);

          console.log(`[WS] Message ${messageId} (${messageType}${isHd ? ' [HD]' : ''}): ${sender} (${senderDeviceId}) -> ${recipient}`);

          // 1. Immediately acknowledge receipt to sender device (SENT status)
          safeWsSend(ws, {
            type: 'MSG_ACK',
            id: messageId,
            status: 'SENT',
            timestamp,
            messageType,
            mediaId,
            isHd,
            mediaSize,
            durationSec,
            fileName
          });

          // 2. Self-Sync: Deliver MSG_SYNC to all OTHER active devices owned by the sender
          const senderSessions = getActiveDeviceSessions(sender);
          for (const sSession of senderSessions) {
            if (sSession.deviceId !== senderDeviceId && sSession.ws.readyState === WebSocket.OPEN) {
              sSession.ws.send(JSON.stringify({
                type: 'MSG_SYNC',
                id: messageId,
                sender,
                recipient,
                text: msg.text,
                timestamp,
                status: 'SENT',
                isOutgoing: true,
                messageType,
                mediaId,
                isHd,
                mediaSize,
                durationSec,
                fileName
              }));
              console.log(`[WS] Self-synced outgoing message ${messageId} to sender's other device: ${sSession.deviceId}`);
            }
          }

          // Also queue MSG_SYNC for any offline devices of the sender
          const offlineSenderDevices = getOfflineDeviceIds(sender).filter(id => id !== senderDeviceId);
          if (offlineSenderDevices.length > 0) {
            offlineStore.enqueueMessage(sender, {
              type: 'MSG_SYNC',
              id: messageId,
              sender,
              recipient,
              text: msg.text,
              timestamp,
              status: 'SENT',
              isOutgoing: true,
              messageType,
              mediaId,
              isHd,
              mediaSize,
              durationSec,
              fileName
            }, offlineSenderDevices);
          }

          const relayPayload = {
            type: 'MSG_RELAY',
            id: messageId,
            sender,
            recipient,
            text: msg.text,
            timestamp,
            messageType,
            mediaId,
            isHd,
            mediaSize,
            durationSec,
            fileName
          };

          // 3. Multi-Device Fan-Out to Recipient
          const recipientSessions = getActiveDeviceSessions(recipient);
          const allRecipientDevices = getRegisteredDeviceIds(recipient);
          const targetDevices = allRecipientDevices.length > 0 ? allRecipientDevices : null;

          // Deliver message in real-time to all active sessions of recipient
          if (recipientSessions.length > 0) {
            for (const rSession of recipientSessions) {
              if (rSession.ws && rSession.ws.readyState === WebSocket.OPEN) {
                safeWsSend(rSession.ws, relayPayload);
                console.log(`[WS] Dispatched in real-time to ${recipient} (Device: ${rSession.deviceId})`);
              }
            }
          }

          // Always hold in encrypted offline store until acknowledged by recipient device(s)
          // (Server will NEVER purge the message even after delivery)
          offlineStore.enqueueMessage(recipient, relayPayload, targetDevices);
          break;
        }

        case 'STATUS_UPDATE': {
          const target = normalizePhone(msg.to);
          const statusMsgId = String(msg.id || '').trim();
          const statusVal = String(msg.status || '').trim();
          if (!target || !statusMsgId || (statusVal !== 'DELIVERED' && statusVal !== 'READ' && statusVal !== 'SENT')) {
            break;
          }
          const statusPayload = {
            type: 'STATUS_UPDATE',
            id: statusMsgId,
            status: statusVal, // "DELIVERED" or "READ"
            from: authenticatedMobile
          };

          // Acknowledge delivery/read in offline vault (marked delivered/read without purging)
          if (statusVal === 'DELIVERED' || statusVal === 'READ') {
            offlineStore.acknowledgeDelivery(statusMsgId, authenticatedDeviceId, authenticatedMobile, statusVal);
          }

          // 1. Deliver to all online devices of the target sender
          const targetSessions = getActiveDeviceSessions(target);
          let deliveredToActiveSender = false;

          if (targetSessions.length > 0) {
            for (const tSession of targetSessions) {
              if (tSession.ws.readyState === WebSocket.OPEN) {
                tSession.ws.send(JSON.stringify(statusPayload), (err) => {
                  if (err) {
                    console.error(`[WS] Failed to deliver status update to ${target}:`, err.message);
                    offlineStore.enqueueStatus(target, statusPayload, [tSession.deviceId]);
                  }
                });
                deliveredToActiveSender = true;
                console.log(`[WS] Delivered ${statusVal} status for ${statusMsgId} in real-time to sender ${target}`);
              }
            }
          }

          // If target sender has offline devices or was not active, queue status in vault
          const offlineSenderDevices = getOfflineDeviceIds(target);
          if (!deliveredToActiveSender || offlineSenderDevices.length > 0) {
            offlineStore.enqueueStatus(target, statusPayload, offlineSenderDevices.length > 0 ? offlineSenderDevices : null);
            console.log(`[WS] Queued ${statusVal} status receipt for offline sender ${target}`);
          }

          // 2. Self-Sync: If READ status, synchronize read receipt to reader's other devices
          if (statusVal === 'READ' && authenticatedMobile) {
            const myOtherSessions = getActiveDeviceSessions(authenticatedMobile);
            for (const mSession of myOtherSessions) {
              if (mSession.deviceId !== authenticatedDeviceId && mSession.ws.readyState === WebSocket.OPEN) {
                mSession.ws.send(JSON.stringify({
                  type: 'STATUS_SYNC',
                  id: statusMsgId,
                  status: 'READ',
                  peerMobile: target
                }));
              }
            }
          }
          break;
        }

        case 'MSG_SYNC_ACK': {
          const syncMsgId = String(msg.id || '').trim();
          if (syncMsgId && authenticatedMobile) {
            offlineStore.acknowledgeDelivery(syncMsgId, authenticatedDeviceId, authenticatedMobile, 'DELIVERED');
          }
          break;
        }

        case 'SYNC_STATUS': {
          // Sender querying delivery/read status for messages currently in SENT or DELIVERED state
          const messageIds = Array.isArray(msg.ids) ? msg.ids : [];
          for (const msgId of messageIds) {
            const state = offlineStore.getMessageDeliveryState(msgId);
            if (state === 'READ' || state === 'DELIVERED') {
              safeWsSend(ws, {
                type: 'STATUS_UPDATE',
                id: msgId,
                status: state,
                from: msg.peerMobile || ''
              });
            }
          }
          break;
        }

        case 'MSG_REACTION': {
          const target = normalizePhone(msg.to);
          const reactionMsgId = String(msg.id || '').trim();
          if (!target || !reactionMsgId) break;
          const reactionVal = msg.reaction !== undefined ? msg.reaction : msg.emoji;
          const reactionPayload = {
            type: 'MSG_REACTION',
            id: msg.id,
            reaction: reactionVal,
            from: authenticatedMobile
          };

          const targetSessions = getActiveDeviceSessions(target);
          const targetOfflineDevices = getOfflineDeviceIds(target);

          if (targetSessions.length > 0) {
            for (const tSession of targetSessions) {
              if (tSession.ws.readyState === WebSocket.OPEN) {
                tSession.ws.send(JSON.stringify(reactionPayload));
              }
            }
          }

          // If target is completely offline or has offline linked devices, enqueue in vault
          if (targetOfflineDevices.length > 0 || targetSessions.length === 0) {
            const targets = targetOfflineDevices.length > 0 ? targetOfflineDevices : null;
            offlineStore.enqueueReaction(target, reactionPayload, targets);
          }

          // Self-sync reaction to reader's other devices
          if (authenticatedMobile) {
            const myOtherSessions = getActiveDeviceSessions(authenticatedMobile);
            for (const mSession of myOtherSessions) {
              if (mSession.deviceId !== authenticatedDeviceId && mSession.ws.readyState === WebSocket.OPEN) {
                mSession.ws.send(JSON.stringify({
                  type: 'REACTION_SYNC',
                  id: msg.id,
                  reaction: reactionVal,
                  peerMobile: target
                }));
              }
            }

            // Also queue REACTION_SYNC for any offline devices of the reactor
            const myOfflineDevices = getOfflineDeviceIds(authenticatedMobile).filter(id => id !== authenticatedDeviceId);
            if (myOfflineDevices.length > 0) {
              offlineStore.enqueueReaction(authenticatedMobile, {
                type: 'REACTION_SYNC',
                id: msg.id,
                reaction: reactionVal,
                peerMobile: target
              }, myOfflineDevices);
            }
          }
          break;
        }

        case 'DEVICE_UNLINK': {
          const targetDevId = msg.targetDeviceId;
          if (authenticatedMobile && targetDevId) {
            console.log(`[WS] Unlinking device ${targetDevId} for ${authenticatedMobile}`);
            const activeMap = activeClients.get(authenticatedMobile);
            if (activeMap && activeMap.has(targetDevId)) {
              const targetSession = activeMap.get(targetDevId);
              targetSession.ws.close(4001, 'Device unlinked by owner');
              activeMap.delete(targetDevId);
            }
            deleteDeviceRecord(authenticatedMobile, targetDevId);

            const remainingSessions = getActiveDeviceSessions(authenticatedMobile);
            for (const s of remainingSessions) {
              safeWsSend(s.ws, {
                type: 'DEVICE_LIST_UPDATE',
                linkedDevices: getRegisteredDevicesList(authenticatedMobile, s.deviceId)
              });
            }
          }
          break;
        }

        case 'TYPING': {
          const target = normalizePhone(msg.to);
          if (!target) break;
          const targetSessions = getActiveDeviceSessions(target);
          for (const tSession of targetSessions) {
            if (tSession.ws.readyState === WebSocket.OPEN) {
              tSession.ws.send(JSON.stringify({
                type: 'TYPING',
                from: authenticatedMobile,
                isTyping: !!msg.isTyping
              }));
            }
          }
          break;
        }

        case 'PANIC_ALERT': {
          const target = normalizePhone(msg.to);
          const sender = normalizePhone(msg.sender || msg.from || authenticatedMobile);

          if (!target) break;

          console.log(`[WS] Panic alert received: ${sender} -> ${target}`);
          const targetSessions = getActiveDeviceSessions(target);
          const panicPayload = {
            type: 'PANIC_ALERT',
            from: sender,
            timestamp: msg.timestamp || Date.now()
          };

          if (targetSessions.length > 0) {
            for (const tSession of targetSessions) {
              if (tSession.ws.readyState === WebSocket.OPEN) {
                tSession.ws.send(JSON.stringify(panicPayload));
              }
            }
          } else {
            console.log(`[WS] Target ${target} for panic alert is offline. Storing in offline vault.`);
            offlineStore.enqueueMessage(target, {
              ...panicPayload,
              id: `panic_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`
            });
          }
          break;
        }

        case 'GET_VAULT_ITEMS': {
          if (msg.mobile && !phonesMatch(msg.mobile, authenticatedMobile)) {
            safeWsSend(ws, { type: 'ERROR', message: 'Forbidden: cannot access another account vault' });
            break;
          }
          const cleanMobile = authenticatedMobile;
          const itemsMap = vaultRegistry.get(cleanMobile);
          const items = itemsMap ? Array.from(itemsMap.values()).sort((a, b) => b.createdAt - a.createdAt) : [];
          safeWsSend(ws, {
            type: 'VAULT_ITEMS_LIST',
            items
          });
          break;
        }

        case 'DELETE_VAULT_ITEM': {
          if (msg.mobile && !phonesMatch(msg.mobile, authenticatedMobile)) {
            safeWsSend(ws, { type: 'ERROR', message: 'Forbidden: cannot delete from another account vault' });
            break;
          }
          const itemId = String(msg.itemId || '').replace(/[^a-zA-Z0-9_-]/g, '');
          const cleanMobile = authenticatedMobile;
          if (itemId && cleanMobile && vaultRegistry.has(cleanMobile)) {
            const itemMap = vaultRegistry.get(cleanMobile);
            if (itemMap.has(itemId)) {
              deleteVaultItemRecord(cleanMobile, itemId);
              const filePath = path.join(VAULT_MEDIA_DIR, `${itemId}.enc`);
              if (fs.existsSync(filePath)) {
                try { fs.unlinkSync(filePath); } catch (_) {}
              }
              const activeSessions = getActiveDeviceSessions(cleanMobile);
              for (const session of activeSessions) {
                safeWsSend(session.ws, {
                  type: 'VAULT_ITEM_DELETED',
                  itemId
                });
              }
            }
          }
          break;
        }

        case 'CALL_INVITE': {
          const callId = String(msg.callId || '').trim().slice(0, 128);
          const to = normalizePhone(msg.to);
          const mediaType = String(msg.mediaType || 'AUDIO').toUpperCase() === 'VIDEO' ? 'VIDEO' : 'AUDIO';
          const sdp = typeof msg.sdp === 'string' ? msg.sdp : '';
          const callerDeviceId = authenticatedDeviceId || 'default';

          if (!callId || !to || !sdp || sdp.length > 131072) {
            safeWsSend(ws, { type: 'ERROR', message: 'Invalid CALL_INVITE payload' });
            break;
          }
          if (phonesMatch(to, authenticatedMobile)) {
            safeWsSend(ws, { type: 'CALL_UNAVAILABLE', callId, to, reason: 'SELF_CALL' });
            break;
          }
          // Handle simultaneous call glare without emitting a fake BUSY log
          const reverseCall = findReverseRingingCall(authenticatedMobile, to);
          if (reverseCall) {
            safeWsSend(ws, {
              type: 'CALL_STATE_SYNC',
              callId,
              state: 'GLARE',
              peerCallId: reverseCall.callId
            });
            break;
          }
          if (activeCalls.has(callId)) {
            safeWsSend(ws, { type: 'CALL_REJECT', callId, from: to, reason: 'BUSY' });
            break;
          }
          if (isUserBusyInCall(authenticatedMobile)) {
            safeWsSend(ws, { type: 'CALL_REJECT', callId, from: to, reason: 'BUSY' });
            break;
          }
          const calleeSessions = getActiveDeviceSessions(to);
          if (calleeSessions.length === 0) {
            safeWsSend(ws, { type: 'CALL_UNAVAILABLE', callId, to, reason: 'OFFLINE' });
            break;
          }
          if (isUserBusyInCall(to)) {
            safeWsSend(ws, { type: 'CALL_REJECT', callId, from: to, reason: 'BUSY' });
            break;
          }

          const ringTimer = setTimeout(() => {
            const current = activeCalls.get(callId);
            if (!current || current.state !== 'RINGING') return;
            console.log(`[RTC] Call ${callId} timed out (no answer)`);
            const callerSession = getSessionByDevice(current.callerMobile, current.callerDeviceId);
            if (callerSession) {
              safeWsSend(callerSession.ws, {
                type: 'CALL_HANGUP',
                callId,
                from: current.calleeMobile,
                reason: 'NO_ANSWER'
              });
            }
            for (const s of getActiveDeviceSessions(current.calleeMobile)) {
              safeWsSend(s.ws, {
                type: 'CALL_STATE_SYNC',
                callId,
                state: 'TIMEOUT'
              });
            }
            cleanupCall(callId);
          }, CALL_RING_TIMEOUT_MS);
          if (ringTimer.unref) ringTimer.unref();

          activeCalls.set(callId, {
            callId,
            callerMobile: authenticatedMobile,
            callerDeviceId,
            calleeMobile: to,
            calleeDeviceId: null,
            mediaType,
            state: 'RINGING',
            startedAt: Date.now(),
            answeredAt: null,
            ringTimer,
            callerDisconnectTimer: null,
            calleeDisconnectTimer: null
          });

          const rawNick = msg.callerNickname || registeredUsers.get(authenticatedMobile)?.nickname || authenticatedMobile;
          const invitePayload = {
            type: 'CALL_INVITE',
            callId,
            from: authenticatedMobile,
            callerNickname: String(rawNick).slice(0, 64),
            callerDeviceId,
            to,
            mediaType,
            sdp,
            timestamp: msg.timestamp || Date.now()
          };
          for (const s of calleeSessions) {
            safeWsSend(s.ws, invitePayload);
          }
          console.log(`[RTC] Invite ${callId} (${mediaType}): ${authenticatedMobile} -> ${to} (${calleeSessions.length} device(s))`);
          break;
        }

        case 'CALL_RINGING': {
          const callId = String(msg.callId || '').trim();
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          if (!entry || !entry.isCallee || entry.call.state !== 'RINGING') break;
          const callerSession = getSessionByDevice(entry.call.callerMobile, entry.call.callerDeviceId);
          if (callerSession) {
            safeWsSend(callerSession.ws, {
              type: 'CALL_RINGING',
              callId,
              from: authenticatedMobile,
              calleeDeviceId: authenticatedDeviceId
            });
          }
          break;
        }

        case 'CALL_ANSWER': {
          const callId = String(msg.callId || '').trim();
          const sdp = typeof msg.sdp === 'string' ? msg.sdp : '';
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          if (!entry || !entry.isCallee || entry.call.state !== 'RINGING' || !sdp || sdp.length > 131072) break;

          const { call } = entry;
          if (call.ringTimer) {
            clearTimeout(call.ringTimer);
            call.ringTimer = null;
          }
          call.state = 'CONNECTED';
          call.calleeDeviceId = authenticatedDeviceId;
          call.answeredAt = Date.now();

          const callerSession = getSessionByDevice(call.callerMobile, call.callerDeviceId);
          if (callerSession) {
            safeWsSend(callerSession.ws, {
              type: 'CALL_ANSWER',
              callId,
              from: authenticatedMobile,
              calleeDeviceId: authenticatedDeviceId,
              mediaType: call.mediaType,
              sdp
            });
          }

          // Stop ringing on callee's other linked devices immediately
          for (const s of getActiveDeviceSessions(call.calleeMobile)) {
            if (s.deviceId !== authenticatedDeviceId) {
              safeWsSend(s.ws, {
                type: 'CALL_STATE_SYNC',
                callId,
                state: 'ANSWERED_ELSEWHERE',
                handledByDeviceId: authenticatedDeviceId
              });
            }
          }
          console.log(`[RTC] Call ${callId} answered by ${authenticatedMobile} (${authenticatedDeviceId})`);
          break;
        }

        case 'CALL_ICE': {
          const callId = String(msg.callId || '').trim();
          const candidate = msg.candidate;
          if (typeof candidate === 'string' && candidate.length > 16384) break;
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          if (!entry || !candidate) break;

          const { call, isCaller } = entry;
          if (!isPairedSession(call, isCaller, authenticatedDeviceId)) break;

          const icePayload = {
            type: 'CALL_ICE',
            callId,
            from: authenticatedMobile,
            fromDeviceId: authenticatedDeviceId,
            candidate
          };
          if (isCaller) {
            if (call.calleeDeviceId) {
              const targetSession = getSessionByDevice(call.calleeMobile, call.calleeDeviceId);
              if (targetSession) safeWsSend(targetSession.ws, icePayload);
            } else {
              for (const s of getActiveDeviceSessions(call.calleeMobile)) {
                safeWsSend(s.ws, icePayload);
              }
            }
          } else {
            const callerSession = getSessionByDevice(call.callerMobile, call.callerDeviceId);
            if (callerSession) safeWsSend(callerSession.ws, icePayload);
          }
          break;
        }

        case 'CALL_REJECT': {
          const callId = String(msg.callId || '').trim();
          const reason = String(msg.reason || 'DECLINED').toUpperCase() === 'BUSY' ? 'BUSY' : 'DECLINED';
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          // Only reject calls that are still ringing so a stale second device cannot drop an answered call
          if (!entry || !entry.isCallee || entry.call.state !== 'RINGING') break;

          const { call } = entry;
          const callerSession = getSessionByDevice(call.callerMobile, call.callerDeviceId);
          if (callerSession) {
            safeWsSend(callerSession.ws, {
              type: 'CALL_REJECT',
              callId,
              from: authenticatedMobile,
              reason
            });
          }
          for (const s of getActiveDeviceSessions(call.calleeMobile)) {
            if (s.deviceId !== authenticatedDeviceId) {
              safeWsSend(s.ws, {
                type: 'CALL_STATE_SYNC',
                callId,
                state: 'REJECTED_ELSEWHERE',
                reason
              });
            }
          }
          cleanupCall(callId);
          console.log(`[RTC] Call ${callId} rejected (${reason}) by ${authenticatedMobile}`);
          break;
        }

        case 'CALL_CANCEL': {
          const callId = String(msg.callId || '').trim();
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          if (!entry || !entry.isCaller || entry.call.state !== 'RINGING') break;

          const { call } = entry;
          for (const s of getActiveDeviceSessions(call.calleeMobile)) {
            safeWsSend(s.ws, {
              type: 'CALL_CANCEL',
              callId,
              from: authenticatedMobile,
              reason: String(msg.reason || 'CANCELLED').slice(0, 32)
            });
          }
          cleanupCall(callId);
          console.log(`[RTC] Call ${callId} cancelled by ${authenticatedMobile}`);
          break;
        }

        case 'CALL_HANGUP': {
          const callId = String(msg.callId || '').trim();
          const reason = String(msg.reason || 'HANGUP').slice(0, 32);
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          if (!entry) break;

          const { call, isCaller } = entry;
          if (!isPairedSession(call, isCaller, authenticatedDeviceId)) break;

          const peerMobile = isCaller ? call.calleeMobile : call.callerMobile;
          const peerDeviceId = isCaller ? call.calleeDeviceId : call.callerDeviceId;
          const hangupPayload = {
            type: 'CALL_HANGUP',
            callId,
            from: authenticatedMobile,
            reason
          };
          if (peerDeviceId) {
            const peerSession = getSessionByDevice(peerMobile, peerDeviceId);
            if (peerSession) safeWsSend(peerSession.ws, hangupPayload);
          } else {
            for (const s of getActiveDeviceSessions(peerMobile)) {
              safeWsSend(s.ws, hangupPayload);
            }
          }
          for (const s of getActiveDeviceSessions(authenticatedMobile)) {
            if (s.deviceId !== authenticatedDeviceId) {
              safeWsSend(s.ws, {
                type: 'CALL_STATE_SYNC',
                callId,
                state: 'ENDED',
                reason
              });
            }
          }
          cleanupCall(callId);
          console.log(`[RTC] Call ${callId} ended (${reason}) by ${authenticatedMobile}`);
          break;
        }

        case 'CALL_RENEGOTIATE': {
          const callId = String(msg.callId || '').trim();
          const sdp = typeof msg.sdp === 'string' ? msg.sdp : '';
          const renegotiationType = String(msg.renegotiationType || 'OFFER').toUpperCase();
          const mediaType = String(msg.mediaType || '').toUpperCase();
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          if (!entry || entry.call.state !== 'CONNECTED' || !sdp || sdp.length > 131072) break;

          const { call, isCaller } = entry;
          if (!isPairedSession(call, isCaller, authenticatedDeviceId)) break;

          if (renegotiationType === 'ANSWER' && (mediaType === 'AUDIO' || mediaType === 'VIDEO')) {
            call.mediaType = mediaType;
          }
          const peerMobile = isCaller ? call.calleeMobile : call.callerMobile;
          const peerDeviceId = isCaller ? call.calleeDeviceId : call.callerDeviceId;
          const peerSession = getSessionByDevice(peerMobile, peerDeviceId);
          if (peerSession) {
            safeWsSend(peerSession.ws, {
              type: 'CALL_RENEGOTIATE',
              callId,
              from: authenticatedMobile,
              mediaType: mediaType === 'VIDEO' ? 'VIDEO' : (mediaType === 'AUDIO' ? 'AUDIO' : call.mediaType),
              renegotiationType,
              sdp,
              purpose: String(msg.purpose || 'MEDIA').slice(0, 24)
            });
          }
          break;
        }

        case 'CALL_MEDIA_TOGGLE': {
          const callId = String(msg.callId || '').trim();
          const entry = getCallRecordForParticipant(callId, authenticatedMobile);
          if (!entry) break;
          const { call, isCaller } = entry;
          if (!isPairedSession(call, isCaller, authenticatedDeviceId)) break;

          const peerMobile = isCaller ? call.calleeMobile : call.callerMobile;
          const peerDeviceId = isCaller ? call.calleeDeviceId : call.callerDeviceId;
          const peerSession = getSessionByDevice(peerMobile, peerDeviceId);
          if (peerSession) {
            safeWsSend(peerSession.ws, {
              type: 'CALL_MEDIA_TOGGLE',
              callId,
              from: authenticatedMobile,
              audioMuted: !!msg.audioMuted,
              videoEnabled: !!msg.videoEnabled
            });
          }
          break;
        }

        case 'PING': {
          safeWsSend(ws, { type: 'PONG' });
          break;
        }

        default:
          console.warn(`[WS] Unknown message type: ${msg.type}`);
      }
    } catch (err) {
      console.error('[WS] Error processing message:', err.message);
    }
  });

  ws.on('close', () => {
    if (authenticatedMobile && authenticatedDeviceId) {
      const userActiveMap = activeClients.get(authenticatedMobile);
      const currentEntry = userActiveMap ? userActiveMap.get(authenticatedDeviceId) : null;
      if (currentEntry && currentEntry.ws !== ws) {
        // A newer socket for this device already replaced this closing socket; do not clobber it
        return;
      }

      console.log(`[WS] Device disconnected: ${authenticatedMobile} (${authenticatedDeviceId})`);
      if (userActiveMap) {
        userActiveMap.delete(authenticatedDeviceId);
        if (userActiveMap.size === 0) {
          activeClients.delete(authenticatedMobile);
        }
      }
      updateDeviceLastSeen(authenticatedMobile, authenticatedDeviceId, Date.now());
      scheduleCallDisconnectCleanup(authenticatedMobile, authenticatedDeviceId);

      // Broadcast update to remaining active devices
      const remaining = getActiveDeviceSessions(authenticatedMobile);
      for (const s of remaining) {
        if (s.ws.readyState === WebSocket.OPEN) {
          s.ws.send(JSON.stringify({
            type: 'DEVICE_LIST_UPDATE',
            linkedDevices: getRegisteredDevicesList(authenticatedMobile, s.deviceId)
          }));
        }
      }
    }
  });

  ws.on('error', (err) => {
    console.error(`[WS] Socket error for ${authenticatedMobile}:`, err.message);
  });
});

// Periodic WebSocket Ping/Pong Heartbeat (every 30 seconds) to purge stale / dead sockets
const pingInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      console.log('[WS] Terminating unresponsive/zombie client socket');
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on('close', () => {
  clearInterval(pingInterval);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n======================================================`);
  console.log(` Stealth Chat WebSocket Server running on port ${PORT}`);
  console.log(` Server-Side Encryption: AES-256-GCM [Key ID: ${cryptoVault.getKeyFingerprint()}]`);
  console.log(` Offline Encrypted Vault: Active (data/offline_vault.json)`);
  console.log(` Health check: http://localhost:${PORT}/health`);
  console.log(` WebSocket URL: ws://localhost:${PORT}`);
  console.log(`======================================================\n`);

  // Render Free Tier Sleep Prevention: self-ping every 10 minutes if external URL is set
  const externalUrl = process.env.RENDER_EXTERNAL_URL || process.env.SERVER_URL;
  if (externalUrl && externalUrl.startsWith('http')) {
    const keepAliveEndpoint = `${externalUrl.replace(/\/$/, '')}/health`;
    const transport = keepAliveEndpoint.startsWith('https://') ? https : http;
    console.log(`[KeepAlive] Registered Render self-ping keepalive target: ${keepAliveEndpoint}`);
    setInterval(() => {
      const pingReq = transport.get(keepAliveEndpoint, (res) => {
        res.resume();
      });
      pingReq.on('error', () => {});
    }, 10 * 60 * 1000); // 10 minutes
  }
});
