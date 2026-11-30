/**
 * Phase D · D2 — áudio do SISTEMA no transmissor: trilha do getDisplayMedia (aba, janela ou tela inteira) →
 * MediaStreamTrackProcessor → AudioEncoder (Opus, 20 ms) → pacote v3 (protocolo da D1) → WebSocket da transmissão.
 *
 * Contratos com a D1 (PHASE-D1-PLAN.md, 6.3):
 * - os bytes do áudio entram na contagem do ACK da subida (quem chama soma em `net.sent`);
 * - o áudio NÃO passa pelo portão do vídeo;
 * - pacote que ficaria velho demais (> 300 ms desde a captura) não é enviado.
 * Sem microfone, sem reprodução e sem sincronização nesta etapa. Nada é gravado; só números saem daqui.
 */
import { packAudio } from '../common.js';
import { createTimebase } from './timebase.js';

/** Áudio do sistema: sem os tratamentos de voz (D0: o padrão vinha mono e com os três ligados) e em estéreo. */
export const SYSTEM_AUDIO_CONSTRAINTS = Object.freeze({
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: { ideal: 2 },
  sampleRate: { ideal: 48000 },
});

/** D5 — microfone (plano, 3.2 e 4): voz, mono, com os tratamentos de voz LIGADOS (é para isso que eles servem). */
export const MIC_CONSTRAINTS = Object.freeze({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: { ideal: 1 } });
/**
 * DTX DESLIGADO (o plano previa ligado): medido no Edge 158, o AudioEncoder não gera saída nos trechos de DTX e o
 * timestamp dele conta só as SAÍDAS; depois de um silêncio, os pacotes saem com o horário de captura centenas de ms no
 * passado (eram descartados por idade e perderiam a sincronia). Custo: 32 kbps contínuos em vez de ~0 no silêncio.
 */
export const MIC_SEND = Object.freeze({ bitrate: 32_000, usedtx: false });

export const AUDIO_SEND = Object.freeze({
  frameMs: 20,
  bitrateStereo: 96_000,
  bitrateMono: 64_000,
  maxAgeMs: 300, // velho demais para ainda ser útil: não envia
  maxEncodeQueue: 8, // codificador atrasado: descarta blocos de entrada (10 ms cada)
  levelWindowMs: 1000,
});

/** Nível RMS (0–1) do 1º canal de um AudioData. Só um número: as amostras não saem daqui. */
export function rmsOf(audioData) {
  try {
    const frames = audioData.numberOfFrames;
    const buf = new Float32Array(frames);
    audioData.copyTo(buf, { planeIndex: 0, format: 'f32-planar' });
    let sum = 0;
    for (let i = 0; i < frames; i += 1) sum += buf[i] * buf[i];
    return Math.sqrt(sum / frames);
  } catch {
    return null;
  }
}

/** Bloco com outro número de canais que o do codificador (ex.: microfone estéreo → Opus mono): usa os primeiros. */
function withChannels(data, channels) {
  if (data.numberOfChannels === channels) return data;
  const n = data.numberOfFrames;
  const out = new Float32Array(n * channels);
  for (let c = 0; c < channels; c += 1) data.copyTo(out.subarray(c * n, (c + 1) * n), { planeIndex: Math.min(c, data.numberOfChannels - 1), format: 'f32-planar' });
  return new AudioData({ format: 'f32-planar', sampleRate: data.sampleRate, numberOfFrames: n, numberOfChannels: channels, timestamp: data.timestamp, data: out });
}

/**
 * Lê o que o navegador aplicou à trilha e, se o processamento de voz continuar ligado ou vier mono, tenta corrigir com
 * applyConstraints. Devolve um retrato fiel (o navegador pode recusar).
 */
export async function prepareSystemTrack(track) {
  const pick = (s) => ({ sampleRate: s.sampleRate ?? null, channelCount: s.channelCount ?? null, echoCancellation: s.echoCancellation ?? null, noiseSuppression: s.noiseSuppression ?? null, autoGainControl: s.autoGainControl ?? null });
  const before = pick(track.getSettings());
  let applyConstraints = 'não necessário';
  if (before.echoCancellation || before.noiseSuppression || before.autoGainControl || (before.channelCount ?? 2) < 2) {
    try {
      await track.applyConstraints(SYSTEM_AUDIO_CONSTRAINTS);
      applyConstraints = 'aplicado';
    } catch (error) {
      applyConstraints = `recusado (${error?.name ?? 'erro'})`;
    }
  }
  const after = pick(track.getSettings());
  return { before, after, applyConstraints, processingOff: after.echoCancellation === false && after.noiseSuppression === false && after.autoGainControl === false };
}

/**
 * @param {{ track: MediaStreamTrack, clock: { now(): number, toServerMs(perfMs: number): number }, streamId: () => number,
 *   send: (packet: Uint8Array) => 'sent'|'buffered'|'offline', onConfig?: (cfg) => void, onState?: (state, detail) => void }} options
 */
export function createSystemAudioSender(options) {
  return createAudioSender({ ...options, source: 'system' });
}

