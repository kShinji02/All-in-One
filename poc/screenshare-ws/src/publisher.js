/**
 * Transmissor (Fase B): roda numa ABA DO NAVEGADOR. Captura com getDisplayMedia (só depois do
 * clique), codifica com VideoEncoder (VP8 ou VP9, modo tempo real) e envia os quadros
 * codificados por WebSocket. Sem WebRTC.
 *
 * Fase C — controle de congestionamento (ver CONGESTIONAMENTO.md):
 * - portão ANTES de codificar: se os bytes em trânsito até o servidor (medidos pelo ACK do servidor, incluindo
 *   buffers do SO/túnel/proxy) passarem de ~250 ms de dados, o quadro não é codificado (sem forçar quadro-chave);
 * - bitrate adaptativo e escada de resolução/FPS (src/cc.js), só pela subida e pela CPU DESTE transmissor;
 * - VP8/VP9 com camadas temporais (L1T3), para o servidor poder reduzir o FPS de cada espectador sozinho.
 * `?cc=0` desliga tudo isso (comportamento da Fase B; usado nas comparações dos testes).
 */
import { createAudioSender, createSystemAudioSender, createFakeAudioTrack, MIC_CONSTRAINTS, prepareSystemTrack, SYSTEM_AUDIO_CONSTRAINTS } from './audio/system-audio.js';
import { createTimebase } from './audio/timebase.js';
import { createRateController, LADDER } from './cc.js';
import { createServerClock, getConfig, packFrame, report, startPings, wsUrl } from './common.js';

const $ = (id) => document.getElementById(id);
const hash = new URLSearchParams(location.hash.slice(1));
const room = hash.get('room') ?? '';
const key = hash.get('key') ?? '';
const owner = hash.get('owner') ?? ''; // marca do espectador que abriu este link (reconhece a própria transmissão)
// ID2: autorização de uso único vinda da Activity (no FRAGMENTO: não vai em requisições HTTP nem em Referer).
let grant = hash.get('grant') ?? null;
// Autorização extra (uso único) para a segunda transmissão da mesma pessoa (tela + câmera).
let extraGrant = hash.get('grant2') ?? null;
if (grant || extraGrant) {
  // Uso único: some da barra de endereço (a chave da sala continua no fragmento, que nunca sai do navegador).
  hash.delete('grant');
  hash.delete('grant2');
  history.replaceState(null, '', `${location.pathname}${location.search}#${hash}`);
}
// Nome: o do Discord (vindo da Activity) ou o último digitado neste navegador; sem precisar digitar toda vez.
const NAME_KEY = 'aio-telas-nome';
const discordName = hash.get('nome')?.trim().slice(0, 32) || null;
function savedName() {
  try {
    return localStorage.getItem(NAME_KEY);
  } catch {
    return null;
  }
}
function rememberName(value) {
  try {
    if (value && value !== 'Participante') localStorage.setItem(NAME_KEY, value);
  } catch {
    /* navegador sem armazenamento: só não lembra */
  }
}
// O nome que a pessoa digitou antes vale como apelido; sem ele, usa o nome do Discord.
$('name').value = savedName() ?? discordName ?? 'Participante';
const search = new URLSearchParams(location.search);
const fake = search.has('fake'); // testes: fonte sintética, sem permissão
const ccOff = search.get('cc') === '0';
// Navegador, para a evidência dos testes manuais (o Brave se apresenta como Chrome; tem `navigator.brave`).
const BROWSER = navigator.brave ? 'brave' : /Edg\//.test(navigator.userAgent) ? 'edge' : /Chrome\//.test(navigator.userAgent) ? 'chrome' : 'outro';
const fakeAudio = search.has('fakeaudio'); // testes: áudio estéreo sintético (440 Hz / 880 Hz), sem captura real
// Testes (D4): "claquete" sintética — um quadro branco e um bipe de 1 kHz no MESMO instante, a cada 2 s.
const claquete = search.has('claquete');
export const CLAQUETE_MS = 2000;

/** Qualidade máxima escolhida = degrau inicial (e teto) da escada adaptativa. */
export const PRESETS = Object.fromEntries(LADDER.map((r) => [r.id, { ...r, bitrate: r.max }]));
const NET_MIN_WINDOW = 64 * 1024;
const NET_TARGET_MS = 250;
const NET_TARGET_AUDIO_MS = 120; // D6: com áudio na transmissão
const CC_MAX_WS_BUFFERED = 512 * 1024;
/**
 * Phase D · D6 (c) — subida em pedaços CADENCIADOS (com áudio na transmissão e o servidor anunciando `fragments`):
 * o vídeo codificado vai para uma fila e sai em pedaços de até 16 KB só enquanto o que está em trânsito cabe na
 * janela da cadência; o áudio não entra na fila e passa entre os pedaços. Mesmo formato v4 do servidor → espectador.
 */
const FRAGMENT_VERSION = 4;
const FRAGMENT_HEADER_BYTES = 8;
const FRAGMENT_BYTES = 16 * 1024;
const PACE_HEADROOM = 1.25;
const PACE_MIN_WINDOW = 32 * 1024;
const PACE_MAX_RTT_MS = 100;
const ACK_INTERVAL_MS = 25; // com áudio, o servidor confirma a subida a cada 25 ms (`paceAckMs`)

function audioLive(s) {
  return s.audio?.state === 'live' || s.mic?.sender.state === 'live';
}
function pacedUp(s) {
  return Boolean(s.cc && s.fragments && s.net.ackSeen && audioLive(s));
}
/** Janela da cadência da subida: vazão entregue × folga × (ACK + RTT, com teto), com piso. */
function paceWindowUp(s) {
  const rtt = Math.min(s.clock.rtt ?? 50, PACE_MAX_RTT_MS);
  return Math.max(PACE_MIN_WINDOW, s.net.rate * PACE_HEADROOM * ((ACK_INTERVAL_MS + rtt + 10) / 1000));
}
/** Manda o vídeo da fila enquanto cabe na janela (o 1º pedaço sai sempre que nada está em trânsito). */
function pumpUp(s) {
  const q = s.vq;
  if (!q?.length || s.ws?.readyState !== WebSocket.OPEN) return;
  const window = pacedUp(s) ? paceWindowUp(s) : Infinity; // sem áudio: esvazia a fila e volta ao envio direto
  while (q.length) {
    const item = q[0];
    const left = item.data.byteLength - item.off;
    const len = Math.min(FRAGMENT_BYTES, left);
    const whole = item.off === 0 && len === left;
    const size = whole ? len : len + FRAGMENT_HEADER_BYTES;
    const inflight = s.net.sent - s.net.acked;
    if (inflight > 0 && inflight + size > window) break;
    let out = item.data;
    if (!whole) {
      out = new Uint8Array(size);
      const view = new DataView(out.buffer);
      view.setUint8(0, FRAGMENT_VERSION);
      view.setUint8(1, item.off + len === item.data.byteLength ? 1 : 0);
      view.setUint16(2, item.index, true);
      view.setUint32(4, item.id, true);
      out.set(item.data.subarray(item.off, item.off + len), FRAGMENT_HEADER_BYTES);
      item.index += 1;
      s.stats.fragments = (s.stats.fragments ?? 0) + 1;
    }
    s.ws.send(out);
    s.net.sent += size;
    item.off += len;
    s.vqBytes -= len;
    if (item.off >= item.data.byteLength) q.shift();
  }
}
export const CODECS = { vp8: 'vp8', vp9: 'vp09.00.10.08' };
const KEYFRAME_INTERVAL_MS = 3000;
const KEYFRAME_INTERVAL_AUDIO_LIMITED_MS = 10_000; // D6
const MAX_ENCODE_QUEUE = 2;
const MAX_WS_BUFFERED = 1_000_000;
// Espera curta no começo: precisa caber em várias tentativas dentro da janela de tolerância do servidor (5 s).
const RECONNECT = { baseMs: 500, maxMs: 4000, maxAttempts: 12 };

