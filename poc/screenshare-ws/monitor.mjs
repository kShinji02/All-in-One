/**
 * Painel de monitoramento da PoC (servidor): junta, uma vez por segundo, as métricas que o servidor MEDE
 * (quadros, bytes, descartes, filas, ACKs) com as que cada cliente MEDE e envia pelo próprio WebSocket
 * (captura, codificação, decodificação, latência…). Guarda 60 s de histórico e entrega aos painéis por
 * Server-Sent Events: um único snapshot por segundo, compartilhado por todos os painéis abertos.
 *
 * Nada aqui decide transmissão ou controle: só lê. Nunca inclui chaves de transmissão, tokens de retomada,
 * marcas de dono ou IPs. O painel e os dados só respondem a acesso LOCAL direto (não pelo túnel/proxy).
 */

/* ------------------------------------------------------------------ *
 * Lista branca das métricas que os clientes podem enviar
 * ------------------------------------------------------------------ */
const num = (max) => ({ type: "num", max });
const oneOf = (...values) => ({ type: "enum", values: new Set(values) });
/** Número COM sinal (ex.: diferença A/V, que pode ser adiantada ou atrasada). */
const snum = (max) => ({ type: "snum", max });

/** Transmissor (página /share): medido no navegador dele. */
export const PUBLISHER_METRICS = {
  captureFps: num(240), // quadros entregues pela captura (ou fonte sintética)
  encodeFps: num(240), // saídas do codificador
  sentFps: num(240),
  sentKbps: num(200_000),
  targetKbps: num(200_000),
  skippedNet: num(1e9), // contadores acumulados
  skippedCpu: num(1e9),
  dropped: num(1e9),
  keyframes: num(1e9),
  encodeQueue: num(1000),
  bufferedKb: num(1e6),
  inflightKb: num(1e6),
  // Phase D · D6 (c): subida em pedaços cadenciados (acumulados) e o que espera na fila cadenciada agora
  fragmentsSent: num(1e12),
  pacedQueueKb: num(1e6),
  uplinkQueueMs: num(600_000),
  rttMs: num(60_000),
  reconnects: num(1e6),
  width: num(8192),
  height: num(8192),
  rung: oneOf("1080p30", "720p30", "720p24", "480p24", "480p15"),
  state: oneOf("stable", "adapting", "limited", "off"),
  reason: oneOf("rede", "cpu"),
  svc: oneOf("L1T3", "L1T2"),
  // Phase D · D2 — áudio do sistema no transmissor (só números e estados; nenhuma amostra)
  // Evidência dos testes manuais da D2: tipo de fonte escolhida no diálogo e navegador (sem versão nem identidade).
  surface: oneOf("browser", "window", "monitor", "sintético"),
  browser: oneOf("edge", "brave", "chrome", "outro"),
  audioState: oneOf("starting", "live", "ended", "unavailable", "missing"),
  audioPacketsPerSec: num(1000),
  audioSentKbps: num(2000),
  audioDropped: num(1e9),
  audioDroppedAge: num(1e9),
  audioDroppedOffline: num(1e9),
  audioDroppedBuffered: num(1e9),
  audioBlocksDropped: num(1e9),
  // D5 — microfone
  micState: oneOf("starting", "live", "muted", "ended", "unavailable"),
  micPacketsPerSec: num(1000),
  micSentKbps: num(2000),
  micDropped: num(1e9),
  micLevel: num(1),
  audioLevel: num(1),
  audioSampleRate: num(192_000),
  audioChannels: num(8),
  audioProcessingOff: { type: "bool" },
  audioJitterMs: num(60_000),
};

