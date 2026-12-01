/**
 * Espectador (Fase B, multi-transmissão): roda DENTRO da Discord Activity. Mostra uma GRADE com
 * as transmissões da sala; cada uma tem o próprio VideoDecoder (WebCodecs), a própria inscrição
 * e as próprias métricas. Transporte: WebSocket (o que o proxy do Discord suporta). Sem WebRTC.
 *
 * Tela cheia: usa a Fullscreen API quando o iframe permite; senão, expande o vídeo para ocupar
 * toda a Activity (modo "expandido").
 */
import { DiscordSDK, DiscordSDKMock } from '@discord/embedded-app-sdk';
import { createAudioPlayer } from './audio/player.js';
import { createIndicator } from './cc.js';
import { AUDIO_VERSION, BASE, createServerClock, getConfig, percentile, report, startPings, unpackFrame, wsUrl } from './common.js';

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const inDiscord = query.has('frame_id') && query.has('instance_id');
const mockSdk = !inDiscord && query.has('mock');
/** Nome do Discord que o All-in-One passou no fragmento (#nome=…) ao abrir as telas. */
const aioName = new URLSearchParams(location.hash.slice(1)).get('nome')?.trim() || null; // testes automatizados fora do Discord
const room = (query.get('instance_id') ?? 'local').replace(/[^A-Za-z0-9-]/g, '').slice(0, 120) || 'local';

const MAX_DECODE_QUEUE = 4;
/** Janela de tolerância (o servidor informa a dele em /poc-api/config e no welcome). */
let graceMs = 5000;
/** Sem quadros por este tempo numa transmissão "ao vivo": o cartão mostra "Sem sinal" (não finge estar ao vivo). */
const STALE_MS = 2500;
/** Fase C: quadro (não-chave) que chega com mais que isto de atraso já é obsoleto: pula até o próximo quadro-chave. */
const OBSOLETE_MS = 1500;
/** Bytes recebidos NESTA conexão (vão no ACK ao servidor, a cada 100 ms) e estado do link informado por ele. */
let bytesReceived = 0;
let bytesAcked = -1;
let link = null;
const RECONNECT = { baseMs: 1000, maxMs: 10_000, maxAttempts: 10 };

/** Marca deste espectador: vai no link de transmissão para reconhecer a própria tela. */
const ownerTag = (() => {
  try {
    const saved = sessionStorage.getItem('poc-owner');
    if (saved) return saved;
    const tag = crypto.getRandomValues(new Uint32Array(3)).reduce((acc, n) => acc + n.toString(36), '').slice(0, 20).padEnd(8, '0');
    sessionStorage.setItem('poc-owner', tag);
    return tag;
  } catch {
    return crypto.getRandomValues(new Uint32Array(2)).reduce((acc, n) => acc + n.toString(36), '').slice(0, 16).padEnd(8, '0');
  }
})();

let config = {};
let sdk = null;
let publishKey = '';
let ws = null;
let attempt = 0;
let reconnects = 0;
let stopPings = null;
let maxStreams = 4;
const clock = createServerClock();
/** id -> Tile */
const tiles = new Map();
/** Transmissões que o usuário escolheu NÃO assistir (preservado entre reconexões). */
const optedOut = new Set();

const fullscreenAvailable = Boolean(document.fullscreenEnabled);

/* ------------------------------------------------------------------ *
 * Phase D · D3/D4 — áudio: reprodução, controles e vídeo no relógio do áudio
 * ------------------------------------------------------------------ */
/** `?sync=0`: D fixo e vídeo sem fila (comportamento da D3; usado nas comparações dos testes). */
const syncOn = query.get('sync') !== '0';
// D4: medição da claquete (testes: ?claquete; teste manual: a caixa "Medir claquete", guardada nesta sessão).
let claquete = query.has('claquete') || (() => {
  try {
    return sessionStorage.getItem('poc-claquete') === '1';
  } catch {
    return false;
  }
})();
const player = createAudioPlayer({ clock, adaptive: syncOn, claquete, onChange: () => renderAudioBar() });
/** Fila de apresentação do vídeo quando há áudio tocando: até 8 quadros e 300 ms (plano, 5.3). */
// Desvio medido do plano (300 ms): D vai até 400 ms; com a fila limitada a 300 ms, o vídeo era desenhado até ~100 ms
// ADIANTADO do som em rede limitada (N3A/N4A: A/V p50 ~105 ms). 450 ms = teto de D + folga; o teto de 8 quadros fica.
// earlyMs < 0 = desenha DEPOIS de o áudio audível chegar à captura do quadro. O plano dizia −8 ms (8 ms antes); depois da
// correção da fila de capturas do player (D4), a claquete mostrou o vídeo adiantado de forma consistente (sintética
// −22 a −29 ms; captura real −38 a −43 ms): os 8 ms antes + o atraso do Opus (~6,5 ms). Calibrado para 15 ms depois.
const PRESENT = { maxFrames: 8, maxMs: 450, earlyMs: -15 };
/** Preferências de áudio por transmissão, só nesta sessão (plano, 7). */
const audioPrefs = (() => {
  try {
    return JSON.parse(sessionStorage.getItem('poc-audio') ?? '{}');
  } catch {
    return {};
  }
})();
function saveAudioPrefs() {
  try {
    sessionStorage.setItem('poc-audio', JSON.stringify(audioPrefs));
  } catch {
    // sem sessionStorage: as preferências valem só enquanto a página estiver aberta
  }
}
/** Regra anti-eco (D8): ativa quando ESTE espectador transmite áudio do sistema. */
let echoGuard = false;

function setStatus(text, tone = '') {
  $('status').textContent = text;
  $('status').dataset.tone = tone;
}

const send = (payload) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(payload));

/* ------------------------------------------------------------------ *
 * Tile = uma transmissão na grade
 * ------------------------------------------------------------------ */
function createTile(meta) {
  const el = document.createElement('article');
  el.className = 'tile';
  el.innerHTML = `
    <header class="tile-head">
      <span class="live" aria-hidden="true"></span>
      <img class="tile-avatar" alt="" hidden width="20" height="20">
      <strong class="tile-name"></strong>
      <span class="tile-verified"></span>
      <span class="tile-badge"></span>
      <span class="tile-quality"></span>
      <span class="tile-cc" data-level="stable"></span>
      <span class="tile-auto" hidden title="Qualidade ajustada automaticamente">auto</span>
      <span class="spacer"></span>
      <button type="button" class="ghost act-watch"></button>
      <button type="button" class="ghost act-only">Só esta</button>
      <button type="button" class="ghost act-full"></button>
    </header>
    <div class="screen"><canvas></canvas><p class="placeholder"></p></div>
    <div class="tile-audio" hidden>
      <button type="button" class="ghost act-mute"></button>
      <label class="vol">Volume <input type="range" class="act-volume" min="0" max="100" step="5"></label>
      <span class="sources"></span>
      <span class="audio-note muted"></span>
    </div>
    <pre class="tile-stats">—</pre>`;
  const tile = {
    id: meta.id,
    meta,
    el,
    canvas: el.querySelector('canvas'),
    decoder: null,
    decoderKey: '',
    waitingKey: true,
    captureTimes: new Map(),
    subscribed: false,
    /** 'live' | 'reconnecting' (o transmissor caiu e o servidor espera a volta dentro da janela de tolerância) */
    state: meta.state ?? 'live',
    stateSince: performance.now(),
    lastFrameAt: 0,
    stale: false,
    maxDecodeQueue: 0,
    viewCap: 2,
    viewCapChangedAt: -Infinity,
    ui: { label: null, level: null, quality: null, fps: 0, mbps: 0, auto: false, changes: 0, last: { decoded: 0, bytes: 0, at: performance.now() } },
    /** Rótulo estável (histerese + permanência mínima); o FPS e os Mbps exibidos continuam os medidos. */
    indicator: createIndicator(),
    stats: { received: 0, bytes: 0, rendered: 0, painted: 0, dirty: false, dropped: 0, obsolete: 0, decoded: 0, latencies: [], latSink: [], last: { bytes: 0, rendered: 0, at: performance.now() }, presentObsolete: 0, presentOverflow: 0, sync: [], syncSink: [] },
    /** D4: quadros decodificados esperando a hora deles no relógio do áudio. */
    queue: [],
  };
  tile.ctx = tile.canvas.getContext('2d');
  el.querySelector('.act-mute').addEventListener('click', () => setTileAudio(tile, { muted: !(player.streamGain(tile.id)?.muted ?? false) }, true));
  el.querySelector('.act-volume').addEventListener('input', (event) => setTileAudio(tile, { volume: Number(event.target.value) / 100, muted: false }, true));
  el.querySelector('.tile-name').textContent = meta.name;
  renderTileIdentity(tile);
  el.querySelector('.act-watch').addEventListener('click', () => (tile.subscribed ? unsubscribe(tile, true) : subscribe(tile, true)));
  el.querySelector('.act-only').addEventListener('click', () => {
    for (const other of tiles.values()) if (other !== tile) unsubscribe(other, true);
    subscribe(tile, true);
  });
  el.querySelector('.act-full').addEventListener('click', () => toggleExpanded(tile));
  tiles.set(meta.id, tile);
  $('grid').append(el);
  return tile;
}