let session = null;

function setStatus(text, tone = '') {
  $('status').textContent = text;
  $('status').dataset.tone = tone;
}

/** Fonte sintética (testes): VideoFrames gerados de um OffscreenCanvas, num ritmo fixo. */
function fakeSource(preset, onFrame) {
  const canvas = new OffscreenCanvas(preset.width, preset.height);
  const ctx = canvas.getContext('2d');
  let n = 0;
  const t0 = performance.now();
  // O ritmo vem de um Worker: abas em segundo plano reduzem os temporizadores da página a 1 por
  // segundo, o que derrubaria o FPS da fonte sintética (a captura real não depende de temporizador).
  const worker = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${1000 / preset.fps});`], { type: 'text/javascript' })));
  let lastSlot = -1;
  worker.onmessage = () => {
    n += 1;
    const now = performance.now();
    const slot = Math.floor(now / CLAQUETE_MS);
    if (claquete && slot !== lastSlot) {
      // Claquete: o 1º quadro depois da fronteira de 2 s é todo branco (o bipe do áudio começa na mesma fronteira).
      lastSlot = slot;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, preset.width, preset.height);
      onFrame(new VideoFrame(canvas, { timestamp: Math.round(slot * CLAQUETE_MS * 1000) }));
      return;
    }
    ctx.fillStyle = `hsl(${(n * 2) % 360} 55% 28%)`;
    ctx.fillRect(0, 0, preset.width, preset.height);
    // Conteúdo com movimento e texto, para o codificador ter trabalho de verdade.
    for (let i = 0; i < 40; i += 1) {
      ctx.fillStyle = `hsl(${(i * 37 + n * 3) % 360} 70% 55%)`;
      ctx.fillRect((i * 97 + n * 9) % preset.width, (i * 53 + n * 4) % preset.height, 80, 50);
    }
    ctx.fillStyle = '#fff';
    ctx.font = `${Math.round(preset.height / 14)}px monospace`;
    ctx.fillText(`PoC WS ${new Date().toISOString().slice(11, 23)} #${n}`, 40, preset.height / 8);
    // Timestamp no relógio da página (como o áudio capturado): a base de tempo usa o próprio carimbo.
    onFrame(new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) }));
  };
  return () => worker.terminate();
}

/** Fonte real: lê os quadros do track capturado (MediaStreamTrackProcessor, Chromium). */
function trackSource(track, onFrame) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let stopped = false;
  (async () => {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) break;
      onFrame(value);
    }
  })().catch(() => undefined);
  return () => {
    stopped = true;
    reader.cancel().catch(() => undefined);
  };
}

async function supportedCodecs(preset) {
  const result = {};
  for (const [name, codec] of Object.entries(CODECS)) {
    const { supported } = await VideoEncoder.isConfigSupported({ codec, width: preset.width, height: preset.height, bitrate: preset.bitrate, framerate: preset.fps, latencyMode: 'realtime' }).catch(() => ({ supported: false }));
    result[name] = Boolean(supported);
  }
  return result;
}

