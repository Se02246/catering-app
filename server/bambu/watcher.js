// Watcher Bambu Lab lato server, sola lettura (telemetria cloud).
//
// Una sola connessione MQTT persistente a us.mqtt.bambulab.com:8883, come
// l'helper Python collaudato (custom.bambulab): subscribe su
// device/<seriale>/report, unico publish "pushall" una volta per
// connessione, nessun comando di controllo mai inviato.
//
// Attivo SOLO con BAMBU_WATCHER_ENABLED=true e BAMBU_ACCESS_TOKEN /
// BAMBU_UID / BAMBU_SERIAL presenti: altrimenti no-op silenzioso e app
// intatta (fail-closed). Segreti solo da env, mai loggati.
//
// Eventi (FINISH/FAILED/PAUSE, HMS nuovi rilevanti) -> messaggio bacheca
// kind=notification, categoria info.stampa_3d, indirizzato a muse-seba
// tramite lo store bacheca esistente. HMS ignorati del tutto: falso
// "ugello coperto" (attr 50338304, code 131073, compare a ogni stampa) e
// HMS_0500-0500-0001-0031 (attr 83887360, code 65585, Bambu Studio
// incompatibile, non bloccante, già noto). Dedup eventi: stesso
// job/stato/HMS = un solo avviso anche se l'HMS sparisce e ricompare
// nei delta a raffica (spam 2026-12-19: 47+ duplicati in bacheca).
//
// Rischio ban Bambu: >50 connessioni MQTT concorrenti o cicli
// connect/disconnect circa ogni minuto. Qui: una connessione persistente,
// backoff crescente con jitter, stop definitivo su auth rifiutata,
// keepalive corretto anche con delta frequenti.

import tls from 'node:tls';
import crypto from 'node:crypto';

export const MQTT_HOST = 'us.mqtt.bambulab.com';
export const MQTT_PORT = 8883;
export const KEEPALIVE_SECONDS = 30;
export const FALSE_NOZZLE_HMS = Object.freeze({ attr: 50338304, code: 131073 });
export const STUDIO_INCOMPATIBLE_HMS = Object.freeze({ attr: 83887360, code: 65585 });
export const IGNORED_HMS = Object.freeze([FALSE_NOZZLE_HMS, STUDIO_INCOMPATIBLE_HMS]);
// Un HMS già notificato si ri-arma solo se resta assente dai report per
// almeno questo tempo: i delta A1 lo fanno sparire/ricomparire a cicli
// di ~1 minuto con timestamp nuovo, e quello non è un nuovo evento.
export const HMS_REARM_ABSENT_MS = 10 * 60_000;
// Idem per le transizioni di stato: FINISH/PAUSE che oscillano con un
// altro stato per pochi secondi non ri-emettono.
export const STATE_REARM_ABSENT_MS = 2 * 60_000;
export const EVENT_CATEGORY = 'info.stampa_3d';
export const DEFAULT_RECIPIENT_ID = 'muse-seba';

// ------------------------------------------------------------------ config

export function resolveBambuConfig(env = process.env) {
  const enabled = String(env.BAMBU_WATCHER_ENABLED ?? '').trim().toLowerCase() === 'true';
  const accessToken = String(env.BAMBU_ACCESS_TOKEN ?? '').trim();
  const uid = String(env.BAMBU_UID ?? '').trim();
  const serial = String(env.BAMBU_SERIAL ?? '').trim();
  // Kill-switch eventi: BAMBU_EVENTS_ENABLED=false ferma gli avvisi in
  // bacheca senza spegnere il watcher (stato sempre leggibile).
  const eventsEnabled = String(env.BAMBU_EVENTS_ENABLED ?? '').trim().toLowerCase() !== 'false';
  const recipientId = String(env.BAMBU_BACHECA_RECIPIENT_ID ?? '').trim() || DEFAULT_RECIPIENT_ID;
  const senderId = String(env.BAMBU_BACHECA_SENDER_ID ?? '').trim() || recipientId;
  const configured = Boolean(accessToken && uid && serial);
  return {
    enabled: enabled && configured,
    requested: enabled,
    configured,
    eventsEnabled,
    accessToken,
    uid,
    serial,
    recipientId,
    senderId,
    host: String(env.BAMBU_MQTT_HOST ?? '').trim() || MQTT_HOST,
    port: Number(env.BAMBU_MQTT_PORT) > 0 ? Number(env.BAMBU_MQTT_PORT) : MQTT_PORT,
  };
}

