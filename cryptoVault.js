const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MEDIA_MAGIC = Buffer.from('SCV2', 'ascii');
const MEDIA_HEADER_BYTES = 12; // 4-byte magic ("SCV2") + 8-byte UInt64BE plaintext length
const MEDIA_CHUNK_SIZE = 64 * 1024; // 64 KB chunks for O(1) memory streaming on 1GB OCI VM
const MEDIA_CHUNK_OVERHEAD = IV_LENGTH_BYTES + AUTH_TAG_BYTES;
const MEDIA_DISK_STRIDE = MEDIA_CHUNK_SIZE + MEDIA_CHUNK_OVERHEAD;
const KEY_DIR = path.join(__dirname, 'data');
const KEY_FILE = path.join(KEY_DIR, '.server_vault.key');

// Fallback deterministic 256-bit server key ensuring encrypted offline messages
// can ALWAYS be decrypted across server restarts even if disk storage is ephemeral
const STATIC_FALLBACK_KEY = crypto.createHash('sha256').update('STEALTH_CHAT_SERVER_VAULT_AES256_GCM_PERSISTENT_2026').digest();

let cachedKey = null;

/**
 * Retrieves or initializes the 256-bit server encryption key.
 * Priority:
 * 1. process.env.SERVER_ENCRYPTION_KEY (if provided)
 * 2. Persisted local key file (data/.server_vault.key)
 * 3. Freshly generated 256-bit key saved to data/.server_vault.key
 * 4. Deterministic fallback key (STATIC_FALLBACK_KEY)
 */
function getServerKey() {
  if (cachedKey) return cachedKey;

  if (process.env.SERVER_ENCRYPTION_KEY) {
    const rawKey = process.env.SERVER_ENCRYPTION_KEY.trim();
    if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
      cachedKey = Buffer.from(rawKey, 'hex');
    } else {
      cachedKey = crypto.createHash('sha256').update(rawKey).digest();
    }
    return cachedKey;
  }

  try {
    if (!fs.existsSync(KEY_DIR)) {
      fs.mkdirSync(KEY_DIR, { recursive: true });
    }

    if (fs.existsSync(KEY_FILE)) {
      const keyBuffer = fs.readFileSync(KEY_FILE);
      if (keyBuffer.length === 32) {
        cachedKey = keyBuffer;
        return cachedKey;
      }
    }

    // Generate fresh 32-byte (256-bit) key or fallback
    const newKey = crypto.randomBytes(32);
    try {
      fs.writeFileSync(KEY_FILE, newKey, { mode: 0o600 });
      cachedKey = newKey;
      return cachedKey;
    } catch {
      cachedKey = STATIC_FALLBACK_KEY;
      return cachedKey;
    }
  } catch (err) {
    console.error('[CryptoVault] Failed to persist server key, using persistent fallback key:', err.message);
    cachedKey = STATIC_FALLBACK_KEY;
    return cachedKey;
  }
}

/**
 * Returns a short 8-character fingerprint of the active key for diagnostics
 */
function getKeyFingerprint() {
  const key = getServerKey();
  return crypto.createHash('sha256').update(key).digest('hex').substring(0, 8);
}

/**
 * Encrypts an object or string with server-side AES-256-GCM
 * @param {any} data Plaintext object, array, or string
 * @returns {{ iv: string, authTag: string, ciphertext: string, version: number }}
 */
function encryptEnvelope(data) {
  const key = getServerKey();
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const jsonStr = typeof data === 'string' ? data : JSON.stringify(data);

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let ciphertext = cipher.update(jsonStr, 'utf8', 'base64');
  ciphertext += cipher.final('base64');
  const authTag = cipher.getAuthTag();

  return {
    version: 1,
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext,
    createdAt: Date.now()
  };
}

/**
 * Decrypts an AES-256-GCM encrypted envelope
 * @param {{ iv: string, authTag: string, ciphertext: string }} envelope
 * @returns {any} Original parsed data
 */
