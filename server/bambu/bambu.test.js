import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import {
  deepMerge,
  summarize,
  isFalseNozzleHms,
  createEventDetector,
  formatEventMessage,
  encodeRemainingLength,
  encodeString,
  buildConnectPacket,
  buildSubscribePacket,
  buildPublishPacket,
  PacketParser,
  MqttClient,
  resolveBambuConfig,
  createBambuWatcher,
  FALSE_NOZZLE_HMS,
} from './watcher.js';
import { createBambuRouter } from './routes.js';
import { sha256Hex } from '../bacheca/security.js';

const SERIAL = 'TESTSERIAL123';

function summaryOf(state, nowMs = Date.UTC(2026, 11, 18, 12, 0, 0)) {
  return summarize(SERIAL, state, nowMs);
}

test('merge delta A1: campi annidati conservati, liste sostituite', () => {
  const state = {};
  deepMerge(state, { print: { gcode_state: 'RUNNING', mc_percent: 10, nozzle_temper: 210.5, ams: { tray_now: '0' }, hms: [{ attr: 1, code: 2 }] } });
  deepMerge(state, { print: { mc_percent: 63, mc_remaining_time: 42, layer_num: 120, total_layer_num: 200, subtask_name: 'bonsai piatto 2', hms: [] } });
  const s = summaryOf(state);
  assert.equal(s.percent, 63);
  assert.equal(s.remaining_minutes, 42);
  assert.equal(s.nozzle_temp, 210.5);
  assert.equal(s.layer, 120);
  assert.equal(s.job, 'bonsai piatto 2');
  assert.deepEqual(s.hms, []);
  assert.equal(state.print.ams.tray_now, '0');
});

test('ETA in Europe/Rome solo se RUNNING', () => {
  // 2026-12-18 12:00 UTC = 13:00 Roma; +61 minuti = 14:01 Roma.
  const s = summaryOf({ print: { gcode_state: 'RUNNING', mc_remaining_time: 61 } });
  assert.equal(s.eta, '14:01');
  const idle = summaryOf({ print: { gcode_state: 'IDLE', mc_remaining_time: 61 } });
  assert.equal(idle.eta, null);
});

test('filtro falso HMS ugello coperto', () => {
  assert.equal(isFalseNozzleHms({ ...FALSE_NOZZLE_HMS }), true);
  assert.equal(isFalseNozzleHms({ attr: 1, code: 2 }), false);
  assert.equal(isFalseNozzleHms(null), false);
});

test('eventi: transizioni una sola volta, niente spam, primo stato muto', () => {
  const detector = createEventDetector();
  const mk = (gcode_state, extra = {}) => summaryOf({ print: { gcode_state, subtask_name: 'job', mc_percent: 50, ...extra } });
  assert.deepEqual(detector.observe(mk('RUNNING')), []);
  assert.deepEqual(detector.observe(mk('RUNNING')), []);
  const pause = detector.observe(mk('PAUSE'));
  assert.equal(pause.length, 1);
  assert.equal(pause[0].type, 'print_pause');
  assert.deepEqual(detector.observe(mk('PAUSE')), []);
  assert.deepEqual(detector.observe(mk('RUNNING')), []);
  const finish = detector.observe(mk('FINISH'));
  assert.equal(finish[0].type, 'print_finish');
  assert.match(formatEventMessage(finish[0]), /Stampa finita/);
});

test('eventi HMS: nuovi rilevanti sì, falso ugello no, già noti no', () => {
  const detector = createEventDetector();
  const mk = (hms) => summaryOf({ print: { gcode_state: 'RUNNING', hms } });
  assert.deepEqual(detector.observe(mk([{ attr: 9, code: 9 }])), []); // già presente all'avvio
  assert.deepEqual(detector.observe(mk([{ attr: 9, code: 9 }, { ...FALSE_NOZZLE_HMS }])), []);
  const events = detector.observe(mk([{ attr: 9, code: 9 }, { attr: 5, code: 6 }]));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'hms');
  assert.deepEqual(detector.observe(mk([{ attr: 9, code: 9 }, { attr: 5, code: 6 }])), []);
});