// ------------------------------------------------------------------- stato

export function deepMerge(base, delta) {
  for (const [key, value] of Object.entries(delta ?? {})) {
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      base[key] !== null &&
      typeof base[key] === 'object' &&
      !Array.isArray(base[key])
    ) {
      deepMerge(base[key], value);
    } else {
      base[key] = value;
    }
  }
  return base;
}

function etaRome(nowMs, remainingMinutes) {
  if (!Number.isFinite(remainingMinutes)) return null;
  const eta = new Date(nowMs + remainingMinutes * 60_000);
  return new Intl.DateTimeFormat('it-IT', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Europe/Rome',
  }).format(eta);
}

export function summarize(serial, state, nowMs = Date.now()) {
  const p = state?.print ?? {};
  const remaining = typeof p.mc_remaining_time === 'number' ? p.mc_remaining_time : null;
  return {
    serial,
    gcode_state: p.gcode_state ?? null,
    percent: p.mc_percent ?? null,
    remaining_minutes: remaining,
    eta: p.gcode_state === 'RUNNING' ? etaRome(nowMs, remaining) : null,
    layer: p.layer_num ?? null,
    total_layers: p.total_layer_num ?? null,
    nozzle_temp: p.nozzle_temper ?? null,
    nozzle_target: p.nozzle_target_temper ?? null,
    bed_temp: p.bed_temper ?? null,
    bed_target: p.bed_target_temper ?? null,
    job: p.subtask_name || p.gcode_file || null,
    print_error: p.print_error ?? null,
    hms: Array.isArray(p.hms) ? p.hms : [],
    updated_at: new Date(nowMs).toISOString(),
  };
}

export function isFalseNozzleHms(hms) {
  return hms?.attr === FALSE_NOZZLE_HMS.attr && hms?.code === FALSE_NOZZLE_HMS.code;
}

export function isIgnoredHms(hms) {
  return IGNORED_HMS.some((i) => hms?.attr === i.attr && hms?.code === i.code);
}

function hmsKey(hms) {
  return `${hms?.attr}:${hms?.code}`;
}

// ------------------------------------------------------- rilevamento eventi

const EVENT_STATES = new Set(['FINISH', 'FAILED', 'PAUSE']);

/**
 * Rileva transizioni ed HMS nuovi da uno stream di summary, con dedup
 * forte anti-spam (incidente 2026-12-19):
 * - Il primo stato osservato non genera eventi; HMS e stato evento già
 *   presenti sono marcati come già notificati.
 * - Stesso HMS (attr+code) + stesso job + stesso gcode_state = un solo
 *   evento, anche se l'HMS sparisce dai delta e ricompare con timestamp
 *   nuovo a cicli di ~1 minuto. Si ri-arma solo dopo assenza continua
 *   >= HMS_REARM_ABSENT_MS, oppure con job/stato diversi.
 * - Transizioni FINISH/FAILED/PAUSE: una sola per job+stato; si
 *   ri-armano solo dopo STATE_REARM_ABSENT_MS in un altro stato.
 * - Ogni evento porta `occurrence` (1, 2, ... per la stessa chiave):
 *   la chiave di idempotenza bacheca è stabile per i duplicati e
 *   cambia solo per un evento genuinamente nuovo.
 * Il tempo si legge da summary.updated_at (ISO) o dal secondo argomento.
 */