/** Espectador, por transmissão assistida: medido no navegador dele. */
export const VIEWER_STREAM_METRICS = {
  receivedFps: num(240),
  decodedFps: num(240),
  paintedFps: num(240),
  kbps: num(200_000),
  latencyMs: num(600_000),
  latencyP95Ms: num(600_000),
  dropped: num(1e9),
  obsolete: num(1e9),
  decodeQueue: num(1000),
  viewCap: num(2),
  width: num(8192),
  height: num(8192),
  level: oneOf("excellent", "stable", "adapting", "limited"),
  state: oneOf("live", "reconnecting"),
  stale: { type: "bool" },
  // Phase D · D3/D4/D7 — reprodução do áudio no espectador (E).
  audioPlayer: oneOf("idle", "suspended", "running", "unsupported", "error"),
  audioPlaying: { type: "bool" },
  audioDelayMs: num(1000),
  audioBufferMs: num(5000),
  micBufferMs: num(5000),
  audioUnderruns: num(1e9),
  audioLate: num(1e9),
  audioPackets: num(1e12),
  audioDecoded: num(1e12),
  audioLevel: num(1),
  micLevel: num(1),
  avSyncMs: snum(10_000),
  avSyncAbsP95Ms: num(10_000),
  claquetePairs: num(1000),
  claqueteP50Ms: snum(10_000),
  claqueteAbsP95Ms: num(10_000),
  echoGuard: { type: "bool" },
  // Diagnóstico de "não sai som": mudo/volume geral, do cartão e da fonte, e a regra anti-eco.
  audioMasterMuted: { type: "bool" },
  audioMasterVolume: num(1),
  audioStreamMuted: { type: "bool" },
  audioStreamVolume: num(1),
  audioMuted: { type: "bool" },
  audioEchoMuted: { type: "bool" },
};

export const VIEWER_METRICS = {
  reconnects: num(1e6),
  rttMs: num(60_000),
  // Phase D · D6 (c): quadros remontados dos pedaços da descida e quadros descartados incompletos (acumulados, por conexão)
  fragmentFrames: num(1e12),
  fragmentPieces: num(1e12),
  fragmentDiscarded: num(1e9),
};