async function start() {
  if (!room || !key) return setStatus('Link incompleto: abra este endereço pelo botão da Activity.', 'error');
  if (typeof VideoEncoder !== 'function') return setStatus('Este navegador não tem WebCodecs (VideoEncoder). Use Chrome, Edge ou Brave atualizados.', 'error');
  const preset = PRESETS[$('preset').value];
  const codecName = $('codec').value;
  const codecs = await supportedCodecs(preset);
  if (!codecs[codecName]) return setStatus(`O codificador ${codecName.toUpperCase()} não está disponível neste navegador.`, 'error');
  // Camadas temporais (L1T3): o servidor pode mandar 30, 15 ou 7,5 fps a cada espectador sem novo pedido ao transmissor.
  const svcCheck = ccOff
    ? { supported: false }
    : await VideoEncoder.isConfigSupported({ codec: CODECS[codecName], width: preset.width, height: preset.height, bitrate: preset.bitrate, framerate: preset.fps, latencyMode: 'realtime', scalabilityMode: 'L1T3' }).catch(() => ({ supported: false }));

  $('start').disabled = true;
  if ($('source')) $('source').disabled = true;
  let stream = null;
  const camera = !fake && $('source')?.value === 'camera';
  // Phase D · D2: áudio do sistema (aba, janela ou tela inteira), só se a pessoa marcou. Sem os tratamentos de voz
  // e em estéreo (a D0 mediu que o padrão vinha mono e com eco/ruído/ganho ligados).
  const wantAudio = !camera && (Boolean($('audio')?.checked) || fakeAudio);
  let audioTrack = null;
  try {
    if (camera) {
      // Câmera: só vídeo (a voz vai pela chamada do Discord), na qualidade máxima escolhida.
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.fps, max: preset.fps } },
        audio: false,
      });
      $('preview').srcObject = stream;
    } else if (!fake) {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.fps, max: preset.fps } },
        audio: wantAudio ? { ...SYSTEM_AUDIO_CONSTRAINTS, suppressLocalAudioPlayback: false } : false,
        // Janela: só o som do programa daquela janela (o Discord fica de fora), onde o navegador suporta. Tela
        // inteira: o Windows só entrega o som do sistema todo (inclusive as vozes do Discord); avisamos abaixo.
        ...(wantAudio ? { systemAudio: 'include', windowAudio: 'window' } : {}),
        selfBrowserSurface: 'exclude',
      });
      $('preview').srcObject = stream;
      audioTrack = stream.getAudioTracks()[0] ?? null;
    } else if (fakeAudio) {
      audioTrack = (await createFakeAudioTrack({ claqueteMs: claquete ? CLAQUETE_MS : 0 })).track;
    }
  } catch (error) {
    $('start').disabled = false;
    if ($('source')) $('source').disabled = false;
    report({ role: 'publisher', event: 'capture_failed', error: error?.name ?? 'erro' });
    if (camera) {
      const reason = error?.name === 'NotAllowedError' ? 'a permissão da câmera foi negada' : error?.name === 'NotFoundError' ? 'nenhuma câmera encontrada' : error?.name === 'NotReadableError' ? 'a câmera está em uso por outro programa' : (error?.message ?? 'erro');
      return setStatus(`Não deu para ligar a câmera: ${reason}.`, 'error');
    }
    return setStatus(error?.name === 'NotAllowedError' ? 'A captura foi cancelada ou não foi permitida.' : `Falha na captura: ${error?.message ?? error}`, 'error');
  }

  const clock = createServerClock();
  const name = ($('name').value || 'Participante').slice(0, 32);
  rememberName(name);
  const s = {
    ws: null, attempt: 0, clock, stream, preset, codec: CODECS[codecName], stopSource: null, stopPings: null, encoder: null, seq: 0, streamId: 0, forceKey: true, lastKeyAt: 0, nextDue: 0, captureTimes: new Map(),
    stats: { captured: 0, encodeIn: 0, encoded: 0, sent: 0, bytes: 0, dropped: 0, skippedNet: 0, skippedCpu: 0, keyframes: 0, rungChanges: 0, bitrateChanges: 0 },
    viewers: 0,
    svc: svcCheck.supported ? 'L1T3' : null,
    cc: ccOff ? null : createRateController({ ceilingId: $('preset').value, now: performance.now() }),
    // Subida desta conexão: bytes enviados × confirmados pelo servidor; janela do controle.
    net: { sent: 0, acked: 0, ackSeen: false, ackAt: 0, rate: 0, queueMs: null, gated: 0, cpuSkips: 0, due: 0 },
    vq: [], vqBytes: 0, fragSeq: 0, fragments: false, // D6 (c): fila cadenciada da subida
    lastState: null,
    lastQualityAt: 0,
    videoTimebase: createTimebase(),
  };
  s.current = { rung: s.cc?.rung ?? preset, bitrate: s.cc?.target ?? preset.bitrate };
  session = s;

  /* ---------------- Phase D · D2: áudio do sistema ---------------- */
  s.audioWanted = wantAudio;
  s.audioSurface = camera ? 'camera' : stream?.getVideoTracks()[0]?.getSettings().displaySurface ?? (fake ? 'sintético' : null);
  // As fontes de áudio desta transmissão (sistema e, na D5, microfone): a configuração vai junta; o estado, por fonte.
  const sendAudioState = () => {
    if (s.ws?.readyState !== WebSocket.OPEN || !s.streamId) return;
    const senders = [s.audio, s.mic?.sender].filter((x) => x?.config);
    if (!senders.length) return;
    s.ws.send(JSON.stringify({ type: 'audio_config', sources: senders.map((x) => ({ source: x.source, ...x.config })) }));
    for (const x of senders) s.ws.send(JSON.stringify({ type: 'audio_state', source: x.source, state: x === s.mic?.sender && s.mic.lost ? 'unavailable' : x.state === 'starting' ? 'live' : x.state }));
  };
  s.sendAudioState = sendAudioState;
  renderMic(s);
  if (audioTrack) {
    s.audioTrack = audioTrack;
    s.audioPrep = fake ? { processingOff: null, after: audioTrack.getSettings(), applyConstraints: 'sintético' } : await prepareSystemTrack(audioTrack);
    s.audio = createSystemAudioSender({
      track: audioTrack,
      clock,
      streamId: () => s.streamId,
      // Não passa pelo portão do vídeo; só recusa se a fila do WebSocket já estiver grande (contrato da D1).
      send: (packet) => {
        if (s.ws?.readyState !== WebSocket.OPEN || !s.streamId) return 'offline';
        if (s.ws.bufferedAmount > 1_000_000) return 'buffered';
        s.ws.send(packet);
        s.net.sent += packet.byteLength; // o servidor conta estes bytes no ACK da subida
        return 'sent';
      },
      onConfig: () => sendAudioState(),
      onState: (state, detail) => {
        if (s.ws?.readyState === WebSocket.OPEN && s.streamId && s.audio?.config) s.ws.send(JSON.stringify({ type: 'audio_state', source: 'system', state }));
        renderAudio(s, detail);
      },
    });
  }
  renderAudio(s);
  const encoderConfig = () => ({
    codec: s.codec,
    width: s.current.rung.width,
    height: s.current.rung.height,
    bitrate: s.current.bitrate,
    framerate: s.current.rung.fps,
    latencyMode: 'realtime',
    bitrateMode: 'variable',
    hardwareAcceleration: 'no-preference',
    ...(s.svc ? { scalabilityMode: s.svc } : {}),
  });
  const sendConfig = () =>
    s.ws?.readyState === WebSocket.OPEN && s.ws.send(JSON.stringify({ type: 'config', config: { codec: s.codec, codedWidth: s.current.rung.width, codedHeight: s.current.rung.height, svc: s.svc } }));
  s.sendQuality = (t = performance.now()) => {
    if (!s.cc || s.ws?.readyState !== WebSocket.OPEN || !s.streamId) return;
    s.lastQualityAt = t;
    s.lastState = s.cc.state(t);
    s.ws.send(JSON.stringify({ type: 'quality', quality: { rung: s.cc.rung.id, ceiling: s.cc.ceiling.id, fps: s.cc.rung.fps, bitrate: s.cc.target, state: s.lastState, reason: s.cc.reason } }));
  };
  /** Aplica a decisão do controle: só bitrate (sem quadro-chave, medido) ou degrau novo (com quadro-chave). */
  s.apply = ({ rungChanged }) => {
    if (s.encoder.state !== 'configured') return;
    const next = { rung: s.cc.rung, bitrate: s.cc.target };
    if (!rungChanged && Math.abs(next.bitrate - s.current.bitrate) < s.current.bitrate * 0.03) return;
    s.current = next;
    s.encoder.configure(encoderConfig());
    if (rungChanged) {
      s.stats.rungChanges += 1;
      s.forceKey = true;
      s.nextDue = 0;
      sendConfig();
    } else s.stats.bitrateChanges += 1;
  };

  s.encoder = new VideoEncoder({
    output: (chunk, meta) => {
      s.stats.encoded += 1;
      const data = new ArrayBuffer(chunk.byteLength);
      chunk.copyTo(data);
      const captureMs = s.captureTimes.get(chunk.timestamp) ?? clock.now();
      s.captureTimes.delete(chunk.timestamp);
      if (s.ws?.readyState !== WebSocket.OPEN || !s.streamId) return;
      const packed = packFrame({ stream: s.streamId, key: chunk.type === 'key', layer: meta?.svc?.temporalLayerId ?? 0, seq: (s.seq += 1), captureMs, timestampUs: chunk.timestamp, data });
      if (s.vq.length || pacedUp(s)) {
        s.vq.push({ data: packed, off: 0, index: 0, id: (s.fragSeq = (s.fragSeq + 1) >>> 0) });
        s.vqBytes += packed.byteLength;
        pumpUp(s);
      } else {
        s.ws.send(packed);
        s.net.sent += packed.byteLength;
      }
      s.stats.sent += 1;
      s.stats.bytes += chunk.byteLength;
      if (chunk.type === 'key') s.stats.keyframes += 1;
    },
    error: (error) => {
      report({ role: 'publisher', event: 'encoder_error', error: error?.message ?? 'erro' });
      setStatus(`Erro no codificador: ${error?.message ?? error}`, 'error');
      stop();
    },
  });
  s.encoder.configure(encoderConfig());

  const onFrame = (frame) => {
    s.stats.captured += 1; // quadros entregues pela fonte (captura real ou sintética)
    const at = performance.now();
    // Ritmo por agenda: aceita o quadro a partir do horário previsto (com tolerância de 25%),
    // então pequenas variações da fonte não viram descartes; fontes mais rápidas são reduzidas ao FPS alvo.
    const interval = 1000 / s.current.rung.fps;
    const tooSoon = at < s.nextDue - interval * 0.25;
    const connected = s.ws?.readyState === WebSocket.OPEN && s.streamId > 0;
    if (s.cc) {
      if (tooSoon || !connected || s.encoder.state !== 'configured') {
        frame.close();
        return;
      }
      s.nextDue = Math.max(s.nextDue + interval, at - interval);
      s.net.due += 1;
      // Portão antes de codificar: o que não couber na janela da subida (≈250 ms de dados) nem é codificado.
      // O decodificador nunca viu esse quadro, então NÃO é preciso quadro-chave (evita a espiral de quadros-chave).
      const inflight = s.net.ackSeen ? s.net.sent - s.net.acked + s.vqBytes : 0; // D6 (c): a fila cadenciada conta
      // Janela = "cano" (o que está a caminho só porque o ACK leva RTT + 100 ms para voltar) + ~250 ms de fila.
      // Sem o cano, um RTT alto pareceria congestionamento e baixaria a qualidade à toa.
      const pipeMs = (clock.rtt ?? 50) + 120;
      // D6: com áudio na transmissão, a janela usa a vazão ENTREGUE quando ela está abaixo do alvo. Numa queda brusca
      // de banda, a janela pelo alvo deixava a fila do vídeo chegar a ~1,7× os 250 ms (medido: 490 ms), e o áudio, que
      // vai no mesmo TCP, esperava atrás (cortes). Sem áudio, nada muda (comportamento da Fase C).
      const audioOn = audioLive(s);
      const rateBps = audioOn && s.net.rate > 0 ? Math.min(s.current.bitrate, s.net.rate * 8) : s.current.bitrate;
      // …e a fila-alvo do vídeo cai de 250 para 120 ms: o áudio espera atrás de no máximo isso quando o controle sonda
      // acima da capacidade (medido a 1,5 Mbps: com 250 ms, 4 cortes de áudio por minuto).
      const window = Math.max(NET_MIN_WINDOW, (rateBps / 8) * ((pipeMs + (audioOn ? NET_TARGET_AUDIO_MS : NET_TARGET_MS)) / 1000));
      const netBusy = inflight > window || s.ws.bufferedAmount > CC_MAX_WS_BUFFERED;
      const cpuBusy = s.encoder.encodeQueueSize > MAX_ENCODE_QUEUE;
      if (netBusy || cpuBusy) {
        s.stats.dropped += 1;
        if (netBusy) (s.stats.skippedNet += 1), (s.net.gated += 1);
        else (s.stats.skippedCpu += 1), (s.net.cpuSkips += 1);
        frame.close();
        return;
      }
    } else {
      const congested = connected && (s.encoder.encodeQueueSize > MAX_ENCODE_QUEUE || s.ws.bufferedAmount > MAX_WS_BUFFERED);
      if (tooSoon || congested || !connected || s.encoder.state !== 'configured') {
        if (congested) {
          s.stats.dropped += 1;
          s.forceKey = true; // Fase B: depois de descartar, recomeça por um quadro-chave
        }
        frame.close();
        return;
      }
      s.nextDue = Math.max(s.nextDue + interval, at - interval);
    }
    // D6: quadro-chave periódico (a rede de segurança; os pedidos do servidor continuam valendo na hora) fica a cada
    // 10 s quando há áudio e a subida não está estável: cada quadro-chave de 60–80 KB segurava o áudio ~400 ms a 1,5 Mbps.
    const audioOn = s.audio?.state === 'live' || s.mic?.sender.state === 'live';
    const keyInterval = audioOn && s.lastState && s.lastState !== 'stable' ? KEYFRAME_INTERVAL_AUDIO_LIMITED_MS : KEYFRAME_INTERVAL_MS;
    const keyFrame = s.forceKey || at - s.lastKeyAt > keyInterval;
    if (keyFrame) {
      s.forceKey = false;
      s.lastKeyAt = at;
    }
    // D4 (plano, 5.1): o instante de captura vem do timestamp da trilha + base de tempo própria (envelope inferior),
    // o mesmo método do áudio, para os dois terem o mesmo erro sistemático.
    s.videoTimebase.observe(frame.timestamp, at);
    const capturePerf = s.videoTimebase.toPerfMs(frame.timestamp);
    s.captureTimes.set(frame.timestamp, capturePerf === null ? clock.now() : clock.toServerMs(capturePerf));
    if (s.captureTimes.size > 120) s.captureTimes.delete(s.captureTimes.keys().next().value);
    s.encoder.encode(frame, { keyFrame });
    s.stats.encodeIn += 1;
    frame.close();
  };

  /** Liga (ou religa) o WebSocket. A captura e o codificador continuam durante uma queda. */
  const connectWs = () => {
    // `resume`: depois de uma queda, pede ao servidor a MESMA transmissão (mesmo id, mesmo cartão), se ainda
    // estiver dentro da janela de tolerância. Fora dela, o servidor cria uma transmissão nova.
    // ID2: na URL só a sala e o papel; a chave, o token de retomada e a autorização vão na 1ª mensagem (`hello`).
    const ws = new WebSocket(wsUrl({ room, role: 'publisher' }));
    ws.binaryType = 'arraybuffer';
    s.ws = ws;
    s.streamId = 0;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', key, owner, name, ...(s.resume ? { resume: s.resume } : {}), ...(!s.resume && grant ? { grant } : {}) }));
      grant = null; // uso único: uma transmissão nova precisa de autorização nova
      s.stopPings?.();
      s.stopPings = startPings(ws, clock);
    };
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'pong') clock.onPong(message);
      if (message.type === 'welcome' && Number.isInteger(message.stream)) {
        s.streamId = message.stream;
        s.resume = typeof message.resume === 'string' ? message.resume : null;
        renderIdentity(message.identity ?? s.identity ?? null, message.identityError);
        if (message.identity) s.identity = message.identity;
        s.attempt = 0;
        s.forceKey = true; // novos espectadores (ou a mesma sala após queda) começam por quadro-chave
        s.net = { ...s.net, sent: 0, acked: 0, ackSeen: false, ackAt: 0, rate: 0, queueMs: null, tickAt: null, tickAcked: null }; // contadores por conexão
        s.fragments = message.fragments === true; // D6 (c): o servidor aceita vídeo em pedaços v4
        s.vq = []; // o que ficou na fila da conexão anterior é descartado (o quadro-chave acima recomeça a cadeia)
        s.vqBytes = 0;
        sendConfig();
        s.sendQuality();
        s.sendAudioState(); // retomada/reconexão: o servidor precisa da configuração do áudio de novo
        if (!s.stopSource) s.stopSource = fake ? fakeSource(preset, onFrame) : trackSource(stream.getVideoTracks()[0], onFrame);
        $('stop').disabled = false;
        setStatus(`Transmitindo ${$('preset').value} em ${codecName.toUpperCase()} (transmissão #${s.streamId}).`, 'live');
        report({ role: 'publisher', event: 'started', stream: String(s.streamId), preset: $('preset').value, codec: s.codec, width: preset.width, height: preset.height, reconnects: s.reconnects ?? 0 });
      }
      if (message.type === 'keyframe') s.forceKey = true;
      if (message.type === 'ack' && Number.isFinite(message.bytes)) {
        const at = performance.now();
        const bytes = Math.min(message.bytes, s.net.sent);
        if (s.net.ackSeen && at > s.net.ackAt && bytes >= s.net.acked) {
          const sample = ((bytes - s.net.acked) * 1000) / (at - s.net.ackAt);
          s.net.rate = s.net.rate ? s.net.rate * 0.7 + sample * 0.3 : sample; // bytes/s ENTREGUES ao servidor
        }
        s.net.ackSeen = true;
        s.net.acked = Math.max(s.net.acked, bytes);
        s.net.ackAt = at;
        if (Number.isFinite(message.queueMs)) s.net.queueMs = message.queueMs;
        pumpUp(s);
      }
      if (message.type === 'viewers') s.viewers = message.count;
    };
    ws.onclose = (event) => {
      if (session !== s || s.ws !== ws) return;
      s.stopPings?.();
      s.streamId = 0;
      // Recusas definitivas: não adianta tentar de novo.
      if (event.reason === 'too_many_streams' || event.reason === 'invalid_publish_key') {
        setStatus(event.reason === 'too_many_streams' ? 'A sala já tem o máximo de transmissões simultâneas. Tente quando alguém encerrar.' : 'Link de transmissão inválido ou expirado.', 'error');
        return stop();
      }
      // Queda de rede (ex.: túnel oscilou): tenta de novo, com espera crescente e jitter.
      if (s.attempt >= RECONNECT.maxAttempts) {
        setStatus('A conexão com o servidor caiu e não voltou. Clique em Compartilhar tela de novo.', 'error');
        return stop();
      }
      s.attempt += 1;
      s.reconnects = (s.reconnects ?? 0) + 1;
      const cap = Math.min(RECONNECT.maxMs, RECONNECT.baseMs * 2 ** (s.attempt - 1));
      setStatus(`Conexão perdida. Reconectando (${s.attempt} de ${RECONNECT.maxAttempts}); a captura continua.`, 'error');
      setTimeout(() => session === s && connectWs(), cap / 2 + Math.random() * (cap / 2));
    };
  };
  connectWs();
  stream?.getVideoTracks()[0].addEventListener('ended', stop);
}

