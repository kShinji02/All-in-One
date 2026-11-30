/**
 * Transmissor da PoC: roda numa ABA DO NAVEGADOR (fora do iframe do Discord, que não permite
 * getDisplayMedia). A captura só começa depois do clique em "Compartilhar tela".
 * Envia por WebRTC P2P para cada espectador (malha simples: suficiente para 2–4 pessoas na PoC).
 */
import { api, formatStats, pollMessages, postMessage, report, summarizeStats } from './common.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.hash.slice(1));
const room = params.get('room') ?? '';
const key = params.get('key') ?? '';
const fake = new URLSearchParams(location.search).has('fake'); // testes automatizados: fonte sintética

const PRESETS = {
  '720p30': { width: 1280, height: 720, frameRate: 30, maxBitrate: 2_500_000 },
  '1080p30': { width: 1920, height: 1080, frameRate: 30, maxBitrate: 4_500_000 },
  '1080p60': { width: 1920, height: 1080, frameRate: 60, maxBitrate: 8_000_000 },
};

let iceServers = [];
let stream = null;
let stopPolling = null;
const peers = new Map(); // viewerId -> { pc, previous }

function setStatus(text, tone = '') {
  $('status').textContent = text;
  $('status').dataset.tone = tone;
}

/**
 * Fonte sintética (testes): quadros gerados por código, sem pedir permissão de captura.
 * Usa MediaStreamTrackGenerator (quadros independem de a página estar visível); senão, canvas.
 */
function fakeStream(preset) {
  const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(preset.width, preset.height) : document.createElement('canvas');
  canvas.width = preset.width;
  canvas.height = preset.height;
  const ctx = canvas.getContext('2d');
  if (typeof MediaStreamTrackGenerator === 'function' && typeof VideoFrame === 'function') {
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const writer = generator.writable.getWriter();
    let frame = 0;
    const t0 = performance.now();
    setInterval(() => {
      frame += 1;
      ctx.fillStyle = `hsl(${frame % 360} 60% 30%)`;
      ctx.fillRect(0, 0, preset.width, preset.height);
      ctx.fillStyle = '#fff';
      ctx.font = '64px monospace';
      ctx.fillText(`PoC ${new Date().toISOString().slice(11, 23)} #${frame}`, 60, 120);
      const videoFrame = new VideoFrame(canvas, { timestamp: Math.round((performance.now() - t0) * 1000) });
      writer.write(videoFrame).finally(() => videoFrame.close());
    }, 1000 / preset.frameRate);
    return new MediaStream([generator]);
  }
  let frame = 0;
  const draw = () => {
    frame += 1;
    ctx.fillStyle = `hsl(${frame % 360} 60% 30%)`;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.font = '64px monospace';
    ctx.fillText(`PoC ${new Date().toISOString().slice(11, 23)}`, 60, 120);
  };
  // Temporizador (e não requestAnimationFrame, que para em abas em segundo plano).
  setInterval(draw, 1000 / preset.frameRate);
  draw();
  return canvas.captureStream(preset.frameRate);
}

async function capture(preset, withAudio) {
  if (fake) return fakeStream(preset);
  return navigator.mediaDevices.getDisplayMedia({
    video: { width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.frameRate, max: preset.frameRate } },
    audio: withAudio, // áudio da aba/sistema quando o navegador e o SO permitirem
    selfBrowserSurface: 'exclude',
    systemAudio: withAudio ? 'include' : 'exclude',
  });
}

async function connectViewer(viewerId) {
  if (!stream || peers.has(viewerId)) return;
  const pc = new RTCPeerConnection({ iceServers });
  const entry = { pc, previous: null };
  peers.set(viewerId, entry);
  const preset = PRESETS[$('preset').value];
  for (const track of stream.getTracks()) {
    const sender = pc.addTrack(track, stream);
    if (track.kind === 'video') {
      const parameters = sender.getParameters();
      parameters.encodings = [{ maxBitrate: preset.maxBitrate, maxFramerate: preset.frameRate }];
      parameters.degradationPreference = $('content').value === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
      await sender.setParameters(parameters).catch(() => undefined);
    }
  }
  pc.onicecandidate = (event) => {
    if (event.candidate) postMessage(room, 'publisher', { to: viewerId, type: 'ice', data: event.candidate.toJSON() }, key).catch(() => undefined);
  };
  pc.onconnectionstatechange = () => {
    report({ role: 'publisher', event: 'connection', connectionState: pc.connectionState, viewers: peers.size });
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') dropViewer(viewerId);
    renderViewers();
  };
  // Conexão que não completa (espectador sumiu antes de responder) é abandonada.
  setTimeout(() => {
    if (peers.get(viewerId)?.pc === pc && pc.connectionState !== 'connected') dropViewer(viewerId);
  }, 20_000);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await postMessage(room, 'publisher', { to: viewerId, type: 'offer', data: pc.localDescription.toJSON() }, key);
  renderViewers();
}

