/**
 * D0 — diagnóstico de REPRODUÇÃO de áudio dentro da Discord Activity (iframe + proxy discordsays.com).
 * Tudo o que toca é gerado aqui mesmo (tons sintéticos); nada é capturado, gravado ou enviado.
 * Registra só metadados e as respostas "ouviu / não ouviu".
 */
import { $, askHeard, record, render, results, round, submit } from './shared.js';

results.page = 'activity';
const query = new URLSearchParams(location.search);
let ctx = null;

/* ---------------- A0: ambiente ---------------- */
async function environment() {
  const policy = document.featurePolicy ?? document.permissionsPolicy;
  const allows = (f) => {
    try {
      return policy ? policy.allowsFeature(f) : null;
    } catch {
      return null;
    }
  };
  const dec = async (c) => (typeof AudioDecoder === 'function' ? (await AudioDecoder.isConfigSupported(c).catch(() => ({ supported: false }))).supported : false);
  record('A0', {
    inDiscord: query.has('frame_id') && query.has('instance_id'),
    origin: location.origin.replace(/^https:\/\/(\d+)\./, 'https://<app>.'),
    apis: { AudioContext: typeof AudioContext, AudioWorkletNode: typeof AudioWorkletNode, AudioDecoder: typeof AudioDecoder, AudioEncoder: typeof AudioEncoder, RTCPeerConnection: typeof window.RTCPeerConnection === 'function' ? 'disponível' : String(window.RTCPeerConnection) },
    permissionsPolicy: { autoplay: allows('autoplay'), microphone: allows('microphone'), 'display-capture': allows('display-capture'), 'speaker-selection': allows('speaker-selection') },
    decoders: { opusStereo: await dec({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 }), opusMono: await dec({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }), aac: await dec({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2 }) },
    visibility: document.visibilityState,
    ok: true,
    verdict: 'Ambiente registrado.',
  });
  // A1: AudioContext SEM gesto do usuário (autoplay)
  const probe = new AudioContext();
  const before = probe.state;
  const resumed = await Promise.race([probe.resume().then(() => probe.state), new Promise((r) => setTimeout(() => r('não retomou em 1 s'), 1000))]);
  await probe.close().catch(() => undefined);
  record('A1', { stateWithoutGesture: before, resumeWithoutGesture: resumed, ok: true, verdict: `Sem clique: ${before} → ${resumed}${resumed === 'running' ? ' (autoplay PERMITIDO aqui)' : ' (autoplay bloqueado: precisa do botão)'}` });
}

function tone(freq, seconds, gain = 0.2) {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.frequency.value = freq;
  g.gain.setValueAtTime(0, ctx.currentTime);
  g.gain.linearRampToValueAtTime(gain, ctx.currentTime + 0.02);
  g.gain.setValueAtTime(gain, ctx.currentTime + seconds - 0.05);
  g.gain.linearRampToValueAtTime(0, ctx.currentTime + seconds);
  o.connect(g).connect(ctx.destination);
  o.start();
  o.stop(ctx.currentTime + seconds);
}

/* ---------------- A2: ativar áudio com clique + tom simples ---------------- */
async function activate() {
  ctx ??= new AudioContext({ latencyHint: 'interactive' });
  await ctx.resume().catch(() => undefined);
  const ts = ctx.getOutputTimestamp?.();
  record('A2', { state: ctx.state, sampleRate: ctx.sampleRate, baseLatencyMs: round(ctx.baseLatency * 1000), outputLatencyMs: round((ctx.outputLatency ?? NaN) * 1000), outputTimestamp: ts ? { contextTime: round(ts.contextTime, 3), performanceTime: round(ts.performanceTime) } : null, verdict: `AudioContext: ${ctx.state}`, ok: ctx.state === 'running' });
  if (ctx.state !== 'running') return;
  tone(440, 1);
  const heard = await askHeard('A2', 'Ouviu um tom de 1 segundo?');
  record('A2', { heard, ok: heard, verdict: `AudioContext ${ctx.state}; tom ${heard ? 'OUVIDO' : 'NÃO ouvido'}` });
}

/* ---------------- A3: AudioWorklet carregado pelo proxy (CSP) ---------------- */
async function worklet() {
  if (!ctx || ctx.state !== 'running') return record('A3', { ok: false, verdict: 'Clique antes em "Ativar áudio" (A2).' });
  try {
    await ctx.audioWorklet.addModule('/assets/d0-worklet.js');
    const node = new AudioWorkletNode(ctx, 'd0-tone', { processorOptions: { freq: 523.25, seconds: 1 } });
    node.connect(ctx.destination);
    setTimeout(() => node.disconnect(), 1200);
    record('A3', { loaded: true, verdict: 'AudioWorklet carregou pelo proxy; tocando o tom…', ok: true });
    const heard = await askHeard('A3', 'Ouviu um tom (gerado pelo AudioWorklet)?');
    record('A3', { loaded: true, heard, ok: heard, verdict: `AudioWorklet carregou; tom ${heard ? 'OUVIDO' : 'NÃO ouvido'}` });
  } catch (error) {
    record('A3', { loaded: false, error: `${error?.name ?? ''} ${error?.message ?? error}`.slice(0, 200), ok: false, verdict: `AudioWorklet FALHOU: ${error?.name ?? error}` });
  }
}