function isOwn(tile) {
  return tile.meta.owner === ownerTag;
}

function renderTile(tile) {
  const own = isOwn(tile);
  tile.el.dataset.subscribed = String(tile.subscribed);
  tile.el.dataset.state = tile.state;
  tile.el.dataset.stale = String(tile.stale);
  tile.el.querySelector('.tile-badge').textContent = own ? 'sua tela' : '';
  renderTileIdentity(tile);
  tile.el.querySelector('.act-watch').textContent = tile.subscribed ? 'Parar de assistir' : 'Assistir';
  tile.el.querySelector('.act-full').textContent = document.fullscreenElement === tile.el || tile.el.classList.contains('expanded') ? 'Sair da tela cheia' : 'Tela cheia';
  tile.el.querySelector('.act-full').disabled = !tile.subscribed;
  renderTileAudio(tile);
  tile.el.querySelector('.placeholder').textContent = tile.state === 'reconnecting'
    ? 'Reconectando… (a transmissão caiu; aguardando o transmissor voltar)'
    : tile.stale && tile.subscribed
      ? 'Sem sinal do transmissor…'
      : tile.subscribed
    ? tile.meta.config
      ? 'Aguardando o primeiro quadro…'
      : 'Preparando a transmissão…'
    : own
      ? 'Você está transmitindo esta tela. Toque em "Assistir" para ver a prévia (usa banda).'
      : 'Você não está assistindo esta transmissão.';
}

function renderLayout() {
  const count = tiles.size;
  $('grid').dataset.count = String(Math.min(count, 4));
  $('empty').hidden = count > 0;
  $('counts').textContent = `${count}/${maxStreams} transmissões`;
  for (const tile of tiles.values()) renderTile(tile);
}

function subscribe(tile, byUser = false) {
  if (byUser) optedOut.delete(tile.id);
  if (tile.subscribed) return;
  tile.subscribed = true;
  tile.waitingKey = true;
  // Áudio junto, menos o da própria transmissão (nunca toca o próprio áudio, nem na prévia) e se não houver suporte.
  send({ type: 'subscribe', stream: tile.id, audio: wantsAudio(tile) });
  configureDecoder(tile);
  renderTile(tile);
}

function unsubscribe(tile, byUser = false) {
  if (byUser) optedOut.add(tile.id);
  if (!tile.subscribed) return;
  tile.subscribed = false;
  send({ type: 'unsubscribe', stream: tile.id });
  closeDecoder(tile);
  tile.ctx.clearRect(0, 0, tile.canvas.width, tile.canvas.height);
  tile.el.classList.remove('has-frame');
  if (tile.el.classList.contains('expanded')) toggleExpanded(tile);
  renderTile(tile);
}

/** Apaga a imagem do cartão: um quadro antigo nunca fica na tela como se fosse ao vivo. */
function clearPicture(tile) {
  tile.ctx.clearRect(0, 0, tile.canvas.width, tile.canvas.height);
  tile.el.classList.remove('has-frame');
}

/** Muda o estado de uma transmissão ('live' | 'reconnecting'), descartando tudo o que for da conexão antiga. */
function setTileState(tile, state) {
  if (tile.state === state) return;
  tile.state = state;
  tile.stateSince = performance.now();
  if (state === 'reconnecting') {
    // Decodificador, fila e horários da conexão antiga não servem mais: tudo recomeça por um quadro-chave.
    // Áudio: buffers esvaziados e D de volta ao inicial (plano, 5.5).
    player.reset(tile.id);
    closeDecoder(tile);
    clearPicture(tile);
    tile.stale = false;
  } else if (tile.subscribed) {
    tile.lastFrameAt = 0;
    configureDecoder(tile);
    send({ type: 'keyframe', stream: tile.id });
  }
  renderTile(tile);
}

/** Remove o cartão e libera TUDO: decodificador, canvas, inscrição, estado local. */
function removeTile(id) {
  const tile = tiles.get(id);
  if (!tile) return;
  if (document.fullscreenElement === tile.el) document.exitFullscreen().catch(() => undefined);
  if (tile.el.classList.contains('expanded')) document.body.classList.remove('has-expanded');
  if (tile.subscribed) send({ type: 'unsubscribe', stream: id });
  tile.subscribed = false;
  closeDecoder(tile);
  player.removeStream(id);
  tile.canvas.width = 0; // libera a memória do canvas
  tile.canvas.height = 0;
  tile.el.remove();
  tiles.delete(id);
  optedOut.delete(id);
  renderLayout();
}

function closeDecoder(tile) {
  if (tile.decoder && tile.decoder.state !== 'closed') tile.decoder.close();
  tile.decoder = null;
  tile.decoderKey = '';
  tile.waitingKey = true;
  tile.captureTimes.clear();
  flushQueue(tile);
}

function flushQueue(tile) {
  for (const item of tile.queue) item.frame.close();
  tile.queue.length = 0;
}

/** Desenha um quadro e mede: latência de apresentação e, com áudio tocando, a diferença A/V (D4). */
function paint(tile, frame, captureMs) {
  if (tile.canvas.width !== frame.displayWidth || tile.canvas.height !== frame.displayHeight) {
    tile.canvas.width = frame.displayWidth;
    tile.canvas.height = frame.displayHeight;
  }
  tile.ctx.drawImage(frame, 0, 0);
  tile.el.classList.add('has-frame');
  if (claquete && tile.canvas.width) {
    const px = tile.ctx.getImageData(tile.canvas.width >> 1, tile.canvas.height >> 1, 2, 2).data;
    const white = px[0] > 235 && px[1] > 235 && px[2] > 235 && px[4] > 235;
    if (white && !tile.wasWhite) (tile.flashes ??= []).push(clock.now());
    tile.wasWhite = white;
  }
  if (captureMs !== undefined && clock.synced) {
    const latency = clock.now() - captureMs;
    tile.stats.latencies.push(latency);
    if (tile.stats.latSink.length < 5000) tile.stats.latSink.push(latency); // coleta externa (testes de estresse)
    if (tile.stats.latencies.length > 300) tile.stats.latencies.shift();
    const audible = player.audibleCaptureMs(tile.id);
    if (audible !== null) {
      // > 0: vídeo adiantado em relação ao áudio que está saindo; relativo ao alvo de apresentação (a calibração de
      // `PRESENT.earlyMs` é descontada), para coincidir com a medida física da claquete.
      const diff = captureMs - audible - PRESENT.earlyMs;
      tile.stats.sync.push(diff);
      if (tile.stats.sync.length > 300) tile.stats.sync.shift();
      if (tile.stats.syncSink.length < 5000) tile.stats.syncSink.push(diff);
    }
  }
  tile.stats.rendered += 1; // desenhado no canvas
  tile.stats.dirty = true; // apresentado na próxima pintura (contado em requestAnimationFrame)
}

/**
 * D4: apresenta os quadros na hora deles no relógio do áudio: desenha quando agora ≥ captura + D − earlyMs. Quadro
 * atrasado é desenhado na hora; se já houver um mais novo pronto, o atrasado é descartado ("obsoleto").
 */