function stop() {
  const s = session;
  if (!s) return;
  session = null;
  s.stopSource?.();
  s.stopPings?.();
  s.audio?.stop(); // encerra o áudio junto (e a trilha logo abaixo)
  s.audioTrack?.stop();
  stopMic(s, 'transmissão encerrada'); // D5: o microfone também
  if (s.encoder && s.encoder.state !== 'closed') s.encoder.close();
  if (s.ws?.readyState === WebSocket.OPEN) s.ws.close(1000, 'stopped');
  s.stream?.getTracks().forEach((t) => t.stop());
  $('preview').srcObject = null;
  $('start').disabled = false;
  $('stop').disabled = true;
  if ($('source')) $('source').disabled = false;
  if ($('status').dataset.tone === 'live') setStatus('Transmissão encerrada.');
  report({ role: 'publisher', event: 'stopped', framesSent: s.stats.sent, droppedFrames: s.stats.dropped });
  renderAudio(null);
  renderMic(null);
}

/** ID3: quem está transmitindo, segundo o servidor (verificado pelo Discord) — ou "não verificado". */
function renderIdentity(user, error) {
  const el = $('identity');
  if (!el) return;
  if (user) {
    el.textContent = `Transmitindo como ${user.global_name ?? user.username} · ✓ @${user.username} (verificado pelo Discord). O nome acima vira apelido.`;
    el.dataset.state = 'verified';
  } else {
    el.textContent = error === 'grant_invalid' ? 'Não verificado: o link de transmissão expirou ou já foi usado (abra de novo pela Activity para aparecer com o seu nome do Discord).' : 'Não verificado: o nome é o que você digitou.';
    el.dataset.state = 'unverified';
  }
}