export function createEventDetector() {
  let prevState = null;
  let seenFirst = false;
  // chiave -> { occurrence, absentSinceMs|null }
  const notifiedHms = new Map();
  const notifiedStates = new Map();

  const jobKey = (summary) => summary.job ?? '';
  const hmsEventKey = (summary, hms) =>
    `${jobKey(summary)}|${summary.gcode_state ?? ''}|${hmsKey(hms)}`;
  const stateEventKey = (summary) => `${jobKey(summary)}|${summary.gcode_state ?? ''}`;

  function rearm(map, presentKeys, nowMs, absentMs) {
    for (const [key, entry] of map) {
      if (presentKeys.has(key)) {
        entry.absentSinceMs = null;
      } else if (entry.absentSinceMs === null) {
        entry.absentSinceMs = nowMs;
      } else if (nowMs - entry.absentSinceMs >= absentMs) {
        // Assenza sostenuta: la prossima comparsa è un evento nuovo,
        // ma l'occurrence continua a crescere per l'idempotenza.
        entry.armed = true;
      }
    }
  }

  return {
    /** Ritorna array di eventi {type, summary, hms?, occurrence}. */
    observe(summary, nowMsArg) {
      const nowMs = Number.isFinite(nowMsArg)
        ? nowMsArg
        : (Date.parse(summary.updated_at ?? '') || Date.now());
      const events = [];
      const relevantHms = (summary.hms ?? []).filter((h) => !isIgnoredHms(h));
      const hmsKeysNow = new Set(relevantHms.map((h) => hmsEventKey(summary, h)));

      if (!seenFirst) {
        seenFirst = true;
        prevState = summary.gcode_state;
        for (const key of hmsKeysNow) {
          notifiedHms.set(key, { occurrence: 1, absentSinceMs: null, armed: false });
        }
        if (EVENT_STATES.has(summary.gcode_state)) {
          notifiedStates.set(stateEventKey(summary),
            { occurrence: 1, absentSinceMs: null, armed: false });
        }
        return events;
      }

      rearm(notifiedHms, hmsKeysNow, nowMs, HMS_REARM_ABSENT_MS);
      const stateKeysNow = EVENT_STATES.has(summary.gcode_state)
        ? new Set([stateEventKey(summary)])
        : new Set();
      rearm(notifiedStates, stateKeysNow, nowMs, STATE_REARM_ABSENT_MS);

      if (summary.gcode_state !== prevState) {
        if (prevState !== null && EVENT_STATES.has(summary.gcode_state)) {
          const key = stateEventKey(summary);
          const entry = notifiedStates.get(key);
          if (!entry || entry.armed) {
            const occurrence = (entry?.occurrence ?? 0) + 1;
            notifiedStates.set(key, { occurrence, absentSinceMs: null, armed: false });
            events.push({
              type: `print_${summary.gcode_state.toLowerCase()}`,
              summary,
              occurrence,
            });
          }
        }
        prevState = summary.gcode_state;
      }

      for (const hms of relevantHms) {
        const key = hmsEventKey(summary, hms);
        const entry = notifiedHms.get(key);
        if (!entry || entry.armed) {
          const occurrence = (entry?.occurrence ?? 0) + 1;
          notifiedHms.set(key, { occurrence, absentSinceMs: null, armed: false });
          events.push({ type: 'hms', summary, hms, occurrence });
        }
      }
      return events;
    },
  };
}

export function formatEventMessage(event) {
  const s = event.summary;
  const job = s.job ? `“${s.job}”` : 'stampa senza nome';
  const pct = s.percent !== null && s.percent !== undefined ? ` al ${s.percent}%` : '';
  switch (event.type) {
    case 'print_finish':
      return `Stampa finita: ${job}${pct}. Puoi cambiare piatto.`;
    case 'print_failed':
      return `Stampa fallita: ${job}${pct}. Controlla la stampante.`;
    case 'print_pause':
      return `Stampante in pausa: ${job}${pct}. Serve il tuo intervento (se è il falso avviso ugello coperto, “risolto, continua”).`;
    case 'hms':
      return `Avviso stampante (HMS ${event.hms?.attr}/${event.hms?.code}) durante ${job}${pct}.`;
    default:
      return `Evento stampante ${event.type}: ${job}${pct}.`;
  }
}

// ------------------------------------------------------------- MQTT 3.1.1

export function encodeRemainingLength(n) {
  const out = [];
  do {
    let digit = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) digit |= 0x80;
    out.push(digit);
  } while (n > 0);
  return Buffer.from(out);
}

export function encodeString(s) {
  const raw = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(raw.length, 0);
  return Buffer.concat([len, raw]);
}

export function buildPacket(typeByte, payload) {
  return Buffer.concat([Buffer.from([typeByte]), encodeRemainingLength(payload.length), payload]);
}