/**
 * Emissor de UMA fonte (sistema ou microfone): trilha → Opus → pacotes v3. Sistema: estéreo 96 kbps (64 mono);
 * microfone: mono 32 kbps com DTX (silêncio quase não gasta). `setMuted(true)` para de enviar (a trilha continua
 * aberta, então desmutar é imediato) e muda o estado para 'muted'.
 */
export function createAudioSender({ track, clock, streamId, send, source = 'system', onConfig = () => undefined, onState = () => undefined }) {
  const mic = source === 'mic';
  let muted = false;
  const timebase = createTimebase();
  const stats = { blocks: 0, blocksDropped: 0, packets: 0, bytes: 0, droppedAge: 0, droppedOffline: 0, droppedBuffered: 0, format: null, framesPerBlock: null, levelMax: 0, encodeErrors: 0 };
  let level = { max: 0, since: performance.now() };
  let config = null;
  let encoder = null;
  let state = 'starting';
  let seq = 0;
  let running = true;
  // O AudioEncoder do Chromium SINTETIZA o timestamp de saída: 1ª entrada + duração das saídas. Se a página travar e
  // blocos se perderem antes de entrar, esse carimbo fica para trás para sempre (medido: +0,5 s depois de uma
  // reconexão). Por isso ele é usado só como ÍNDICE DE AMOSTRA no fluxo que entrou no codificador, e o instante de
  // captura vem do bloco de entrada que contém essa amostra (fila com o carimbo real). NÃO vale com DTX (trechos sem
  // saída): por isso o microfone vai sem DTX (ver MIC_SEND).
  //
  // O carimbo de cada bloco tem variação de entrega (±2 ms medidos). Como o número de amostras é exato, o instante de
  // uma amostra é idx/taxa + o MENOR (carimbo − idx/taxa) do último segundo; uma descontinuidade real (> 50 ms, ex.:
  // blocos perdidos numa travada) recomeça o mínimo.
  const inputs = []; // { offUs, start } — start = índice da 1ª amostra do bloco no fluxo que entrou no codificador
  let inSamples = 0;
  let baseTsUs = null; // timestamp do 1º bloco que entrou no codificador
  const usPerSample = () => 1e6 / config.sampleRate;
  const minOffset = () => inputs.reduce((m, b) => Math.min(m, b.offUs), Infinity);
  const noteInput = (tsUs, frames) => {
    const offUs = tsUs - inSamples * usPerSample();
    if (inputs.length && offUs - minOffset() > 50_000) inputs.length = 0; // descontinuidade: o mínimo antigo não vale
    inputs.push({ offUs, start: inSamples });
    inSamples += frames;
    while (inputs.length && inputs[0].start < inSamples - config.sampleRate) inputs.shift(); // último segundo
  };
  const captureTsOf = (chunkTsUs) => {
    if (baseTsUs === null || !inputs.length) return null;
    const idx = Math.round(((chunkTsUs - baseTsUs) * config.sampleRate) / 1e6);
    return idx * usPerSample() + minOffset();
  };
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();

  const setState = (next, detail) => {
    if (state === next) return;
    state = next;
    onState(next, detail);
  };

  function finish(next, detail) {
    if (!running) return;
    running = false;
    reader.cancel().catch(() => undefined);
    if (encoder && encoder.state !== 'closed') encoder.close();
    setState(next, detail);
  }

  let pendingProfile = null;
  let profile = null; // D6: { bitrate, channels } escolhido pelo controle (null = padrão)
  let inputChannels = null;
  function setupEncoder(data) {
    inputChannels ??= data.numberOfChannels;
    const natural = mic ? 1 : Math.min(2, data.numberOfChannels);
    const channels = profile ? Math.min(profile.channels, natural) : natural;
    const bitrate = profile?.bitrate ?? (mic ? MIC_SEND.bitrate : channels === 2 ? AUDIO_SEND.bitrateStereo : AUDIO_SEND.bitrateMono);
    config = { codec: 'opus', sampleRate: data.sampleRate, channels, frameMs: AUDIO_SEND.frameMs, bitrate };
    encoder = new AudioEncoder({
      output: (chunk) => {
        seq += 1;
        const tsUs = captureTsOf(chunk.timestamp) ?? chunk.timestamp;
        const perf = timebase.toPerfMs(tsUs);
        const captureMs = clock.toServerMs(perf ?? performance.now());
        if (clock.now() - captureMs > AUDIO_SEND.maxAgeMs) return void (stats.droppedAge += 1);
        const id = streamId();
        if (!id) return void (stats.droppedOffline += 1);
        const payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
        const packet = packAudio({ stream: id, source, seq, captureMs, timestampUs: tsUs, data: payload });
        const result = send(packet);
        if (result === 'sent') {
          stats.packets += 1;
          stats.bytes += packet.byteLength;
        } else if (result === 'buffered') stats.droppedBuffered += 1;
        else stats.droppedOffline += 1;
      },
      error: (error) => {
        stats.encodeErrors += 1;
        finish('unavailable', `codificador: ${error?.message ?? error}`);
      },
    });
    encoder.configure({ codec: 'opus', sampleRate: config.sampleRate, numberOfChannels: channels, bitrate: config.bitrate, opus: { frameDuration: AUDIO_SEND.frameMs * 1000, ...(mic ? { usedtx: MIC_SEND.usedtx, application: 'voip' } : {}) } });
    onConfig(config);
  }

  track.addEventListener('ended', () => finish('ended', 'a captura de áudio foi encerrada'), { once: true });

  (async () => {
    while (running) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const arrival = performance.now();
      try {
        stats.blocks += 1;
        timebase.observe(value.timestamp, arrival);
        stats.format ??= value.format;
        stats.framesPerBlock ??= value.numberOfFrames;
        if (stats.blocks % 10 === 1) {
          const r = rmsOf(value);
          if (r !== null) level.max = Math.max(level.max, r);
        }
        if (pendingProfile) {
          // Troca de perfil (D6): fecha o codificador e abre outro no próximo bloco (o espectador recebe o novo
          // audio_config; cada pacote Opus é independente, então não há corte além do bloco da troca).
          profile = pendingProfile;
          pendingProfile = null;
          if (encoder && encoder.state !== 'closed') encoder.close();
          encoder = null;
          inputs.length = 0;
          inSamples = 0;
          baseTsUs = null;
        }
        if (!encoder) {
          setupEncoder(value);
          setState(muted ? 'muted' : 'live');
        }
        if (muted) stats.blocksMuted = (stats.blocksMuted ?? 0) + 1; // mudo: nada é codificado nem enviado
        else if (encoder.encodeQueueSize > AUDIO_SEND.maxEncodeQueue) stats.blocksDropped += 1;
        else if (encoder.state === 'configured') {
          baseTsUs ??= value.timestamp;
          noteInput(value.timestamp, value.numberOfFrames);
          const input = withChannels(value, config.channels);
          encoder.encode(input);
          if (input !== value) input.close();
        }
      } finally {
        value.close();
      }
    }
    if (running) finish('ended', 'a trilha de áudio terminou');
  })().catch((error) => finish('unavailable', `leitura: ${error?.message ?? error}`));

  return {
    get config() {
      return config;
    },
    get state() {
      return state;
    },
    stats,
    timebase,
    /** Nível máximo no último segundo (0–1), e zera a janela. */
    takeLevel() {
      const now = performance.now();
      const value = level.max;
      if (now - level.since >= AUDIO_SEND.levelWindowMs) level = { max: 0, since: now };
      stats.levelMax = value;
      return value;
    },
    get muted() {
      return muted;
    },
    get inputChannels() {
      return inputChannels;
    },
    /** D6: muda bitrate/canais (aplicado no próximo bloco). */
    setProfile(next) {
      if (config && next.bitrate === config.bitrate && next.channels === config.channels) return;
      pendingProfile = next;
    },
    setMuted(next) {
      muted = Boolean(next);
      if (running && encoder) setState(muted ? 'muted' : 'live');
    },
    get source() {
      return source;
    },
    stop(detail = 'transmissão encerrada') {
      finish('ended', detail);
    },
  };
}