/* ------------------------------------------------------------------ *
 * Phase D · D5 — microfone: permissão separada (outro clique), mono 32 kbps com DTX, mudo, troca e desconexão
 * ------------------------------------------------------------------ */
/** Envio dos pacotes do microfone: mesmas regras do áudio do sistema (fora do portão do vídeo; recusa com fila > 1 MB). */
function audioSend(s) {
  return (packet) => {
    if (s.ws?.readyState !== WebSocket.OPEN || !s.streamId) return 'offline';
    if (s.ws.bufferedAmount > 1_000_000) return 'buffered';
    s.ws.send(packet);
    s.net.sent += packet.byteLength;
    return 'sent';
  };
}

async function startMic(s, deviceId = null) {
  let track;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...MIC_CONSTRAINTS, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) } });
    track = stream.getAudioTracks()[0];
  } catch (error) {
    s.micError = error?.name === 'NotAllowedError' ? 'permissão negada' : error?.name === 'NotFoundError' ? 'nenhum microfone encontrado' : error?.name ?? 'erro';
    return renderMic(s);
  }
  if (session !== s) return track.stop(); // a transmissão acabou enquanto o navegador pedia a permissão
  s.micError = null;
  const settings = track.getSettings();
  const sender = createAudioSender({
    track,
    clock: s.clock,
    source: 'mic',
    streamId: () => s.streamId,
    send: audioSend(s),
    onConfig: () => s.sendAudioState(),
    onState: (state) => {
      if (s.ws?.readyState === WebSocket.OPEN && s.streamId && sender.config) s.ws.send(JSON.stringify({ type: 'audio_state', source: 'mic', state: s.mic?.lost ? 'unavailable' : state }));
      renderMic(s);
    },
  });
  s.mic = { track, sender, deviceId: settings.deviceId ?? deviceId, label: track.label, lost: false };
  // Dispositivo desconectado: a trilha termina → 'unavailable' (não 'ended'), com aviso; nunca troca sozinho.
  track.addEventListener('ended', () => {
    if (s.mic?.track !== track) return;
    s.mic.lost = true;
    sender.stop('o microfone foi desconectado');
    // O emissor já avisou "encerrado" (ele também ouve o fim da trilha); o estado certo é "indisponível".
    if (s.ws?.readyState === WebSocket.OPEN && s.streamId) s.ws.send(JSON.stringify({ type: 'audio_state', source: 'mic', state: 'unavailable' }));
    renderMic(s);
    listMics(s).then(() => renderMic(s));
  }, { once: true });
  await listMics(s);
  renderMic(s);
}