function dropViewer(viewerId) {
  const entry = peers.get(viewerId);
  if (!entry) return;
  entry.pc.close();
  peers.delete(viewerId);
  renderViewers();
}

async function onMessage(message) {
  const entry = peers.get(message.from);
  if (message.type === 'join') return connectViewer(message.from);
  if (message.type === 'leave') return dropViewer(message.from);
  if (!entry) return;
  if (message.type === 'answer') await entry.pc.setRemoteDescription(message.data);
  if (message.type === 'ice' && message.data) await entry.pc.addIceCandidate(message.data).catch(() => undefined);
}

function renderViewers() {
  const states = [...peers.values()].map(({ pc }) => pc.connectionState);
  $('viewers').textContent = `${states.length} espectador(es)${states.length ? `: ${states.join(', ')}` : ''}`;
}

async function start() {
  if (!room || !key) return setStatus('Link incompleto: abra este endereço pelo botão da Activity.', 'error');
  $('start').disabled = true;
  try {
    const preset = PRESETS[$('preset').value];
    stream = await capture(preset, $('audio').checked);
    const [video] = stream.getVideoTracks();
    if ('contentHint' in video) video.contentHint = $('content').value; // "detail" (texto) ou "motion" (vídeo/jogo)
    video.addEventListener('ended', stop);
    $('preview').srcObject = stream;
    const { viewers } = await api(`/rooms/${encodeURIComponent(room)}/publish`, { method: 'POST', body: { publishKey: key } });
    stopPolling = pollMessages(room, 'publisher', onMessage, { key });
    for (const viewer of viewers) await connectViewer(viewer);
    $('stop').disabled = false;
    setStatus(`Transmitindo (${$('preset').value}${stream.getAudioTracks().length ? ', com áudio' : ', sem áudio'}).`, 'live');
    report({ role: 'publisher', event: 'started', width: video.getSettings().width, height: video.getSettings().height, fps: video.getSettings().frameRate });
  } catch (error) {
    const denied = error?.name === 'NotAllowedError';
    setStatus(denied ? 'A captura foi cancelada ou não foi permitida pelo navegador.' : `Não foi possível iniciar: ${error?.message ?? error}`, 'error');
    report({ role: 'publisher', event: 'start_failed', error: error?.name ?? 'erro' });
    $('start').disabled = false;
  }
}

async function stop() {
  for (const viewerId of peers.keys()) postMessage(room, 'publisher', { to: viewerId, type: 'ended' }, key).catch(() => undefined);
  for (const viewerId of [...peers.keys()]) dropViewer(viewerId);
  stopPolling?.();
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  $('preview').srcObject = null;
  $('start').disabled = false;
  $('stop').disabled = true;
  setStatus('Transmissão encerrada.');
  report({ role: 'publisher', event: 'stopped' });
}

setInterval(async () => {
  const lines = [];
  for (const [viewerId, entry] of peers) {
    if (entry.pc.connectionState !== 'connected') continue;
    const s = await summarizeStats(entry.pc, 'out', entry.previous);
    entry.previous = s.snapshot;
    lines.push(`${viewerId.slice(0, 4)}: ${formatStats(s)}`);
    report({ role: 'publisher', event: 'stats', ...s, snapshot: undefined });
  }
  $('stats').textContent = lines.join('\n') || '—';
}, 2000);

$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
$('room').textContent = room ? `Sala ${room.slice(0, 24)}…` : 'Sem sala';
window.__poc = { peers, get stream() { return stream; } };

api('/config').then((config) => {
  iceServers = config.iceServers;
  report({
    role: 'publisher',
    event: 'loaded',
    hasGetDisplayMedia: Boolean(navigator.mediaDevices?.getDisplayMedia),
    hasRTCPeerConnection: typeof RTCPeerConnection === 'function',
    userAgent: navigator.userAgent,
  });
});