export function buildConnectPacket({ clientId, username, password, keepalive = KEEPALIVE_SECONDS }) {
  const flags = 0x02 | 0x80 | 0x40; // clean session + username + password
  const ka = Buffer.alloc(2);
  ka.writeUInt16BE(keepalive, 0);
  const variable = Buffer.concat([
    encodeString('MQTT'),
    Buffer.from([4, flags]),
    ka,
  ]);
  const payload = Buffer.concat([
    encodeString(clientId),
    encodeString(username),
    encodeString(password),
  ]);
  return buildPacket(0x10, Buffer.concat([variable, payload]));
}

export function buildSubscribePacket(packetId, topic) {
  const id = Buffer.alloc(2);
  id.writeUInt16BE(packetId, 0);
  return buildPacket(0x82, Buffer.concat([id, encodeString(topic), Buffer.from([0])]));
}

export function buildPublishPacket(topic, payload) {
  return buildPacket(0x30, Buffer.concat([encodeString(topic), Buffer.from(payload)]));
}

export const PINGREQ_PACKET = Buffer.from([0xc0, 0x00]);
export const DISCONNECT_PACKET = Buffer.from([0xe0, 0x00]);

/** Parser incrementale: accumula byte, emette pacchetti completi. */
export class PacketParser {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const packets = [];
    for (;;) {
      if (this.buf.length < 2) break;
      let multiplier = 1;
      let length = 0;
      let offset = 1;
      let complete = false;
      while (offset < this.buf.length && offset <= 5) {
        const digit = this.buf[offset];
        offset += 1;
        length += (digit & 0x7f) * multiplier;
        if (!(digit & 0x80)) {
          complete = true;
          break;
        }
        multiplier *= 128;
      }
      if (!complete) break;
      if (this.buf.length < offset + length) break;
      const first = this.buf[0];
      packets.push({
        type: first & 0xf0,
        flags: first & 0x0f,
        body: this.buf.subarray(offset, offset + length),
      });
      this.buf = this.buf.subarray(offset + length);
    }
    return packets;
  }
}

export class MqttAuthError extends Error {
  constructor(returnCode) {
    super(`CONNACK rifiutato, return code ${returnCode} (token scaduto o credenziali errate)`);
    this.name = 'MqttAuthError';
    this.returnCode = returnCode;
  }
}

/**
 * Client MQTT minimale su tls nativo. Eventi via callback:
 * onMessage(topic, payloadBuffer), onClose(error|null).
 * connect() risolve dopo CONNACK ok + SUBACK, rifiuta su auth negata.
 */
export class MqttClient {
  constructor({ host, port, username, password, clientId, keepalive = KEEPALIVE_SECONDS, tlsConnect = tls.connect }) {
    this.host = host;
    this.port = port;
    this.username = username;
    this.password = password;
    this.clientId = clientId;
    this.keepalive = keepalive;
    this.tlsConnect = tlsConnect;
    this.socket = null;
    this.parser = new PacketParser();
    this.packetId = 0;
    this.lastSendAt = 0;
    this.pingTimer = null;
    this.onMessage = () => {};
    this.onClose = () => {};
    this.closed = false;
  }

  send(data) {
    if (!this.socket || this.socket.destroyed) return;
    this.socket.write(data);
    this.lastSendAt = Date.now();
  }

  maybePing(nowMs = Date.now()) {
    if (nowMs - this.lastSendAt >= (this.keepalive / 2) * 1000) {
      this.send(PINGREQ_PACKET);
      return true;
    }
    return false;
  }

  connectAndSubscribe(topic, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      };
      const timer = setTimeout(() => fail(new Error('Timeout connessione MQTT')), timeoutMs);
      timer.unref?.();

      const socket = this.tlsConnect({
        host: this.host,
        port: this.port,
        servername: this.host,
        rejectUnauthorized: true,
      });
      this.socket = socket;

      socket.on('secureConnect', () => {
        this.send(buildConnectPacket({
          clientId: this.clientId,
          username: this.username,
          password: this.password,
          keepalive: this.keepalive,
        }));
      });