function stopMic(s, detail = 'microfone desligado') {
  if (!s?.mic) return;
  const { sender, track } = s.mic;
  s.mic = null;
  sender.stop(detail);
  track.stop();
  if (s.ws?.readyState === WebSocket.OPEN && s.streamId) s.ws.send(JSON.stringify({ type: 'audio_state', source: 'mic', state: 'ended' }));
}

/** Lista dos microfones (só depois da permissão o navegador dá os nomes). O usuário escolhe; nada troca sozinho. */
async function listMics(s) {
  const select = $('mic-device');
  if (!select) return;
  const devices = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === 'audioinput');
  s.micDevices = devices.map((d) => ({ id: d.deviceId, label: d.label || 'Microfone' }));
  select.innerHTML = '';
  for (const d of s.micDevices) {
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = d.label;
    if (d.id === s.mic?.deviceId) opt.selected = true;
    select.append(opt);
  }
  select.hidden = s.micDevices.length < 2 && !s.mic?.lost;
}

const MIC_STATE_TEXT = { starting: 'iniciando…', live: 'ATIVO', muted: 'MUDO', ended: 'desligado', unavailable: 'indisponível' };
function renderMic(s) {
  const el = $('mic-status');
  if (!el) return;
  const on = $('mic');
  const mute = $('mic-mute');
  if (!s) {
    el.textContent = 'Microfone: desligado.';
    el.dataset.state = 'off';
    if (on) {
      on.textContent = 'Ligar microfone';
      on.disabled = true;
    }
    if (mute) mute.disabled = true;
    if ($('mic-device')) $('mic-device').hidden = true;
    return;
  }
  if (on) {
    on.disabled = false;
    on.textContent = s.mic && !s.mic.lost ? 'Desligar microfone' : 'Ligar microfone';
  }
  if (!s.mic) {
    el.textContent = `Microfone: desligado${s.micError ? ` (${s.micError})` : ''}. A chamada de voz do Discord já leva a sua voz: ligue só se precisar.`;
    el.dataset.state = s.micError ? 'unavailable' : 'off';
    if (mute) mute.disabled = true;
    return;
  }
  const state = s.mic.lost ? 'unavailable' : s.mic.sender.state;
  const c = s.mic.sender.config;
  if (mute) {
    mute.disabled = s.mic.lost || !c;
    mute.textContent = s.mic.sender.muted ? 'Ativar microfone' : 'Silenciar microfone';
  }
  el.textContent = s.mic.lost
    ? 'Microfone: indisponível — o dispositivo foi desconectado. Escolha outro na lista ou ligue de novo.'
    : `Microfone (${s.mic.label || 'padrão'}): ${MIC_STATE_TEXT[state] ?? state}${c ? ` — ${c.sampleRate / 1000} kHz, mono, Opus ${c.bitrate / 1000} kbps` : ''}`;
  el.dataset.state = state;
}

$('mic')?.addEventListener('click', async () => {
  const s = session;
  if (!s) return;
  if (s.mic && !s.mic.lost) {
    stopMic(s);
    return renderMic(s);
  }
  if (s.mic?.lost) s.mic = null;
  await startMic(s);
});
$('mic-mute')?.addEventListener('click', () => {
  const s = session;
  if (!s?.mic || s.mic.lost) return;
  s.mic.sender.setMuted(!s.mic.sender.muted);
  renderMic(s);
});
$('mic-device')?.addEventListener('change', async (event) => {
  const s = session;
  if (!s) return;
  if (s.mic && !s.mic.lost) stopMic(s, 'troca de microfone');
  else s.mic = null;
  await startMic(s, event.target.value);
});
navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  if (session?.mic) listMics(session).then(() => renderMic(session));
});


/* Indicador de áudio (provisório da D2; a interface definitiva vem depois). Mostra o que REALMENTE está acontecendo. */
const AUDIO_STATE_TEXT = { starting: 'iniciando…', live: 'ATIVO', ended: 'encerrado', unavailable: 'indisponível' };
function renderAudio(s, detail) {
  renderVoiceWarning(s); // some também ao encerrar ou sem áudio
  const el = $('audio-status');
  if (!el) return;
  if (!s) {
    el.textContent = 'Áudio: desligado.';
    el.dataset.state = 'off';
    return;
  }
  if (!s.audioWanted) {
    el.textContent = 'Áudio: não incluído (só vídeo).';
    el.dataset.state = 'off';
    return;
  }
  if (!s.audio) {
    el.textContent = 'Áudio: a fonte escolhida não trouxe áudio (ou o áudio foi desmarcado no diálogo). Transmitindo só vídeo.';
    el.dataset.state = 'missing';
    return;
  }
  const c = s.audio.config;
  const p = s.audioPrep;
  const processing = p?.processingOff === true ? 'tratamentos de voz desligados' : p?.processingOff === false ? `ATENÇÃO: o navegador manteve tratamentos de voz (${['echoCancellation', 'noiseSuppression', 'autoGainControl'].filter((k) => p.after[k]).join(', ')})` : '';
  el.textContent = `Áudio do sistema (${s.audioSurface ?? '?'}): ${AUDIO_STATE_TEXT[s.audio.state] ?? s.audio.state}${c ? ` — ${c.sampleRate / 1000} kHz, ${c.channels === 2 ? 'estéreo' : 'mono'}, Opus ${c.bitrate / 1000} kbps` : ''}${processing ? ` · ${processing}` : ''}${detail ? ` · ${detail}` : ''}`;
  el.dataset.state = s.audio.state;
}