test('encoding MQTT', () => {
  assert.deepEqual(encodeRemainingLength(0), Buffer.from([0]));
  assert.deepEqual(encodeRemainingLength(300), Buffer.from([0xac, 0x02]));
  assert.deepEqual(encodeString('MQTT'), Buffer.from([0, 4, 0x4d, 0x51, 0x54, 0x54]));
  const connect = buildConnectPacket({ clientId: 'cid', username: 'u_1', password: 'pw' });
  assert.equal(connect[0], 0x10);
  assert.ok(connect.includes(Buffer.from('MQTT')));
  assert.equal(buildSubscribePacket(1, 'device/X/report')[0], 0x82);
  assert.equal(buildPublishPacket('device/X/request', '{}')[0], 0x30);
});

test('parser pacchetti incrementale e QoS', () => {
  const parser = new PacketParser();
  const publish = buildPublishPacket('device/X/report', '{"print":{}}');
  assert.deepEqual(parser.push(publish.subarray(0, 3)), []);
  const packets = parser.push(publish.subarray(3));
  assert.equal(packets.length, 1);
  assert.equal(packets[0].type, 0x30);
});

test('keepalive: ping solo se lastSend vecchio >= 15s', () => {
  const client = new MqttClient({ host: 'example.invalid', port: 8883, username: 'u', password: 'p', clientId: 'cid' });
  const sent = [];
  client.send = (data) => { sent.push(data); client.lastSendAt = Date.now(); };
  client.lastSendAt = Date.now();
  assert.equal(client.maybePing(), false);
  client.lastSendAt = Date.now() - 20_000;
  assert.equal(client.maybePing(), true);
  assert.deepEqual(sent, [Buffer.from([0xc0, 0x00])]);
});

test('config: no-op senza env o senza abilitazione', () => {
  assert.equal(resolveBambuConfig({}).enabled, false);
  assert.equal(resolveBambuConfig({ BAMBU_WATCHER_ENABLED: 'true' }).enabled, false);
  assert.equal(resolveBambuConfig({
    BAMBU_ACCESS_TOKEN: 'x', BAMBU_UID: '1', BAMBU_SERIAL: SERIAL,
  }).enabled, false);
  const cfg = resolveBambuConfig({
    BAMBU_WATCHER_ENABLED: 'true', BAMBU_ACCESS_TOKEN: 'x', BAMBU_UID: '1', BAMBU_SERIAL: SERIAL,
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.recipientId, 'muse-seba');
  assert.equal(cfg.senderId, 'muse-seba');
});

test('watcher non configurato: start no-op, status pulito', () => {
  const watcher = createBambuWatcher({ config: resolveBambuConfig({}), logger: { log() {}, error() {} } });
  assert.equal(watcher.start(), false);
  assert.deepEqual(watcher.getStatus(), { enabled: false, connected: false, printer: null });
});

test('watcher: delta -> evento bacheca una sola volta, falso HMS filtrato', async () => {
  const sent = [];
  const bachecaStore = {
    async sendMessage(msg) { sent.push(msg); return { statusCode: 201, body: {} }; },
  };
  const config = resolveBambuConfig({
    BAMBU_WATCHER_ENABLED: 'true', BAMBU_ACCESS_TOKEN: 'x', BAMBU_UID: '1', BAMBU_SERIAL: SERIAL,
  });
  const watcher = createBambuWatcher({ config, bachecaStore, logger: { log() {}, error() {} } });
  const feed = (print) => watcher._handlePayload(
    `device/${SERIAL}/report`,
    Buffer.from(JSON.stringify({ print }))
  );
  feed({ gcode_state: 'RUNNING', subtask_name: 'stampini', mc_percent: 90, hms: [{ ...FALSE_NOZZLE_HMS }] });
  feed({ mc_percent: 99 });
  feed({ gcode_state: 'FINISH', mc_percent: 100 });
  feed({ gcode_state: 'FINISH', mc_percent: 100 });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].recipient_id, 'muse-seba');
  assert.equal(sent[0].kind, 'notification');
  assert.equal(sent[0].category, 'info.stampa_3d');
  assert.match(sent[0].body, /Stampa finita/);
  assert.ok(sent[0].idempotency_key.startsWith('bambu-print_finish-'));
  assert.equal(watcher.getStatus().printer.gcode_state, 'FINISH');
});

