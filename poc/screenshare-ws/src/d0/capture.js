/**
 * D0 — diagnóstico de CAPTURA de áudio no navegador do transmissor (Edge/Chrome).
 * Cada teste: pede a captura (diálogo do navegador), mede por alguns segundos e ENCERRA a captura.
 * Registra só metadados: há trilha de áudio? configuração, se há som (nível RMS), tamanho dos blocos, e o domínio
 * de tempo das trilhas de áudio e vídeo. Nenhuma amostra é guardada ou enviada.
 */
import { $, askHeard, record, render, results, rmsOf, round, stats, submit } from './shared.js';
import { analyzeTones, classifyIsolation, playTone } from './tones.js';
import { SYSTEM_AUDIO_CONSTRAINTS, prepareSystemTrack } from '../audio/system-audio.js';

results.page = 'captura';

/* ---------------- C0: ambiente ---------------- */
async function environment() {
  const sc = navigator.mediaDevices?.getSupportedConstraints?.() ?? {};
  const enc = async (c) => (typeof AudioEncoder === 'function' ? (await AudioEncoder.isConfigSupported(c).catch(() => ({ supported: false }))).supported : false);
  record('C0', {
    apis: { getDisplayMedia: typeof navigator.mediaDevices?.getDisplayMedia, getUserMedia: typeof navigator.mediaDevices?.getUserMedia, MediaStreamTrackProcessor: typeof MediaStreamTrackProcessor, AudioEncoder: typeof AudioEncoder, AudioWorkletNode: typeof AudioWorkletNode },
    constraints: Object.fromEntries(['systemAudio', 'suppressLocalAudioPlayback', 'restrictOwnAudio', 'windowAudio', 'selfBrowserSurface', 'surfaceSwitching', 'displaySurface', 'echoCancellation', 'noiseSuppression', 'autoGainControl', 'deviceId', 'channelCount', 'sampleRate'].map((k) => [k, Boolean(sc[k])])),
    encoders: { opusStereo96k: await enc({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 96000 }), opusMono32k: await enc({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000 }), aac: await enc({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 }) },
    ok: true,
    verdict: 'Ambiente registrado.',
  });
}

/* ---------------- análise comum de uma captura ---------------- */
/** Lê vídeo e áudio ao mesmo tempo por `seconds` e mede: som presente, blocos, domínios de tempo. Depois encerra. */
async function analyze(stream, seconds = 4) {
  const video = stream.getVideoTracks()[0] ?? null;
  const audio = stream.getAudioTracks()[0] ?? null;
  const out = {
    displaySurface: video?.getSettings().displaySurface ?? null,
    videoSettings: video ? pick(video.getSettings(), ['width', 'height', 'frameRate']) : null,
    audioTracks: stream.getAudioTracks().length,
    audioSettings: audio ? pick(audio.getSettings(), ['sampleRate', 'channelCount', 'sampleSize', 'echoCancellation', 'autoGainControl', 'noiseSuppression', 'suppressLocalAudioPlayback', 'restrictOwnAudio']) : null,
    audioLabelKind: audio ? (audio.label ? 'com rótulo' : 'sem rótulo') : null,
  };
  const until = performance.now() + seconds * 1000;
  const readTrack = async (track, kind) => {
    if (!track || typeof MediaStreamTrackProcessor !== 'function') return null;
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    const offsets = [];
    const frames = new Set();
    const rates = new Set();
    const formats = new Set();
    let count = 0;
    let rmsMax = 0;
    let first = null;
    let last = null;
    while (performance.now() < until) {
      const got = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r(null), 1500))]);
      if (!got || got.done) break;
      const v = got.value;
      const nowUs = performance.now() * 1000;
      count += 1;
      offsets.push((nowUs - v.timestamp) / 1000); // ms entre o relógio da página e o timestamp do bloco
      first ??= v.timestamp;
      last = v.timestamp;
      if (kind === 'audio') {
        frames.add(v.numberOfFrames);
        rates.add(v.sampleRate);
        formats.add(v.format);
        const rms = rmsOf(v);
        if (rms !== null) rmsMax = Math.max(rmsMax, rms);
      }
      v.close();
    }
    reader.cancel().catch(() => undefined);
    return {
      blocksPerSecond: round(count / seconds),
      ...(kind === 'audio' ? { framesPerBlock: [...frames].slice(0, 4), sampleRates: [...rates], formats: [...formats], soundDetected: rmsMax > 0.003, rmsMax: round(rmsMax, 4) } : {}),
      timestampSpanMs: first !== null ? round((last - first) / 1000) : null,
      // Mesmo domínio de tempo? Se (relógio da página − timestamp) for parecido nas duas trilhas, sim.
      pageMinusTimestampMs: stats(offsets),
    };
  };
  const [v, a] = await Promise.all([readTrack(video, 'video'), readTrack(audio, 'audio')]);
  out.video = v;
  out.audio = a;
  if (v?.pageMinusTimestampMs && a?.pageMinusTimestampMs) {
    out.sameTimeDomain = Math.abs(v.pageMinusTimestampMs.min - a.pageMinusTimestampMs.min) < 200;
    out.domainDifferenceMs = round(a.pageMinusTimestampMs.min - v.pageMinusTimestampMs.min);
  }
  // Codificação Opus de verdade com o áudio capturado (2 s), sem guardar nada: só contagem, tamanhos e tempo.
  if (audio && typeof AudioEncoder === 'function') out.opusTest = await encodeTest(audio);
  stream.getTracks().forEach((t) => t.stop()); // captura encerrada
  out.tracksStopped = stream.getTracks().every((t) => t.readyState === 'ended');
  return out;
}