/**
 * Testes (`?fake=1&fakeaudio=1`): trilha estéreo SINTÉTICA — 440 Hz à esquerda, 880 Hz à direita, contínuos.
 * Permite verificar, ponta a ponta, que o áudio chega com conteúdo real e com os dois canais separados.
 */
export async function createFakeAudioTrack({ claqueteMs = 0 } = {}) {
  const ctx = new AudioContext({ sampleRate: 48000 });
  await ctx.resume().catch(() => undefined);
  const merger = ctx.createChannelMerger(2);
  if (claqueteMs) {
    // Claquete (D4): bipe de 1 kHz, 60 ms, começando EXATAMENTE em cada fronteira de `claqueteMs` do relógio da página
    // (a mesma do quadro branco do vídeo). Os tons contínuos ficam baixos para o bipe se destacar.
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.frequency.value = 1000;
    env.gain.value = 0;
    osc.connect(env);
    env.connect(merger, 0, 0);
    env.connect(merger, 0, 1);
    osc.start();
    const perfNow = performance.now();
    const ctxNow = ctx.currentTime;
    const first = Math.ceil((perfNow + 200) / claqueteMs) * claqueteMs;
    for (let i = 0; i < 900; i += 1) {
      const at = ctxNow + (first + i * claqueteMs - perfNow) / 1000;
      env.gain.setValueAtTime(0.6, at);
      env.gain.setValueAtTime(0, at + 0.06);
    }
  }
  for (const [freq, channel] of [[440, 0], [880, 1]]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    gain.gain.value = claqueteMs ? 0.004 : 0.25;
    osc.connect(gain).connect(merger, 0, channel);
    osc.start();
  }
  const dest = ctx.createMediaStreamDestination();
  dest.channelCount = 2;
  merger.connect(dest);
  const track = dest.stream.getAudioTracks()[0];
  track.addEventListener('ended', () => ctx.close().catch(() => undefined), { once: true });
  return { track, context: ctx };
}