test('watcher: bacheca che fallisce non crasha', async () => {
  const bachecaStore = { async sendMessage() { throw new Error('DB down'); } };
  const config = resolveBambuConfig({
    BAMBU_WATCHER_ENABLED: 'true', BAMBU_ACCESS_TOKEN: 'x', BAMBU_UID: '1', BAMBU_SERIAL: SERIAL,
  });
  const errors = [];
  const watcher = createBambuWatcher({
    config, bachecaStore, logger: { log() {}, error: (m) => errors.push(m) },
  });
  watcher._handlePayload(`device/${SERIAL}/report`, Buffer.from(JSON.stringify({ print: { gcode_state: 'RUNNING' } })));
  watcher._handlePayload(`device/${SERIAL}/report`, Buffer.from(JSON.stringify({ print: { gcode_state: 'FAILED' } })));
  await new Promise((r) => setImmediate(r));
  assert.equal(errors.length, 1);
});

// ------------------------------------------------------------- route status

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /status: 401 senza auth, 200 con chiave bacheca valida', async () => {
  const rawKey = 'bmk_live_testkey0123456789abcdef';
  const bachecaStore = {
    async findAuthByKeyHash(hash) {
      if (hash !== sha256Hex(rawKey)) return null;
      return {
        participant: { id: 'muse-anna', active: true },
        key: { id: 'k1', participant_id: 'muse-anna', key_hash: hash, revoked_at: null, scopes: [] },
      };
    },
    async touchApiKeyLastUsed() {},
  };
  const watcher = { getStatus: () => ({ enabled: true, connected: true, printer: { percent: 63 } }) };
  const app = express();
  app.use('/api/bambu', createBambuRouter({ watcher, bachecaStore }));

  await withServer(app, async (base) => {
    const noAuth = await fetch(`${base}/api/bambu/status`);
    assert.equal(noAuth.status, 401);
    const bad = await fetch(`${base}/api/bambu/status`, {
      headers: { Authorization: 'Bearer bmk_live_wrongkey0123456789ab' },
    });
    assert.equal(bad.status, 401);
    const ok = await fetch(`${base}/api/bambu/status`, {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.printer.percent, 63);
  });
});

// ------------------------------------------- regressione spam 2026-12-19

test('spam HMS: sparisce/ricompare con timestamp nuovo 50 volte = 1 evento', () => {
  const detector = createEventDetector();
  const t0 = Date.UTC(2026, 11, 19, 10, 0, 0);
  const mk = (hms, t) => summaryOf(
    { print: { gcode_state: 'FINISH', subtask_name: 'stampini', mc_percent: 100, hms } }, t);
  let events = [];
  events.push(...detector.observe(mk([], t0), t0));
  for (let i = 0; i < 50; i++) {
    const t = t0 + (i + 1) * 60_000;
    // ciclo reale: HMS presente con timestamp nuovo, poi assente
    events.push(...detector.observe(mk([{ attr: 111, code: 222, timestamp: t / 1000 }], t), t));
    events.push(...detector.observe(mk([], t + 30_000), t + 30_000));
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].occurrence, 1);
});

test('HMS Studio incompatibile 83887360/65585 filtrato del tutto', () => {
  const detector = createEventDetector();
  const t0 = Date.UTC(2026, 11, 19, 10, 0, 0);
  const mk = (hms, t) => summaryOf(
    { print: { gcode_state: 'FINISH', subtask_name: 'stampini', hms } }, t);
  assert.deepEqual(detector.observe(mk([], t0), t0), []);
  for (let i = 0; i < 50; i++) {
    const t = t0 + (i + 1) * 60_000;
    assert.deepEqual(detector.observe(
      mk([{ attr: 83887360, code: 65585, timestamp: t / 1000 }], t), t), []);
    assert.deepEqual(detector.observe(mk([], t + 30_000), t + 30_000), []);
  }
});