function presentDue(tile) {
  if (!tile.queue.length) return;
  // Relógio mestre = áudio: o quadro sai quando o áudio que está SAINDO chegou à captura dele. Sem essa informação
  // (início, lacuna), usa a hora prevista: captura + D.
  const audible = player.audibleCaptureMs(tile.id);
  const d = player.delayMs(tile.id) ?? 0;
  const now = clock.now();
  const due = (item) => (audible !== null ? audible >= item.captureMs - PRESENT.earlyMs : now >= item.captureMs + d - PRESENT.earlyMs);
  while (tile.queue.length && due(tile.queue[0])) {
    const item = tile.queue.shift();
    if (tile.queue.length && due(tile.queue[0])) {
      tile.stats.presentObsolete += 1;
      item.frame.close();
      continue;
    }
    paint(tile, item.frame, item.captureMs);
    item.frame.close();
  }
}

function enqueue(tile, frame, captureMs) {
  tile.queue.push({ frame, captureMs });
  // Teto da fila: 8 quadros e 300 ms. Se o áudio estiver mais atrasado que isso (D alto), o quadro mais velho é
  // DESENHADO antes da hora (o vídeo nunca congela nem acumula atraso; a sincronia fica a melhor possível).
  while (tile.queue.length > PRESENT.maxFrames || (tile.queue.length > 1 && captureMs - tile.queue[0].captureMs > PRESENT.maxMs)) {
    tile.stats.presentOverflow += 1;
    const item = tile.queue.shift();
    paint(tile, item.frame, item.captureMs);
    item.frame.close();
  }
}

async function configureDecoder(tile) {
  const next = tile.meta.config;
  if (!tile.subscribed || !next) return;
  const key = `${next.codec}|${next.codedWidth}x${next.codedHeight}`;
  if (tile.decoder && tile.decoderKey === key) return;
  closeDecoder(tile);
  const { supported } = await VideoDecoder.isConfigSupported(next).catch(() => ({ supported: false }));
  if (!supported) {
    tile.el.querySelector('.placeholder').textContent = `Este dispositivo não decodifica ${next.codec}.`;
    return;
  }
  if (!tile.subscribed || tile.state !== 'live' || !tiles.has(tile.id)) return; // mudou enquanto verificava
  tile.decoderKey = key;
  const decoder = new VideoDecoder({
    output: (frame) => {
      // Saída de um decodificador já substituído (ou de antes de uma queda): descarta, nunca desenha.
      if (tile.decoder !== decoder || tile.state !== 'live') {
        frame.close();
        return;
      }
      const captureMs = tile.captureTimes.get(frame.timestamp);
      tile.captureTimes.delete(frame.timestamp);
      tile.stats.decoded += 1;
      if (captureMs !== undefined && clock.synced) player.observeVideo(tile.id, clock.now() - captureMs); // entra em D (D4)
      // Oculta = ninguém vê: decodifica (para manter a cadeia de referência), mas não desenha.
      if (document.visibilityState === 'hidden') {
        flushQueue(tile);
        tile.el.classList.add('has-frame');
        tile.stats.rendered += 1;
        frame.close();
        return;
      }
      // Com áudio tocando, o vídeo espera a hora dele no relógio do áudio (D4); sem áudio, desenha já (como antes).
      if (syncOn && captureMs !== undefined && player.isPlaying(tile.id)) {
        enqueue(tile, frame, captureMs);
        presentDue(tile);
        return;
      }
      if (tile.queue.length) flushQueue(tile);
      paint(tile, frame, captureMs);
      frame.close();
    },
    error: (error) => {
      report({ role: 'viewer', event: 'decoder_error', stream: String(tile.id), error: error?.message ?? 'erro', inDiscord });
      closeDecoder(tile);
      configureDecoder(tile);
      send({ type: 'keyframe', stream: tile.id });
    },
  });
  tile.decoder = decoder;
  tile.decoder.configure({ ...next, optimizeForLatency: true });
}

/**
 * Phase D · D6 (c): pedaços v4 de um quadro de vídeo (o servidor cadencia quadros grandes para o áudio passar entre
 * eles). Chegam em ordem; um quadro incompleto (pedaço fora de ordem ou outro id) é descartado inteiro.
 */
const FRAGMENT_VERSION = 4;
const FRAGMENT_HEADER_BYTES = 8;
const FRAGMENT_MAX_FRAME_BYTES = 4 * 1024 * 1024; // um quadro remontado nunca passa disto (o servidor já limita a 1 MB)
let fragment = null;
const fragmentStats = { frames: 0, pieces: 0, discarded: 0 };
/**
 * Diagnóstico para testes (D6): chegadas de áudio e tarefas longas da página (a thread que recebe e decodifica).
 * DESLIGADO por padrão (sessão longa: os registros, mesmo limitados, somavam ~17 MB de heap); os testes ligam com
 * `window.__poc.diag.enable()` antes de medir.
 */
const diag = {
  on: false,
  arrival: [],
  longTasks: [],
  enable() {
    if (diag.on) return;
    diag.on = true;
    player.setDiagnostics(true);
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (diag.longTasks.length < 5000) diag.longTasks.push({ at: e.startTime, ms: e.duration });
      }).observe({ type: 'longtask', buffered: false });
    } catch {
      /* sem suporte: só não há esse diagnóstico */
    }
  },
};
function onFragment(buffer) {
  const view = new DataView(buffer);
  const last = (view.getUint8(1) & 1) === 1;
  const index = view.getUint16(2, true);
  const id = view.getUint32(4, true);
  fragmentStats.pieces += 1;
  if (index === 0) {
    if (fragment) fragmentStats.discarded += 1;
    fragment = { id, next: 0, parts: [], size: 0 };
  }
  if (!fragment || fragment.id !== id || fragment.next !== index || fragment.size + buffer.byteLength > FRAGMENT_MAX_FRAME_BYTES) {
    if (fragment) fragmentStats.discarded += 1;
    fragment = null;
    return;
  }
  fragment.parts.push(new Uint8Array(buffer, FRAGMENT_HEADER_BYTES));
  fragment.size += buffer.byteLength - FRAGMENT_HEADER_BYTES;
  fragment.next += 1;
  if (!last) return;
  const whole = new Uint8Array(fragment.size);
  let offset = 0;
  for (const part of fragment.parts) whole.set(part, offset), (offset += part.byteLength);
  fragment = null;
  fragmentStats.frames += 1;
  onFrame(whole.buffer);
}

function onBinary(buffer) {
  const version = new Uint8Array(buffer, 0, 1)[0];
  if (version === FRAGMENT_VERSION) return onFragment(buffer);
  if (version === AUDIO_VERSION) {
    lastAudioAt = performance.now();
    // Diagnóstico (testes/D6): atraso de CHEGADA do pacote de áudio (relógio do servidor − captura), antes da decodificação.
    if (diag.on && clock.synced && diag.arrival.length < 20_000) diag.arrival.push({ at: performance.now(), lag: clock.now() - new DataView(buffer).getFloat64(8, true) });
    const tile = tiles.get(new DataView(buffer).getUint16(2, true));
    if (tile?.subscribed && tile.state === 'live') player.onPacket(buffer);
    return;
  }
  if (fragment) (fragmentStats.discarded += 1), (fragment = null); // quadro inteiro no meio de pedaços: incompleto fora
  onFrame(buffer);
}

function onFrame(buffer) {
  const frame = unpackFrame(buffer);
  const tile = tiles.get(frame.stream);
  if (!tile || !tile.subscribed || tile.state !== 'live') return;
  tile.stats.received += 1;
  tile.lastFrameAt = performance.now();
  if (tile.stale) {
    tile.stale = false;
    renderTile(tile);
  }
  tile.stats.bytes += buffer.byteLength;
  const decoder = tile.decoder;
  if (!decoder || decoder.state !== 'configured') return;
  // Decodificador desta transmissão atrasado: descarta e pede quadro-chave (não afeta as outras).
  if (decoder.decodeQueueSize > MAX_DECODE_QUEUE && !frame.key) {
    tile.stats.dropped += 1;
    tile.waitingKey = true;
    send({ type: 'keyframe', stream: tile.id });
    return;
  }
  if (tile.waitingKey && !frame.key) {
    tile.stats.dropped += 1;
    // Sem pedir, o próximo quadro-chave só viria no intervalo periódico (3 s). No máximo 1 pedido por segundo
    // (o servidor ainda limita mais quando a conexão deste espectador está congestionada).
    if (document.visibilityState !== 'hidden' && performance.now() - (tile.lastKeyAsk ?? -Infinity) > 1000) {
      tile.lastKeyAsk = performance.now();
      send({ type: 'keyframe', stream: tile.id });
    }
    return;
  }
  // Proteção final contra atraso acumulado: um delta muito atrasado é obsoleto; pula para o próximo quadro-chave.
  if (!frame.key && clock.synced && clock.now() - frame.captureMs > OBSOLETE_MS) {
    tile.stats.obsolete += 1;
    tile.stats.dropped += 1;
    tile.waitingKey = true;
    if (document.visibilityState !== 'hidden') send({ type: 'keyframe', stream: tile.id }); // oculta: espera o periódico
    return;
  }
  tile.maxDecodeQueue = Math.max(tile.maxDecodeQueue, decoder.decodeQueueSize);
  tile.waitingKey = false;
  tile.captureTimes.set(frame.timestampUs, frame.captureMs);
  if (tile.captureTimes.size > 120) tile.captureTimes.delete(tile.captureTimes.keys().next().value);
  decoder.decode(new EncodedVideoChunk({ type: frame.key ? 'key' : 'delta', timestamp: frame.timestampUs, data: frame.data }));
}