async function encodeTest(track) {
  const clone = track.clone();
  const reader = new MediaStreamTrackProcessor({ track: clone }).readable.getReader();
  const sizes = [];
  let encodeMs = 0;
  let configured = false;
  const encoder = new AudioEncoder({ output: (c) => sizes.push(c.byteLength), error: () => undefined });
  const until = performance.now() + 2000;
  while (performance.now() < until) {
    const got = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r(null), 1000))]);
    if (!got || got.done) break;
    const data = got.value;
    if (!configured) {
      encoder.configure({ codec: 'opus', sampleRate: data.sampleRate, numberOfChannels: Math.min(2, data.numberOfChannels), bitrate: 96000 });
      configured = true;
    }
    const t = performance.now();
    encoder.encode(data);
    encodeMs += performance.now() - t;
    data.close();
  }
  await encoder.flush().catch(() => undefined);
  encoder.close();
  reader.cancel().catch(() => undefined);
  clone.stop();
  return { packets: sizes.length, bytes: stats(sizes), encodeCallMsPerSecond: round(encodeMs / 2, 2) };
}

function pick(obj, keys) {
  return Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
}

/* ---------------- C1–C4: compartilhamento de tela com áudio ---------------- */
async function displayTest(step, expectation) {
  record(step, { verdict: 'Escolha a fonte no diálogo do navegador…', ok: null });
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { suppressLocalAudioPlayback: false },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'exclude',
    });
  } catch (error) {
    return record(step, { error: error?.name ?? String(error), ok: false, verdict: `Captura não iniciada: ${error?.name ?? error}` });
  }
  record(step, { verdict: 'Medindo por 4 s… (deixe o som tocando)', ok: null });
  const data = await analyze(stream);
  const hasAudio = data.audioTracks > 0;
  const sound = data.audio?.soundDetected;
  const verdict = `${data.displaySurface ?? '?'}: ${hasAudio ? `trilha de áudio SIM${sound ? ', com som' : ', mas SEM som detectado'}` : 'SEM trilha de áudio'}${data.sameTimeDomain === undefined ? '' : ` · domínio de tempo ${data.sameTimeDomain ? 'igual' : 'DIFERENTE'} (${data.domainDifferenceMs} ms)`}`;
  record(step, { expectation, ...data, ok: hasAudio, verdict });
}

/* ---------------- C5: microfone ---------------- */
let micStream = null;
async function micTest() {
  record('C5', { verdict: 'Permita o microfone e fale por alguns segundos…', ok: null });
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  } catch (error) {
    return record('C5', { error: error?.name ?? String(error), ok: false, verdict: `Microfone não liberado: ${error?.name ?? error}` });
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  const track = micStream.getAudioTracks()[0];
  const settings = pick(track.getSettings(), ['sampleRate', 'channelCount', 'echoCancellation', 'noiseSuppression', 'autoGainControl']);
  const level = async (ms) => {
    const clone = track.clone();
    const reader = new MediaStreamTrackProcessor({ track: clone }).readable.getReader();
    let max = 0;
    let blocks = 0;
    const until = performance.now() + ms;
    while (performance.now() < until) {
      const got = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r(null), 1000))]);
      if (!got || got.done) break;
      blocks += 1;
      max = Math.max(max, rmsOf(got.value) ?? 0);
      got.value.close();
    }
    reader.cancel().catch(() => undefined);
    clone.stop();
    return { rmsMax: round(max, 4), blocks };
  };
  const speaking = await level(3000);
  track.enabled = false; // "mudo" no transmissor
  const muted = await level(1500);
  track.enabled = true;
  record('C5', {
    inputDevices: devices.filter((d) => d.kind === 'audioinput').length, // só a contagem (sem nomes)
    settings,
    speaking,
    mutedLevel: muted,
    muteSilences: muted.rmsMax < 0.001,
    ok: speaking.rmsMax > 0.003,
    verdict: `${speaking.rmsMax > 0.003 ? 'Voz detectada' : 'Nenhum som detectado'}; com track.enabled = false o nível ${muted.rmsMax < 0.001 ? 'zera' : 'NÃO zera'}.`,
  });
  // C6 (opcional): desconectar o microfone. Observa 'ended' e 'devicechange' por 30 s.
  const steps = [];
  const onChange = () => steps.push({ event: 'devicechange', at: Math.round(performance.now()) });
  navigator.mediaDevices.addEventListener('devicechange', onChange);
  track.addEventListener('ended', () => steps.push({ event: 'track ended', at: Math.round(performance.now()) }), { once: true });
  record('C6', { verdict: 'Se puder, DESCONECTE o microfone agora (30 s). Senão, aguarde.', ok: null });
  await new Promise((r) => setTimeout(r, 30_000));
  navigator.mediaDevices.removeEventListener('devicechange', onChange);
  const ended = track.readyState === 'ended';
  micStream.getTracks().forEach((t) => t.stop());
  record('C6', { events: steps, trackEnded: ended, ok: steps.length > 0 ? ended || steps.some((s) => s.event === 'devicechange') : null, verdict: steps.length ? `Eventos: ${steps.map((s) => s.event).join(', ')}` : 'Nenhum evento (microfone não foi desconectado).' });
}

