/**
 * PROVA DE CONCEITO (Fase B, multi-transmissão) — compartilhamento de tela por WebSocket + WebCodecs.
 *
 * Isolada do All-in-One (não usa autenticação, chat, aceite nem banco). Cada transmissor envia
 * quadros JÁ CODIFICADOS (VP8/VP9) pela própria conexão WebSocket; este servidor repassa cada
 * transmissão, de forma independente, só aos espectadores INSCRITOS nela, na MESMA sala.
 * Nada é gravado; o conteúdo do vídeo não é inspecionado.
 *
 * Isolamento e desempenho:
 * - uma conexão por transmissor: um transmissor lento ou que caia não afeta os demais;
 * - o id da transmissão vem no cabeçalho de cada quadro e é CONFERIDO com a conexão de origem;
 * - o mesmo buffer é enviado a todos os inscritos (sem cópias por espectador);
 * - espera por quadro-chave e descarte são controlados por (espectador × transmissão); a fila de
 *   saída de cada espectador é limitada (backpressure), então a memória não cresce sem limite.
 *
 * Dependência: `ws`, a mesma já instalada no server/ do projeto (lida de lá; nada novo).
 * Uso: node server.mjs   (config opcional em dist/poc-config.json; ver README.md)
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createIdentity, IDENTITY_LIMITS, IdentityError } from "./identity.mjs";
import { createMonitor, isLocalRequest, PUBLISHER_METRICS, sanitizeMetrics, sanitizeViewerMetrics } from "./monitor.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(ROOT, "..", "..", "server", "node_modules", "noop.js"));
const { WebSocketServer, WebSocket } = require("ws");

export const LIMITS = Object.freeze({
  maxRooms: 20,
  /** Transmissões simultâneas por sala (configurável; ver README para os limites medidos). */
  maxStreamsPerRoom: 4,
  maxViewersPerRoom: 10,
  /** Um quadro codificado (1080p, quadro-chave) cabe com folga; acima disso a conexão é encerrada. */
  maxMessageBytes: 1024 * 1024,
  /** Fila de saída de um espectador (todas as transmissões somadas): acima disso, descarte. */
  viewerBufferedLimit: 2_500_000,
  /** Pedido de quadro-chave: no máximo um a cada X ms por transmissão. */
  keyframeRequestIntervalMs: 500,
  maxControlBytes: 4 * 1024,
  roomTtlMs: 30 * 60_000,
  /**
   * Janela de tolerância: depois de uma QUEDA (não de "Encerrar"), a transmissão fica em "reconectando" por
   * este tempo, guardando o id, o cartão e a vaga. Se o transmissor voltar com o token de retomada, continua;
   * senão, é encerrada.
   */
  publisherGraceMs: 5000,
  /** Sem NENHUMA mensagem do transmissor (quadros ou ping a cada 2 s) por este tempo = queda silenciosa. */
  publisherIdleMs: 4000,
  /** Idem para espectadores (ping a cada 2 s). */
  viewerIdleMs: 8000,
  /** Intervalo da verificação de inatividade. */
  livenessCheckMs: 1000,
  helloTimeoutMs: 5000, // ID2: o transmissor tem 5 s para mandar o `hello` (segredos fora da URL)
  /**
   * Ping do PROTOCOLO WebSocket enviado pelo servidor. O navegador responde o pong na camada de rede, sem depender de
   * temporizadores da página — que ele congela em abas ocultas há muito tempo (medido: 1 por minuto). O pong conta
   * como atividade; uma rede que caiu de verdade não devolve nem o pong.
   */
  protocolPingMs: 2000,
  /**
   * Fase C — controle de congestionamento. Desligável (comparações "sem controle" nos testes).
   * Só vale para espectadores que mandam ACK (clientes da Fase C); os demais seguem o comportamento antigo.
   */
  congestionControl: true,
  /** Dados em trânsito por espectador: max(mínimo, vazão entregue × alvo). */
  linkTargetMs: 200,
  // Phase D · D6 (espectador recebendo áudio): fila do vídeo menor e piso de janela menor. Com 200 ms + piso de 128 KB,
  // a 2 Mbps a fila passava de 500 ms e o áudio, atrás dela no mesmo TCP, chegava depois do D máximo (400 ms).
  linkTargetAudioMs: 100,
  linkMinWindowAudioBytes: 48 * 1024,
  audioActiveMs: 2000, // "recebendo áudio" = algum pacote de áudio enviado a este espectador nos últimos 2 s
  /** Intervalo do ACK do espectador (o cliente usa este valor). */
  ackIntervalMs: 100,
  linkMinWindowBytes: 128 * 1024,
  /** Quadro-chave tem prioridade: pode ocupar até N× a janela (com teto). */
  keyframeWindowFactor: 4,
  keyframeMaxInflightBytes: 1_500_000,
  /** Teto de camadas por espectador: desce acima de X ms de fila; sobe após Y ms limpo (histerese). */
  linkDownQueueMs: 400,
  linkUpQueueMs: 120,
  linkUpAfterMs: 3000,
  linkUpGapMs: 4000,
  /** Subida que falha (desce em menos de X ms) dobra a espera da próxima tentativa, até o teto. */
  linkProbeFailMs: 6000,
  /** Bytes sem confirmação há mais que isto, sem progresso = conexão travada (congestionada). */
  linkStallMs: 600,
  linkUpAfterMaxMs: 30_000,
  linkProbeDrainMs: 1500,
  linkBackoffResetMs: 30_000,
  linkDownGapMs: 500,
  ccTickMs: 100,
  /**
   * Pedidos de quadro-chave POR espectador × transmissão. Um quadro-chave vai para TODOS os inscritos, então
   * um espectador congestionado não pode pedir um a cada 500 ms (inflaria o tráfego de todo mundo).
   */
  viewerKeyframeGapMs: 500,
  congestedKeyframeGapMs: 2500,
  /** Entre pedidos de quadro-chave de um MESMO espectador para transmissões diferentes (sem rajadas). */
  viewerKeyStaggerMs: 300,
  /**
   * Espectador em SEGUNDO PLANO (aba/janela oculta, informada pelo navegador): ninguém está vendo, então recebe
   * só a camada base (7,5 fps) — de propósito, sem ser tratado como congestionamento; não pede quadros-chave
   * (eles iriam para todos). `null` = não reduz.
   */
  backgroundCap: 0,
  /** De volta ao primeiro plano: sobe um nível por vez, a cada X ms sem fila (rápido, mas gradual). */
  foregroundUpAfterMs: 1000,
  foregroundUpGapMs: 1000,
  foregroundFastMs: 10_000,
  /**
   * Phase D · D1 — áudio (pacotes v3). O áudio tem PRIORIDADE sobre o vídeo, mas com limites que impedem fila sem
   * limite: idade máxima, tamanho, taxa por fonte e um crédito fixo além da janela do vídeo.
   */
  audioMaxAgeMs: 500, // pacote mais velho que isto (relógio do servidor) é obsoleto: descartado
  audioCreditBytes: 48 * 1024, // o áudio pode ocupar a janela do vídeo + isto (o vídeo é reduzido antes)
  audioMaxPayloadBytes: 2048, // um quadro Opus de 20 ms tem no máximo 1.275 B
  audioMaxPacketsPerSec: 120, // por fonte (quadros de 10 ms = 100/s)
  audioMaxFutureMs: 5000, // captureMs muito no futuro = inválido
  /**
   * Phase D · D6 (c) — fragmentação CADENCIADA (espectador que declara `caps.frag` e está recebendo áudio): o vídeo
   * vai para uma fila por espectador e sai em pedaços de até `fragmentBytes`, só enquanto os bytes em trânsito cabem
   * na janela; o áudio não entra nessa fila e passa entre os pedaços. Sem isso, um quadro-chave inteiro (até 4× a
   * janela) ia de uma vez para o TCP e o áudio esperava atrás dele.
   */
  pacedFragments: true,
  fragmentBytes: 16 * 1024,
  fragmentMaxAgeMs: 2000, // quadro da subida incompleto há mais que isto: descartado (memória limitada a 1 por conexão)
  // Janela da cadência: vazão entregue × folga × (intervalo do ACK + RTT mínimo, com teto). NÃO usa a janela de
  // admissão (cujo "cano" cresce com o RTT inflado pela própria fila): com a fila sempre cheia, o TCP ficava com uma
  // fila fixa na frente do áudio (medido: N3A/N4A pioraram de 1–3 para 10–15 cortes por janela).
  // 2ª medição: com o ACK a cada 100 ms no termo, a 5 Mbps a janela era ~140 KB (~180 ms de fila na frente do áudio;
  // chegada do áudio p50 116 / p95 184 ms em N3A). Com áudio, os ACKs saem a cada `paceAckMs` nos dois sentidos.
  paceHeadroom: 1.25,
  paceAckMs: 25,
  paceMinWindowBytes: 32 * 1024,
  paceMaxRttMs: 100,
  // (Testado e REVERTIDO: usar a "capacidade" — máximo da vazão medida com vídeo esperando — no lugar da vazão entregue.
  // Aumentava a janela e devolvia fila à frente do áudio: N3A chegada p95 60 → 111 ms; queda da subida 0–1 → 0–2.)
  rttMinWindowMs: 10_000,
});

