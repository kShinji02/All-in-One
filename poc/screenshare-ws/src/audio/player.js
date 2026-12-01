/**
 * Phase D · D3/D4 — reprodução do áudio no espectador (Activity).
 *
 * pacote v3 → AudioDecoder (um por fonte e transmissão) → AudioData → posição no tempo (captureMs + D, no relógio do
 * servidor, convertido para o quadro do AudioContext) → AudioWorklet (buffer por fonte, mixer) → saída.
 * - D por transmissão: fixo (D3) ou adaptativo (D4), `sync.js`;
 * - ganhos: fonte → transmissão → geral (o geral fica no worklet);
 * - "Ativar áudio": o AudioContext pode começar suspenso (autoplay bloqueado); um clique o retoma.
 * Nada é gravado: as amostras vão do decodificador ao worklet e dali para a saída.
 */
import { BASE, unpackAudio } from '../common.js';
import { PLAYOUT, createClockMap, createDelayController, planWrite, stretch } from './sync.js';

const SAMPLE_RATE = 48000;
const SEGMENTS = 64; // pacotes recentes guardados para saber "qual captura está tocando agora" (sincronia A/V)

export function createAudioPlayer({ clock, workletUrl = `${BASE}/assets/playout-worklet.js`, adaptive = true, claquete = false, onChange = () => undefined } = {}) {
  let diagnostics = false; // registros só para testes (ver setDiagnostics)
  let ctx = null;
  let node = null;
  let state = typeof AudioDecoder === 'function' && typeof AudioWorkletNode === 'function' ? 'idle' : 'unsupported';
  let starting = null;
  const map = createClockMap({ sampleRate: SAMPLE_RATE });
  const streams = new Map(); // id -> { delay, gain: {volume, muted}, sources: Map(name -> src), stats }
  const master = { volume: 1, muted: false };
  let background = false;
  let claqueteOn = claquete;

  const setState = (next) => {
    if (state === next) return;
    state = next;
    onChange({ type: 'state', state });
  };

  async function init() {
    if (state === 'unsupported') return;
    if (starting) return starting;
    starting = (async () => {
      try {
        ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
        await ctx.audioWorklet.addModule(workletUrl);
        node = new AudioWorkletNode(ctx, 'poc-playout', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        node.connect(ctx.destination);
        node.port.onmessage = (event) => onWorklet(event.data);
        applyMaster();
        ctx.addEventListener('statechange', () => setState(ctx.state === 'running' ? 'running' : 'suspended'));
        await Promise.race([ctx.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 300))]);
        setState(ctx.state === 'running' ? 'running' : 'suspended');
        for (const st of streams.values()) for (const src of st.sources.values()) applyGain(st, src);
      } catch (error) {
        setState('error');
        onChange({ type: 'error', error: String(error?.message ?? error) });
      }
    })();
    return starting;
  }

  /** "Ativar áudio": precisa vir de um clique (o navegador só libera o som com gesto). */
  async function activate() {
    await init();
    if (ctx && ctx.state !== 'running') await ctx.resume().catch(() => undefined);
    setState(ctx?.state === 'running' ? 'running' : state);
    return state;
  }

  function observeClock() {
    if (!ctx || !clock.synced) return;
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) map.observe(ts.contextTime, clock.toServerMs(ts.performanceTime));
    else map.observe(ctx.currentTime - (ctx.baseLatency || 0) - (ctx.outputLatency || 0), clock.now());
  }

  function stream(id) {
    let st = streams.get(id);
    if (!st) {
      st = { id, beeps: [], delay: createDelayController({ adaptive }), gain: { volume: 1, muted: false }, sources: new Map(), stats: { packets: 0, decoded: 0, late: 0, resets: 0, adjusts: 0, decodeErrors: 0, underruns: 0, notConfigured: 0 } };
      if (background) st.delay.setFloor(PLAYOUT.backgroundFloorMs);
      streams.set(id, st);
    }
    return st;
  }

  function keyOf(id, name) {
    return `${id}:${name}`;
  }

  function effectiveGain(st, src) {
    if (st.gain.muted || src.gain.muted) return 0;
    return st.gain.volume * src.gain.volume;
  }

  function applyGain(st, src) {
    node?.port.postMessage({ t: 'gain', key: src.key, gain: effectiveGain(st, src) });
  }

  function applyMaster() {
    node?.port.postMessage({ t: 'master', gain: master.muted ? 0 : master.volume });
  }

  function closeSource(src) {
    src.pending = [];
    src.submitted = [];
    if (src.decoder && src.decoder.state !== 'closed') src.decoder.close();
    src.decoder = null;
    src.configKey = '';
  }

  /** Configura (ou reconfigura) a fonte `name` de uma transmissão a partir dos metadados de `streams`. */
  async function configure(id, name, cfg) {
    const st = stream(id);
    let src = st.sources.get(name);
    if (!src) {
      src = { name, key: keyOf(id, name), pending: [], decoder: null, configKey: '', nextFrame: null, segments: [], gain: { volume: 1, muted: false }, state: cfg?.state ?? 'live', unsupported: false, worklet: null };
      st.sources.set(name, src);
      applyGain(st, src);
    }
    src.state = cfg?.state ?? src.state;
    if (!cfg?.codec) return src;
    const decoderConfig = { codec: cfg.codec, sampleRate: cfg.sampleRate, numberOfChannels: cfg.channels };
    const configKey = JSON.stringify(decoderConfig);
    if (src.decoder && src.configKey === configKey) return src;
    closeSource(src);
    const { supported } = await AudioDecoder.isConfigSupported(decoderConfig).catch(() => ({ supported: false }));
    if (!supported) {
      src.unsupported = true;
      onChange({ type: 'unsupported', stream: id, source: name });
      return src;
    }
    src.unsupported = false;
    src.configKey = configKey;
    const decoder = new AudioDecoder({
      output: (data) => onDecoded(st, src, decoder, data),
      error: () => {
        st.stats.decodeErrors += 1;
        closeSource(src);
        configure(id, name, cfg); // recomeça (cada pacote Opus é independente: não precisa de quadro-chave)
      },
    });
    decoder.configure(decoderConfig);
    src.decoder = decoder;
    return src;
  }

  function onDecoded(st, src, decoder, data) {
    try {
      if (src.decoder !== decoder || !streams.has(st.id)) return;
      // Captura do pacote: pela ORDEM (um AudioData por pacote Opus), não pelo timestamp de saída do decodificador,
      // que pode ser sintetizado (1º + duração) e se perder depois de lacunas. A entrada da fila é consumida ANTES de
      // qualquer retorno: na partida, saídas que chegavam antes do worklet retornavam sem consumi-la e todas as
      // seguintes ficavam N pacotes (N × 20 ms) defasadas, para sempre (claquete sintética: −105 a −332 ms constantes,
      // com a sincronia contínua em ~2 ms, porque ela usava a mesma associação errada).
      if (diagnostics && (src.tsLog ??= []).length < 30) src.tsLog.push({ out: Math.round(data.timestamp / 1000), q0: src.pending[0] === undefined ? null : Math.round(src.pending[0]), q1: src.pending[1] === undefined ? null : Math.round(src.pending[1]), frames: data.numberOfFrames });
      const queued = src.pending.shift();
      const submittedAt = src.submitted?.shift();
      if (!ctx || !node) return;
      st.stats.decoded += 1;
      const n = data.numberOfFrames;
      const planes = [];
      for (let c = 0; c < Math.min(2, data.numberOfChannels); c += 1) {
        const p = new Float32Array(n);
        data.copyTo(p, { planeIndex: c, format: 'f32-planar' });
        planes.push(p);
      }
      if (planes.length === 1) planes.push(planes[0].slice());
      if (diagnostics && submittedAt !== undefined && (st.decodeLat ??= []).length < 20_000) st.decodeLat.push({ at: performance.now(), ms: performance.now() - submittedAt });
      const captureMs = queued ?? data.timestamp / 1000;
      observeClock();
      if (!map.ready || ctx.state !== 'running') return; // sem saída ainda: não acumula nada
      const perf = performance.now();
      const renderFrame = Math.round(ctx.currentTime * SAMPLE_RATE);
      // O worklet precisa do dado quando o RENDER chega à posição, que vem antes da SAÍDA pelo atraso do caminho de
      // saída do navegador (buffers + dispositivo). Esse atraso entra em D: D ≥ chegada + decodificação + saída.
      const pipelineMs = Math.max(0, ((renderFrame - map.frameAt(clock.now())) / SAMPLE_RATE) * 1000);
      const needMs = clock.now() - captureMs + pipelineMs;
      st.pipelineMs = pipelineMs;
      st.delay.observeAudio(needMs, perf);
      if (st.stats.decoded <= 10) return; // aquecimento (~200 ms): D já começa com o atraso real deste caminho
      const d = st.delay.update(perf);
      const targetFrame = map.frameAt(captureMs + d);
      const plan = planWrite({ nextFrame: src.nextFrame, targetFrame, length: n, renderFrame, sampleRate: SAMPLE_RATE });
      if (plan.late) {
        st.stats.late += 1;
        // Diagnóstico (testes/D6): quando e quanto passou de D (atraso total na decodificação, pipeline de saída incluso).
        if (diagnostics && (st.lateLog ??= []).length < 2000) st.lateLog.push({ at: perf, needMs: Math.round(needMs), D: Math.round(d), captureMs, decodeMs: submittedAt === undefined ? null : Math.round(perf - submittedAt), pipelineMs: Math.round(pipelineMs) });
        st.delay.onUnderrun(needMs, perf); // o atraso real passou de D: sobe D
      }
      if (plan.reset && src.nextFrame !== null) st.stats.resets += 1;
      if (plan.adjust) st.stats.adjusts += 1;
      if (claqueteOn && src.name === 'system') detectBeep(st, src, planes[0], plan.start);
      const out = stretch(planes, plan.adjust);
      const len = out[0].length;
      node.port.postMessage({ t: 'write', key: src.key, start: plan.start, planes: out }, out.map((p) => p.buffer));
      src.nextFrame = plan.start + len;
      src.segments.push({ frame: plan.start, len, captureMs, msPerFrame: ((n / len) * 1000) / SAMPLE_RATE });
      if (src.segments.length > SEGMENTS) src.segments.shift();
    } finally {
      data.close();
    }
  }

  /** Testes (D4, claquete): início de cada bipe → instante (relógio do servidor) em que ele SAI no alto-falante. */
  function detectBeep(st, src, samples, startFrame) {
    src.sinceLoud ??= 0;
    for (let i = 0; i < samples.length; i += 1) {
      if (Math.abs(samples[i]) > 0.1) {
        // Início de bipe = primeira amostra alta depois de ≥ 100 ms sem amostras altas.
        if (src.sinceLoud >= 4800) {
          st.beeps.push(map.serverAt(startFrame + i));
          if (st.beeps.length > 200) st.beeps.shift();
        }
        src.sinceLoud = 0;
      } else src.sinceLoud += 1;
    }
  }

  /** Diagnóstico (testes): pacotes que chegaram à decodificação depois de D. */
  function lateLog(id) {
    return streams.get(id)?.lateLog ?? [];
  }
  function decodeLatency(id) {
    return streams.get(id)?.decodeLat ?? [];
  }

  function onWorklet(msg) {
    if (msg.t !== 'stats') return;
    for (const st of streams.values()) {
      let underruns = 0;
      for (const src of st.sources.values()) {
        const w = msg.keys[src.key];
        if (!w) continue;
        src.worklet = w;
        underruns += w.underruns;
      }
      st.stats.underruns = underruns;
    }
  }

  /** Captura (relógio do servidor) do áudio que está SAINDO agora nesta transmissão; null se nada está tocando. */
  function audibleCaptureMs(id) {
    const st = streams.get(id);
    if (!st || !map.ready || !clock.synced) return null;
    const f = map.frameAt(clock.now());
    for (const src of st.sources.values()) {
      for (let i = src.segments.length - 1; i >= 0; i -= 1) {
        const seg = src.segments[i];
        if (f >= seg.frame && f < seg.frame + seg.len) return seg.captureMs + (f - seg.frame) * seg.msPerFrame;
      }
    }
    return null;
  }

  return {
    lateLog,
    decodeLatency,
    /** Diagnóstico: deslocamento do mapa de relógio (contexto − servidor, ms). */
    get clockOffsetMs() {
      return map.offsetMs;
    },
    /** Diagnóstico: primeiras saídas do decodificador (timestamp × fila de capturas). */
    tsLog(id) {
      return [...(streams.get(id)?.sources.values() ?? [])].map((x) => x.tsLog ?? []);
    },
    /** Diagnóstico (testes): liga o registro de atrasos e da latência do decodificador. */
    setDiagnostics(on) {
      diagnostics = Boolean(on);
    },
    get state() {
      return state;
    },
    get context() {
      return ctx;
    },
    init,
    activate,
    configure,
    /** Pacote v3 recebido pelo WebSocket. */
    onPacket(buffer) {
      const p = unpackAudio(buffer);
      const st = streams.get(p.stream);
      const src = st?.sources.get(p.source);
      if (!st || !src) return;
      st.stats.packets += 1;
      if (!src.decoder || src.decoder.state !== 'configured') return void (st.stats.notConfigured += 1);
      if (src.decoder.decodeQueueSize > 20) return; // decodificador atrasado: não acumula
      src.pending.push(p.captureMs);
      if (src.pending.length > 64) src.pending.shift();
      (src.submitted ??= []).push(performance.now()); // diagnóstico: tempo dentro do AudioDecoder (fila de 64, alinhada à `pending`)
      if (src.submitted.length > 64) src.submitted.shift();
      src.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(p.captureMs * 1000), data: p.data }));
    },
    /** D8: em segundo plano, D ganha um piso maior (ninguém vê o vídeo; o segundo plano tem menos CPU). */
    setBackground(hidden) {
      for (const st of streams.values()) st.delay.setFloor(hidden ? PLAYOUT.backgroundFloorMs : 0);
      background = hidden;
    },
    /** Atraso "pronto para apresentar" do vídeo da transmissão (entra no cálculo de D, D4). */
    observeVideo(id, lagMs) {
      streams.get(id)?.delay.observeVideo(lagMs, performance.now());
    },
    setClaquete(on) {
      claqueteOn = Boolean(on);
    },
    beeps(id) {
      return streams.get(id)?.beeps ?? [];
    },
    delayMs(id) {
      return streams.get(id)?.delay.ms ?? null;
    },
    audibleCaptureMs,
    /** Há áudio desta transmissão saindo (contexto rodando, alguma fonte tocando, sem mudo geral)? */
    isPlaying(id) {
      if (state !== 'running' || master.muted) return false;
      const st = streams.get(id);
      if (!st || st.gain.muted) return false;
      return [...st.sources.values()].some((src) => src.decoder && !src.gain.muted && src.state === 'live' && src.segments.length > 0);
    },
    /** Reconexão (do transmissor ou deste espectador): esvazia os buffers e volta D ao inicial (plano, 5.5). */
    reset(id) {
      const st = streams.get(id);
      if (!st) return;
      st.delay.reset();
      for (const src of st.sources.values()) {
        src.nextFrame = null;
        src.segments = [];
        node?.port.postMessage({ t: 'clear', key: src.key });
      }
    },
    removeSource(id, name) {
      const st = streams.get(id);
      const src = st?.sources.get(name);
      if (!src) return;
      closeSource(src);
      node?.port.postMessage({ t: 'remove', key: src.key });
      st.sources.delete(name);
    },
    removeStream(id) {
      const st = streams.get(id);
      if (!st) return;
      for (const name of [...st.sources.keys()]) this.removeSource(id, name);
      streams.delete(id);
    },
    setStreamGain(id, { volume, muted }) {
      const st = stream(id);
      if (Number.isFinite(volume)) st.gain.volume = Math.max(0, Math.min(1, volume));
      if (typeof muted === 'boolean') st.gain.muted = muted;
      for (const src of st.sources.values()) applyGain(st, src);
    },
    setSourceGain(id, name, { volume, muted }) {
      const st = streams.get(id);
      const src = st?.sources.get(name);
      if (!src) return;
      if (Number.isFinite(volume)) src.gain.volume = Math.max(0, Math.min(1, volume));
      if (typeof muted === 'boolean') src.gain.muted = muted;
      applyGain(st, src);
    },
    setMaster({ volume, muted }) {
      if (Number.isFinite(volume)) master.volume = Math.max(0, Math.min(1, volume));
      if (typeof muted === 'boolean') master.muted = muted;
      applyMaster();
    },
    get master() {
      return { ...master };
    },
    streamGain(id) {
      return streams.get(id)?.gain ?? null;
    },
    /** Números para o cartão e o painel (nunca amostras). */
    stats(id) {
      const st = streams.get(id);
      if (!st) return null;
      const sources = {};
      for (const [name, src] of st.sources) {
        const w = src.worklet;
        sources[name] = {
          state: src.state,
          unsupported: src.unsupported,
          muted: src.gain.muted,
          volume: src.gain.volume,
          level: w?.level ?? 0,
          underruns: w?.underruns ?? 0,
          late: w?.late ?? 0,
          bufferMs: w ? Math.round((w.aheadFrames / SAMPLE_RATE) * 1000) : null,
        };
      }
      const inputs = st.delay.inputs(performance.now());
      return { streamMuted: st.gain.muted, streamVolume: st.gain.volume, delayMs: st.delay.ms, pipelineMs: st.pipelineMs ?? null, audioNeedP95Ms: inputs.audioP95, videoReadyP95Ms: inputs.videoP95, ...st.stats, sources };
    },
  };
}