test('HMS nuovo diverso = 1 evento; sparito a lungo e ricomparso = nuovo', () => {
  const detector = createEventDetector();
  const t0 = Date.UTC(2026, 11, 19, 10, 0, 0);
  const mk = (hms, t) => summaryOf(
    { print: { gcode_state: 'RUNNING', subtask_name: 'job', hms } }, t);
  detector.observe(mk([], t0), t0);
  const first = detector.observe(mk([{ attr: 1, code: 2 }], t0 + 60_000), t0 + 60_000);
  assert.equal(first.length, 1);
  const other = detector.observe(
    mk([{ attr: 1, code: 2 }, { attr: 3, code: 4 }], t0 + 120_000), t0 + 120_000);
  assert.equal(other.length, 1);
  assert.equal(other[0].hms.attr, 3);
  // assenza sostenuta > 10 minuti, poi ricompare: evento nuovo, occurrence 2
  detector.observe(mk([], t0 + 180_000), t0 + 180_000);
  detector.observe(mk([], t0 + 180_000 + 11 * 60_000), t0 + 180_000 + 11 * 60_000);
  const again = detector.observe(
    mk([{ attr: 1, code: 2 }], t0 + 180_000 + 12 * 60_000), t0 + 180_000 + 12 * 60_000);
  assert.equal(again.length, 1);
  assert.equal(again[0].occurrence, 2);
});

test('FINISH ripetuto/oscillante = 1 evento; nuovo job = nuovo evento', () => {
  const detector = createEventDetector();
  const t0 = Date.UTC(2026, 11, 19, 10, 0, 0);
  const mk = (gcode_state, job, t) => summaryOf(
    { print: { gcode_state, subtask_name: job } }, t);
  detector.observe(mk('RUNNING', 'job1', t0), t0);
  let events = [];
  for (let i = 0; i < 20; i++) {
    const t = t0 + (i + 1) * 60_000;
    events.push(...detector.observe(mk('FINISH', 'job1', t), t));
    events.push(...detector.observe(mk('IDLE', 'job1', t + 30_000), t + 30_000));
  }
  assert.equal(events.filter((e) => e.type === 'print_finish').length, 1);
  const t = t0 + 30 * 60_000;
  detector.observe(mk('RUNNING', 'job2', t), t);
  const second = detector.observe(mk('FINISH', 'job2', t + 60_000), t + 60_000);
  assert.equal(second.length, 1);
  assert.equal(second[0].type, 'print_finish');
});

test('watcher: chiave idempotenza stabile nel tempo, kill-switch eventi', async () => {
  const sent = [];
  const bachecaStore = { async sendMessage(m) { sent.push(m); return { statusCode: 201, body: {} }; } };
  let clock = Date.UTC(2026, 11, 19, 10, 0, 0);
  const config = resolveBambuConfig({
    BAMBU_WATCHER_ENABLED: 'true', BAMBU_ACCESS_TOKEN: 'x', BAMBU_UID: '1', BAMBU_SERIAL: SERIAL,
  });
  const watcher = createBambuWatcher({
    config, bachecaStore, logger: { log() {}, error() {} }, now: () => clock,
  });
  const ev = {
    type: 'hms', occurrence: 1,
    summary: { job: 'stampini', gcode_state: 'FINISH', percent: 100, eta: null },
    hms: { attr: 111, code: 222, timestamp: 1 },
  };
  await watcher._notifyBacheca(ev);
  clock += 5 * 60_000; // 5 minuti dopo: stessa chiave, niente duplicato
  await watcher._notifyBacheca({ ...ev, hms: { attr: 111, code: 222, timestamp: 999 } });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].idempotency_key, sent[1].idempotency_key);
  assert.equal(sent[0].request_hash, sent[1].request_hash);
  assert.equal(sent[0].payload.hms.timestamp, undefined);

  const off = createBambuWatcher({
    config: resolveBambuConfig({
      BAMBU_WATCHER_ENABLED: 'true', BAMBU_ACCESS_TOKEN: 'x', BAMBU_UID: '1',
      BAMBU_SERIAL: SERIAL, BAMBU_EVENTS_ENABLED: 'false',
    }),
    bachecaStore, logger: { log() {}, error() {} },
  });
  await off._notifyBacheca(ev);
  assert.equal(sent.length, 2); // kill-switch: nessun invio
});