      socket.on('data', (chunk) => {
        let packets;
        try {
          packets = this.parser.push(chunk);
        } catch (err) {
          fail(err);
          return;
        }
        for (const packet of packets) {
          // I delta frequenti non devono rimandare il ping: controlla
          // lastSend anche a ogni pacchetto ricevuto (bug ~67s del
          // watcher locale, 2026-12-18).
          this.maybePing();
          if (packet.type === 0x20) { // CONNACK
            const returnCode = packet.body[1];
            if (returnCode !== 0) {
              fail(new MqttAuthError(returnCode));
              socket.destroy();
              return;
            }
            this.packetId += 1;
            this.send(buildSubscribePacket(this.packetId, topic));
          } else if (packet.type === 0x90) { // SUBACK
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              this.startPingTimer();
              resolve();
            }
          } else if (packet.type === 0x30) { // PUBLISH
            const topicLen = packet.body.readUInt16BE(0);
            const msgTopic = packet.body.subarray(2, 2 + topicLen).toString('utf8');
            const qos = (packet.flags >> 1) & 0x03;
            const offset = 2 + topicLen + (qos > 0 ? 2 : 0);
            this.onMessage(msgTopic, packet.body.subarray(offset));
          }
          // PINGRESP e altro: ignora.
        }
      });

      socket.on('error', (err) => {
        fail(err);
        this.handleClose(err);
      });
      socket.on('close', () => {
        fail(new Error('Connessione MQTT chiusa dal broker'));
        this.handleClose(null);
      });
    });
  }

  startPingTimer() {
    this.stopPingTimer();
    this.pingTimer = setInterval(() => this.maybePing(), 5_000);
    this.pingTimer.unref?.();
  }

  stopPingTimer() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  handleClose(error) {
    if (this.closed) return;
    this.closed = true;
    this.stopPingTimer();
    this.onClose(error);
  }

  publish(topic, payload) {
    this.send(buildPublishPacket(topic, payload));
  }

  disconnect() {
    this.stopPingTimer();
    try {
      this.send(DISCONNECT_PACKET);
    } catch {
      // socket già chiusa
    }
    this.socket?.destroy();
    this.handleClose(null);
  }
}

// ------------------------------------------------------------------ watcher