/** Aplica a lista de transmissões vinda do servidor: cria, atualiza e remove tiles. */
function applyStreams(list) {
  const seen = new Set();
  for (const meta of list) {
    seen.add(meta.id);
    let tile = tiles.get(meta.id);
    if (!tile) {
      tile = createTile(meta);
      // Por padrão assiste a todas, menos à própria tela (economiza banda) e às que o usuário dispensou.
      if (!isOwn(tile) && !optedOut.has(meta.id)) subscribe(tile);
    } else {
      const configChanged = JSON.stringify(tile.meta.config) !== JSON.stringify(meta.config);
      tile.meta = meta;
      if (meta.state && meta.state !== tile.state) setTileState(tile, meta.state);
      else if (configChanged) configureDecoder(tile);
    }
    syncTileAudio(tile);
  }
  for (const id of [...tiles.keys()]) if (!seen.has(id)) removeTile(id);
  applyEchoGuard();
  renderLayout();
}

/* ------------------------------------------------------------------ *
 * Áudio por transmissão (D3) e regra anti-eco (D8)
 * ------------------------------------------------------------------ */
function wantsAudio(tile) {
  return !isOwn(tile) && player.state !== 'unsupported';
}

/** Metadados de áudio da transmissão (`streams`) → decodificadores do player; preferências da sessão. */
function syncTileAudio(tile) {
  const audio = tile.meta.audio ?? null;
  if (!wantsAudio(tile)) return renderTileAudio(tile);
  const names = audio ? Object.keys(audio).filter((n) => n === 'system' || n === 'mic') : [];
  if (names.length) {
    player.init(); // cria o contexto (pode começar suspenso: aí aparece "Ativar áudio")
    for (const name of names) player.configure(tile.id, name, audio[name]);
    const pref = audioPrefs[tile.prefKey ?? (tile.prefKey = `${tile.meta.name}#${tile.id}`)];
    if (pref && !tile.prefApplied) {
      tile.prefApplied = true;
      player.setStreamGain(tile.id, pref);
      for (const [name, g] of Object.entries(pref.sources ?? {})) player.setSourceGain(tile.id, name, g);
    }
  }
  const st = player.stats(tile.id);
  for (const name of Object.keys(st?.sources ?? {})) if (!names.includes(name)) player.removeSource(tile.id, name);
  renderTileAudio(tile);
}

function setTileAudio(tile, change, byUser = false) {
  player.setStreamGain(tile.id, change);
  if (byUser) {
    if (echoGuard) tile.echoMuted = false; // o usuário reativou com a regra valendo: a regra não volta a mutar este cartão
    const g = player.streamGain(tile.id);
    const key = tile.prefKey ?? `${tile.meta.name}#${tile.id}`;
    audioPrefs[key] = { ...(audioPrefs[key] ?? {}), volume: g.volume, muted: g.muted };
    saveAudioPrefs();
  }
  renderTileAudio(tile);
}

function setSourceAudio(tile, name, change) {
  player.setSourceGain(tile.id, name, change);
  const key = tile.prefKey ?? `${tile.meta.name}#${tile.id}`;
  const prev = audioPrefs[key] ?? {};
  const src = player.stats(tile.id)?.sources[name];
  audioPrefs[key] = { ...prev, sources: { ...(prev.sources ?? {}), [name]: { volume: src?.volume ?? 1, muted: src?.muted ?? false } } };
  saveAudioPrefs();
  renderTileAudio(tile);
}

const SOURCE_LABEL = { system: 'Sistema', mic: 'Microfone' };
const SOURCE_STATE = { live: 'ativo', muted: 'mudo no transmissor', ended: 'encerrado', unavailable: 'indisponível' };

function renderTileAudio(tile) {
  const row = tile.el.querySelector('.tile-audio');
  const audio = tile.meta.audio;
  if (!audio || isOwn(tile) || !tile.subscribed) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  const st = player.stats(tile.id);
  const gain = player.streamGain(tile.id) ?? { volume: 1, muted: false };
  row.querySelector('.act-mute').textContent = gain.muted ? 'Ativar som' : 'Silenciar';
  row.querySelector('.act-volume').value = String(Math.round(gain.volume * 100));
  const sources = row.querySelector('.sources');
  const names = Object.keys(audio);
  // Recria os botões só se a lista de fontes mudar (o resto é atualizado no lugar).
  if (sources.dataset.names !== names.join(',')) {
    sources.dataset.names = names.join(',');
    sources.innerHTML = '';
    for (const name of names) {
      const span = document.createElement('span');
      span.className = 'source';
      span.dataset.source = name;
      span.innerHTML = '<button type="button" class="ghost act-source"></button><meter min="0" max="0.5" value="0"></meter><span class="source-state"></span>';
      span.querySelector('.act-source').addEventListener('click', () => setSourceAudio(tile, name, { muted: !(player.stats(tile.id)?.sources[name]?.muted ?? false) }));
      sources.append(span);
    }
  }
  for (const span of sources.querySelectorAll('.source')) {
    const name = span.dataset.source;
    const s = st?.sources[name];
    span.querySelector('.act-source').textContent = `${SOURCE_LABEL[name] ?? name}${s?.muted ? ' (mudo)' : ''}`;
    span.querySelector('meter').value = s?.level ?? 0;
    span.querySelector('.source-state').textContent = s?.unsupported ? 'este dispositivo não reproduz o áudio' : SOURCE_STATE[audio[name]?.state] ?? '';
    span.dataset.state = audio[name]?.state ?? '';
  }
  row.querySelector('.audio-note').textContent = tile.echoMuted ? 'Começou mudo: você está transmitindo o áudio do sistema (evita eco). Use fones ou compartilhe uma aba.' : '';
}

/**
 * D8 — regra anti-eco: se a transmissão DESTE espectador leva o áudio do sistema (tela inteira captura tudo, inclusive
 * esta Activity), os áudios das outras transmissões começam mudos, com aviso. O usuário pode reativar.
 */
function applyEchoGuard() {
  const active = [...tiles.values()].some((t) => isOwn(t) && t.meta.audio?.system && t.meta.audio.system.state !== 'ended');
  if (active) {
    for (const tile of tiles.values()) {
      // Cada cartão é mutado UMA vez pela regra; se o usuário reativar (echoMuted = false), a regra respeita.
      if (isOwn(tile) || tile.echoMuted !== undefined) continue;
      tile.echoMuted = true;
      player.setStreamGain(tile.id, { muted: true });
    }
  } else if (echoGuard) {
    // A regra deixou de valer: os cartões que ela mutou voltam ao som.
    for (const tile of tiles.values()) {
      if (tile.echoMuted === true) player.setStreamGain(tile.id, { muted: false });
      delete tile.echoMuted;
    }
  }
  echoGuard = active;
  if ($('echo-note')) $('echo-note').hidden = !active;
  for (const tile of tiles.values()) renderTileAudio(tile);
}

