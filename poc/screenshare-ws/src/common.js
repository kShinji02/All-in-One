/** Utilitários comuns da PoC (Fase B): relógio sincronizado, cabeçalho dos quadros e relatórios. */

/** Cabeçalho v2: [0] versão · [1] chave · [2..3] transmissão · [4..7] seq · [8..15] captura · [16..23] timestamp. */
export const HEADER_BYTES = 24;

/**
 * Prefixo de caminho: '' na PoC (localhost ou túnel direto) e '/tela' no All-in-One oficial, onde o Worker da
 * Cloudflare encaminha /tela/* para o servidor de telas (tirando o prefixo).
 */
export const BASE = typeof location !== 'undefined' && /^\/tela(\/|$)/.test(location.pathname) ? '/tela' : '';

export async function getConfig() {
  const response = await fetch(`${BASE}/poc-api/config`, { cache: 'no-store' });
  return response.json();
}

/** Diagnóstico para o servidor da PoC (sem conteúdo de vídeo, IPs ou chaves; o servidor filtra). */
export function report(data) {
  fetch(`${BASE}/poc-api/report`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).catch(() => undefined);
}

/** URL do WebSocket na MESMA origem da página (dentro do Discord: o proxy discordsays.com). */
export function wsUrl(params) {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}${BASE}/ws?${new URLSearchParams(params)}`;
}

/**
 * Relógio do servidor estimado no cliente (estilo NTP): a cada pong, offset = servidor − (t0 + rtt/2).
 * Guarda a amostra de menor RTT recente, que é a mais precisa.
 */
export function createServerClock() {
  let best = null; // { offset, rtt, at }
  return {
    onPong({ t0, server }) {
      const t1 = performance.now();
      const rtt = t1 - t0;
      const offset = server - (performance.timeOrigin + t0 + rtt / 2);
      if (!best || rtt <= best.rtt || t1 - best.at > 10_000) best = { offset, rtt, at: t1 };
    },
    /** "Agora" no relógio do servidor (ms desde a época). */
    now: () => performance.timeOrigin + performance.now() + (best?.offset ?? 0),
    /** Um instante do relógio da página (performance.now, ms) convertido para o relógio do servidor. */
    toServerMs: (perfMs) => performance.timeOrigin + perfMs + (best?.offset ?? 0),
    get rtt() {
      return best?.rtt ?? null;
    },
    get synced() {
      return best !== null;
    },
  };
}

export function startPings(ws, clock, intervalMs = 2000) {
  const send = () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'ping', t0: performance.now() }));
  send();
  const timer = setInterval(send, intervalMs);
  return () => clearInterval(timer);
}

/** Byte 1 do cabeçalho: bit 0 = quadro-chave; bits 1–2 = camada temporal (0 = base). */
export function packFrame({ stream, key, layer = 0, seq, captureMs, timestampUs, data }) {
  const out = new Uint8Array(HEADER_BYTES + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, 2);
  view.setUint8(1, (key ? 1 : 0) | ((layer & 3) << 1));
  view.setUint16(2, stream, true);
  view.setUint32(4, seq >>> 0, true);
  view.setFloat64(8, captureMs, true);
  view.setFloat64(16, timestampUs, true);
  out.set(new Uint8Array(data), HEADER_BYTES);
  return out;
}

export function unpackFrame(buffer) {
  const view = new DataView(buffer);
  return {
    version: view.getUint8(0),
    key: (view.getUint8(1) & 1) === 1,
    layer: (view.getUint8(1) >> 1) & 3,
    stream: view.getUint16(2, true),
    seq: view.getUint32(4, true),
    captureMs: view.getFloat64(8, true),
    timestampUs: view.getFloat64(16, true),
    data: new Uint8Array(buffer, HEADER_BYTES),
  };
}

/** Percentil simples de uma lista de números. */
export function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/* ------------------------------------------------------------------ *
 * Phase D · D1 — pacote binário v3 (áudio). 24 bytes de cabeçalho + carga (Opus/AAC), sem inspeção.
 * [0] versão = 3 · [1] fonte (1 = sistema, 2 = microfone) · [2..3] transmissão · [4..7] seq por fonte ·
 * [8..15] captura (relógio do servidor, 1ª amostra, ms) · [16..23] timestamp do encoder (µs)
 * ------------------------------------------------------------------ */
export const AUDIO_VERSION = 3;
export const AUDIO_SOURCES = Object.freeze({ system: 1, mic: 2 });
export const AUDIO_SOURCE_NAMES = Object.freeze({ 1: 'system', 2: 'mic' });

export function packAudio({ stream, source, seq, captureMs, timestampUs, data }) {
  const payload = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, AUDIO_VERSION);
  view.setUint8(1, typeof source === 'string' ? AUDIO_SOURCES[source] : source);
  view.setUint16(2, stream, true);
  view.setUint32(4, seq >>> 0, true);
  view.setFloat64(8, captureMs, true);
  view.setFloat64(16, timestampUs, true);
  out.set(payload, HEADER_BYTES);
  return out;
}

export function unpackAudio(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sourceId = view.getUint8(1);
  return {
    version: view.getUint8(0),
    source: AUDIO_SOURCE_NAMES[sourceId] ?? null,
    sourceId,
    stream: view.getUint16(2, true),
    seq: view.getUint32(4, true),
    captureMs: view.getFloat64(8, true),
    timestampUs: view.getFloat64(16, true),
    data: bytes.subarray(HEADER_BYTES),
  };
}
