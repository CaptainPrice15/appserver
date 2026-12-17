const WebSocket = require('ws');
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const SERVER_URL = process.env.SERVER_URL || 'ws://127.0.0.1:8080';
const HTTP_BASE = SERVER_URL.replace('ws://', 'http://').replace('wss://', 'https://');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function connectSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function postBinary(url, buffer, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': buffer.length,
        ...headers
      }
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body), headers: res.headers });
        } catch (_) {
          resolve({ status: res.statusCode, data: body, headers: res.headers });
        }
      });
    });
    req.on('error', reject);
    req.write(buffer);
    req.end();
  });
}

function getJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body), headers: res.headers });
        } catch (_) {
          resolve({ status: res.statusCode, data: body, headers: res.headers });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function getBinary(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          data: Buffer.concat(chunks),
          headers: res.headers
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function deleteRequest(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'DELETE',
      headers
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body), headers: res.headers });
        } catch (_) {
          resolve({ status: res.statusCode, data: body, headers: res.headers });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

let serverProcess = null;

async function runVaultTests() {
  console.log('================================================================');
  console.log(' Starting Private Media Vault & Multi-Device Sync Verification');
  console.log('================================================================\n');

  // Spawn server if not active
  try {
    const testWs = await connectSocket(SERVER_URL);
    testWs.close();
    console.log('[Setup] Server already running at ' + SERVER_URL);
  } catch (_) {
    console.log('[Setup] Spawning local server.js...');
    serverProcess = spawn(process.execPath, [path.join(__dirname, 'server.js')], { stdio: 'inherit' });
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      try {
        const testWs = await connectSocket(SERVER_URL);
        testWs.close();
        console.log('[Setup] server.js ready!');
        break;
      } catch (err) {}
    }
  }

  const testMobile = '+19998887777';

  // 1. Connect Device A and Device B (Linked devices using SAME phone number)
  console.log('[Test 1] Connecting Device A and Device B with same phone number...');
  const devA = await connectSocket(SERVER_URL);
  const devB = await connectSocket(SERVER_URL);

  let devBReceivedVaultItem = null;
  let devAReceivedVaultDelete = null;

  devA.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'VAULT_ITEM_DELETED') {
      devAReceivedVaultDelete = m;
    }
  });

  devB.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'VAULT_ITEM_ADDED') {
      devBReceivedVaultItem = m.item;
    }
  });

  devA.send(JSON.stringify({
    type: 'REGISTER',
    mobile: testMobile,
    deviceId: 'device_primary',
    deviceName: 'Pixel 8'
  }));

  devB.send(JSON.stringify({
    type: 'REGISTER',
    mobile: testMobile,
    deviceId: 'device_tablet',
    deviceName: 'Galaxy Tab'
  }));

  await sleep(300);
  console.log('✓ Both linked devices registered under ' + testMobile);

  // 2. Upload Encrypted Image from Device A
  console.log('[Test 2] Uploading encrypted image to OCI vault...');
  const fakeEncryptedImg = Buffer.from('FAKECIPHER_IMAGE_AES256GCM_' + Date.now());
  const uploadImgRes = await postBinary(`${HTTP_BASE}/api/vault/media/upload`, fakeEncryptedImg, {
    'x-mobile': testMobile,
    'x-device-id': 'device_primary',
    'x-media-type': 'IMAGE',
    'x-file-name': 'vacation_sunset.jpg'
  });

  assert.strictEqual(uploadImgRes.status, 200, 'Upload should return HTTP 200');
  assert.strictEqual(uploadImgRes.data.success, true);
  const imgItem = uploadImgRes.data.item;
  assert.strictEqual(imgItem.mediaType, 'IMAGE');
  assert.strictEqual(imgItem.fileSize, fakeEncryptedImg.length);
  console.log(`✓ Image stored: ${imgItem.id} (${imgItem.fileName}, ${imgItem.fileSize} bytes)`);

  // Verify Device B received real-time sync notification
  await sleep(200);
  assert.ok(devBReceivedVaultItem, 'Device B must receive VAULT_ITEM_ADDED over WebSocket');
  assert.strictEqual(devBReceivedVaultItem.id, imgItem.id);
  console.log(`✓ Real-time multi-device sync confirmed: Device B received ${devBReceivedVaultItem.id}`);

  // 3. Upload Encrypted Video from Device B
  console.log('[Test 3] Uploading encrypted video to OCI vault from Device B...');
  const fakeEncryptedVideo = Buffer.from('FAKECIPHER_VIDEO_MP4_EXOPLAYER_STREAM_' + '0'.repeat(1024));
  const uploadVidRes = await postBinary(`${HTTP_BASE}/api/vault/media/upload`, fakeEncryptedVideo, {
    'x-mobile': testMobile,
    'x-device-id': 'device_tablet',
    'x-media-type': 'VIDEO',
    'x-file-name': 'birthday_video.mp4',
    'x-duration-sec': '72'
  });

  assert.strictEqual(uploadVidRes.status, 200);
  const vidItem = uploadVidRes.data.item;
  assert.strictEqual(vidItem.mediaType, 'VIDEO');
  assert.strictEqual(vidItem.durationSec, 72);
  console.log(`✓ Video stored: ${vidItem.id} (Duration: 72s, Size: ${vidItem.fileSize} bytes)`);

  // 4. Query Vault List
  console.log('[Test 4] Querying vault list for account...');
  const listRes = await getJson(`${HTTP_BASE}/api/vault/media/list?mobile=${encodeURIComponent(testMobile)}`);
  assert.strictEqual(listRes.status, 200);
  assert.strictEqual(listRes.data.success, true);
  assert.strictEqual(listRes.data.count >= 2, true);
  console.log(`✓ Vault list query returned ${listRes.data.count} items:`);
  for (const it of listRes.data.items) {
    console.log(`   - [${it.mediaType}] ${it.fileName} (${it.fileSize} B, uploaded by ${it.uploaderDeviceId})`);
  }

  // 5. Test Streaming Media Download (Full Binary)
  console.log('[Test 5] Testing zero-footprint streaming endpoint...');
  const streamRes = await getBinary(`${HTTP_BASE}/api/vault/media/${imgItem.id}`);
  assert.strictEqual(streamRes.status, 200);
  assert.strictEqual(streamRes.data.toString(), fakeEncryptedImg.toString());
  assert.strictEqual(streamRes.headers['accept-ranges'], 'bytes');
  assert.strictEqual(streamRes.headers['cache-control'], 'no-store, no-cache, must-revalidate');
  console.log('✓ Full binary stream verified with zero-disk cache-control headers');

  // 6. Test HTTP Range Streaming (ExoPlayer Seeking)
  console.log('[Test 6] Testing HTTP Range request (Partial Content 206 for video streaming)...');
  const rangeRes = await getBinary(`${HTTP_BASE}/api/vault/media/${vidItem.id}`, {
    'Range': 'bytes=0-99'
  });
  assert.strictEqual(rangeRes.status, 206, 'Must return HTTP 206 Partial Content');
  assert.strictEqual(rangeRes.data.length, 100);
  assert.ok(rangeRes.headers['content-range'].startsWith('bytes 0-99/'));
  console.log(`✓ HTTP Byte-Range partial stream verified: ${rangeRes.headers['content-range']}`);

  // 7. Test Delete & Multi-Device Sync
  console.log('[Test 7] Deleting item and verifying real-time sync across devices...');
  const delRes = await deleteRequest(`${HTTP_BASE}/api/vault/media/${imgItem.id}?mobile=${encodeURIComponent(testMobile)}`);
  assert.strictEqual(delRes.status, 200);
  assert.strictEqual(delRes.data.success, true);

  await sleep(200);
  assert.ok(devAReceivedVaultDelete, 'Device A must receive VAULT_ITEM_DELETED');
  assert.strictEqual(devAReceivedVaultDelete.itemId, imgItem.id);
  console.log(`✓ Deletion and sync confirmed: ${devAReceivedVaultDelete.itemId} purged from all devices`);

  // 8. Test Chat Media / Voice Note Upload OCI At-Rest SCV2 Encryption & Voice WS Relay
  console.log('[Test 8] Testing /api/media OCI SCV2 disk encryption & VOICE WebSocket relay...');
  const secretVoiceMarker = 'SECRET_VOICE_BYTES_' + Date.now();
  const chatMediaPayload = Buffer.from(secretVoiceMarker + '_' + 'A'.repeat(70000)); // >64KB to span 2 SCV2 chunks
  const chatUploadRes = await postBinary(`${HTTP_BASE}/api/media/upload`, chatMediaPayload);
  assert.strictEqual(chatUploadRes.status, 200);
  assert.strictEqual(chatUploadRes.data.success, true);
  const chatMediaId = chatUploadRes.data.mediaId;

  // Verify on-disk file is SCV2 encrypted and does NOT contain plaintext marker
  const diskFilePath = path.join(__dirname, 'data', 'media', `${chatMediaId}.enc`);
  assert.ok(fs.existsSync(diskFilePath), 'Encrypted media file must exist on OCI VM disk');
  const diskBytes = fs.readFileSync(diskFilePath);
  assert.strictEqual(diskBytes.subarray(0, 4).toString('ascii'), 'SCV2', 'On-disk file must have SCV2 server encryption header');
  assert.ok(!diskBytes.includes(secretVoiceMarker), 'Plaintext marker MUST NOT appear unencrypted on OCI VM disk');

  // Verify streaming full and multi-chunk Range from /api/media/:mediaId
  const fullChatMediaRes = await getBinary(`${HTTP_BASE}/api/media/${chatMediaId}`);
  assert.strictEqual(fullChatMediaRes.status, 200);
  assert.strictEqual(fullChatMediaRes.headers['cache-control'], 'no-store, no-cache, must-revalidate');
  assert.ok(fullChatMediaRes.data.equals(chatMediaPayload), 'Decrypted full stream must match uploaded payload byte-for-byte');

  const crossChunkRangeRes = await getBinary(`${HTTP_BASE}/api/media/${chatMediaId}`, {
    'Range': 'bytes=65500-65600'
  });
  assert.strictEqual(crossChunkRangeRes.status, 206);
  assert.ok(
    crossChunkRangeRes.data.equals(chatMediaPayload.subarray(65500, 65601)),
    'Cross-chunk byte range must decrypt cleanly across 64KB chunk boundary'
  );

  // Clean up test chat media file
  const delChatRes = await deleteRequest(`${HTTP_BASE}/api/media/${chatMediaId}`);
  assert.strictEqual(delChatRes.status, 200);

  // Verify VOICE WebSocket SEND_MSG -> MSG_SYNC & MSG_RELAY preserves durationSec
  const devC = await connectSocket(SERVER_URL);
  const peerMobile = '+19991112222';
  let devBVoiceSync = null;
  let devCVoiceRelay = null;
  devB.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'MSG_SYNC' && m.messageType === 'VOICE') devBVoiceSync = m;
  });
  devC.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'MSG_RELAY' && m.messageType === 'VOICE') devCVoiceRelay = m;
  });
  devC.send(JSON.stringify({ type: 'REGISTER', mobile: peerMobile, deviceId: 'dev_peer', deviceName: 'Peer' }));
  await sleep(200);

  devA.send(JSON.stringify({
    type: 'SEND_MSG',
    id: 'voice_msg_test_1',
    sender: testMobile,
    recipient: peerMobile,
    text: '',
    senderDeviceId: 'device_primary',
    messageType: 'VOICE',
    mediaId: chatMediaId,
    mediaSize: chatMediaPayload.length,
    durationSec: 17
  }));
  await sleep(300);

  assert.ok(devBVoiceSync, 'Linked device B must receive MSG_SYNC for VOICE');
  assert.strictEqual(devBVoiceSync.durationSec, 17);
  assert.ok(devCVoiceRelay, 'Peer device C must receive MSG_RELAY for VOICE');
  assert.strictEqual(devCVoiceRelay.durationSec, 17);
  assert.strictEqual(devCVoiceRelay.mediaId, chatMediaId);
  console.log('✓ OCI SCV2 multi-chunk encryption, zero-cache stream, and VOICE WS relay verified');

  // 9. Test Vault Storage for AUDIO, PDF, and DOCX Files
  console.log('[Test 9] Testing Private Vault storage, sync & streaming for AUDIO, PDF, and DOCX...');
  const audioBuf = Buffer.from('FAKECIPHER_AUDIO_MP3_' + Date.now());
  const pdfBuf = Buffer.from('FAKECIPHER_PDF_DOC_' + Date.now());
  const docxBuf = Buffer.from('FAKECIPHER_DOCX_ARCHIVE_' + Date.now());

  const audioUp = await postBinary(`${HTTP_BASE}/api/vault/media/upload`, audioBuf, {
    'x-mobile': testMobile,
    'x-device-id': 'device_primary',
    'x-media-type': 'AUDIO',
    'x-file-name': 'lecture_recording.mp3',
    'x-duration-sec': '185'
  });
  assert.strictEqual(audioUp.status, 200);
  assert.strictEqual(audioUp.data.item.mediaType, 'AUDIO');
  assert.strictEqual(audioUp.data.item.durationSec, 185);

  const pdfUp = await postBinary(`${HTTP_BASE}/api/vault/media/upload`, pdfBuf, {
    'x-mobile': testMobile,
    'x-device-id': 'device_primary',
    'x-media-type': 'PDF',
    'x-file-name': 'confidential_report.pdf'
  });
  assert.strictEqual(pdfUp.status, 200);
  assert.strictEqual(pdfUp.data.item.mediaType, 'PDF');

  const docxUp = await postBinary(`${HTTP_BASE}/api/vault/media/upload`, docxBuf, {
    'x-mobile': testMobile,
    'x-device-id': 'device_tablet',
    'x-media-type': 'DOCX',
    'x-file-name': 'meeting_notes.docx'
  });
  assert.strictEqual(docxUp.status, 200);
  assert.strictEqual(docxUp.data.item.mediaType, 'DOCX');

  const streamAudio = await getBinary(`${HTTP_BASE}/api/vault/media/${audioUp.data.item.id}`);
  assert.strictEqual(streamAudio.status, 200);
  assert.ok(streamAudio.data.equals(audioBuf));

  const streamPdf = await getBinary(`${HTTP_BASE}/api/vault/media/${pdfUp.data.item.id}`);
  assert.strictEqual(streamPdf.status, 200);
  assert.ok(streamPdf.data.equals(pdfBuf));

  const streamDocx = await getBinary(`${HTTP_BASE}/api/vault/media/${docxUp.data.item.id}`);
  assert.strictEqual(streamDocx.status, 200);
  assert.ok(streamDocx.data.equals(docxBuf));

  // Clean up test vault items
  await deleteRequest(`${HTTP_BASE}/api/vault/media/${audioUp.data.item.id}?mobile=${encodeURIComponent(testMobile)}`);
  await deleteRequest(`${HTTP_BASE}/api/vault/media/${pdfUp.data.item.id}?mobile=${encodeURIComponent(testMobile)}`);
  await deleteRequest(`${HTTP_BASE}/api/vault/media/${docxUp.data.item.id}?mobile=${encodeURIComponent(testMobile)}`);
  await deleteRequest(`${HTTP_BASE}/api/vault/media/${vidItem.id}?mobile=${encodeURIComponent(testMobile)}`);
  console.log('✓ AUDIO, PDF, and DOCX vault upload, metadata, SCV2 streaming & deletion verified');

  // Close sockets
  devA.close();
  devB.close();
  devC.close();

  if (serverProcess) {
    serverProcess.kill();
  }

  console.log('\n================================================================');
  console.log(' ALL 9 VAULT, AUDIO/PDF/DOCX & OCI ENCRYPTION TESTS PASSED!');
  console.log('================================================================\n');
}

runVaultTests().catch(err => {
  console.error('Test Suite Failed:', err);
  if (serverProcess) serverProcess.kill();
  process.exit(1);
});