function decryptEnvelope(envelope) {
  if (!envelope || !envelope.iv || !envelope.authTag || !envelope.ciphertext) {
    throw new Error('Invalid encryption envelope structure');
  }

  const key = getServerKey();
  const iv = Buffer.from(envelope.iv, 'base64');
  const authTag = Buffer.from(envelope.authTag, 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(envelope.ciphertext, 'base64', 'utf8');
  decrypted += decipher.final('utf8');

  try {
    return JSON.parse(decrypted);
  } catch {
    return decrypted;
  }
}

/**
 * Encrypts a binary media buffer into chunked AES-256-GCM ("SCV2") format
 * so the OCI VM stores every uploaded media blob encrypted at rest while
 * supporting O(1)-memory HTTP Byte-Range streaming.
 * @param {Buffer} plainBuffer
 * @returns {Buffer}
 */
function encryptMediaBuffer(plainBuffer) {
  const key = getServerKey();
  const totalLen = plainBuffer.length;
  const header = Buffer.alloc(MEDIA_HEADER_BYTES);
  MEDIA_MAGIC.copy(header, 0);
  header.writeBigUInt64BE(BigInt(totalLen), 4);

  if (totalLen === 0) {
    return header;
  }

  const chunkCount = Math.ceil(totalLen / MEDIA_CHUNK_SIZE);
  const parts = [header];
  const aad = Buffer.alloc(4);

  for (let idx = 0; idx < chunkCount; idx++) {
    const start = idx * MEDIA_CHUNK_SIZE;
    const end = Math.min(start + MEDIA_CHUNK_SIZE, totalLen);
    const slice = plainBuffer.subarray(start, end);

    const iv = crypto.randomBytes(IV_LENGTH_BYTES);
    aad.writeUInt32BE(idx, 0);

    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    cipher.setAAD(aad);
    const enc = Buffer.concat([cipher.update(slice), cipher.final()]);
    const tag = cipher.getAuthTag();

    parts.push(iv, tag, enc);
  }

  return Buffer.concat(parts);
}

/**
 * Encrypts a binary media buffer directly to disk in chunked AES-256-GCM ("SCV2")
 * format using O(64 KB) extra memory (instead of holding 3x buffer copies in RAM).
 * @param {string} filePath
 * @param {Buffer} plainBuffer
 * @returns {Promise<number>} total encrypted bytes written
 */
async function encryptMediaToFile(filePath, plainBuffer) {
  const key = getServerKey();
  const totalLen = plainBuffer.length;
  const header = Buffer.alloc(MEDIA_HEADER_BYTES);
  MEDIA_MAGIC.copy(header, 0);
  header.writeBigUInt64BE(BigInt(totalLen), 4);

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await fs.promises.open(tmpPath, 'w');
  let bytesWritten = 0;
  try {
    await handle.write(header, 0, header.length, bytesWritten);
    bytesWritten += header.length;

    if (totalLen > 0) {
      const chunkCount = Math.ceil(totalLen / MEDIA_CHUNK_SIZE);
      const aad = Buffer.alloc(4);
      for (let idx = 0; idx < chunkCount; idx++) {
        const start = idx * MEDIA_CHUNK_SIZE;
        const end = Math.min(start + MEDIA_CHUNK_SIZE, totalLen);
        const slice = plainBuffer.subarray(start, end);

        const iv = crypto.randomBytes(IV_LENGTH_BYTES);
        aad.writeUInt32BE(idx, 0);

        const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
        cipher.setAAD(aad);
        const enc = cipher.update(slice);
        const fin = cipher.final();
        const tag = cipher.getAuthTag();

        await handle.write(iv, 0, iv.length, bytesWritten);
        bytesWritten += iv.length;
        await handle.write(tag, 0, tag.length, bytesWritten);
        bytesWritten += tag.length;
        if (enc.length > 0) {
          await handle.write(enc, 0, enc.length, bytesWritten);
          bytesWritten += enc.length;
        }
        if (fin.length > 0) {
          await handle.write(fin, 0, fin.length, bytesWritten);
          bytesWritten += fin.length;
        }
      }
    }
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
  await handle.close();
  await fs.promises.rename(tmpPath, filePath);
  return bytesWritten;
}

/**
 * Inspects an on-disk media file to determine whether it uses SCV2 server-side
 * chunked encryption and returns its logical (decrypted) byte length.
 * Legacy un-wrapped files are seamlessly supported for backward compatibility.
 * @param {string} filePath
 * @returns {{ isServerEncrypted: boolean, logicalSize: number }}
 */
function inspectMediaFile(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size >= MEDIA_HEADER_BYTES) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(MEDIA_HEADER_BYTES);
      const bytesRead = fs.readSync(fd, header, 0, MEDIA_HEADER_BYTES, 0);
      if (bytesRead === MEDIA_HEADER_BYTES && header.subarray(0, 4).equals(MEDIA_MAGIC)) {
        const rawLogicalSize = header.readBigUInt64BE(4);
        if (rawLogicalSize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`Invalid SCV2 logical size in ${path.basename(filePath)}`);
        }
        const logicalSize = Number(rawLogicalSize);
        return { isServerEncrypted: true, logicalSize };
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return { isServerEncrypted: false, logicalSize: stat.size };
}

/**
 * Streams a logical byte range [start, end] from an SCV2 encrypted media file
 * (or legacy raw file) in O(64 KB) memory.
 * @param {string} filePath
 * @param {number} start
 * @param {number} end
 * @param {{ isServerEncrypted: boolean, logicalSize: number }} [preInspected]
 * @returns {Readable}
 */
function createDecryptedMediaStream(filePath, start = 0, end = -1, preInspected = null) {
  const { isServerEncrypted, logicalSize } = preInspected || inspectMediaFile(filePath);
  if (logicalSize === 0) {
    return Readable.from([]);
  }

  const effectiveEnd = end < 0 ? logicalSize - 1 : Math.min(end, logicalSize - 1);
  if (start > effectiveEnd || start < 0) {
    return Readable.from([]);
  }

  if (!isServerEncrypted) {
    return fs.createReadStream(filePath, { start, end: effectiveEnd });
  }

  const key = getServerKey();
  const startChunk = Math.floor(start / MEDIA_CHUNK_SIZE);
  const endChunk = Math.floor(effectiveEnd / MEDIA_CHUNK_SIZE);

  async function* generateDecryptedChunks() {
    const handle = await fs.promises.open(filePath, 'r');
    const aad = Buffer.alloc(4);
    try {
      for (let idx = startChunk; idx <= endChunk; idx++) {
        const chunkPlainStart = idx * MEDIA_CHUNK_SIZE;
        const chunkPlainLen = Math.min(MEDIA_CHUNK_SIZE, logicalSize - chunkPlainStart);
        const diskOffset = MEDIA_HEADER_BYTES + idx * MEDIA_DISK_STRIDE;
        const diskLen = MEDIA_CHUNK_OVERHEAD + chunkPlainLen;

        const diskBuf = Buffer.allocUnsafe(diskLen);
        let totalRead = 0;
        while (totalRead < diskLen) {
          const { bytesRead } = await handle.read(diskBuf, totalRead, diskLen - totalRead, diskOffset + totalRead);
          if (bytesRead === 0) break;
          totalRead += bytesRead;
        }
        if (totalRead !== diskLen) {
          throw new Error(`Truncated or corrupt SCV2 chunk ${idx} in ${path.basename(filePath)}`);
        }

        const iv = diskBuf.subarray(0, IV_LENGTH_BYTES);
        const tag = diskBuf.subarray(IV_LENGTH_BYTES, MEDIA_CHUNK_OVERHEAD);
        const ciphertext = diskBuf.subarray(MEDIA_CHUNK_OVERHEAD, totalRead);

        aad.writeUInt32BE(idx, 0);
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);

        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        const sliceStart = Math.max(0, start - chunkPlainStart);
        const sliceEnd = Math.min(decrypted.length, effectiveEnd - chunkPlainStart + 1);
        if (sliceEnd > sliceStart) {
          yield decrypted.subarray(sliceStart, sliceEnd);
        }
      }
    } finally {
      await handle.close();
    }
  }

  return Readable.from(generateDecryptedChunks());
}

module.exports = {
  encryptEnvelope,
  decryptEnvelope,
  encryptMediaBuffer,
  encryptMediaToFile,
  inspectMediaFile,
  createDecryptedMediaStream,
  getKeyFingerprint,
  getServerKey
};
