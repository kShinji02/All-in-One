/**
 * Ferramentas de diagnóstico de áudio (D0/D2): tons de teste agendados no RELÓGIO DO ÁUDIO (não em temporizadores,
 * que o navegador reduz em abas ocultas — foi o que silenciou o C1 da D0) e detecção de frequências (Goertzel).
 * Nada é gravado: a análise produz só números (nível relativo por frequência).
 */

/** Tom contínuo (ou bipes) agendado no relógio do AudioContext. Devolve uma função para parar. */
export async function playTone({ freq = 1000, gain = 0.12, beeps = false }) {
  const ctx = new AudioContext();
  await ctx.resume().catch(() => undefined);
  const out = ctx.createGain();
  out.gain.value = gain;
  out.connect(ctx.destination);
  const osc = ctx.createOscillator();
  osc.frequency.value = freq;
  if (beeps) {
    // 250 ms ligado a cada 1 s, por 10 minutos, tudo agendado no relógio do áudio.
    const env = ctx.createGain();
    env.gain.value = 0;
    const t0 = ctx.currentTime + 0.1;
    for (let i = 0; i < 600; i += 1) {
      env.gain.setValueAtTime(1, t0 + i);
      env.gain.setValueAtTime(0, t0 + i + 0.25);
    }
    osc.connect(env).connect(out);
  } else osc.connect(out);
  osc.start();
  return () => ctx.close().catch(() => undefined);
}

/** Janelas de análise de 100 ms (resolução de 10 Hz). Blocos de 10 ms (100 Hz de resolução) vazavam −21 a −26 dB. */
export const ANALYSIS_SAMPLES = 4800;

const HANN = new Float32Array(ANALYSIS_SAMPLES).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (ANALYSIS_SAMPLES - 1)));
const hannFor = (n) => (n === ANALYSIS_SAMPLES ? HANN : new Float32Array(n).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))));

/**
 * Potência de uma frequência num bloco (algoritmo de Goertzel), com janela de Hann para reduzir o vazamento.
 * Escala: um seno de amplitude A dá A²/16 (ver `toDbfs`).
 */
export function goertzel(samples, sampleRate, freq) {
  const k = (2 * Math.PI * freq) / sampleRate;
  const coeff = 2 * Math.cos(k);
  const n = samples.length;
  const w = hannFor(n);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i += 1) {
    const s0 = samples[i] * w[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (n * n);
}

/** Potência → dBFS de pico: um seno de amplitude 1 (escala cheia) dá 0 dBFS. */
export const toDbfs = (power) => (power > 0 ? 10 * Math.log10(power * 16) : -Infinity);

/** Critérios do detector (C7). Calibrados com sinais conhecidos em `test/tones.test.mjs` e no e2e do detector. */
export const DETECTION = {
  minLevelDbfs: -60, // abaixo disto é ruído/silêncio, mesmo que seja "o mais forte"
  minSnrDb: 15, // o tom tem de sobressair ao entorno (f ± 40 e ± 80 Hz) por 15 dB
  sideOffsetsHz: [-80, -40, 40, 80], // fora do lóbulo principal da janela de Hann de 100 ms (±20 Hz)
  minBlocks: 40, // ≥ 4 s de áudio analisado
  scanHz: [100, 4000, 10], // varredura para a frequência predominante
};

/** Acumulador puro (usado pela análise da trilha e pelos testes): potências médias no tom, no entorno e na varredura. */
export function createToneAccumulator(freqs, sampleRate) {
  const side = DETECTION.sideOffsetsHz;
  const [lo, hi, step] = DETECTION.scanHz;
  const scan = [];
  for (let f = lo; f <= hi; f += step) scan.push(f);
  const acc = { blocks: 0, tone: freqs.map(() => 0), side: freqs.map(() => 0), scan: scan.map(() => 0), energy: 0 };
  return {
    add(frame) {
      freqs.forEach((f, i) => {
        acc.tone[i] += goertzel(frame, sampleRate, f);
        acc.side[i] += side.reduce((sum, d) => sum + goertzel(frame, sampleRate, f + d), 0) / side.length;
      });
      scan.forEach((f, i) => (acc.scan[i] += goertzel(frame, sampleRate, f)));
      let e = 0;
      for (let i = 0; i < frame.length; i += 1) e += frame[i] * frame[i];
      acc.energy += e / frame.length;
      acc.blocks += 1;
    },
    summary() {
      const n = acc.blocks || 1;
      const round1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
      const tones = {};
      freqs.forEach((f, i) => {
        const levelDbfs = toDbfs(acc.tone[i] / n);
        const noiseDbfs = toDbfs(acc.side[i] / n);
        const snrDb = Number.isFinite(levelDbfs) ? levelDbfs - (Number.isFinite(noiseDbfs) ? noiseDbfs : -200) : -Infinity;
        tones[f] = { levelDbfs: round1(levelDbfs), noiseDbfs: round1(noiseDbfs), snrDb: round1(snrDb), present: acc.blocks > 0 && levelDbfs >= DETECTION.minLevelDbfs && snrDb >= DETECTION.minSnrDb };
      });
      const best = acc.scan.reduce((b, p, i) => (p > acc.scan[b] ? i : b), 0);
      const strongest = Math.max(...freqs.map((f) => tones[f].levelDbfs ?? -Infinity));
      for (const f of freqs) tones[f].relativeDb = Number.isFinite(strongest) && tones[f].levelDbfs !== null ? round1(tones[f].levelDbfs - strongest) : null;
      const rms = Math.sqrt(acc.energy / n);
      return {
        blocks: acc.blocks,
        seconds: round1((acc.blocks * ANALYSIS_SAMPLES) / sampleRate) ?? 0,
        rmsDbfs: round1(rms > 0 ? 20 * Math.log10(rms) : -Infinity),
        predominantHz: acc.blocks && acc.scan[best] > 0 ? scan[best] : null,
        predominantDbfs: acc.blocks ? round1(toDbfs(acc.scan[best] / n)) : null,
        tones,
      };
    },
  };
}

/**
 * Lê `seconds` de uma trilha de áudio (canal 0) e mede cada frequência: nível absoluto (dBFS), ruído no entorno,
 * relação sinal/ruído e presença; também a frequência predominante e o nível geral. Nada é guardado.
 */
export async function analyzeTones(track, freqs, { seconds = 6 } = {}) {
  const clone = track.clone();
  const reader = new MediaStreamTrackProcessor({ track: clone }).readable.getReader();
  let acc = null;
  let sampleRate = null;
  const frame = new Float32Array(ANALYSIS_SAMPLES); // junta blocos de 10 ms em janelas de 100 ms
  let fill = 0;
  const until = performance.now() + seconds * 1000;
  while (performance.now() < until) {
    const got = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r(null), 1500))]);
    if (!got || got.done) break;
    const data = got.value;
    sampleRate ??= data.sampleRate;
    acc ??= createToneAccumulator(freqs, sampleRate);
    const buf = new Float32Array(data.numberOfFrames);
    data.copyTo(buf, { planeIndex: 0, format: 'f32-planar' });
    data.close();
    for (let i = 0; i < buf.length; i += 1) {
      frame[fill] = buf[i];
      fill += 1;
      if (fill === ANALYSIS_SAMPLES) {
        acc.add(frame);
        fill = 0;
      }
    }
  }
  reader.cancel().catch(() => undefined);
  clone.stop();
  return { sampleRate, ...(acc ?? createToneAccumulator(freqs, 48000)).summary() };
}