/** Só campos conhecidos, números finitos dentro do limite, textos de uma lista fechada. */
export function sanitizeMetrics(spec, input) {
  const out = {};
  if (typeof input !== "object" || input === null) return out;
  for (const [key, rule] of Object.entries(spec)) {
    const value = input[key];
    if (rule.type === "num" && typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = Math.round(Math.min(value, rule.max) * 10) / 10;
    else if (rule.type === "snum" && typeof value === "number" && Number.isFinite(value)) out[key] = Math.round(Math.max(-rule.max, Math.min(value, rule.max)) * 10) / 10;
    else if (rule.type === "enum" && rule.values.has(value)) out[key] = value;
    else if (rule.type === "bool" && typeof value === "boolean") out[key] = value;
  }
  return out;
}

/** Métricas de um espectador: as dele + por transmissão (só transmissões em que ele está inscrito). */
export function sanitizeViewerMetrics(input, subscribed) {
  const out = { ...sanitizeMetrics(VIEWER_METRICS, input), streams: {} };
  const streams = typeof input?.streams === "object" && input.streams ? input.streams : {};
  for (const [id, value] of Object.entries(streams).slice(0, 8)) {
    const streamId = Number(id);
    if (Number.isInteger(streamId) && subscribed.has(streamId)) out.streams[streamId] = sanitizeMetrics(VIEWER_STREAM_METRICS, value);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Acesso: só local e direto
 * ------------------------------------------------------------------ */
const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * O painel só atende quem está NA máquina do servidor, abrindo http://localhost:PORTA/painel.
 * O túnel (cloudflared) também conecta de 127.0.0.1, mas chega com o Host público e cabeçalhos da
 * Cloudflare — esses são recusados. Assim o painel nunca fica exposto pelo túnel ou pelo proxy do Discord.
 */
export function isLocalRequest(req) {
  if (!LOCAL_ADDRESSES.has(req.socket?.remoteAddress ?? "")) return false;
  const host = String(req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) return false;
  for (const header of ["cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-forwarded-host", "forwarded", "cdn-loop"]) if (req.headers[header] !== undefined) return false;
  return true;
}

/* ------------------------------------------------------------------ *
 * Monitor
 * ------------------------------------------------------------------ */
const r1 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);

/** Rótulo curto da sala (o instance_id do Discord não é segredo, mas não precisa aparecer inteiro). */
const roomLabel = (name) => (name.length > 10 ? `${name.slice(0, 8)}…` : name);

export function createMonitor({ rooms, now = Date.now, historySeconds = 60, clientStaleMs = 5000, maxClients = 5 }) {
  const history = []; // snapshots dos últimos `historySeconds` segundos
  const clients = new Set(); // respostas SSE abertas
  let lastCpu = process.cpuUsage();
  let lastAt = now();
  let builds = 0;

  /** Taxas por segundo a partir dos contadores do servidor (diferença desde o último snapshot). */
  function rates(stream, at) {
    const s = stream.stats;
    const prev = stream.monPrev;
    stream.monPrev = { at, in: s.in, out: s.out, bytesIn: s.bytesIn, bytesOut: s.bytesOut, dropped: s.dropped, droppedWindow: s.droppedWindow, thinned: s.thinned };
    if (!prev || at <= prev.at) return null;
    const dt = (at - prev.at) / 1000;
    return {
      fpsIn: r1((s.in - prev.in) / dt),
      mbpsIn: r1(((s.bytesIn - prev.bytesIn) * 8) / dt / 1e6),
      framesOutPerSec: r1((s.out - prev.out) / dt),
      mbpsOut: r1(((s.bytesOut - prev.bytesOut) * 8) / dt / 1e6),
      droppedPerSec: r1((s.dropped - prev.dropped) / dt), // total: fila cheia + espera de quadro-chave + janela
      windowDropsPerSec: r1((s.droppedWindow - prev.droppedWindow) / dt),
      thinnedPerSec: r1((s.thinned - prev.thinned) / dt), // camadas não enviadas a quem não aguenta (não é perda)
    };
  }

  /** Phase D · D1: áudio por fonte — metadados do audio_config e taxas medidas no servidor (S). Nunca carga. */
  function audioOf(stream, at) {
    const sources = stream.audio?.sources ?? {};
    const all = stream.audio?.stats ?? {};
    const prevAll = stream.monAudioPrev ?? {};
    const prevAt = stream.monAudioPrevAt ?? null;
    stream.monAudioPrev = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, { ...v, at }]));
    stream.monAudioPrevAt = at;
    // Fonte que começou a enviar depois do snapshot anterior (com a transmissão já existindo) partiu de zero.
    const zero = { in: 0, out: 0, bytesIn: 0, bytesOut: 0, droppedAge: 0, droppedWindow: 0, droppedUndeclared: 0, droppedRate: 0, droppedInvalid: 0 };
    const names = new Set([...Object.keys(sources), ...Object.keys(all)]);
    if (!names.size) return null;
    const out = {};
    for (const name of names) {
      const st = all[name];
      const prev = prevAll[name] ?? (prevAt !== null ? { ...zero, at: prevAt } : undefined);
      const dt = prev && at > prev.at ? (at - prev.at) / 1000 : null;
      const per = (k) => (st && prev && dt ? r1((st[k] - prev[k]) / dt) : null);
      out[name] = {
        config: sources[name] ? { codec: sources[name].codec, sampleRate: sources[name].sampleRate, channels: sources[name].channels, frameMs: sources[name].frameMs, bitrate: sources[name].bitrate } : null,
        state: sources[name] ? (stream.state === "reconnecting" ? "reconnecting" : sources[name].state) : null,
        packetsInPerSec: per("in"),
        packetsOutPerSec: per("out"),
        kbpsIn: st && prev && dt ? r1(((st.bytesIn - prev.bytesIn) * 8) / dt / 1000) : null,
        kbpsOut: st && prev && dt ? r1(((st.bytesOut - prev.bytesOut) * 8) / dt / 1000) : null,
        dropped: st ? { age: st.droppedAge, window: st.droppedWindow, undeclared: st.droppedUndeclared, rate: st.droppedRate, invalid: st.droppedInvalid } : null,
      };
    }
    return out;
  }

  const fresh = (client, at) => (client && at - client.at <= clientStaleMs ? client : null);

  function build() {
    builds += 1;
    const at = now();
    const cpu = process.cpuUsage(lastCpu);
    const cpuPct = ((cpu.user + cpu.system) / 1000 / Math.max(1, at - lastAt)) * 100;
    lastCpu = process.cpuUsage();
    lastAt = at;
    const snapshot = {
      t: at,
      server: { cpuPct: r1(cpuPct), rssMB: r1(process.memoryUsage().rss / 1024 ** 2), monitors: clients.size },
      rooms: [],
    };
    for (const [name, room] of rooms) {
      if (room.streams.size === 0 && room.viewers.size === 0) continue;
      const viewers = [...room.viewers];
      const streams = [...room.streams.values()].map((stream) => {
        const pub = fresh(stream.client, at);
        return {
          id: stream.id,
          name: stream.name,
          state: stream.state,
          startedAt: stream.startedAt,
          config: stream.config ? { codec: stream.config.codec, width: stream.config.codedWidth, height: stream.config.codedHeight, svc: stream.config.svc ?? null } : null,
          quality: stream.quality ?? null,
          server: {
            ...rates(stream, at),
            uplinkQueueMs: stream.ws && stream.net ? r1(stream.net.queueMs) : null,
            lastFrameAgoMs: stream.lastFrameAt ? at - stream.lastFrameAt : null,
            reconnections: stream.stats.drops ?? 0,
            fragmentedIn: stream.stats.fragmentedIn ?? 0, // D6 (c): quadros da subida remontados (acumulado)
            fragmentsDiscarded: stream.stats.fragmentsDiscarded ?? 0, // incompletos/expirados/fora de ordem (acumulado)
            audio: audioOf(stream, at),
            resumes: stream.stats.resumes ?? 0,
            subscribers: viewers.filter((v) => v.subs?.has(stream.id)).length,
          },
          publisher: pub ? { ageMs: at - pub.at, ...pub.m } : null,
          viewers: viewers
            .filter((v) => v.subs?.has(stream.id))
            .map((v) => {
              const sub = v.subs.get(stream.id);
              const client = fresh(v.client, at);
              const link = v.link?.active ? v.link : null;
              return {
                viewer: v.monLabel,
                server: {
                  linkCap: link ? link.cap : null,
                  decodeCap: sub.decodeCap ?? null,
                  linkQueueMs: link && Number.isFinite(link.queueMs) ? r1(link.queueMs) : link ? null : null,
                  linkStalled: link ? !Number.isFinite(link.queueMs) : null,
                  deliveredKbps: link ? Math.round((link.rate * 8) / 1000) : null,
                  waitingKeyframe: Boolean(sub.needsKey),
                  pacedQueueKB: link ? r1((link.vqBytes ?? 0) / 1024) : null, // D6 (c): vídeo na fila cadenciada
                  fragmentsSent: link ? link.fragmentsSent ?? 0 : null, // D6 (c): pedaços enviados a este espectador (acumulado)
                  paced: v.caps?.frag === true,
                  audio: sub.audio ? { subscribed: true, sent: sub.audioStats?.out ?? 0, droppedWindow: sub.audioStats?.droppedWindow ?? 0 } : { subscribed: false },
                  background: link ? Boolean(link.background) : null,
                  dropped: sub.dropped,
                },
                rttMs: client?.m.rttMs ?? (link?.rtt ?? null),
                reconnects: client?.m.reconnects ?? null,
                fragments: client ? { frames: client.m.fragmentFrames ?? null, pieces: client.m.fragmentPieces ?? null, discarded: client.m.fragmentDiscarded ?? null } : null,
                client: client?.m.streams?.[stream.id] ?? null,
                clientAgeMs: client ? at - client.at : null,
              };
            }),
        };
      });
      snapshot.rooms.push({ label: roomLabel(name), viewers: room.viewers.size, streams });
    }
    return snapshot;
  }

  return {
    get builds() {
      return builds;
    },
    get clients() {
      return clients.size;
    },
    history: () => history,
    latest: () => history.at(-1) ?? null,
    /** Um snapshot por segundo (chamado pelo servidor), guardado e enviado a TODOS os painéis abertos. */
    tick() {
      const hasData = [...rooms.values()].some((r) => r.streams.size || r.viewers.size);
      if (!hasData && clients.size === 0 && history.length === 0) return null;
      const snapshot = build();
      history.push(snapshot);
      while (history.length > historySeconds) history.shift();
      const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
      for (const res of clients) res.write(payload);
      return snapshot;
    },
    /** Abre um fluxo SSE: manda o histórico guardado e, depois, um snapshot por segundo. */
    attach(req, res, headers) {
      if (clients.size >= maxClients) {
        res.writeHead(429, { ...headers, "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "too_many_monitors" }));
      }
      res.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
      res.write(`event: history\ndata: ${JSON.stringify(history)}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
    },
    close() {
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}