/* ---------------- A4: Opus codificado aqui → decodificado aqui → tocado ---------------- */
async function opus() {
  if (!ctx || ctx.state !== 'running') return record('A4', { ok: false, verdict: 'Clique antes em "Ativar áudio" (A2).' });
  if (typeof AudioDecoder !== 'function') return record('A4', { ok: false, verdict: 'Sem AudioDecoder neste cliente.' });
  try {
    const sr = 48000;
    const frames = 960; // 20 ms
    const packets = [];
    if (typeof AudioEncoder === 'function') {
      const enc = new AudioEncoder({ output: (c) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); packets.push({ d, ts: c.timestamp }); }, error: () => undefined });
      enc.configure({ codec: 'opus', sampleRate: sr, numberOfChannels: 1, bitrate: 64000 });
      for (let i = 0; i < 75; i += 1) {
        const pcm = new Float32Array(frames);
        for (let k = 0; k < frames; k += 1) pcm[k] = 0.25 * Math.sin((2 * Math.PI * 880 * (i * frames + k)) / sr);
        enc.encode(new AudioData({ format: 'f32', sampleRate: sr, numberOfFrames: frames, numberOfChannels: 1, timestamp: i * 20_000, data: pcm }));
      }
      await enc.flush();
      enc.close();
    }
    if (!packets.length) return record('A4', { ok: false, verdict: 'Sem AudioEncoder para gerar os pacotes de teste.' });
    const chunks = [];
    const t0 = performance.now();
    const dec = new AudioDecoder({ output: (a) => { const b = new Float32Array(a.numberOfFrames); a.copyTo(b, { planeIndex: 0, format: 'f32-planar' }); chunks.push(b); a.close(); }, error: (e) => record('A4', { decodeError: String(e) }) });
    dec.configure({ codec: 'opus', sampleRate: sr, numberOfChannels: 1 });
    for (const p of packets) dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.ts, data: p.d }));
    await dec.flush();
    const decodeMs = performance.now() - t0;
    dec.close();
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const buffer = ctx.createBuffer(1, total, sr);
    let off = 0;
    for (const c of chunks) buffer.getChannelData(0).set(c, (off += c.length) - c.length);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start();
    record('A4', { packets: packets.length, decodedFrames: total, decodeMs: round(decodeMs, 2), verdict: `Opus decodificado (${packets.length} pacotes, ${round(decodeMs, 1)} ms); tocando…`, ok: true });
    const heard = await askHeard('A4', 'Ouviu um tom agudo (Opus decodificado)?');
    record('A4', { packets: packets.length, decodedFrames: total, decodeMs: round(decodeMs, 2), heard, ok: heard, verdict: `Opus: ${packets.length} pacotes decodificados em ${round(decodeMs, 1)} ms; tom ${heard ? 'OUVIDO' : 'NÃO ouvido'}` });
  } catch (error) {
    record('A4', { ok: false, error: String(error).slice(0, 200), verdict: `Opus FALHOU: ${error?.name ?? error}` });
  }
}

/* ---------------- A5: segundo plano ---------------- */
async function background() {
  if (!ctx || ctx.state !== 'running') return record('A5', { ok: false, verdict: 'Clique antes em "Ativar áudio" (A2).' });
  // Bipes agendados no RELÓGIO DO ÁUDIO (não em temporizadores, que o navegador reduz em segundo plano).
  const start = ctx.currentTime + 0.2;
  for (let i = 0; i < 40; i += 1) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = 600;
    g.gain.value = 0.12;
    o.connect(g).connect(ctx.destination);
    o.start(start + i);
    o.stop(start + i + 0.15);
  }
  const events = [];
  const onVis = () => events.push({ state: document.visibilityState, wallMs: Math.round(performance.now()), contextTime: round(ctx.currentTime, 2), ctxState: ctx.state });
  document.addEventListener('visibilitychange', onVis);
  record('A5', { verdict: 'Bipes por 40 s: SAIA da Activity (troque de canal/servidor ou minimize o Discord) por ~15 s e volte.', ok: null });
  const heard = await askHeard('A5', 'Enquanto esteve fora, continuou ouvindo os bipes?');
  document.removeEventListener('visibilitychange', onVis);
  const hidden = events.find((e) => e.state === 'hidden');
  const back = events.find((e, i) => e.state === 'visible' && events.slice(0, i).some((x) => x.state === 'hidden'));
  const advanced = hidden && back ? round((back.contextTime - hidden.contextTime) / ((back.wallMs - hidden.wallMs) / 1000), 2) : null;
  record('A5', { events, wentHidden: Boolean(hidden), audioClockRateWhileHidden: advanced, heard, ok: heard, verdict: `${hidden ? 'A página ficou oculta' : 'A página NÃO ficou oculta (o Discord não avisou)'}; ${advanced !== null ? `relógio do áudio andou ${advanced}× o tempo real enquanto oculta` : ''}; bipes ${heard ? 'OUVIDOS' : 'NÃO ouvidos'} fora da Activity` });
}

$('a2').addEventListener('click', activate);
$('a3').addEventListener('click', worklet);
$('a4').addEventListener('click', opus);
$('a5').addEventListener('click', background);
$('submit').addEventListener('click', submit);
$('back').href = `/${location.search}`;
environment();
render();