/** Tela inteira com áudio = TODO o som do computador, inclusive as vozes do Discord (os amigos se ouvem de volta). */
export const VOICE_WARNING =
  'Atenção: compartilhando a TELA INTEIRA, o áudio leva todo o som do computador, inclusive as vozes do Discord. Para mandar só o som do jogo ou do vídeo, encerre e compartilhe uma JANELA (o programa) ou uma ABA do navegador.';
function renderVoiceWarning(s) {
  const el = $('voice-warning');
  if (!el) return;
  el.hidden = !(s?.audio && s.audioSurface === 'monitor');
  el.textContent = el.hidden ? '' : VOICE_WARNING;
}

/* Controle adaptativo: a cada 500 ms, com sinais medidos nesta conexão. */
setInterval(() => {
  const s = session;
  if (!s?.cc || !s.streamId || s.encoder?.state !== 'configured') return;
  const t = performance.now();
  // Vazão ENTREGUE neste intervalo (bytes confirmados desde o último passo): zero se nada chegou ao servidor.
  const dt = t - (s.net.tickAt ?? t);
  const delivered = s.net.ackSeen && dt > 0 ? ((s.net.acked - (s.net.tickAcked ?? s.net.acked)) * 8000) / dt : null;
  s.net.tickAt = t;
  s.net.tickAcked = s.net.acked;
  s.net.delivered = delivered;
  const decision = s.cc.update(
    {
      queueMs: s.net.queueMs,
      netGated: s.net.gated > 0,
      throughputBps: delivered,
      cpuSkipRatio: s.net.due ? s.net.cpuSkips / s.net.due : 0,
    },
    t,
  );
  s.net.gated = 0;
  s.net.cpuSkips = 0;
  s.net.due = 0;
  if (decision.bitrateChanged || decision.rungChanged) s.apply(decision);
  adaptAudio(s, decision.state, t);
  if (decision.rungChanged || decision.state !== s.lastState || t - s.lastQualityAt > 2000) s.sendQuality(t);
  renderQuality(s, decision.state);
}, 500);

/**
 * D6 (plano, 6): o áudio do sistema só cai DEPOIS de o vídeo chegar ao degrau mínimo e continuar congestionado:
 * 96 → 64 → 48 kbps → mono 32. Volta com a mesma histerese do vídeo (degrau a degrau, depois de 5 s estável).
 */
export const AUDIO_LADDER = [{ bitrate: 96_000, channels: 2 }, { bitrate: 64_000, channels: 2 }, { bitrate: 48_000, channels: 2 }, { bitrate: 32_000, channels: 1 }];
function adaptAudio(s, state, t) {
  const sender = s.audio;
  if (!sender?.config || sender.state !== 'live' || !s.cc) return;
  s.audioStep ??= 0;
  const atFloor = s.cc.rung.id === LADDER.at(-1).id;
  const congested = atFloor && state === 'limited';
  if (congested) {
    s.audioCongestedSince ??= t;
    s.audioCleanSince = null;
  } else {
    s.audioCongestedSince = null;
    s.audioCleanSince ??= t;
  }
  let next = s.audioStep;
  if (congested && t - s.audioCongestedSince >= 3000 && s.audioStep < AUDIO_LADDER.length - 1) next += 1;
  else if (!congested && s.audioStep > 0 && t - (s.audioCleanSince ?? t) >= 5000) next -= 1;
  if (next === s.audioStep) return;
  s.audioStep = next;
  s.audioCongestedSince = congested ? t : null;
  s.audioCleanSince = congested ? null : t;
  const step = AUDIO_LADDER[next];
  sender.setProfile({ bitrate: step.bitrate, channels: Math.min(step.channels, sender.inputChannels ?? 2) });
  s.stats.audioRungChanges = (s.stats.audioRungChanges ?? 0) + 1;
}

const STATE_TEXT = { stable: 'Estável', adapting: 'Adaptando qualidade', limited: 'Conexão limitada' };
function renderQuality(s, state) {
  const el = $('quality');
  if (!el) return;
  const reason = s.cc.reason === 'cpu' ? ' (CPU deste computador)' : s.cc.reason === 'rede' ? ' (sua conexão)' : '';
  el.textContent = `${s.cc.rung.id} · alvo ${(s.cc.target / 1e6).toFixed(2)} Mbps · ${STATE_TEXT[state] ?? state}${state !== 'stable' ? reason : ''}${s.cc.rung.id !== s.cc.ceiling.id ? ` · auto (máx. ${s.cc.ceiling.id})` : ''}`;
  el.dataset.level = state;
}

/** Métricas do áudio para o painel (só números; nenhuma amostra). */
let lastAudio = { packets: 0, bytes: 0, at: performance.now() };
let lastMic = { packets: 0, bytes: 0, at: performance.now() };
function micMetrics(s, at) {
  if (!s.mic) return {};
  const st = s.mic.sender.stats;
  const dt = (at - lastMic.at) / 1000;
  const out = {
    micState: s.mic.lost ? 'unavailable' : s.mic.sender.state,
    micPacketsPerSec: dt > 0 ? (st.packets - lastMic.packets) / dt : 0,
    micSentKbps: dt > 0 ? ((st.bytes - lastMic.bytes) * 8) / dt / 1000 : 0,
    micDropped: st.droppedAge + st.droppedOffline + st.droppedBuffered + st.blocksDropped,
    micLevel: s.mic.sender.takeLevel(),
  };
  lastMic = { packets: st.packets, bytes: st.bytes, at };
  return out;
}