/** Barra geral: "Ativar áudio", mudo e volume gerais. */
function renderAudioBar() {
  const bar = $('audio-bar');
  if (!bar) return;
  const anyAudio = [...tiles.values()].some((t) => t.meta.audio && !isOwn(t));
  bar.hidden = !anyAudio && player.state === 'idle';
  const activate = $('audio-activate');
  activate.hidden = player.state === 'running' || player.state === 'unsupported' || !anyAudio;
  const m = player.master;
  $('audio-master').textContent = m.muted ? 'Ativar som geral' : 'Silenciar tudo';
  $('audio-master-volume').value = String(Math.round(m.volume * 100));
  $('audio-state').textContent = player.state === 'unsupported'
    ? 'Este dispositivo não reproduz o áudio das transmissões (o vídeo continua).'
    : player.state === 'running'
      ? 'Áudio ligado.'
      : anyAudio
        ? 'O som está pausado pelo navegador: toque em qualquer lugar da página para ativar.'
        : '';
}

/* ------------------------------------------------------------------ *
 * Tela cheia por transmissão (com expansão como alternativa)
 * ------------------------------------------------------------------ */
async function toggleExpanded(tile) {
  const expanded = document.fullscreenElement === tile.el || tile.el.classList.contains('expanded');
  if (expanded) {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    tile.el.classList.remove('expanded');
    document.body.classList.remove('has-expanded');
  } else {
    let usedFullscreen = false;
    if (fullscreenAvailable) {
      try {
        await tile.el.requestFullscreen();
        usedFullscreen = true;
      } catch (error) {
        report({ role: 'viewer', event: 'fullscreen_denied', error: error?.name ?? 'erro', inDiscord });
      }
    }
    if (!usedFullscreen) {
      // O iframe do Discord pode não permitir tela cheia: expande dentro da própria Activity.
      for (const other of tiles.values()) other.el.classList.remove('expanded');
      tile.el.classList.add('expanded');
      document.body.classList.add('has-expanded');
    }
  }
  renderLayout();
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  for (const tile of tiles.values()) if (tile.el.classList.contains('expanded')) toggleExpanded(tile);
});
document.addEventListener('fullscreenchange', renderLayout);

/* ------------------------------------------------------------------ *
 * Conexão
 * ------------------------------------------------------------------ */
function connect() {
  ws = new WebSocket(wsUrl({ room, role: 'viewer' }));
  ws.binaryType = 'arraybuffer';
  bytesReceived = 0; // o ACK é por conexão
  bytesAcked = -1;
  link = null;
  fragment = null;
  fragmentStats.frames = fragmentStats.pieces = fragmentStats.discarded = 0; // por conexão, como o ACK
  ws.onopen = () => {
    attempt = 0;
    send({ type: 'caps', frag: true }); // D6 (c): aceita quadros em pedaços cadenciados
    stopPings = startPings(ws, clock);
    report({ role: 'viewer', event: 'ws_open', inDiscord, reconnects });
  };
  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') {
      bytesReceived += event.data.byteLength;
      onBinary(event.data);
      maybeAck(); // ACK na CHEGADA do quadro: eventos de mensagem não sofrem a redução de temporizadores de abas ocultas
      return;
    }
    const message = JSON.parse(event.data);
    if (message.type === 'pong') clock.onPong(message);
    if (message.type === 'welcome') {
      publishKey = message.publishKey;
      pacedServer = message.fragments === true;
      // ID1: cada conexão nova se identifica de novo (silenciosamente, prompt 'none').
      identityAvailable = message.identity === true;
      me = null;
      authAttempt = 0;
      authenticate();
      maxStreams = message.maxStreams ?? maxStreams;
      if (Number.isFinite(message.graceMs)) graceMs = message.graceMs;
      $('share').disabled = false;
      setStatus('Conectado à sala.', 'live');
      sendVisibility(); // a conexão nova começa sabendo se a página está visível
      // Reconexão: as inscrições precisam ser refeitas no servidor. Cartões de transmissões que não existem
      // mais são removidos por applyStreams (nada de ids obsoletos).
      for (const tile of tiles.values()) tile.subscribed = false;
      for (const meta of message.streams ?? []) if (!meta.state) meta.state = 'live';
      applyStreams(message.streams ?? []);
      for (const tile of tiles.values()) if (!isOwn(tile) && !optedOut.has(tile.id)) subscribe(tile);
    }
    if (message.type === 'streams') {
      maxStreams = message.maxStreams ?? maxStreams;
      $('viewers').textContent = `${message.viewers} na sala`;
      applyStreams(message.streams);
    }
    if (message.type === 'ended') removeTile(message.stream);
    if (message.type === 'auth_result') onAuthResult(message);
    if (message.type === 'share_grant') grantWaiter?.(message);
    if (message.type === 'link') {
      link = message;
      for (const tile of tiles.values()) {
        const cap = Math.min(link.cap ?? 2, link.decodeCaps?.[tile.id] ?? 2);
        if (cap !== tile.viewCap) {
          tile.viewCap = cap;
          tile.viewCapChangedAt = performance.now();
        }
      }
    }
    if (message.type === 'stream_state' && tiles.has(message.stream)) setTileState(tiles.get(message.stream), message.state);
  };
  ws.onclose = (event) => {
    stopPings?.();
    // A conexão DESTE espectador caiu: nenhum cartão pode continuar parecendo ao vivo.
    for (const tile of tiles.values()) {
      setTileState(tile, 'reconnecting');
      tile.subscribed = false;
      renderTile(tile);
    }
    if (event.reason === 'room_full') return setStatus('A sala está cheia.', 'error');
    if (attempt >= RECONNECT.maxAttempts) return setStatus('Sem conexão com o servidor. Reabra a Activity.', 'error');
    attempt += 1;
    reconnects += 1;
    const cap = Math.min(RECONNECT.maxMs, RECONNECT.baseMs * 2 ** (attempt - 1));
    setStatus(`Conexão perdida. Tentando de novo (${attempt} de ${RECONNECT.maxAttempts})…`, 'error');
    setTimeout(connect, cap / 2 + Math.random() * (cap / 2)); // backoff com jitter
  };
}

function diagnose() {
  const result = {
    role: 'viewer',
    event: 'diagnostic',
    inDiscord,
    hasWebSocket: typeof WebSocket === 'function',
    hasVideoDecoder: typeof VideoDecoder === 'function',
    hasRTCPeerConnection: typeof RTCPeerConnection === 'function',
    fullscreenEnabled: fullscreenAvailable,
    userAgent: navigator.userAgent,
  };
  $('diagnostic').textContent = [
    `Dentro do Discord: ${inDiscord ? 'sim' : 'não'}`,
    `WebSocket: ${result.hasWebSocket ? 'sim' : 'NÃO'} · WebCodecs: ${result.hasVideoDecoder ? 'sim' : 'NÃO'}`,
    `Tela cheia do navegador permitida aqui: ${fullscreenAvailable ? 'sim' : 'não (usa a expansão dentro da Activity)'}`,
    `WebRTC (não usado): ${result.hasRTCPeerConnection ? 'disponível' : 'bloqueado'}`,
  ].join('\n');
  report(result);
}

async function initSdk() {
  if (!config.discordClientId) return;
  try {
    if (mockSdk) {
      sdk = new DiscordSDKMock(config.discordClientId, null, null, null);
      window.__pocOpened = [];
      // Testes: o Discord simulado devolve um código (o servidor de teste também simula o Discord).
      const mockUser = { id: query.get('mockuser') ?? '80351110224678912', username: 'teste', global_name: 'Pessoa Teste', avatar: null };
      sdk._updateCommandMocks({
        openExternalLink: async ({ url }) => (window.__pocOpened.push(url), { opened: true }),
        authorize: async () => ({ code: query.get('mockcode') ?? 'mockcode-000001' }),
        authenticate: async ({ access_token }) => ({ access_token, user: mockUser, scopes: ['identify'], expires: new Date(Date.now() + 3600e3).toISOString(), application: { id: config.discordClientId, name: 'teste' } }),
        getInstanceConnectedParticipants: async () => ({ participants: [mockUser, { id: '80351110224678913', username: 'outra', global_name: 'Outra Pessoa', avatar: null }] }),
      });
    } else if (inDiscord) {
      sdk = new DiscordSDK(config.discordClientId);
    } else {
      return;
    }
    await Promise.race([sdk.ready(), new Promise((_, reject) => setTimeout(() => reject(new Error('ready_timeout')), 10_000))]);
    report({ role: 'viewer', event: 'sdk_ready', sdkReady: true, inDiscord });
  } catch (error) {
    sdk = null;
    report({ role: 'viewer', event: 'sdk_failed', sdkReady: false, error: error?.message ?? 'erro', inDiscord });
  }
}