/** Phase D · D1: fontes, codecs e estados de áudio aceitos (listas fechadas). */
const AUDIO_VERSION = 3;
const AUDIO_SOURCE_BY_ID = { 1: "system", 2: "mic" };
const AUDIO_SOURCES = new Set(["system", "mic"]);
const AUDIO_CODECS = new Set(["opus", "mp4a.40.2"]);
const AUDIO_SAMPLE_RATES = new Set([8000, 12000, 16000, 24000, 44100, 48000]);
const AUDIO_STATES = new Set(["live", "muted", "ended", "unavailable"]);

/** Valida um `audio_config`; devolve as fontes normalizadas ou null (mensagem inteira ignorada). */
export function parseAudioConfig(message) {
  const list = message?.sources;
  if (!Array.isArray(list) || list.length > 2) return null;
  const out = {};
  for (const item of list) {
    if (typeof item !== "object" || !item) return null;
    const { source, codec, sampleRate, channels, frameMs, bitrate } = item;
    if (!AUDIO_SOURCES.has(source) || out[source]) return null;
    if (!AUDIO_CODECS.has(codec) || !AUDIO_SAMPLE_RATES.has(sampleRate) || (channels !== 1 && channels !== 2)) return null;
    if (frameMs !== 10 && frameMs !== 20) return null;
    if (!Number.isInteger(bitrate) || bitrate < 6000 || bitrate > 256_000) return null;
    out[source] = { codec, sampleRate, channels, frameMs, bitrate };
  }
  return out;
}

/** Degraus de qualidade aceitos nos relatórios do transmissor (src/cc.js). */
const RUNGS = new Set(["1080p30", "720p30", "720p24", "480p24", "480p15"]);
const QUALITY_STATES = new Set(["stable", "adapting", "limited"]);

/**
 * Cabeçalho binário de cada quadro (little-endian), escrito pelo transmissor:
 * [0] versão=2 · [1] 1=chave/0=delta · [2..3] id da transmissão · [4..7] seq ·
 * [8..15] captura (relógio do servidor, ms) · [16..23] timestamp (µs)
 */
export const HEADER_BYTES = 24;
export const FRAME_VERSION = 2;
/**
 * Phase D · D6 (c): pedaço de um quadro v2 (só para espectadores com `caps.frag`). Cabeçalho de 8 bytes:
 * [0] versão=4 · [1] bit 0 = último pedaço · [2..3] índice do pedaço · [4..7] id do quadro (por espectador) ·
 * depois, a fatia seguinte do pacote v2 original (cabeçalho incluído). Os pedaços de um quadro chegam em ordem e
 * sem outro vídeo no meio (só áudio pode passar entre eles).
 */
export const FRAGMENT_VERSION = 4;
export const FRAGMENT_HEADER_BYTES = 8;

const ROOM_NAME = /^[A-Za-z0-9-]{1,120}$/;
const OWNER_TAG = /^[a-z0-9]{8,32}$/;
const STATIC = {
  "/": ["dist/viewer.html", "text/html; charset=utf-8"],
  "/share": ["dist/share.html", "text/html; charset=utf-8"],
  "/assets/viewer.js": ["dist/viewer.js", "text/javascript; charset=utf-8"],
  "/assets/publisher.js": ["dist/publisher.js", "text/javascript; charset=utf-8"],
  // Phase D · D0: páginas de diagnóstico (teste manual guiado). Não participam da transmissão.
  "/diagnostico/captura": ["dist/d0-captura.html", "text/html; charset=utf-8"],
  "/diagnostico/activity": ["dist/d0-activity.html", "text/html; charset=utf-8"],
  "/assets/d0-capture.js": ["dist/d0-capture.js", "text/javascript; charset=utf-8"],
  "/assets/d0-activity.js": ["dist/d0-activity.js", "text/javascript; charset=utf-8"],
  "/assets/d0-worklet.js": ["dist/d0-worklet.js", "text/javascript; charset=utf-8"],
  "/assets/playout-worklet.js": ["dist/playout-worklet.js", "text/javascript; charset=utf-8"], // D3: mesmo domínio (CSP)
  "/assets/d0-claquete.js": ["dist/d0-claquete.js", "text/javascript; charset=utf-8"], // D4: claquete real (teste manual)
  "/diagnostico/tom": ["dist/d0-tom.html", "text/html; charset=utf-8"],
  "/diagnostico/claquete": ["dist/d0-claquete.html", "text/html; charset=utf-8"], // D4: claquete real (teste manual)
  "/assets/d0-tom.js": ["dist/d0-tom.js", "text/javascript; charset=utf-8"],
};
/** Painel de monitoramento: só para acesso LOCAL direto (ver monitor.mjs). */
const LOCAL_STATIC = {
  "/painel": ["dist/painel.html", "text/html; charset=utf-8"],
  "/assets/painel.js": ["dist/painel.js", "text/javascript; charset=utf-8"],
};
const REPORT_FIELDS = new Set([
  "role", "event", "inDiscord", "sdkReady", "hasWebSocket", "hasVideoEncoder", "hasVideoDecoder", "hasRTCPeerConnection",
  "fullscreenEnabled", "codec", "codecs", "width", "height", "fps", "bitrateKbps", "latencyMs", "latencyP95Ms", "droppedFrames",
  "decodedFrames", "keyframes", "encodeQueue", "bufferedKb", "reconnects", "preset", "error", "userAgent", "viewers", "framesSent",
  "elapsedMs", "stream", "streams", "subscribed",
]);

function readLocalConfig() {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, "dist", "poc-config.json"), "utf8"));
  } catch {
    return {};
  }
}

export function sanitizeReport(input) {
  const out = {};
  if (typeof input !== "object" || input === null) return out;
  for (const [key, value] of Object.entries(input)) {
    if (!REPORT_FIELDS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[key] = Math.round(value * 100) / 100;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = value.replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "<ip>").slice(0, 160);
    else if (Array.isArray(value)) out[key] = value.filter((v) => typeof v === "string").map((v) => v.slice(0, 30)).slice(0, 8);
  }
  return out;
}

/** Nome exibido do transmissor: texto simples, curto, sem controles. */
export function sanitizeName(raw) {
  const name = String(raw ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "")
    .trim()
    .slice(0, 32);
  return name || "Participante";
}