function audioMetrics(s, at) {
  const source = { ...(s.audioSurface ? { surface: s.audioSurface } : {}), browser: BROWSER, ...micMetrics(s, at) };
  if (!s.audio) return s.audioWanted ? { ...source, audioState: 'missing' } : source;
  const st = s.audio.stats;
  const dt = (at - lastAudio.at) / 1000;
  const out = {
    ...source,
    audioState: s.audio.state,
    audioPacketsPerSec: dt > 0 ? (st.packets - lastAudio.packets) / dt : 0,
    audioSentKbps: dt > 0 ? ((st.bytes - lastAudio.bytes) * 8) / dt / 1000 : 0,
    audioDropped: st.droppedAge + st.droppedOffline + st.droppedBuffered + st.blocksDropped,
    // Por motivo (a soma acima não dizia a causa — ressalva do teste A2):
    audioDroppedAge: st.droppedAge, // > 300 ms desde a captura antes de sair
    audioDroppedOffline: st.droppedOffline, // sem conexão (ex.: reconectando, antes do 1º welcome)
    audioDroppedBuffered: st.droppedBuffered, // fila do WebSocket > 1 MB
    audioBlocksDropped: st.blocksDropped, // codificador atrasado (fila > 8 blocos)
    audioLevel: s.audio.takeLevel(),
    ...(s.audio.config ? { audioSampleRate: s.audio.config.sampleRate, audioChannels: s.audio.config.channels } : {}),
    ...(s.audioPrep?.processingOff !== null && s.audioPrep?.processingOff !== undefined ? { audioProcessingOff: s.audioPrep.processingOff } : {}),
    ...(s.audio.timebase.deliveryJitterMs !== null ? { audioJitterMs: s.audio.timebase.deliveryJitterMs } : {}),
  };
  lastAudio = { packets: st.packets, bytes: st.bytes, at };
  return out;
}

let last = { sent: 0, bytes: 0, captured: 0, encoded: 0, at: performance.now() };
setInterval(() => {
  const s = session;
  if (!s) return;
  const at = performance.now();
  const fps = ((s.stats.sent - last.sent) * 1000) / (at - last.at);
  const bitrateKbps = ((s.stats.bytes - last.bytes) * 8) / (at - last.at);
  const captureFps = ((s.stats.captured - last.captured) * 1000) / (at - last.at);
  const encodeFps = ((s.stats.encoded - last.encoded) * 1000) / (at - last.at);
  last = { sent: s.stats.sent, bytes: s.stats.bytes, captured: s.stats.captured, encoded: s.stats.encoded, at };
  const line = { fps, bitrateKbps, droppedFrames: s.stats.dropped, keyframes: s.stats.keyframes, encodeQueue: s.encoder?.encodeQueueSize ?? 0, bufferedKb: (s.ws?.bufferedAmount ?? 0) / 1024, viewers: s.viewers };
  $('stats').textContent = `${fps.toFixed(0)} fps enviados · ${(bitrateKbps / 1000).toFixed(2)} Mbps · descartados ${s.stats.dropped} (rede ${s.stats.skippedNet}, CPU ${s.stats.skippedCpu}) · em trânsito ${s.net.ackSeen ? Math.round((s.net.sent - s.net.acked) / 1024) : '—'} KB · fila subida ${s.net.queueMs ?? '—'} ms · chaves ${s.stats.keyframes} · fila ${line.encodeQueue} · buffer ${line.bufferedKb.toFixed(0)} KB · ${s.viewers} espectador(es)`;
  report({ role: 'publisher', event: 'stats', stream: String(s.streamId), preset: $('preset').value, codec: s.codec, ...line });
  // Painel de monitoramento (servidor, acesso local): as mesmas medições, pela própria conexão. Só números e rótulos.
  if (s.ws?.readyState === WebSocket.OPEN && s.streamId) {
    const m = {
      captureFps, encodeFps, sentFps: fps, sentKbps: bitrateKbps,
      skippedNet: s.stats.skippedNet, skippedCpu: s.stats.skippedCpu, dropped: s.stats.dropped, keyframes: s.stats.keyframes,
      encodeQueue: line.encodeQueue, bufferedKb: line.bufferedKb, reconnects: s.reconnects ?? 0,
      width: s.current.rung.width, height: s.current.rung.height, svc: s.svc ?? undefined,
      ...(s.clock.rtt !== null ? { rttMs: s.clock.rtt } : {}),
      ...(s.net.ackSeen ? { inflightKb: (s.net.sent - s.net.acked) / 1024 } : {}),
      fragmentsSent: s.stats.fragments ?? 0, // D6 (c)
      pacedQueueKb: (s.vqBytes ?? 0) / 1024,
      ...(s.net.queueMs !== null ? { uplinkQueueMs: s.net.queueMs } : {}),
      ...(s.cc ? { rung: s.cc.rung.id, targetKbps: s.cc.target / 1000, state: s.cc.state(at), reason: s.cc.reason ?? undefined } : { state: 'off', targetKbps: s.current.bitrate / 1000 }),
      ...audioMetrics(s, at),
    };
    s.ws.send(JSON.stringify({ type: 'metrics', m }));
  }
}, 2000);

$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
// Fechar a aba (ou sair da página) é um encerramento normal: some na hora para os espectadores, sem "Reconectando…".
window.addEventListener('pagehide', stop);
$('room').textContent = room ? `Sala ${room.slice(0, 24)}…` : 'Sem sala';
window.__poc = { get session() { return session; } };

getConfig().then(async () => {
  const codecs = typeof VideoEncoder === 'function' ? await supportedCodecs(PRESETS['1080p30']) : {};
  for (const option of $('codec').options) option.disabled = codecs[option.value] === false;
  report({ role: 'publisher', event: 'loaded', hasVideoEncoder: typeof VideoEncoder === 'function', codecs: Object.entries(codecs).filter(([, ok]) => ok).map(([n]) => n), userAgent: navigator.userAgent });
});

/* Tela ou câmera: o botão e as opções de áudio acompanham a escolha. */
const initialSource = hash.get('fonte');
if ($('source') && (initialSource === 'camera' || initialSource === 'screen')) $('source').value = initialSource;

function renderSource() {
  const camera = $('source')?.value === 'camera';
  if ($('screen-audio')) $('screen-audio').hidden = camera;
  if ($('camera-note')) $('camera-note').hidden = !camera;
  if (!session) $('start').textContent = camera ? 'Ligar câmera' : 'Compartilhar tela';
  if ($('also')) $('also').textContent = camera ? 'Transmitir também a tela (nova aba)' : 'Ligar também a câmera (nova aba)';
}
$('source')?.addEventListener('change', renderSource);
renderSource();

/** Tela + câmera ao mesmo tempo: abre outra aba de transmissão com a outra fonte (conta como mais uma das 4). */
function openOtherSource() {
  const other = $('source')?.value === 'camera' ? 'screen' : 'camera';
  const next = new URLSearchParams(hash);
  next.set('fonte', other);
  if (extraGrant) next.set('grant', extraGrant);
  extraGrant = null; // uso único
  const opened = window.open(`${location.pathname}${location.search}#${next}`, '_blank');
  if (!opened) setStatus('O navegador bloqueou a nova aba. Permita pop-ups para este site e tente de novo.', 'error');
}
$('also')?.addEventListener('click', openOtherSource);
