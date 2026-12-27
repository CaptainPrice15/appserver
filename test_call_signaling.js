const WebSocket = require('ws');
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.TEST_CALL_PORT || '18089';
const WS_URL = `ws://127.0.0.1:${PORT}`;
const HTTP_URL = `http://127.0.0.1:${PORT}`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(body) });
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

function connectAndRegister(mobile, deviceId, nickname) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const messages = [];
    ws.on('message', (raw) => {
      messages.push(JSON.parse(raw.toString()));
    });
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'REGISTER', mobile, deviceId, nickname }));
      setTimeout(() => resolve({ ws, messages }), 120);
    });
    ws.on('error', reject);
  });
}

function waitForType(client, type, timeoutMs = 2000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const idx = client.messages.findIndex((m) => m.type === type);
      if (idx >= 0) {
        const [found] = client.messages.splice(idx, 1);
        return resolve(found);
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${type}. Got: ${JSON.stringify(client.messages)}`));
      }
      setTimeout(check, 20);
    };
    check();
  });
}

async function main() {
  const serverProc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT,
      TURN_SECRET: 'test-turn-hmac-secret',
      TURN_HOST: 'stealth-chat.duckdns.org',
      TURN_UDP_PORT: '3478',
      TURN_TLS_PORT: '5349'
    },
    stdio: 'pipe'
  });

  try {
    // Wait for server health
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const h = await httpGetJson(`${HTTP_URL}/health`);
        if (h.status === 200) {
          assert.strictEqual(h.json.turnConfigured, true);
          ready = true;
          break;
        }
      } catch (_) {}
      await sleep(150);
    }
    assert.ok(ready, 'Server failed to start');

    // 1. Verify ephemeral TURN credentials endpoint
    const iceRes = await httpGetJson(`${HTTP_URL}/api/rtc/ice-servers?mobile=%2B15551111`);
    assert.strictEqual(iceRes.status, 200);
    assert.strictEqual(iceRes.json.turnEnabled, true);
    assert.ok(iceRes.headers['cache-control'].includes('no-store'));
    const turnEntry = iceRes.json.iceServers.find((s) => Array.isArray(s.urls) && s.urls.some((u) => u.startsWith('turn:')));
    assert.ok(turnEntry && turnEntry.username && turnEntry.credential, 'Expected ephemeral TURN creds');
    console.log('[PASS] /api/rtc/ice-servers returns ephemeral HMAC TURN credentials');

    // 2. Register Alice, Bob (2 devices), Charlie
    const alice = await connectAndRegister('+15551111', 'dev_a1', 'Alice');
    const bob1 = await connectAndRegister('+15552222', 'dev_b1', 'Bob1');
    const bob2 = await connectAndRegister('+15552222', 'dev_b2', 'Bob2');
    const charlie = await connectAndRegister('+15553333', 'dev_c1', 'Charlie');

    // 3. Offline callee -> CALL_UNAVAILABLE
    alice.ws.send(JSON.stringify({
      type: 'CALL_INVITE', callId: 'call_offline', to: '+15559999', mediaType: 'AUDIO', sdp: 'enc_offer'
    }));
    const unavail = await waitForType(alice, 'CALL_UNAVAILABLE');
    assert.strictEqual(unavail.reason, 'OFFLINE');
    console.log('[PASS] Offline callee returns CALL_UNAVAILABLE');

    // 4. Multi-device ring -> Bob1 answers -> Bob2 gets ANSWERED_ELSEWHERE
    alice.ws.send(JSON.stringify({
      type: 'CALL_INVITE', callId: 'call_1', to: '+15552222', mediaType: 'AUDIO', sdp: 'enc_offer_1'
    }));
    const inv1 = await waitForType(bob1, 'CALL_INVITE');
    const inv2 = await waitForType(bob2, 'CALL_INVITE');
    assert.strictEqual(inv1.callId, 'call_1');
    assert.strictEqual(inv2.callId, 'call_1');

    bob1.ws.send(JSON.stringify({ type: 'CALL_RINGING', callId: 'call_1', to: '+15551111' }));
    await waitForType(alice, 'CALL_RINGING');

    // 5. Charlie tries to call busy Bob -> BUSY
    charlie.ws.send(JSON.stringify({
      type: 'CALL_INVITE', callId: 'call_busy', to: '+15552222', mediaType: 'VIDEO', sdp: 'enc_offer_busy'
    }));
    const busy = await waitForType(charlie, 'CALL_REJECT');
    assert.strictEqual(busy.reason, 'BUSY');
    console.log('[PASS] Busy callee rejects with BUSY');

    // Bob1 answers
    bob1.ws.send(JSON.stringify({ type: 'CALL_ANSWER', callId: 'call_1', to: '+15551111', sdp: 'enc_answer_1' }));
    const ans = await waitForType(alice, 'CALL_ANSWER');
    assert.strictEqual(ans.sdp, 'enc_answer_1');
    const sync = await waitForType(bob2, 'CALL_STATE_SYNC');
    assert.strictEqual(sync.state, 'ANSWERED_ELSEWHERE');
    console.log('[PASS] Multi-device ring & ANSWERED_ELSEWHERE sync');

    // 6. Trickle ICE + mid-call video upgrade renegotiation + media toggle + hangup
    alice.ws.send(JSON.stringify({ type: 'CALL_ICE', callId: 'call_1', to: '+15552222', candidate: 'enc_cand_a' }));
    const iceFromA = await waitForType(bob1, 'CALL_ICE');
    assert.strictEqual(iceFromA.candidate, 'enc_cand_a');

    // Stale CALL_REJECT / CALL_HANGUP / CALL_ICE from unpaired Bob2 must NOT disrupt Bob1's live call
    bob2.ws.send(JSON.stringify({ type: 'CALL_REJECT', callId: 'call_1', to: '+15551111', reason: 'DECLINED' }));
    bob2.ws.send(JSON.stringify({ type: 'CALL_HANGUP', callId: 'call_1', to: '+15551111', reason: 'HANGUP' }));
    bob2.ws.send(JSON.stringify({ type: 'CALL_ICE', callId: 'call_1', to: '+15551111', candidate: 'bogus' }));
    await sleep(120);
    assert.strictEqual(alice.messages.filter((m) => m.type === 'CALL_REJECT' || m.type === 'CALL_HANGUP' || m.type === 'CALL_ICE').length, 0);
    console.log('[PASS] Unpaired linked device cannot reject, hangup, or inject ICE into connected call');

    alice.ws.send(JSON.stringify({
      type: 'CALL_RENEGOTIATE', callId: 'call_1', to: '+15552222', mediaType: 'VIDEO', renegotiationType: 'OFFER', sdp: 'enc_video_offer', purpose: 'UPGRADE'
    }));
    const reneg = await waitForType(bob1, 'CALL_RENEGOTIATE');
    assert.strictEqual(reneg.mediaType, 'VIDEO');
    assert.strictEqual(reneg.purpose, 'UPGRADE');

    bob1.ws.send(JSON.stringify({ type: 'CALL_MEDIA_TOGGLE', callId: 'call_1', to: '+15551111', audioMuted: true, videoEnabled: true }));
    const toggle = await waitForType(alice, 'CALL_MEDIA_TOGGLE');
    assert.strictEqual(toggle.audioMuted, true);
    assert.strictEqual(toggle.videoEnabled, true);

    alice.ws.send(JSON.stringify({ type: 'CALL_HANGUP', callId: 'call_1', to: '+15552222', reason: 'HANGUP' }));
    const hangup = await waitForType(bob1, 'CALL_HANGUP');
    assert.strictEqual(hangup.reason, 'HANGUP');
    console.log('[PASS] Trickle ICE, mid-call renegotiation, media toggle & hangup');

    // 7. Simultaneous glare returns GLARE sync instead of fake BUSY
    alice.ws.send(JSON.stringify({
      type: 'CALL_INVITE', callId: 'call_glare_a', to: '+15553333', mediaType: 'AUDIO', sdp: 'enc_offer_ga'
    }));
    await waitForType(charlie, 'CALL_INVITE');
    charlie.ws.send(JSON.stringify({
      type: 'CALL_INVITE', callId: 'call_glare_c', to: '+15551111', mediaType: 'AUDIO', sdp: 'enc_offer_gc'
    }));
    const glare = await waitForType(charlie, 'CALL_STATE_SYNC');
    assert.strictEqual(glare.state, 'GLARE');
    assert.strictEqual(glare.peerCallId, 'call_glare_a');
    alice.ws.send(JSON.stringify({ type: 'CALL_CANCEL', callId: 'call_glare_a', to: '+15553333' }));
    await waitForType(charlie, 'CALL_CANCEL');
    console.log('[PASS] Simultaneous call glare emits GLARE sync without fake BUSY');

    // 8. Oversized SDP rejected
    alice.ws.send(JSON.stringify({
      type: 'CALL_INVITE', callId: 'call_huge', to: '+15553333', mediaType: 'AUDIO', sdp: 'x'.repeat(140000)
    }));
    const err = await waitForType(alice, 'ERROR');
    assert.ok(err.message.includes('Invalid CALL_INVITE'));
    console.log('[PASS] Oversized SDP rejected cleanly');

    alice.ws.close();
    bob1.ws.close();
    bob2.ws.close();
    charlie.ws.close();
    console.log('\nALL CALL SIGNALING TESTS PASSED.');
  } finally {
    serverProc.kill();
  }
}

main().catch((err) => {
  console.error('CALL SIGNALING TEST FAILED:', err);
  process.exit(1);
});