async function openShare() {
  if (tiles.size >= maxStreams) {
    setStatus(`A sala já tem ${maxStreams} transmissões. Aguarde alguém encerrar.`, 'error');
    return;
  }
  // ID2: com identidade verificada, o link leva uma autorização de uso único (60 s) no FRAGMENTO.
  const grant = await requestGrant();
  // Segunda autorização para a pessoa ligar também a câmera (ou a tela) numa outra aba, com o nome verificado.
  const grant2 = grant ? await requestGrant() : null;
  // Nome do Discord para já vir preenchido em quem transmite (verificado pelo servidor ou vindo do All-in-One).
  const discordName = (me?.global_name ?? me?.username ?? aioName ?? '').slice(0, 32);
  const url = `${(config.publicUrl ?? location.origin).replace(/\/$/, '')}/share#room=${encodeURIComponent(room)}&key=${publishKey}&owner=${ownerTag}${discordName ? `&nome=${encodeURIComponent(discordName)}` : ''}${grant ? `&grant=${grant}` : ''}${grant2 ? `&grant2=${grant2}` : ''}`;
  let reason = 'O Discord não liberou abrir o navegador por aqui.';
  if (sdk) {
    try {
      const result = await sdk.commands.openExternalLink({ url });
      if (result?.opened !== false) return;
      reason = 'O Discord não abriu o navegador.';
    } catch (error) {
      report({ role: 'viewer', event: 'open_link_failed', error: error?.message ?? 'erro' });
      reason = `O Discord não abriu o navegador (${error?.message ?? 'erro'}).`;
    }
  } else {
    report({ role: 'viewer', event: 'open_link_without_sdk', inDiscord });
  }
  showLinkFallback(url, reason);
}

/** Sem abrir sozinho: mostra o link, o motivo e o botão de copiar (colar no Edge ou no Brave). */
function showLinkFallback(url, reason) {
  $('link').textContent = url;
  $('link-reason').textContent = `${reason} Copie o link e cole no Edge ou no Brave (vale por 1 minuto).`;
  $('link-help').hidden = false;
}

async function copyLink() {
  const text = $('link').textContent;
  if (!text) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    // Iframe sem permissão de área de transferência: seleciona o texto e usa o comando antigo.
    const range = document.createRange();
    range.selectNodeContents($('link'));
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
  }
  $('copy-link').textContent = copied ? 'Copiado!' : 'Selecione e copie (Ctrl+C)';
  setTimeout(() => ($('copy-link').textContent = 'Copiar link'), 2500);
}


/* ------------------------------------------------------------------ *
 * Phase D · ID1/ID3 — identidade Discord (escopo só `identify`). Sem ela, tudo funciona com "não verificado".
 * ------------------------------------------------------------------ */
let identityAvailable = false; // o servidor tem o segredo do app de teste configurado
let me = null; // usuário verificado PELO SERVIDOR nesta conexão
let authAttempt = 0;
let authTimer = null;
let participants = [];
let grantWaiter = null;
const RETRYABLE = new Set(['discord_unavailable', 'discord_unreachable', 'discord_rate_limited']);

async function authenticate() {
  clearTimeout(authTimer);
  if (!sdk || !identityAvailable || ws?.readyState !== WebSocket.OPEN) return renderMe();
  try {
    // prompt 'none': depois do 1º consentimento, o Discord não pergunta de novo (saiu e entrou = silencioso).
    const { code } = await sdk.commands.authorize({ client_id: config.discordClientId, response_type: 'code', state: '', prompt: 'none', scope: ['identify'] });
    send({ type: 'auth', code }); // pelo WebSocket, nunca em URL
  } catch (error) {
    report({ role: 'viewer', event: 'auth_failed', error: error?.message ?? 'erro', inDiscord });
    renderMe('authorize');
  }
}

async function onAuthResult(message) {
  if (!message.ok) {
    me = null;
    if (RETRYABLE.has(message.reason) && authAttempt < 3) {
      authAttempt += 1;
      authTimer = setTimeout(authenticate, message.retryAfterMs ?? 2000 * 2 ** (authAttempt - 1)); // espera crescente
    }
    return renderMe(message.reason);
  }
  authAttempt = 0;
  me = message.user;
  renderMe();
  // O access token só serve para o SDK (lista de participantes); fica na memória desta página e não é guardado.
  const accessToken = message.accessToken;
  try {
    await sdk.commands.authenticate({ access_token: accessToken });
    await refreshParticipants();
    if (!participants.subscribed) {
      participants.subscribed = true;
      sdk.subscribe?.('ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE', (event) => {
        participants = Object.assign(event?.participants ?? [], { subscribed: true });
        renderParticipants();
      });
    }
  } catch (error) {
    report({ role: 'viewer', event: 'authenticate_failed', error: error?.message ?? 'erro', inDiscord });
  }
}

async function refreshParticipants() {
  try {
    const result = await sdk.commands.getInstanceConnectedParticipants();
    participants = Object.assign(result?.participants ?? [], { subscribed: participants.subscribed });
  } catch {
    // sem a lista: a interface só não mostra quem está na Activity
  }
  renderParticipants();
}