/**
 * Veredito do C7 (puro). `valid` = a execução permite concluir algo; `isolated` só faz sentido se `valid`.
 * Bipes de 660 Hz na janela capturada, 1000 Hz noutra janela do MESMO navegador, 1300 Hz noutro programa.
 */
export function classifyIsolation({ surface, analysis }) {
  const t = analysis?.tones ?? {};
  const has = (f) => Boolean(t[f]?.present);
  const base = { surface, valid: false, isolated: null };
  if (surface !== 'window') return { ...base, code: 'wrong_surface', conclusion: `INVÁLIDO: a fonte capturada foi "${surface ?? 'desconhecida'}", não uma janela. Repita escolhendo a guia Janela e a janela dos bipes.` };
  if (!analysis || !analysis.blocks) return { ...base, code: 'no_samples', conclusion: 'INVÁLIDO: a trilha de áudio não entregou nenhuma amostra.' };
  if (analysis.blocks < DETECTION.minBlocks) return { ...base, code: 'too_short', conclusion: `INVÁLIDO: só ${analysis?.seconds ?? 0} s de áudio analisados (mínimo 4 s).` };
  if (!has(660)) {
    if ((analysis.rmsDbfs ?? -Infinity) < -70) return { ...base, code: 'silent', conclusion: 'INVÁLIDO: a trilha capturada estava em silêncio. Confira se os bipes estavam tocando na janela escolhida.' };
    return { ...base, code: 'no_660', conclusion: `INVÁLIDO: os bipes (660 Hz) não apareceram (predominante: ${analysis.predominantHz ?? '—'} Hz). Confira se a janela escolhida era a dos bipes.` };
  }
  if (!has(1000) && !has(1300)) return { ...base, valid: true, isolated: true, code: 'isolated', conclusion: 'ISOLADO: só o som da janela capturada (nem a outra janela do navegador, nem o outro programa).' };
  if (has(1000) && !has(1300)) return { ...base, valid: true, isolated: false, code: 'same_browser', conclusion: 'NÃO isolado: entra o som de OUTRAS janelas do mesmo navegador, mas não de outro programa.' };
  return { ...base, valid: true, isolated: false, code: 'system', conclusion: `NÃO isolado: entra o som de OUTRO programa${has(1000) ? ' e de outras janelas do mesmo navegador' : ''} (áudio do sistema).` };
}