const newId = (bytes = 8) => randomBytes(bytes).toString("hex");
const sameSecret = (a, b) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Origens aceitas no WebSocket: o proxy do app de teste, o túnel e o próprio host local. */
export function originAllowed(origin, { discordClientId, publicUrl }) {
  if (!origin) return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (discordClientId && url.origin === `https://${discordClientId}.discordsays.com`) return true;
  if (publicUrl && url.origin === new URL(publicUrl).origin) return true;
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

/** Lê o corpo da requisição com limite de tamanho (null se passar do limite). */
async function readBody(req, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** D0: grava um resultado de diagnóstico (JSON de metadados) em d0-results/; no máximo 200 arquivos. */
const D0_DIR = process.env.POC_D0_DIR ?? path.join(ROOT, "d0-results"); // configurável (testes usam pasta temporária)
async function saveD0Result(data) {
  const { mkdir, readdir, writeFile } = await import("node:fs/promises");
  await mkdir(D0_DIR, { recursive: true });
  if ((await readdir(D0_DIR)).length >= 200) return null;
  const file = `${new Date().toISOString().replace(/[:.]/g, "-")}-${data.page}.json`;
  await writeFile(path.join(D0_DIR, file), JSON.stringify({ ...data, receivedAt: new Date().toISOString() }, null, 2));
  return file;
}

export function createWsPocServer({
  now = Date.now,
  publicUrl = process.env.POC_PUBLIC_URL ?? readLocalConfig().publicUrl ?? null,
  discordClientId = process.env.POC_DISCORD_CLIENT_ID ?? readLocalConfig().discordClientId ?? null,
  // ID1: o segredo do app de TESTE vem só da variável de ambiente local (nunca de arquivo, chat ou Git).
  discordClientSecret = process.env.POC_DISCORD_CLIENT_SECRET ?? null,
  discordFetch = globalThis.fetch, // testes: Discord simulado
  log = console.log,
  limits = LIMITS,
} = {}) {
  const identity = createIdentity({ clientId: discordClientId, clientSecret: discordClientSecret, fetchImpl: discordFetch, now, log });
  /**
   * name -> { publishKey, nextStreamId, streams: Map<id, Stream>, viewers: Set<ws>, touchedAt }
   * Stream = { id, ws, name, owner, config, lastKeyRequest, startedAt, stats }
   * viewer.subs = Map<streamId, { needsKey: boolean, dropped: number }>
   */
  const rooms = new Map();

  function getRoom(name, create) {
    let room = rooms.get(name);
    if (!room && create) {
      if (rooms.size >= limits.maxRooms) return null;
      room = { publishKey: newId(16), nextStreamId: 1, streams: new Map(), viewers: new Set(), touchedAt: now() };
      rooms.set(name, room);
    }
    if (room) room.touchedAt = now();
    return room ?? null;
  }

  const sendJson = (ws, payload) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(payload));

    // O token de retomada (s.resume) NUNCA sai daqui para espectadores.
  const describeStream = (s) => ({ id: s.id, name: s.name, owner: s.owner, config: s.config, startedAt: s.startedAt, state: s.state, quality: s.quality ?? null, audio: describeAudio(s), identity: s.identity ?? null });

  /** Só metadados do áudio (nunca carga nem dados de dispositivo). Durante a queda, as fontes aparecem "reconectando". */
  function describeAudio(stream) {
    const sources = Object.entries(stream.audio?.sources ?? {});
    if (!sources.length) return null;
    return Object.fromEntries(sources.map(([name, src]) => [name, { codec: src.codec, sampleRate: src.sampleRate, channels: src.channels, state: stream.state === "reconnecting" ? "reconnecting" : src.state }]));
  }

  function broadcastStreams(room) {
    const streams = [...room.streams.values()].map(describeStream);
    for (const viewer of room.viewers) sendJson(viewer, { type: "streams", streams, viewers: room.viewers.size, maxStreams: limits.maxStreamsPerRoom });
    for (const stream of room.streams.values()) if (stream.ws) sendJson(stream.ws, { type: "viewers", count: subscribersOf(room, stream.id) });
  }

  function subscribersOf(room, streamId) {
    let count = 0;
    for (const viewer of room.viewers) if (viewer.subs.has(streamId)) count += 1;
    return count;
  }

  function requestKeyframe(stream) {
    if (!stream?.ws || now() - stream.lastKeyRequest < limits.keyframeRequestIntervalMs) return;
    stream.lastKeyRequest = now();
    sendJson(stream.ws, { type: "keyframe" });
  }

  /** Este espectador pode pedir um quadro-chave desta transmissão agora? (limite por espectador × transmissão) */
  function mayAskKey(viewer, sub) {
    const link = viewer.link;
    if (link?.background) return false; // em segundo plano: espera o quadro-chave periódico (≤ 3 s), sem afetar os outros
    const congested = link?.active && (link.cap < 2 || link.drops > 0 || link.queueMs > limits.linkDownQueueMs);
    const gap = congested ? limits.congestedKeyframeGapMs : limits.viewerKeyframeGapMs;
    const at = now();
    if (at - (sub.lastKeyAsk ?? -Infinity) < gap) return false;
    // Um espectador com várias transmissões esperando quadro-chave (ex.: voltou do segundo plano) pede um de
    // cada vez, espaçados: nada de várias transmissões mandando quadro-chave no mesmo instante.
    if (link && at < (link.keyAskNextAt ?? 0)) return false;
    sub.lastKeyAsk = at;
    if (link) link.keyAskNextAt = at + limits.viewerKeyStaggerMs;
    return true;
  }

  /** O navegador do espectador informou que a página ficou oculta (ou visível de novo). */
  function setBackground(viewer, hidden) {
    const link = viewer.link;
    if (!link || link.background === hidden) return;
    const at = now();
    link.background = hidden;
    if (hidden) {
      link.backgroundSince = at;
      link.bgCongestedAt = -Infinity;
      if (limits.backgroundCap !== null && link.cap > limits.backgroundCap) {
        link.cap = limits.backgroundCap;
        link.lastChange = at;
      }
    } else {
      // De volta: reavalia do zero. Se a rede esteve REALMENTE congestionada há pouco, segue o controle normal
      // (lento); senão, recupera rápido, um nível por segundo, e continua sujeito a descer se faltar banda.
      const realCongestion = at - link.bgCongestedAt < 3000;
      link.cleanSince = at;
      link.lastUp = -Infinity;
      link.downHoldUntil = 0;
      link.drops = 0;
      link.unackedSince = link.sent > link.acked ? at : null; // o relógio de "travado" recomeça agora
      if (!realCongestion) {
        link.upAfter = limits.foregroundUpAfterMs;
        link.fastUpUntil = at + limits.foregroundFastMs;
        link.lastChange = at - limits.linkUpGapMs; // pode subir já no próximo passo limpo
      }
    }
    sendLink(viewer, at);
  }

  function sendLink(viewer, at = now()) {
    const link = viewer.link;
    link.reportedAt = at;
    const decodeCaps = Object.fromEntries([...viewer.subs.entries()].map(([id, sub]) => [id, sub.decodeCap]));
    sendJson(viewer, { type: "link", cap: link.cap, queueMs: Number.isFinite(link.queueMs) ? Math.round(link.queueMs) : null, kbps: Math.round((link.rate * 8) / 1000), drops: link.windowDrops, decodeCaps, background: link.background });
  }

  /**
   * "Cano" esperado de um espectador saudável: o que está a caminho só porque o ACK leva tempo para voltar
   * (RTT medido pelo espectador + intervalo do ACK). Não é fila; a fila é o que passa disso.
   */
  const linkPipe = (link) => (link.sendRate * ((link.rtt ?? 50) + limits.ackIntervalMs + 20)) / 1000;
  /** Janela de dados em trânsito: cano + no máximo `linkTargetMs` de fila na vazão entregue. */
  const linkWindow = (link) => {
    const audio = link.audioAt !== undefined && now() - link.audioAt < limits.audioActiveMs;
    return Math.max(audio ? limits.linkMinWindowAudioBytes : limits.linkMinWindowBytes, linkPipe(link) + (link.rate * (audio ? limits.linkTargetAudioMs : limits.linkTargetMs)) / 1000);
  };

  /**
   * Repassa um quadro de UMA transmissão aos inscritos nela.
   * Fase C, por espectador (só quem manda ACK): camadas temporais acima do teto dele não são enviadas;
   * se os bytes em trânsito (confirmados pelo ACK, incluindo buffers do SO/túnel/proxy) passam da janela,
   * o quadro é descartado de forma consciente das camadas. Quadro-chave tem prioridade.
   */
  function forward(room, stream, data) {
    const isKey = (data[1] & 1) === 1;
    const layer = (data[1] >> 1) & 3;
    const svc = Boolean(stream.config?.svc);
    stream.stats.in += 1;
    stream.stats.bytesIn += data.length;
    let wantKey = false;
    for (const viewer of room.viewers) {
      const sub = viewer.subs.get(stream.id);
      if (!sub || viewer.readyState !== WebSocket.OPEN) continue;
      const congested = viewer.bufferedAmount > limits.viewerBufferedLimit;
      if (congested || (sub.needsKey && !isKey)) {
        sub.needsKey = true;
        sub.dropped += 1;
        stream.stats.dropped += 1;
        if (mayAskKey(viewer, sub)) wantKey = true;
        continue;
      }
      const link = viewer.link;
      if (link?.active) {
        if (!isKey && svc) {
          // Depois de perder um quadro da camada 1, as camadas 1–2 ficam inválidas até a próxima camada 0.
          if (sub.skipAbove !== null) {
            if (layer === 0) sub.skipAbove = null;
            else if (layer > sub.skipAbove) {
              sub.thinned += 1;
              stream.stats.thinned += 1;
              continue;
            }
          }
          if (layer > Math.min(link.cap, sub.decodeCap)) {
            sub.thinned += 1; // camada acima do que este espectador aguenta: não vai (e ninguém depende dela)
            stream.stats.thinned += 1;
            continue;
          }
        }
        // D6 (c): o que ainda está na fila cadenciada deste espectador conta como em trânsito.
        const inflight = link.sent - link.acked + link.vqBytes;
        const window = linkWindow(link);
        // Quadros-chave recém-enviados ainda não confirmados (ACK leva RTT + 100 ms) não são fila: os deltas
        // logo atrás deles ganham esse espaço extra. Sem isso, uma rajada de quadros-chave (ex.: alguém entrou e
        // todas as transmissões mandaram um) derrubava deltas de quem já assistia.
        const at = now();
        while (link.keyCredit.length && link.keyCredit[0].until <= at) link.keyCredit.shift();
        const credit = link.keyCredit.reduce((sum, k) => sum + k.bytes, 0);
        const limit = isKey ? Math.min(window * limits.keyframeWindowFactor, limits.keyframeMaxInflightBytes) : window + credit;
        if (inflight > 0 && inflight + data.length > limit) {
          link.drops += 1;
          sub.dropped += 1;
          stream.stats.dropped += 1;
          stream.stats.droppedWindow += 1;
          if (isKey || layer === 0 || !svc) {
            sub.needsKey = true; // a cadeia de referência quebrou: só volta com um quadro-chave
            if (mayAskKey(viewer, sub)) wantKey = true;
          } else if (layer === 1) sub.skipAbove = 0;
          continue;
        }
      }
      if (isKey) {
        sub.needsKey = false;
        sub.skipAbove = null;
      }
      if (link && (link.vq.length || pacedFor(viewer))) {
        link.vq.push({ data, off: 0, index: 0, id: (link.fragSeq = (link.fragSeq + 1) >>> 0), stream: stream.id });
        link.vqBytes += data.length;
        if (isKey && link.active) link.keyCredit.push({ bytes: data.length, until: now() + (link.rtt ?? 50) + limits.ackIntervalMs + 50 });
        pumpVideo(viewer);
      } else {
        viewer.send(data, { binary: true }); // mesmo buffer para todos: sem cópia por espectador
        if (link) {
          if (link.sent === link.acked) link.unackedSince = now(); // começou a haver bytes sem confirmação
          link.sent += data.length;
          if (isKey && link.active) link.keyCredit.push({ bytes: data.length, until: now() + (link.rtt ?? 50) + limits.ackIntervalMs + 50 });
        }
      }
      stream.stats.out += 1;
      stream.stats.bytesOut += data.length;
    }
    if (wantKey) requestKeyframe(stream);
  }

  /** D6 (c): bytes em trânsito permitidos pela cadência (ver `paceHeadroom`). */
  function paceWindow(link) {
    const rtt = Math.min(link.rttMin ?? link.rtt ?? 50, limits.paceMaxRttMs);
    return Math.max(limits.paceMinWindowBytes, (link.rate * limits.paceHeadroom * (limits.paceAckMs + rtt + 10)) / 1000);
  }

  /** D6 (c): este espectador recebe o vídeo pela fila cadenciada? */
  function pacedFor(viewer) {
    const link = viewer.link;
    return limits.pacedFragments && limits.congestionControl && viewer.caps?.frag === true && link?.active === true && link.audioAt !== undefined && now() - link.audioAt < limits.audioActiveMs;
  }

  /**
   * D6 (c): esvazia a fila cadenciada enquanto os bytes em trânsito cabem na janela (o 1º pedaço sai sempre que não
   * há nada em trânsito). Quadro que cabe num pedaço sai como v2 normal; maior, em pedaços v4. Chamada ao enfileirar,
   * a cada ACK e a cada passo do controle (100 ms).
   */
  function pumpVideo(viewer) {
    const link = viewer.link;
    const q = link?.vq;
    if (!q?.length || viewer.readyState !== WebSocket.OPEN) return;
    // Cadência encerrada (o áudio parou): esvazia a fila de uma vez e o vídeo volta ao envio direto. Sem isso, a fila
    // seguia andando só a cada ACK (100 ms sem áudio) e o vídeo caía a ~17–20 fps (medido no e2e audio-capture).
    const window = pacedFor(viewer) ? paceWindow(link) : Infinity;
    while (q.length) {
      if (viewer.bufferedAmount > limits.viewerBufferedLimit) break;
      const item = q[0];
      const left = item.data.length - item.off;
      const len = Math.min(limits.fragmentBytes, left);
      const whole = item.off === 0 && len === left;
      const size = whole ? len : len + FRAGMENT_HEADER_BYTES;
      const inflight = link.sent - link.acked;
      if (inflight > 0 && inflight + size > window) break;
      let out = item.data;
      if (!whole) {
        out = Buffer.allocUnsafe(size);
        out[0] = FRAGMENT_VERSION;
        out[1] = item.off + len === item.data.length ? 1 : 0;
        out.writeUInt16LE(item.index, 2);
        out.writeUInt32LE(item.id, 4);
        item.data.copy(out, FRAGMENT_HEADER_BYTES, item.off, item.off + len);
        item.index += 1;
        link.fragmentsSent += 1;
      }
      viewer.send(out, { binary: true });
      if (link.sent === link.acked) link.unackedSince = now();
      link.sent += size;
      item.off += len;
      link.vqBytes -= len;
      if (item.off >= item.data.length) q.shift();
    }
  }

  /** D6 (c): tira da fila os quadros (ainda não iniciados) de uma transmissão que este espectador deixou. */
  function dropQueued(viewer, streamId) {
    const link = viewer.link;
    if (!link?.vq.length) return;
    link.vq = link.vq.filter((item, i) => {
      if (item.stream !== streamId || (i === 0 && item.off > 0)) return true;
      link.vqBytes -= item.data.length;
      return false;
    });
  }

  /**
   * Phase D · D1 — repassa UM pacote de áudio (v3) a quem pediu áudio desta transmissão.
   * Isolado do vídeo: não passa por camadas, não marca needsKey, não pede quadro-chave (cada pacote Opus é
   * independente). Prioridade: pode ocupar a janela do vídeo + audioCreditBytes; acima disso, ou velho demais,
   * é descartado — nunca acumula. Contadores por fonte e por espectador.
   */
  function forwardAudio(room, stream, data) {
    const source = AUDIO_SOURCE_BY_ID[data[1]] ?? null;
    const stats = (stream.audio.stats[source ?? "unknown"] ??= { in: 0, out: 0, bytesIn: 0, bytesOut: 0, droppedAge: 0, droppedWindow: 0, droppedUndeclared: 0, droppedRate: 0, droppedInvalid: 0 });
    stats.in += 1;
    stats.bytesIn += data.length;
    if (!source || !stream.audio.sources[source]) {
      stats.droppedUndeclared += 1; // fonte não anunciada em audio_config
      return;
    }
    const at = now();
    const payload = data.length - HEADER_BYTES;
    const captureMs = data.readDoubleLE(8);
    const timestampUs = data.readDoubleLE(16);
    if (payload < 1 || payload > limits.audioMaxPayloadBytes || !Number.isFinite(captureMs) || !Number.isFinite(timestampUs) || captureMs - at > limits.audioMaxFutureMs) {
      stats.droppedInvalid += 1;
      return;
    }
    const rate = (stream.audio.rate[source] ??= { second: 0, count: 0 });
    const second = Math.floor(at / 1000);
    if (rate.second !== second) (rate.second = second), (rate.count = 0);
    if ((rate.count += 1) > limits.audioMaxPacketsPerSec) {
      stats.droppedRate += 1;
      return;
    }
    if (at - captureMs > limits.audioMaxAgeMs) {
      stats.droppedAge += 1; // obsoleto: chegou tarde demais para ser útil
      return;
    }
    for (const viewer of room.viewers) {
      const sub = viewer.subs.get(stream.id);
      if (!sub?.audio || viewer.readyState !== WebSocket.OPEN) continue; // só quem pediu áudio (espectadores antigos nunca)
      const vstats = (sub.audioStats ??= { out: 0, droppedWindow: 0 });
      if (viewer.bufferedAmount > limits.viewerBufferedLimit) {
        vstats.droppedWindow += 1;
        stats.droppedWindow += 1;
        continue;
      }
      const link = viewer.link;
      if (link?.active) {
        const inflight = link.sent - link.acked;
        if (inflight > 0 && inflight + data.length > linkWindow(link) + limits.audioCreditBytes) {
          vstats.droppedWindow += 1; // nem o crédito do áudio cabe: conexão deste espectador realmente cheia
          stats.droppedWindow += 1;
          link.drops += 1;
          continue;
        }
      }
      viewer.send(data, { binary: true }); // mesmo buffer para todos
      if (link) link.audioAt = now();
      if (link) {
        if (link.sent === link.acked) link.unackedSince = now();
        link.sent += data.length;
      }
      vstats.out += 1;
      stats.out += 1;
      stats.bytesOut += data.length;
    }
  }

  /** ACK de um espectador: bytes recebidos (cumulativo, desta conexão) → vazão entregue. */
  function onViewerAck(ws, bytes, rtt) {
    const link = ws.link;
    if (!limits.congestionControl || !Number.isFinite(bytes) || bytes < link.acked) return;
    if (Number.isFinite(rtt) && rtt >= 0) {
      link.rtt = Math.min(rtt, 2000);
      // RTT mínimo recente (D6 c): renovado a cada `rttMinWindowMs`.
      if (link.rttMin === undefined || link.rtt <= link.rttMin || now() - link.rttMinAt > limits.rttMinWindowMs) (link.rttMin = link.rtt), (link.rttMinAt = now());
    }
    if (!link.active) {
      link.tickAt = now();
      link.tickAcked = Math.min(bytes, link.sent);
    }
    link.active = true;
    const acked = Math.min(bytes, link.sent);
    if (acked > link.acked) link.unackedSince = acked === link.sent ? null : now(); // o que sobrou é mais novo
    link.acked = acked;
    link.ackAt = now();
    pumpVideo(ws);
  }

  /** Teto de camadas por espectador (rede) com histerese; avisa o espectador quando muda e a cada 1 s. */
  function tickLinks() {
    const at = now();
    for (const room of rooms.values()) {
      for (const viewer of room.viewers) {
        const link = viewer.link;
        if (!link?.active) continue;
        // Vazão ENTREGUE desde o último passo (zero se nada foi confirmado), suavizada. Quando o espectador
        // recebe tudo, ela é a própria demanda: não há como medir a capacidade acima disso.
        const dt = at - link.tickAt;
        if (dt > 0) {
          const sample = ((link.acked - link.tickAcked) * 1000) / dt;
          const sendSample = ((link.sent - link.tickSent) * 1000) / dt;
          link.rate = link.rate ? link.rate * 0.6 + sample * 0.4 : sample;
          link.sendRate = link.sendRate ? link.sendRate * 0.6 + sendSample * 0.4 : sendSample;
          link.tickAt = at;
          link.tickAcked = link.acked;
          link.tickSent = link.sent;
        }
        // Fila = o que está em trânsito ALÉM do cano esperado, em tempo de vazão entregue.
        const excess = Math.max(0, link.sent - link.acked - linkPipe(link));
        // Travado: há bytes sem confirmação há mais de X ms e nada avança. Conta como congestionado mesmo
        // que quase nada esteja sendo enviado (ex.: espectador esperando quadro-chave não recebe nada novo).
        const stalled = link.unackedSince !== null && link.sent > link.acked && at - link.unackedSince > limits.linkStallMs;
        const queueMs = stalled ? Infinity : link.rate > 1000 ? (excess * 1000) / link.rate : excess > limits.linkMinWindowBytes ? Infinity : 0;
        link.queueMs = queueMs;
        let changed = false;
        if (link.background) {
          // Segundo plano: teto fixo (de propósito), nenhuma decisão de rede. A janela continua protegendo a
          // latência, e uma fila REAL (finita, com ACKs chegando) é registrada para a volta. "Travado" aqui pode
          // ser a página congelada pelo navegador, então não conta como rede.
          if (Number.isFinite(queueMs) && queueMs > limits.linkDownQueueMs) link.bgCongestedAt = at;
          link.windowDrops += link.drops;
          link.drops = 0;
          if (at - link.reportedAt >= 1000) sendLink(viewer, at);
          continue;
        }
        // Congestionado = fila de verdade. Descartes só contam junto com alguma fila (> linkUpQueueMs): um descarte
        // isolado numa conexão sem fila é efeito do atraso do ACK, não falta de banda.
        if (queueMs > limits.linkDownQueueMs || (link.drops > 0 && queueMs > limits.linkUpQueueMs)) {
          if (link.cap > 0 && at - link.lastChange >= limits.linkDownGapMs && at >= link.downHoldUntil) {
            const failedProbe = at - link.lastUp < limits.linkProbeFailMs;
            link.cap -= 1;
            link.lastChange = at;
            changed = true;
            if (failedProbe) {
              // A subida não coube: volta UM nível, espera a fila da tentativa esvaziar antes de descer mais,
              // e dobra a espera para a próxima tentativa (até o teto). Evita oscilar entre 0 e 2.
              link.upAfter = Math.min(link.upAfter * 2, limits.linkUpAfterMaxMs);
              link.downHoldUntil = at + limits.linkProbeDrainMs;
              link.lastUp = -Infinity;
            }
          }
          link.cleanSince = at;
        } else if (queueMs < limits.linkUpQueueMs) {
          const upGap = at < link.fastUpUntil ? limits.foregroundUpGapMs : limits.linkUpGapMs;
          if (link.cap < 2 && at - link.cleanSince >= link.upAfter && at - link.lastChange >= upGap) {
            link.cap += 1;
            link.lastChange = at;
            link.lastUp = at;
            changed = true;
          }
        } else link.cleanSince = at;
        if (at - link.lastChange > limits.linkBackoffResetMs) link.upAfter = limits.linkUpAfterMs; // estável há tempo: volta ao normal
        link.windowDrops += link.drops;
        link.drops = 0;
        if (changed || at - link.reportedAt >= 1000) sendLink(viewer, at);
      }
    }
  }

  /** ACK ao transmissor: bytes recebidos nesta conexão + atraso de fila na subida (atraso − mínimo de 10 s). */
  /**
   * D6 (c): transmissor com áudio recebe o ACK a cada `paceAckMs` (não só no passo de 100 ms), para a cadência da
   * subida trabalhar com janela pequena. Sem áudio (ou sem a D6 c), nada muda.
   */
  function fastPublisherAck(stream) {
    const net = stream.net;
    if (!net || !limits.pacedFragments || !limits.congestionControl || !Object.keys(stream.audio?.sources ?? {}).length) return;
    if (net.bytes === net.ackedSent) return;
    const wait = limits.paceAckMs - (now() - net.ackAt);
    if (wait > 0) {
      // ACK pulado pelo intervalo sai no fim dele (senão, com a janela da cadência cheia, só no passo de 100 ms).
      if (!net.ackTimer) (net.ackTimer = setTimeout(() => ((net.ackTimer = null), stream.ws && fastPublisherAck(stream)), wait)), net.ackTimer.unref?.();
      return;
    }
    net.ackedSent = net.bytes;
    net.ackAt = now();
    sendJson(stream.ws, { type: "ack", bytes: net.bytes, queueMs: Math.round(net.queueMs ?? 0) });
  }

  function tickPublisherAcks() {
    const at = now();
    for (const room of rooms.values()) {
      for (const stream of room.streams.values()) {
        const net = stream.net;
        if (!stream.ws || !net || (net.bytes === net.ackedSent && at - net.ackAt < 500)) continue;
        const lags = net.lags.splice(0);
        const lag = lags.length ? lags.sort((a, b) => a - b)[lags.length >> 1] : null;
        const base = Math.min(...net.minBuckets.map((b) => b.min));
        net.queueMs = lag !== null && Number.isFinite(base) ? Math.max(0, lag - base) : net.queueMs ?? 0;
        net.ackedSent = net.bytes;
        net.ackAt = at;
        sendJson(stream.ws, { type: "ack", bytes: net.bytes, queueMs: Math.round(net.queueMs) });
      }
    }
  }

  /** Atraso de chegada de um quadro na subida (relógio do servidor), para o mínimo móvel de 10 s. */
  function notePublisherFrame(stream, data, counted = false) {
    stream.lastFrameAt = now();
    const net = stream.net;
    if (!counted) net.bytes += data.length; // pedaços (D6 c) já foram contados na chegada
    const lag = now() - data.readDoubleLE(8);
    if (!Number.isFinite(lag)) return;
    if (net.lags.length < 300) net.lags.push(lag);
    const second = Math.floor(now() / 1000);
    const last = net.minBuckets.at(-1);
    if (last?.second === second) last.min = Math.min(last.min, lag);
    else {
      net.minBuckets.push({ second, min: lag });
      while (net.minBuckets.length > 10) net.minBuckets.shift();
    }
  }

  async function serveHttp(req, res) {
    const url = new URL(req.url ?? "/", "http://poc.local");
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
    // Painel: fora da máquina do servidor (túnel, proxy do Discord, rede) responde 404, como se não existisse.
    const localOnly = LOCAL_STATIC[url.pathname] || url.pathname.startsWith("/poc-api/painel");
    if (localOnly && !isLocalRequest(req)) {
      res.writeHead(404, { ...headers, "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "not_found" }));
    }
    if (req.method === "GET" && url.pathname === "/poc-api/painel/eventos") return monitor.attach(req, res, headers);
    if (req.method === "GET" && url.pathname === "/poc-api/painel/estado") {
      res.writeHead(200, { ...headers, "Content-Type": "application/json" });
      return res.end(JSON.stringify(monitor.latest()));
    }
    if (req.method === "GET" && (STATIC[url.pathname] || LOCAL_STATIC[url.pathname])) {
      const [file, type] = STATIC[url.pathname] ?? LOCAL_STATIC[url.pathname];
      try {
        const body = await readFile(path.join(ROOT, file));
        res.writeHead(200, { ...headers, "Content-Type": type });
        return res.end(body);
      } catch {
        res.writeHead(500, { ...headers, "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "build_missing", hint: "rode: node build.mjs" }));
      }
    }
    if (req.method === "GET" && url.pathname === "/poc-api/config") {
      res.writeHead(200, { ...headers, "Content-Type": "application/json" });
      return res.end(JSON.stringify({ publicUrl, discordClientId, maxStreams: limits.maxStreamsPerRoom, graceMs: limits.publisherGraceMs }));
    }
    if (req.method === "POST" && url.pathname === "/poc-api/d0/resultado") {
      // D0: resultados dos testes manuais (só metadados), guardados em d0-results/ para a análise.
      const body = await readBody(req, 64 * 1024);
      let saved = null;
      try {
        const data = JSON.parse(body ?? "");
        if (data && (data.page === "captura" || data.page === "activity") && typeof data.steps === "object") saved = await saveD0Result(data);
      } catch {
        saved = null;
      }
      res.writeHead(saved ? 200 : 400, { ...headers, "Content-Type": "application/json" });
      return res.end(JSON.stringify(saved ? { file: saved } : { error: "invalid" }));
    }
    if (req.method === "POST" && url.pathname === "/poc-api/report") {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limits.maxControlBytes) break;
        chunks.push(chunk);
      }
      try {
        log(`[poc-ws] ${JSON.stringify(sanitizeReport(JSON.parse(Buffer.concat(chunks).toString("utf8"))))}`);
      } catch {
        // relatório inválido: ignorado
      }
      res.writeHead(204, headers);
      return res.end();
    }
    res.writeHead(404, { ...headers, "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }

  const server = http.createServer((req, res) => {
    serveHttp(req, res).catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxMessageBytes, perMessageDeflate: false });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://poc.local");
    const reject = (status) => {
      socket.write(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== "/ws") return reject(404);
    if (!originAllowed(req.headers.origin, { discordClientId, publicUrl })) return reject(403);
    const room = url.searchParams.get("room") ?? "";
    const role = url.searchParams.get("role");
    if (!ROOM_NAME.test(room) || (role !== "viewer" && role !== "publisher")) return reject(400);
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, room, role, url.searchParams));
  });

  function onConnection(ws, name, role, params) {
    ws.on("error", () => undefined);
    ws.role = role;
    ws.lastSeen = now();
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
      ws.lastSeen = now(); // atividade da camada de rede (independe dos temporizadores da página)
    });
    if (role === "viewer") return onViewer(ws, name);
    // ID2: nada de segredo na URL. A chave da sala, o token de retomada e a autorização chegam no 1º `hello`.
    if (["key", "resume", "grant"].some((k) => params.has(k))) return ws.close(4000, "secret_in_query");
    const helloTimer = setTimeout(() => ws.close(4008, "hello_required"), limits.helloTimeoutMs);
    ws.once("message", (data, isBinary) => {
      clearTimeout(helloTimer);
      if (isBinary) return ws.close(4000, "hello_required");
      const hello = parseControl(ws, data);
      if (!hello) return null;
      if (hello.type !== "hello") return ws.close(4000, "hello_required");
      const fields = new URLSearchParams();
      for (const k of ["key", "resume", "name", "owner"]) if (typeof hello[k] === "string") fields.set(k, hello[k].slice(0, 200));
      return onPublisher(ws, name, fields, typeof hello.grant === "string" ? hello.grant : null);
    });
    ws.on("close", () => clearTimeout(helloTimer));
    return null;
  }

  function onViewer(ws, name) {
    const room = getRoom(name, true);
    if (!room) return ws.close(4013, "too_many_rooms");
    if (room.viewers.size >= limits.maxViewersPerRoom) return ws.close(4029, "room_full");
    ws.subs = new Map();
    room.viewerSeq = (room.viewerSeq ?? 0) + 1;
    ws.monLabel = `E${room.viewerSeq}`; // rótulo do painel (sem identidade, IP ou marca de dono)
    ws.link = { active: false, sent: 0, acked: 0, ackAt: now(), tickAt: now(), tickAcked: 0, tickSent: 0, sendRate: 0, rtt: null, rate: 0, upAfter: limits.linkUpAfterMs, lastUp: -Infinity, downHoldUntil: 0, unackedSince: null, keyCredit: [], background: false, bgCongestedAt: -Infinity, fastUpUntil: 0, keyAskNextAt: 0, cap: 2, lastChange: 0, cleanSince: now(), drops: 0, windowDrops: 0, queueMs: 0, reportedAt: 0, vq: [], vqBytes: 0, fragSeq: 0, fragmentsSent: 0 };
    room.viewers.add(ws);
    sendJson(ws, { type: "welcome", publishKey: room.publishKey, streams: [...room.streams.values()].map(describeStream), maxStreams: limits.maxStreamsPerRoom, graceMs: limits.publisherGraceMs, identity: identity.enabled, fragments: limits.pacedFragments && limits.congestionControl });
    broadcastStreams(room);
    ws.on("message", (data, isBinary) => {
      ws.lastSeen = now();
      if (isBinary) return ws.close(4000, "binary_not_allowed"); // espectador não envia quadros
      const message = parseControl(ws, data);
      if (!message) return;
      if (message.type === "ping" && typeof message.t0 === "number") return sendJson(ws, { type: "pong", t0: message.t0, server: now() });
      const stream = Number.isInteger(message.stream) ? room.streams.get(message.stream) : null;
      if (message.type === "auth") return onAuth(ws, room, message);
      if (message.type === "caps") return void (ws.caps = { frag: message.frag === true }); // D6 (c)
      if (message.type === "share_grant") return onShareGrant(ws, name);
      if (message.type === "subscribe" && stream) {
        if (!ws.subs.has(stream.id)) ws.subs.set(stream.id, { needsKey: true, dropped: 0, thinned: 0, skipAbove: null, decodeCap: 2, decodeChange: 0, decodeCleanSince: now(), audio: false });
        if (typeof message.audio === "boolean") ws.subs.get(stream.id).audio = message.audio; // sem o campo: sem áudio (compatível)
        requestKeyframe(stream);
        broadcastStreams(room);
      } else if (message.type === "audio_subscribe" && stream && ws.subs.has(stream.id) && typeof message.audio === "boolean") {
        ws.subs.get(stream.id).audio = message.audio; // liga/desliga só o áudio; o vídeo não muda e nenhum quadro-chave é pedido
      } else if (message.type === "unsubscribe" && Number.isInteger(message.stream)) {
        ws.subs.delete(message.stream);
        dropQueued(ws, message.stream);
        broadcastStreams(room);
      } else if (message.type === "keyframe" && stream && ws.subs.has(stream.id)) {
        const sub = ws.subs.get(stream.id);
        sub.needsKey = true;
        if (mayAskKey(ws, sub)) requestKeyframe(stream);
      } else if (message.type === "metrics" && typeof message.m === "object" && message.m) {
        ws.client = { at: now(), m: sanitizeViewerMetrics(message.m, new Set(ws.subs.keys())) }; // só para o painel
      } else if (message.type === "visibility" && typeof message.hidden === "boolean") {
        if (limits.congestionControl) setBackground(ws, message.hidden);
      } else if (message.type === "ack" && typeof message.bytes === "number") {
        onViewerAck(ws, message.bytes, message.rtt);
        if (typeof message.hidden === "boolean" && limits.congestionControl && ws.link.active) setBackground(ws, message.hidden); // reforço, caso o aviso se perca
      } else if (message.type === "feedback" && stream && ws.subs.has(stream.id) && Number.isFinite(message.decodeQueue) && limits.congestionControl) {
        // CPU de decodificação DESTE espectador nesta transmissão: reduz só aqui (camadas), com histerese.
        const sub = ws.subs.get(stream.id);
        const at = now();
        if (message.decodeQueue >= 3) {
          if (sub.decodeCap > 0 && at - sub.decodeChange >= 1000) (sub.decodeCap -= 1), (sub.decodeChange = at);
          sub.decodeCleanSince = at;
        } else if (message.decodeQueue === 0) {
          if (sub.decodeCap < 2 && at - sub.decodeCleanSince >= 5000 && at - sub.decodeChange >= 5000) (sub.decodeCap += 1), (sub.decodeChange = at);
        } else sub.decodeCleanSince = at;
      }
    });
    ws.on("close", () => {
      room.viewers.delete(ws);
      broadcastStreams(room);
    });
  }

  /** Encerra DEFINITIVAMENTE uma transmissão: some da sala e dos espectadores; a vaga é liberada. */
  function endStream(room, stream) {
    clearTimeout(stream.graceTimer);
    if (room.streams.get(stream.id) !== stream) return;
    room.streams.delete(stream.id);
    for (const viewer of room.viewers) {
      if (viewer.subs.delete(stream.id)) sendJson(viewer, { type: "ended", stream: stream.id });
    }
    broadcastStreams(room);
  }

  /** Avisa os INSCRITOS da mudança de estado (a lista completa vai para todos em broadcastStreams). */
  function notifyState(room, stream) {
    for (const viewer of room.viewers) if (viewer.subs.has(stream.id)) sendJson(viewer, { type: "stream_state", stream: stream.id, state: stream.state });
    broadcastStreams(room);
  }

  /** Liga um WebSocket a uma transmissão (nova ou retomada). Mensagens de sockets antigos são ignoradas. */
  function attach(room, stream, ws, resumed) {
    const previous = stream.ws;
    stream.ws = ws;
    stream.state = "live";
    clearTimeout(stream.graceTimer);
    stream.graceTimer = null;
    ws.lastSeen = now();
    if (previous && previous !== ws) previous.terminate(); // a mesma pessoa voltou antes de o servidor notar a queda
    // Quem está inscrito precisa recomeçar por um quadro-chave da conexão NOVA.
    for (const viewer of room.viewers) {
      const sub = viewer.subs.get(stream.id);
      if (sub) sub.needsKey = true;
    }
    stream.lastKeyRequest = 0;
    // Contadores da subida são por CONEXÃO (o transmissor também zera os dele ao reconectar).
    stream.net = { bytes: 0, ackedSent: 0, ackAt: now(), lags: [], minBuckets: [], queueMs: 0 };
    sendJson(ws, { type: "welcome", stream: stream.id, resume: stream.resume, cc: limits.congestionControl, fragments: limits.pacedFragments && limits.congestionControl, identity: stream.identity ?? null, ...(stream.identityError ? { identityError: stream.identityError } : {}) });
    if (resumed) {
      stream.stats.resumes += 1;
      notifyState(room, stream);
      if (subscribersOf(room, stream.id) > 0) requestKeyframe(stream);
    } else broadcastStreams(room);

    ws.on("message", (data, isBinary) => {
      if (stream.ws !== ws) return; // socket substituído por uma retomada: nada dele passa
      ws.lastSeen = now();
      if (isBinary) {
        if (data.length >= HEADER_BYTES && data[0] === AUDIO_VERSION) {
          if (data.readUInt16LE(2) !== stream.id) return ws.close(4000, "wrong_stream");
          if (stream.net) stream.net.bytes += data.length; // o ACK da subida conta TODOS os bytes (vídeo + áudio)
          forwardAudio(room, stream, data);
          return fastPublisherAck(stream);
        }
        if (data[0] === FRAGMENT_VERSION && data.length > FRAGMENT_HEADER_BYTES && limits.pacedFragments) {
          // D6 (c): pedaço de um quadro da subida. Remonta em ordem; pedaço fora de ordem descarta o quadro inteiro.
          if (stream.net) stream.net.bytes += data.length;
          const index = data.readUInt16LE(2);
          const id = data.readUInt32LE(4);
          if (ws.frag && now() - ws.frag.at > limits.fragmentMaxAgeMs) {
            ws.frag = null; // expirado
            stream.stats.fragmentsDiscarded = (stream.stats.fragmentsDiscarded ?? 0) + 1;
          }
          if (index === 0) {
            if (ws.frag) stream.stats.fragmentsDiscarded = (stream.stats.fragmentsDiscarded ?? 0) + 1; // o anterior não terminou
            ws.frag = { id, next: 0, parts: [], size: 0, at: now() };
          }
          const f = ws.frag;
          if (!f || f.id !== id || f.next !== index || f.size + data.length > limits.maxMessageBytes) {
            ws.frag = null;
            stream.stats.fragmentsDiscarded = (stream.stats.fragmentsDiscarded ?? 0) + 1;
            return null;
          }
          f.parts.push(data.subarray(FRAGMENT_HEADER_BYTES));
          f.size += data.length - FRAGMENT_HEADER_BYTES;
          f.next += 1;
          if ((data[1] & 1) === 0) return void fastPublisherAck(stream);
          ws.frag = null;
          const whole = Buffer.concat(f.parts, f.size);
          if (whole.length < HEADER_BYTES || whole[0] !== FRAME_VERSION) return ws.close(4000, "invalid_frame");
          if (whole.readUInt16LE(2) !== stream.id) return ws.close(4000, "wrong_stream");
          stream.stats.fragmentedIn = (stream.stats.fragmentedIn ?? 0) + 1;
          notePublisherFrame(stream, whole, true);
          return forward(room, stream, whole);
        }
        if (data.length < HEADER_BYTES || data[0] !== FRAME_VERSION) return ws.close(4000, "invalid_frame");
        if (ws.frag) {
          ws.frag = null; // quadro inteiro no meio de um em pedaços: o incompleto nunca é repassado
          stream.stats.fragmentsDiscarded = (stream.stats.fragmentsDiscarded ?? 0) + 1;
        }
        // O id no cabeçalho precisa ser o desta conexão: ninguém injeta quadros em outra transmissão.
        if (data.readUInt16LE(2) !== stream.id) return ws.close(4000, "wrong_stream");
        notePublisherFrame(stream, data);
        forward(room, stream, data);
        return fastPublisherAck(stream);
      }
      const message = parseControl(ws, data);
      if (!message) return;
      if (message.type === "ping" && typeof message.t0 === "number") return sendJson(ws, { type: "pong", t0: message.t0, server: now() });
      if (message.type === "config" && typeof message.config === "object" && message.config) {
        const { codec, codedWidth, codedHeight, svc } = message.config;
        if (typeof codec !== "string" || !/^(vp8|vp09\.[0-9.]+)$/.test(codec) || !Number.isInteger(codedWidth) || !Number.isInteger(codedHeight)) return;
        if (codedWidth > 3840 || codedHeight > 2160) return;
        stream.config = { codec, codedWidth, codedHeight, svc: svc === "L1T3" || svc === "L1T2" ? svc : null };
        for (const viewer of room.viewers) viewer.subs.get(stream.id) && (viewer.subs.get(stream.id).needsKey = true);
        // Inscritos esperam um quadro-chave com a nova configuração: pede já, em vez de esperar o periódico.
        if (subscribersOf(room, stream.id) > 0) requestKeyframe(stream);
        broadcastStreams(room);
      }
      if (message.type === "metrics" && typeof message.m === "object" && message.m) {
        stream.client = { at: now(), m: sanitizeMetrics(PUBLISHER_METRICS, message.m) }; // só para o painel
        return;
      }
      if (message.type === "audio_config") {
        const parsed = parseAudioConfig(message);
        if (!parsed) return; // inválida: ignorada (não derruba a transmissão de vídeo)
        const previous = stream.audio.sources;
        stream.audio.sources = Object.fromEntries(Object.entries(parsed).map(([name, cfg]) => [name, { ...cfg, state: previous[name]?.state ?? "live" }]));
        if (JSON.stringify(describeAudio({ ...stream, audio: { sources: previous } })) !== JSON.stringify(describeAudio(stream))) broadcastStreams(room);
        return;
      }
      if (message.type === "audio_state") {
        const src = stream.audio.sources[message.source];
        if (!src || !AUDIO_STATES.has(message.state) || src.state === message.state) return;
        src.state = message.state;
        broadcastStreams(room);
        return;
      }
      if (message.type === "quality" && typeof message.quality === "object" && message.quality) {
        const q = message.quality;
        if (!RUNGS.has(q.rung) || !QUALITY_STATES.has(q.state)) return;
        const next = {
          rung: q.rung,
          ceiling: RUNGS.has(q.ceiling) ? q.ceiling : q.rung,
          fps: Number.isFinite(q.fps) ? Math.round(q.fps) : null,
          bitrate: Number.isFinite(q.bitrate) ? Math.round(q.bitrate) : null,
          state: q.state,
          reason: q.reason === "rede" || q.reason === "cpu" ? q.reason : null,
        };
        const changed = !stream.quality || stream.quality.rung !== next.rung || stream.quality.state !== next.state || stream.quality.reason !== next.reason;
        stream.quality = next;
        if (changed) broadcastStreams(room); // só nas mudanças (o bitrate exato o espectador mede sozinho)
      }
    });
    ws.on("close", (code) => {
      if (stream.ws !== ws) return; // socket antigo, já substituído
      stream.ws = null;
      // "Encerrar" (1000) ou recusa do próprio servidor (4xxx: quadro inválido, id falso…): fim imediato.
      // Qualquer outra coisa (queda, aba fechada sem aviso, inatividade): "reconectando" por
      // publisherGraceMs, guardando id, cartão e vaga.
      if (code === 1000 || code >= 4000) return endStream(room, stream);
      stream.state = "reconnecting";
      stream.stats.drops += 1;
      for (const viewer of room.viewers) {
        const sub = viewer.subs.get(stream.id);
        if (sub) sub.needsKey = true;
      }
      notifyState(room, stream);
      stream.graceTimer = setTimeout(() => endStream(room, stream), limits.publisherGraceMs);
      stream.graceTimer.unref?.();
    });
  }

  function onPublisher(ws, name, params, grant = null) {
    const room = getRoom(name, false);
    if (!room || !sameSecret(params.get("key") ?? "", room.publishKey)) return ws.close(4003, "invalid_publish_key");
    // Retomada: o mesmo transmissor voltando (token próprio da transmissão, só ele o recebeu).
    const resume = params.get("resume") ?? "";
    const resumed = resume ? [...room.streams.values()].find((s) => sameSecret(resume, s.resume)) : null;
    if (resumed) return attach(room, resumed, ws, true);
    if (room.streams.size >= limits.maxStreamsPerRoom) return ws.close(4009, "too_many_streams");
    const owner = params.get("owner") ?? "";
    const stream = {
      id: room.nextStreamId,
      ws: null,
      resume: newId(16),
      state: "live",
      graceTimer: null,
      name: sanitizeName(params.get("name")),
      owner: OWNER_TAG.test(owner) ? owner : null,
      config: null,
      lastKeyRequest: 0,
      startedAt: now(),
      stats: { in: 0, out: 0, dropped: 0, droppedWindow: 0, thinned: 0, bytesIn: 0, bytesOut: 0, drops: 0, resumes: 0 },
      audio: { sources: {}, stats: {}, rate: {} }, // Phase D · D1: metadados, contadores e limite de taxa por fonte
      quality: null,
      // ID2: a identidade verificada vem da autorização de uso único (nunca do que a página diz). A retomada a mantém.
      identity: grant ? identity.consumeGrant(grant, name) : null,
    };
    if (grant && !stream.identity) stream.identityError = "grant_invalid"; // a transmissão segue, sem verificação
    // Próximo id livre (não reaproveita um id que ainda está na sala, nem em "reconectando").
    do room.nextStreamId = (room.nextStreamId % 65_535) + 1;
    while (room.streams.has(room.nextStreamId));
    room.streams.set(stream.id, stream);
    attach(room, stream, ws, false);
  }

  /** Limite simples por conexão: no máximo `max` eventos por minuto. */
  function allow(ws, key, max) {
    const at = now();
    const list = ((ws.rate ??= {})[key] ??= []);
    while (list.length && at - list[0] > 60_000) list.shift();
    if (list.length >= max) return false;
    list.push(at);
    return true;
  }

  /**
   * ID1: `{type:'auth', code}` → troca e validação no Discord (identity.mjs). A identidade fica só nesta conexão.
   * O access token volta UMA vez a esta página (para o SDK listar participantes) e não é guardado aqui.
   */
  async function onAuth(ws, room, message) {
    if (!identity.enabled) return sendJson(ws, { type: "auth_result", ok: false, reason: "identity_disabled" });
    if (!allow(ws, "auth", IDENTITY_LIMITS.authPerMinute)) return sendJson(ws, { type: "auth_result", ok: false, reason: "too_many_attempts" });
    try {
      const { user, accessToken } = await identity.exchange(message.code);
      if (ws.readyState !== WebSocket.OPEN) return null;
      ws.identity = user;
      // Saiu e entrou de novo: atualiza nome e avatar das transmissões desta pessoa (sem duplicar cartões).
      let changed = false;
      for (const stream of room.streams.values()) {
        if (stream.identity?.id === user.id && JSON.stringify(stream.identity) !== JSON.stringify(user)) {
          stream.identity = user;
          changed = true;
        }
      }
      if (changed) broadcastStreams(room);
      return sendJson(ws, { type: "auth_result", ok: true, user, accessToken });
    } catch (error) {
      const e = error instanceof IdentityError ? error : new IdentityError("internal_error");
      return sendJson(ws, { type: "auth_result", ok: false, reason: e.reason, ...(e.retryAfterMs ? { retryAfterMs: e.retryAfterMs } : {}) });
    }
  }

  /** ID2: autorização de uso único para a página externa de transmissão (só para espectador identificado). */
  function onShareGrant(ws, roomName) {
    if (!ws.identity) return sendJson(ws, { type: "share_grant", ok: false, reason: "not_identified" });
    if (!allow(ws, "grant", IDENTITY_LIMITS.grantsPerMinute)) return sendJson(ws, { type: "share_grant", ok: false, reason: "too_many_grants" });
    const grant = identity.createGrant(roomName, ws.identity);
    if (!grant) return sendJson(ws, { type: "share_grant", ok: false, reason: "unavailable" });
    return sendJson(ws, { type: "share_grant", ok: true, grant: grant.token, expiresInMs: grant.expiresInMs });
  }

  function parseControl(ws, data) {
    if (data.length > limits.maxControlBytes) {
      ws.close(4000, "control_too_large");
      return null;
    }
    try {
      const message = JSON.parse(data.toString("utf8"));
      return message && typeof message === "object" ? message : null;
    } catch {
      ws.close(4000, "invalid_json");
      return null;
    }
  }

  // Queda silenciosa (a rede some sem fechar o TCP): sem mensagens por X ms, derruba o socket. Para o
  // transmissor, isso leva ao estado "reconectando" em segundos, não nos 15–30 s do heartbeat.
  const liveness = setInterval(() => {
    const at = now();
    for (const ws of wss.clients) {
      const idle = ws.role === "publisher" ? limits.publisherIdleMs : limits.viewerIdleMs;
      if (ws.lastSeen && at - ws.lastSeen > idle) ws.terminate();
    }
  }, limits.livenessCheckMs);
  liveness.unref?.();
  const protocolPing = setInterval(() => {
    for (const ws of wss.clients) if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, limits.protocolPingMs);
  protocolPing.unref?.();

  // Painel: um snapshot por segundo (compartilhado por todos os painéis abertos).
  const monitor = createMonitor({ rooms, now });
  const monitorTimer = setInterval(() => monitor.tick(), 1000);
  monitorTimer.unref?.();

  // Fase C: ACKs aos transmissores (a cada tick) e teto de camadas dos espectadores (a cada 2–3 ticks).
  let ccTicks = 0;
  const ccTimer = setInterval(() => {
    if (!limits.congestionControl) return;
    tickPublisherAcks();
    for (const room of rooms.values()) for (const viewer of room.viewers) pumpVideo(viewer); // D6 (c)
    ccTicks += 1;
    if (ccTicks % Math.max(1, Math.round(250 / limits.ccTickMs)) === 0) tickLinks();
  }, limits.ccTickMs);
  ccTimer.unref?.();

  // Heartbeat e limpeza de salas vazias antigas.
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
    for (const [name, room] of rooms) {
      if (room.streams.size === 0 && room.viewers.size === 0 && now() - room.touchedAt > limits.roomTtlMs) rooms.delete(name);
    }
  }, 15_000);
  timer.unref?.();
  /** Encerra tudo: derruba os WebSockets ANTES de fechar o HTTP (senão o close espera para sempre). */
  server.shutdown = () =>
    new Promise((resolve) => {
      clearInterval(timer);
      clearInterval(liveness);
      clearInterval(protocolPing);
      clearInterval(ccTimer);
      clearInterval(monitorTimer);
      monitor.close();
      for (const room of rooms.values()) for (const stream of room.streams.values()) clearTimeout(stream.graceTimer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

  server.rooms = rooms;
  server.monitor = monitor;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.POC_PORT ?? 5190);
  createWsPocServer().listen(port, "127.0.0.1", () => console.log(`[poc-ws] http://127.0.0.1:${port}  (espectador: /   transmissor: /share   WebSocket: /ws)`));
}