/** Avatar do Discord (a CSP do proxy permite cdn.discordapp.com). Fora do Discord não carrega nada externo. */
function avatarUrl(user) {
  if (!user?.id) return null;
  if (user.avatar) return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`;
  try {
    return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;
  } catch {
    return null;
  }
}
function setAvatar(img, user) {
  const url = avatarUrl(user);
  img.hidden = !url;
  if (!url) return;
  if (inDiscord) img.src = url;
  else img.dataset.src = url; // testes e navegador comum: sem tráfego para fora
}

function renderMe(reason) {
  const el = $('me');
  if (!el) return;
  if (me) {
    el.textContent = `Você: ${me.global_name ?? me.username} · ✓ @${me.username}`;
    el.dataset.state = 'verified';
  } else if (identityAvailable && sdk) {
    el.textContent = reason ? `Identidade do Discord indisponível agora (${reason}); seguindo como "não verificado".` : 'Identificando pelo Discord…';
    el.dataset.state = 'pending';
  } else {
    el.textContent = '';
    el.dataset.state = 'off';
  }
}

function renderParticipants() {
  const el = $('participants');
  if (!el) return;
  el.innerHTML = '';
  if (!participants.length) return void (el.hidden = true);
  el.hidden = false;
  const label = document.createElement('span');
  label.className = 'muted';
  label.textContent = `Na Activity (${participants.length}):`;
  el.append(label);
  for (const p of participants.slice(0, 25)) {
    const chip = document.createElement('span');
    chip.className = 'person';
    const img = document.createElement('img');
    img.alt = '';
    setAvatar(img, p);
    chip.append(img, document.createTextNode(p.nickname ?? p.global_name ?? p.username ?? '—'));
    el.append(chip);
  }
}

/** ID2: autorização de uso único para o link de transmissão (só com identidade verificada). */
function requestGrant() {
  if (!me || ws?.readyState !== WebSocket.OPEN) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      grantWaiter = null;
      resolve(null);
    }, 3000);
    grantWaiter = (message) => {
      clearTimeout(timer);
      grantWaiter = null;
      resolve(message.ok ? message.grant : null);
    };
    send({ type: 'share_grant' });
  });
}

/** Nome exibido no cartão: identidade verificada (apelido · ✓ @usuário) ou o nome digitado (não verificado). */
function renderTileIdentity(tile) {
  const id = tile.meta.identity;
  const nameEl = tile.el.querySelector('.tile-name');
  const badge = tile.el.querySelector('.tile-verified');
  const img = tile.el.querySelector('.tile-avatar');
  if (id) {
    const typed = tile.meta.name && tile.meta.name !== 'Participante' ? tile.meta.name : null;
    nameEl.textContent = typed ?? id.global_name ?? id.username;
    badge.textContent = `✓ @${id.username}`;
    badge.dataset.state = 'verified';
    badge.title = 'Identidade verificada pelo Discord';
    if (tile.avatarFor !== `${id.id}:${id.avatar}`) {
      tile.avatarFor = `${id.id}:${id.avatar}`;
      setAvatar(img, id);
    }
  } else {
    nameEl.textContent = tile.meta.name;
    badge.textContent = 'não verificado';
    badge.dataset.state = 'unverified';
    badge.title = 'O nome foi digitado pelo transmissor';
    img.hidden = true;
  }
}

/* Ciclo de vida: "Sem sinal" e limpeza de cartões que ficaram para trás. */
setInterval(() => {
  const now = performance.now();
  for (const tile of [...tiles.values()]) {
    // Reserva local: se o servidor não avisou (ou este espectador está sem conexão), o cartão em
    // "Reconectando…" é removido depois da janela de tolerância + folga.
    if (tile.state === 'reconnecting' && now - tile.stateSince > graceMs + 3000) {
      removeTile(tile.id);
      continue;
    }
    // Oculta: temporizadores atrasam e quadros chegam a 7,5 fps de propósito; "Sem sinal" só vale em primeiro plano.
    const stale = document.visibilityState !== 'hidden' && tile.state === 'live' && tile.subscribed && tile.lastFrameAt > 0 && now - tile.lastFrameAt > STALE_MS;
    if (stale !== tile.stale) {
      tile.stale = stale;
      if (stale) {
        clearPicture(tile);
        send({ type: 'keyframe', stream: tile.id });
      }
      renderTile(tile);
    }
  }
}, 250);

/* Fase C: ACK de bytes recebidos e pressão do decodificador por transmissão (500 ms).
 * O ACK sai na chegada dos quadros (no máximo 1 a cada 100 ms); o temporizador só cobre o último pedaço quando
 * param de chegar quadros. Em aba oculta o navegador reduz temporizadores a 1/s, mas não a entrega de mensagens. */
const ACK_MIN_INTERVAL_MS = 100;
const ACK_AUDIO_INTERVAL_MS = 25; // D6 (c): recebendo áudio, ACK mais frequente: a cadência do servidor usa janela pequena
let lastAudioAt = -Infinity;
let pacedServer = false; // o servidor anunciou a cadência (welcome.fragments): só então o ACK acelera
let ackTimer = null;
let lastAckAt = 0;
function maybeAck(force = false) {
  if (ws?.readyState !== WebSocket.OPEN || bytesReceived === bytesAcked) return;
  const at = performance.now();
  // 2 s = o mesmo critério do servidor para "recebendo áudio" (`audioActiveMs`): a cadência e o ACK rápido andam juntos.
  const interval = pacedServer && at - lastAudioAt < 2000 ? ACK_AUDIO_INTERVAL_MS : ACK_MIN_INTERVAL_MS;
  if (!force && at - lastAckAt < interval) {
    // D6 (c): ACK pulado pelo intervalo sai no FIM do intervalo. Sem isso, com a janela da cadência cheia, nada mais
    // chegava para disparar o ACK e ele só saía no temporizador de 100 ms (medido: vídeo a ~17–20 fps no e2e).
    if (interval === ACK_AUDIO_INTERVAL_MS && !ackTimer) ackTimer = setTimeout(() => ((ackTimer = null), maybeAck()), interval - (at - lastAckAt));
    return;
  }
  lastAckAt = at;
  bytesAcked = bytesReceived;
  send({ type: 'ack', bytes: bytesReceived, rtt: clock.rtt === null ? undefined : Math.round(clock.rtt), hidden: document.visibilityState === 'hidden' });
}
setInterval(() => maybeAck(), ACK_MIN_INTERVAL_MS);
setInterval(() => {
  for (const tile of tiles.values()) {
    if (!tile.subscribed || tile.state !== 'live') continue;
    send({ type: 'feedback', stream: tile.id, decodeQueue: Math.max(tile.maxDecodeQueue, tile.decoder?.decodeQueueSize ?? 0) });
    tile.maxDecodeQueue = 0;
  }
}, 500);

/* Segundo plano: o servidor precisa saber que esta página está oculta (para não confundir com congestionamento). */
function sendVisibility() {
  send({ type: 'visibility', hidden: document.visibilityState === 'hidden' });
}
document.addEventListener('visibilitychange', () => {
  sendVisibility();
  player.setBackground(document.visibilityState === 'hidden'); // D8: mais folga no áudio em segundo plano
  if (document.visibilityState === 'visible') {
    // De volta: o tempo em segundo plano não conta como "sem quadros"; confirma já o que chegou.
    const at = performance.now();
    for (const tile of tiles.values()) {
      if (tile.lastFrameAt > 0) tile.lastFrameAt = at;
      tile.ui.last = { decoded: tile.stats.decoded, bytes: tile.stats.bytes, at };
    }
    maybeAck(true);
  }
});

/* Fase C: indicadores do cartão (qualidade, FPS, bitrate, estado, "auto"), a cada 1 s. */
const CAP_FPS = ['7,5', '15', '30'];
setInterval(() => {
  const now = performance.now();
  if (document.visibilityState === 'hidden') return; // ninguém vê os indicadores; não mede o período oculto
  for (const tile of tiles.values()) {
    const { ui, stats } = tile;
    const dt = now - ui.last.at;
    ui.fps = ((stats.decoded - ui.last.decoded) * 1000) / dt;
    ui.mbps = ((stats.bytes - ui.last.bytes) * 8) / dt / 1000;
    ui.last = { decoded: stats.decoded, bytes: stats.bytes, at: now };
    const q = tile.meta.quality;
    const live = tile.subscribed && tile.state === 'live' && !tile.stale;
    const head = tile.el;
    if (!live) {
      head.querySelector('.tile-quality').textContent = '';
      head.querySelector('.tile-cc').textContent = '';
      head.querySelector('.tile-auto').hidden = true;
      continue;
    }
    const recent = stats.latencies.slice(-60);
    const p95 = recent.length ? percentile(recent, 95) : null;
    const label = tile.indicator.update({
      t: now,
      fps: ui.fps,
      targetFps: (q?.fps ?? 30) / 2 ** (2 - tile.viewCap),
      p95,
      viewCap: tile.viewCap,
      rung: q?.rung ?? null,
      ceiling: q?.ceiling ?? null,
      publisherState: q?.state ?? null,
    });
    if (label.changed) ui.changes += 1;
    ui.label = label.text;
    ui.level = label.level;
    ui.auto = label.auto;
    ui.quality = q?.rung ?? (tile.canvas.width ? `${tile.canvas.height}p` : null);
    head.querySelector('.tile-quality').textContent = `${ui.quality ?? '—'} · ${ui.fps.toFixed(0)} fps · ${ui.mbps.toFixed(1).replace('.', ',')} Mbps`;
    const cc = head.querySelector('.tile-cc');
    cc.textContent = label.text;
    cc.dataset.level = label.level;
    const auto = head.querySelector('.tile-auto');
    auto.hidden = !label.auto;
    auto.title = [q && q.rung !== q.ceiling ? `Transmissor reduziu para ${q.rung} (máx. ${q.ceiling})` : '', tile.viewCap < 2 ? `Sua conexão recebe ${CAP_FPS[tile.viewCap]} de ${q?.fps ?? 30} fps` : ''].filter(Boolean).join(' · ');
  }
}, 1000);

/* Métricas por transmissão */
setInterval(() => {
  const monitorStreams = {};
  for (const tile of tiles.values()) {
    if (!tile.subscribed || !tile.decoder) continue;
    const at = performance.now();
    const { stats } = tile;
    const dt = at - stats.last.at;
    const fps = ((stats.rendered - stats.last.rendered) * 1000) / dt;
    const bitrateKbps = ((stats.bytes - stats.last.bytes) * 8) / dt;
    stats.last = { bytes: stats.bytes, rendered: stats.rendered, at };
    const latency = stats.latencies.length ? stats.latencies.reduce((a, b) => a + b, 0) / stats.latencies.length : 0;
    const p95 = percentile(stats.latencies, 95);
    stats.latencies = stats.latencies.slice(-60);
    tile.el.querySelector('.tile-stats').textContent = `${tile.canvas.width}×${tile.canvas.height} · ${fps.toFixed(0)} fps · ${(bitrateKbps / 1000).toFixed(2)} Mbps · ~${latency.toFixed(0)} ms (p95 ${p95.toFixed(0)}) · descartados ${stats.dropped}`;
    // Painel: recebidos / decodificados / pintados por segundo e latência medida; sem amostras = sem campo (nunca 0 inventado).
    const ml = tile.monLast ?? { received: stats.received, decoded: stats.decoded, painted: stats.painted, at: stats.last.at };
    const mdt = (at - ml.at) / 1000;
    const hasLatency = tile.monLatencyCount !== stats.decoded && stats.latencies.length > 0;
    monitorStreams[tile.id] = {
      receivedFps: (stats.received - ml.received) / mdt,
      decodedFps: (stats.decoded - ml.decoded) / mdt,
      paintedFps: (stats.painted - ml.painted) / mdt,
      kbps: bitrateKbps,
      ...(hasLatency ? { latencyMs: latency, latencyP95Ms: p95 } : {}),
      dropped: stats.dropped, obsolete: stats.obsolete, decodeQueue: tile.decoder?.decodeQueueSize ?? 0, viewCap: tile.viewCap,
      ...audioMetrics(tile),
      width: tile.canvas.width, height: tile.canvas.height, state: tile.state, stale: tile.stale, ...(tile.ui.level ? { level: tile.ui.level } : {}),
    };
    tile.monLast = { received: stats.received, decoded: stats.decoded, painted: stats.painted, at };
    tile.monLatencyCount = stats.decoded;
    report({ role: 'viewer', event: 'stats', stream: String(tile.id), streams: String(tiles.size), inDiscord, width: tile.canvas.width, height: tile.canvas.height, fps, bitrateKbps, latencyMs: latency, latencyP95Ms: p95, droppedFrames: stats.dropped, decodedFrames: stats.decoded, reconnects, codec: tile.meta.config?.codec ?? '' });
  }
  send({ type: 'metrics', m: { reconnects, ...(clock.rtt !== null ? { rttMs: clock.rtt } : {}), fragmentFrames: fragmentStats.frames, fragmentPieces: fragmentStats.pieces, fragmentDiscarded: fragmentStats.discarded, streams: monitorStreams } });
}, 2000);

/* Quadros efetivamente apresentados: no máximo um por pintura do navegador (requestAnimationFrame). */
(function countPaints() {
  for (const tile of tiles.values()) {
    presentDue(tile); // D4: quadros cuja hora chegou no relógio do áudio
    if (tile.stats.dirty) {
      tile.stats.painted += 1;
      tile.stats.dirty = false;
    }
  }
  requestAnimationFrame(countPaints);
})();

$('share').addEventListener('click', openShare);
$('copy-link').addEventListener('click', copyLink);
if ($('claquete-toggle')) {
  $('claquete-toggle').checked = claquete;
  $('claquete-toggle').addEventListener('change', (event) => {
    claquete = event.target.checked;
    player.setClaquete(claquete);
    try {
      sessionStorage.setItem('poc-claquete', claquete ? '1' : '0');
    } catch {
      // só nesta página
    }
  });
}
async function activateAudio() {
  await player.activate();
  for (const tile of tiles.values()) syncTileAudio(tile);
  renderAudioBar();
}
$('audio-activate')?.addEventListener('click', activateAudio);
// O navegador só libera o som depois de um gesto: o primeiro clique, toque ou tecla em QUALQUER lugar da página já
// liga o áudio (não só o botão "Ativar áudio", fácil de não ver).
for (const type of ['pointerdown', 'keydown', 'touchend']) {
  document.addEventListener(type, () => {
    if (player.state !== 'running' && player.state !== 'unsupported') activateAudio();
  }, { capture: true, passive: true });
}
$('audio-master')?.addEventListener('click', () => {
  player.setMaster({ muted: !player.master.muted });
  renderAudioBar();
});
$('audio-master-volume')?.addEventListener('input', (event) => {
  player.setMaster({ volume: Number(event.target.value) / 100, muted: false });
  renderAudioBar();
});
// Níveis e estados do áudio nos cartões (4×/s; só números).
setInterval(() => {
  if (document.visibilityState === 'hidden') return;
  for (const tile of tiles.values()) if (tile.subscribed && tile.meta.audio) renderTileAudio(tile);
  renderAudioBar();
}, 250);

/** Métricas de áudio de uma transmissão para o painel (D7). Sem áudio tocando: sem campos (nunca 0 inventado). */
function audioMetrics(tile) {
  const st = player.stats(tile.id);
  if (!st || !tile.meta.audio || isOwn(tile)) return {};
  const recent = tile.stats.sync.slice(-120);
  tile.stats.sync = recent.slice(-60);
  const sys = st.sources.system;
  const mic = st.sources.mic;
  const abs = recent.map(Math.abs);
  return {
    audioPlayer: player.state,
    // Diagnóstico de "não sai som": mudo geral, volume geral, mudo do cartão e a regra anti-eco.
    audioMasterMuted: player.master.muted,
    audioMasterVolume: player.master.volume,
    audioStreamMuted: st.streamMuted,
    audioStreamVolume: st.streamVolume,
    ...(sys ? { audioMuted: Boolean(sys.muted) } : {}),
    ...(tile.echoMuted ? { audioEchoMuted: true } : {}),
    audioDelayMs: st.delayMs,
    audioUnderruns: st.underruns,
    audioLate: st.late,
    audioPackets: st.packets,
    audioDecoded: st.decoded,
    ...(sys?.bufferMs !== null && sys?.bufferMs !== undefined ? { audioBufferMs: sys.bufferMs } : {}),
    ...(sys ? { audioLevel: sys.level } : {}),
    ...(mic ? { micLevel: mic.level, ...(mic.bufferMs !== null ? { micBufferMs: mic.bufferMs } : {}) } : {}),
    ...(player.isPlaying(tile.id) ? { audioPlaying: true } : { audioPlaying: false }),
    ...(recent.length ? { avSyncMs: percentile(recent, 50), avSyncAbsP95Ms: percentile(abs, 95) } : {}),
    ...(echoGuard && tile.echoMuted ? { echoGuard: true } : {}),
    ...claqueteMetrics(tile),
  };
}

/** D4 (claquete): pares quadro branco × bipe dos últimos ~60 s; > 0 = vídeo atrasado em relação ao som. */
function claqueteMetrics(tile) {
  if (!claquete) return {};
  const flashes = (tile.flashes ?? []).filter((f) => clock.now() - f < 60_000);
  const beeps = player.beeps(tile.id);
  const pairs = [];
  for (const f of flashes) {
    let best = null;
    for (const b of beeps) if (Math.abs(f - b) < 500 && (best === null || Math.abs(f - b) < Math.abs(f - best))) best = b;
    if (best !== null) pairs.push(f - best);
  }
  tile.flashes = flashes;
  if (!pairs.length) return { claquetePairs: 0 };
  const abs = pairs.map(Math.abs);
  return { claquetePairs: pairs.length, claqueteP50Ms: percentile(pairs, 50), claqueteAbsP95Ms: percentile(abs, 95) };
}
// Phase D · D0: link para o diagnóstico de áudio, mantendo os parâmetros do Discord (frame_id, instance_id…).
if ($('d0link')) $('d0link').href = `${BASE}/diagnostico/activity${location.search}`;
// All-in-One oficial: volta à Activity principal mantendo os parâmetros do Discord (frame_id, instance_id…).
if (BASE && $('back')) {
  $('back').href = `/${location.search}`;
  $('back').hidden = false;
  $('d0link')?.setAttribute('hidden', ''); // diagnósticos D0 são só da PoC local
  const title = document.querySelector('h1');
  if (title) title.textContent = 'All-in-One · Telas';
  document.title = 'All-in-One · Telas';
}
window.__poc = { get me() { return me; }, get participants() { return participants; }, player, get echoGuard() { return echoGuard; }, get link() { return link; }, get hidden() { return document.visibilityState === 'hidden'; }, tiles, fragmentStats, diag, get publishKey() { return publishKey; }, get ws() { return ws; }, get reconnects() { return reconnects; }, get clockRtt() { return clock.rtt; }, ownerTag, room, toggleExpanded, get graceMs() { return graceMs; } };

(async () => {
  config = await getConfig();
  maxStreams = config.maxStreams ?? maxStreams;
  if (Number.isFinite(config.graceMs)) graceMs = config.graceMs;
  await initSdk();
  diagnose();
  if (typeof VideoDecoder !== 'function') return setStatus('Este dispositivo não tem WebCodecs: não é possível assistir por esta PoC.', 'error');
  renderLayout();
  connect();
})().catch((error) => setStatus(`Falha ao iniciar: ${error?.message ?? error}`, 'error'));