export function createBambuWatcher({
  config,
  bachecaStore = null,
  logger = console,
  now = () => Date.now(),
  createClient = null,
  random = Math.random,
} = {}) {
  const state = {};
  const detector = createEventDetector();
  let summary = null;
  let client = null;
  let running = false;
  let stopped = false;
  let backoffMs = 5_000;
  let reconnectTimer = null;
  let connected = false;
  let lastError = null;

  async function notifyBacheca(event) {
    if (!bachecaStore) return;
    if (config.eventsEnabled === false) return; // kill-switch BAMBU_EVENTS_ENABLED=false
    const body = formatEventMessage(event);
    const nowDate = new Date(now());
    // Idempotenza STABILE, senza componente temporale: stesso
    // evento/job/stato/HMS/occurrence non duplica mai (la vecchia chiave
    // con bucket al minuto lasciava passare un duplicato al minuto,
    // spam 2026-12-19). L'occurrence cresce solo per eventi genuini
    // dopo ri-armo del detector.
    const idempotencyKey = `bambu-${event.type}-${crypto
      .createHash('sha256')
      .update([
        config.serial,
        event.type,
        event.summary.job ?? '',
        event.summary.gcode_state ?? '',
        event.hms ? `${event.hms.attr}:${event.hms.code}` : '',
        event.occurrence ?? 1,
      ].join('|'))
      .digest('hex')
      .slice(0, 24)}`;
    const payload = {
      source: 'bambu-watcher',
      event: event.type,
      serial: config.serial,
      gcode_state: event.summary.gcode_state,
      percent: event.summary.percent,
      eta: event.summary.eta,
      job: event.summary.job,
      // HMS senza timestamp: il payload deve essere stabile, altrimenti
      // stessa chiave di idempotenza + hash diverso = 409 in bacheca.
      ...(event.hms ? { hms: { attr: event.hms.attr, code: event.hms.code } } : {}),
      occurrence: event.occurrence ?? 1,
    };
    try {
      await bachecaStore.sendMessage({
        sender_id: config.senderId,
        recipient_id: config.recipientId,
        kind: 'notification',
        category: EVENT_CATEGORY,
        body,
        payload,
        expires_at: new Date(nowDate.getTime() + 24 * 60 * 60_000).toISOString(),
        explicit_thread_id: null,
        idempotency_key: idempotencyKey,
        endpoint: 'POST /api/bacheca/messages (bambu-watcher)',
        // Hash su campi stabili (niente percent/eta): un duplicato deve
        // risultare idempotente, non un conflitto 409.
        request_hash: crypto.createHash('sha256').update(JSON.stringify({
          event: payload.event, serial: payload.serial, job: payload.job,
          gcode_state: payload.gcode_state, hms: payload.hms ?? null,
          occurrence: payload.occurrence,
        })).digest('hex'),
        max_messages_per_thread: 100,
        nowIso: nowDate.toISOString(),
      });
    } catch (err) {
      // Bacheca/DB non disponibile: logga e continua, mai crashare il watcher.
      logger.error?.(`[bambu] invio bacheca fallito (${event.type}): ${err?.message ?? err}`);
    }
  }

  function handlePayload(topic, payloadBuffer) {
    const serial = topic.split('/')[1];
    if (serial !== config.serial) return;
    let delta;
    try {
      delta = JSON.parse(payloadBuffer.toString('utf8'));
    } catch {
      return;
    }
    deepMerge(state, delta);
    summary = summarize(config.serial, state, now());
    for (const event of detector.observe(summary)) {
      void notifyBacheca(event);
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = backoffMs + random() * backoffMs * 0.3;
    backoffMs = Math.min(backoffMs * 2, 300_000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectOnce();
    }, delay);
    reconnectTimer.unref?.();
  }

  async function connectOnce() {
    if (stopped) return;
    const factory = createClient ?? ((opts) => new MqttClient(opts));
    client = factory({
      host: config.host,
      port: config.port,
      username: `u_${config.uid}`,
      password: config.accessToken,
      clientId: `muse-bambu-server-${process.pid}`,
    });
    client.onMessage = handlePayload;
    let closeHandled = false;
    client.onClose = () => {
      connected = false;
      if (closeHandled || stopped) return;
      closeHandled = true;
      scheduleReconnect();
    };
    try {
      await client.connectAndSubscribe(`device/${config.serial}/report`);
      connected = true;
      lastError = null;
      backoffMs = 5_000;
      // Unico publish consentito: richiesta stato completo, una volta
      // per connessione. Nessun comando di controllo.
      client.publish(
        `device/${config.serial}/request`,
        JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } })
      );
      logger.log?.('[bambu] watcher connesso (sola lettura)');
    } catch (err) {
      connected = false;
      lastError = err?.message ?? String(err);
      if (err instanceof MqttAuthError) {
        // Auth rifiutata: stop definitivo, non insistere (anti-ban).
        stopped = true;
        logger.error?.(`[bambu] autenticazione MQTT rifiutata, watcher fermo: ${lastError}`);
        return;
      }
      logger.error?.(`[bambu] connessione MQTT fallita, retry con backoff: ${lastError}`);
      if (!closeHandled) {
        closeHandled = true;
        scheduleReconnect();
      }
    }
  }

  return {
    /** Avvia se configurato; altrimenti no-op silenzioso. Ritorna true se partito. */
    start() {
      if (running) return true;
      if (!config?.enabled) {
        if (config?.requested && !config?.configured) {
          logger.error?.('[bambu] BAMBU_WATCHER_ENABLED=true ma token/uid/seriale mancanti: watcher non avviato');
        }
        return false;
      }
      running = true;
      stopped = false;
      void connectOnce();
      return true;
    },
    stop() {
      stopped = true;
      running = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      client?.disconnect();
      client = null;
      connected = false;
    },
    getStatus() {
      return {
        enabled: Boolean(config?.enabled),
        connected,
        ...(lastError ? { last_error: lastError } : {}),
        ...(summary ? { printer: summary } : { printer: null }),
      };
    },
    // Esposti per i test.
    _handlePayload: handlePayload,
    _notifyBacheca: notifyBacheca,
  };
}