/* ---------------- tons de teste (agendados no relógio do áudio: não silenciam em segundo plano) ---------------- */
let stopBeeps = null;
let stopTone1000 = null;
async function toggleTone() {
  if (stopBeeps) {
    stopBeeps();
    stopBeeps = null;
    $('tone').textContent = 'Tocar bipes de teste (660 Hz) nesta aba';
    return;
  }
  stopBeeps = await playTone({ freq: 660, beeps: true });
  $('tone').textContent = 'Parar os bipes';
}
async function toggleTone1000() {
  if (stopTone1000) {
    stopTone1000();
    stopTone1000 = null;
    $('tone1000').textContent = 'Tocar tom contínuo de 1000 Hz nesta janela';
    return;
  }
  stopTone1000 = await playTone({ freq: 1000, gain: 0.08 });
  $('tone1000').textContent = 'Parar o tom de 1000 Hz';
}

/* ---------------- C7: isolamento do áudio de JANELA (e validação das restrições da D2) ---------------- */
async function isolationTest() {
  record('C7', { verdict: 'Escolha a guia Janela e a janela dos BIPES (660 Hz)…', ok: null });
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { ...SYSTEM_AUDIO_CONSTRAINTS, suppressLocalAudioPlayback: false }, systemAudio: 'include', selfBrowserSurface: 'exclude' });
  } catch (error) {
    return record('C7', { error: error?.name ?? String(error), ok: false, verdict: `Captura não iniciada: ${error?.name ?? error}` });
  }
  const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface ?? null;
  const track = stream.getAudioTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    return record('C7', { surface, ok: false, verdict: `${surface}: sem trilha de áudio (marque o áudio no diálogo).` });
  }
  const prep = await prepareSystemTrack(track); // as mesmas restrições do transmissor da D2
  record('C7', { verdict: 'Medindo 6 s… (os três sons devem estar tocando)', ok: null });
  const tones = await analyzeTones(track, [660, 1000, 1300]);
  stream.getTracks().forEach((t) => t.stop());
  const t = tones.tones;
  const verdict = classifyIsolation({ surface, analysis: tones });
  const fmt = (f) => `${f} Hz ${t[f].present ? 'PRESENTE' : 'ausente'} (${t[f].levelDbfs ?? '—'} dBFS, S/R ${t[f].snrDb ?? '—'} dB)`;
  record('C7', {
    surface,
    settingsBefore: prep.before,
    settingsAfter: prep.after,
    applyConstraints: prep.applyConstraints,
    processingOff: prep.processingOff,
    stereo: prep.after.channelCount === 2,
    tones,
    valid: verdict.valid,
    isolated: verdict.isolated,
    code: verdict.code,
    ok: verdict.valid,
    verdict: `${surface}: ${verdict.conclusion} · ${[660, 1000, 1300].map(fmt).join(' · ')} · predominante ${tones.predominantHz ?? '—'} Hz · ${tones.seconds} s · ${prep.after.channelCount === 2 ? 'estéreo' : `${prep.after.channelCount ?? '?'} canal(is)`}, tratamentos de voz ${prep.processingOff ? 'desligados' : 'LIGADOS'}`,
  });
}

// Para o teste automático do detector (sinais sintéticos); não muda nada na página.
window.__d0tools = { analyzeTones, classifyIsolation };

$('c0').addEventListener('click', environment);
$('c1').addEventListener('click', () => displayTest('C1', 'aba com som tocando'));
$('c2').addEventListener('click', () => displayTest('C2', 'janela com som tocando'));
$('c3').addEventListener('click', () => displayTest('C3', 'tela inteira com "compartilhar áudio do sistema" marcado'));
$('c4').addEventListener('click', () => displayTest('C4', 'qualquer fonte com o áudio DESMARCADO'));
$('c5').addEventListener('click', micTest);
$('tone').addEventListener('click', toggleTone);
$('tone1000').addEventListener('click', toggleTone1000);
$('c7').addEventListener('click', isolationTest);
$('submit').addEventListener('click', submit);
void askHeard;
environment();
render();
