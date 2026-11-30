/**
 * Phase D · D3/D4 — lógica PURA da reprodução (testável no Node, sem Web Audio):
 * - `createDelayController`: o atraso de reprodução `D` por transmissão (plano, 5.4);
 * - `planWrite`: onde escrever cada pacote decodificado no buffer do worklet, com correção suave por amostra
 *   (compressão/expansão de no máximo 0,5%) e pulo quando o erro passa do teto (5.4 e 6);
 * - `stretch`: tira ou repete amostras espaçadas de um bloco (a "compressão de tempo" inaudível);
 * - `createClockMap`: relógio do servidor ↔ quadro do AudioContext (5.2).
 */

export const PLAYOUT = Object.freeze({
  // D inicial (e depois de reconexões). O plano (5.5) dizia 120 ms; medido (stress/probe-d-trace.mjs): nos primeiros ~2 s
  // a decodificação + saída leva ~115–127 ms (decodificador e worklet frios), e com D = 120 havia 1–3 cortes de partida
  // em ~1 de 4 execuções. Com 150 ms há folga na partida; D desce sozinho (10 ms a cada 2 s) até o necessário.
  initialMs: 150,
  minMs: 60,
  maxMs: 400,
  marginMs: 20,
  windowMs: 5000, // janela dos p95
  stepDownMs: 10, // diminui no máximo 10 ms…
  stepDownEveryMs: 2000, // …a cada 2 s
  hardCapMs: 200, // buffer acima de D + 200 ms: pula para a frente
  maxStretch: 1 / 200, // no máximo 1 amostra a cada 200 (0,5%)
  toleranceMs: 2, // erro abaixo disto: nenhuma correção
  warmupMs: 1000, // 1º segundo depois de começar/recomeçar: amostras ignoradas (1º quadro-chave, carga do worklet)
  lateStepMs: 10, // cada pacote atrasado (depois do aquecimento) soma 10 ms a D: aprende com cortes isolados
  lateHoldMs: 30_000, // depois de um surto de atrasos (≥ 3 em 1 s), D não desce por 30 s (o próximo pico costuma vir)
  // D6: também depois de um atraso ISOLADO. Medido na queda brusca da subida: D descia de ~370 para ~210 ms no minuto
  // seguinte e o próximo pico (chegada do áudio até ~200 ms + decodificação) pegava D já baixo (1–3 cortes/min).
  isolatedLateHoldMs: 30_000,
  // …mas não na PARTIDA (cortes isolados esperados enquanto D sobe do inicial): senão D ficava acima do necessário por
  // 30 s numa rede local estável (e2e audio-playback: D 132 ms, critério ≤ 120).
  isolatedHoldAfterMs: 10_000,
  backgroundFloorMs: 200, // página oculta: ninguém vê o vídeo; mais folga contra a CPU reduzida do segundo plano
});

function p95(samples) {
  if (!samples.length) return null;
  const s = samples.map((x) => x.v).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
}

/**
 * Atraso adaptativo `D` = clamp(max(p95 do atraso de chegada do áudio, p95 do atraso "pronto" do vídeo) + 20, 60, 400).
 * Sobe na hora (inclusive num esvaziamento do buffer); desce devagar (10 ms a cada 2 s). `adaptive: false` = D fixo (D3).
 */
export function createDelayController({ adaptive = true, initialMs = PLAYOUT.initialMs, cfg = PLAYOUT } = {}) {
  let d = initialMs;
  let lastDown = -Infinity;
  let firstAt = null;
  let floor = 0;
  let lateBurstAt = -Infinity;
  let lateIsolatedAt = -Infinity;
  const audio = [];
  const video = [];
  const late = [];
  const accept = (t) => {
    firstAt ??= t;
    return t - firstAt >= cfg.warmupMs;
  };
  const trim = (list, t) => {
    while (list.length && t - list[0].t > cfg.windowMs) list.shift();
  };
  const target = (t) => {
    trim(audio, t);
    trim(video, t);
    const a = p95(audio);
    const v = p95(video);
    if (a === null && v === null) return null;
    return Math.min(cfg.maxMs, Math.max(cfg.minMs, Math.max(a ?? -Infinity, v ?? -Infinity) + cfg.marginMs));
  };
  return {
    get ms() {
      return d;
    },
    observeAudio(lagMs, t) {
      if (Number.isFinite(lagMs) && accept(t)) audio.push({ v: lagMs, t });
    },
    observeVideo(lagMs, t) {
      if (Number.isFinite(lagMs) && accept(t)) video.push({ v: lagMs, t });
    },
    /** Recalcula D. Devolve o valor atual. */
    update(t) {
      if (!adaptive) return d;
      const computed = target(t);
      if (computed === null && floor <= d) return d;
      const want = Math.max(computed ?? d, floor);
      if (want > d) {
        d = want; // sobe rápido
        lastDown = t;
      } else if (want < d && t - lastDown >= cfg.stepDownEveryMs && t - lateBurstAt >= cfg.lateHoldMs && t - lateIsolatedAt >= cfg.isolatedLateHoldMs) {
        d = Math.max(want, d - cfg.stepDownMs); // desce devagar
        lastDown = t;
      }
      return d;
    },
    /**
     * Pacote atrasado (o buffer esvaziou): sobe JÁ para o novo valor do p95 (com esta amostra), sem esperar a próxima
     * atualização. Um atraso isolado (ex.: rajada de pacotes velhos na partida) não move o p95 e não leva D ao teto.
     */
    onUnderrun(lagMs, t) {
      if (!adaptive) return d;
      if (!Number.isFinite(lagMs) || !accept(t)) return d;
      audio.push({ v: lagMs, t });
      late.push({ v: lagMs, t });
      while (late.length && t - late[0].t > 1000) late.shift();
      // Atraso sustentado (≥ 3 pacotes em 1 s, ex.: a banda caiu de repente): sobe já para o maior visto + margem.
      // Isolado (ex.: rajada na partida): só o p95, que um caso não move.
      const sustained = late.length >= 3 ? Math.min(cfg.maxMs, Math.max(...late.map((x) => x.v)) + cfg.marginMs) : null;
      if (sustained !== null) lateBurstAt = t;
      else if (t - firstAt >= cfg.isolatedHoldAfterMs) lateIsolatedAt = t;
      // Cada corte, mesmo isolado, sobe D um pouco (sessão longa medida: cortes isolados recorrentes sob carga de CPU,
      // que o p95 não via). Um caso só na partida é coberto pelo aquecimento.
      const want = Math.min(cfg.maxMs, Math.max(target(t) ?? 0, sustained ?? 0, d + cfg.lateStepMs));
      if (want > d) {
        d = want;
        lastDown = t;
      }
      return d;
    },
    /** Piso de D (ex.: página em segundo plano). 0 = sem piso; D desce devagar depois, como sempre. */
    setFloor(ms) {
      floor = Math.max(0, Math.min(cfg.maxMs, ms || 0));
    },
    /** As entradas de D (p95 em ms) — para o painel e para diagnóstico. */
    inputs(t) {
      trim(audio, t);
      trim(video, t);
      return { audioP95: p95(audio), videoP95: p95(video) };
    },
    reset() {
      d = initialMs;
      firstAt = null;
      lateBurstAt = -Infinity;
      lateIsolatedAt = -Infinity;
      late.length = 0;
      audio.length = 0;
      video.length = 0;
      lastDown = -Infinity;
    },
  };
}

/**
 * Onde escrever um pacote de `length` amostras cuja posição ideal é `targetFrame`.
 * - `nextFrame` (fim do pacote anterior desta fonte) dá a continuidade: sem lacunas nem sobreposição;
 * - o erro (nextFrame − targetFrame) é corrigido aos poucos (`adjust` > 0 tira amostras, < 0 repete);
 * - erro maior que o teto, ou posição já tocada (`renderFrame`): recomeça na posição ideal (`reset`).
 * Retorna `{ start, adjust, reset, late }`.
 */
export function planWrite({ nextFrame, targetFrame, length, renderFrame, sampleRate, cfg = PLAYOUT }) {
  const guard = Math.ceil(sampleRate * 0.003) + 128; // um quantum de render + 3 ms de folga
  const minStart = renderFrame + guard;
  const hardCap = (cfg.hardCapMs / 1000) * sampleRate;
  const tolerance = (cfg.toleranceMs / 1000) * sampleRate;
  if (nextFrame === null || nextFrame === undefined) {
    // Primeiro pacote (ou depois de um recomeço): direto na posição ideal, se ainda der tempo.
    const late = targetFrame < minStart;
    return { start: Math.max(targetFrame, minStart), adjust: 0, reset: true, late };
  }
  if (nextFrame < minStart) {
    // A continuidade já ficou para trás (faltaram dados): lacuna; recomeça onde deveria estar, sem acumular atraso.
    return { start: Math.max(targetFrame, minStart), adjust: 0, reset: true, late: targetFrame < minStart };
  }
  const error = nextFrame - targetFrame;
  if (Math.abs(error) > hardCap) return { start: Math.max(targetFrame, minStart), adjust: 0, reset: true, late: targetFrame < minStart };
  if (Math.abs(error) <= tolerance) return { start: nextFrame, adjust: 0, reset: false, late: false };
  const maxAdjust = Math.max(1, Math.floor(length * cfg.maxStretch));
  const adjust = Math.sign(error) * Math.min(maxAdjust, Math.round(Math.abs(error)));
  return { start: nextFrame, adjust, reset: false, late: false };
}

/**
 * Compressão/expansão de tempo: `adjust` > 0 tira `adjust` amostras espaçadas; < 0 repete |adjust| amostras.
 * `planes`: um Float32Array por canal (mesmo tamanho). Devolve novos planos.
 */
export function stretch(planes, adjust) {
  if (!adjust) return planes;
  const n = planes[0].length;
  const k = Math.min(Math.abs(adjust), n - 1);
  // Posições espaçadas por igual (nunca a 1ª nem a última amostra).
  const marks = new Set();
  for (let m = 1; m <= k; m += 1) marks.add(Math.round((m * n) / (k + 1)));
  const drop = adjust > 0;
  return planes.map((src) => {
    const dst = new Float32Array(drop ? n - marks.size : n + marks.size);
    let j = 0;
    for (let i = 0; i < n; i += 1) {
      if (marks.has(i)) {
        if (drop) continue; // tira esta amostra
        dst[j++] = src[i]; // repete esta amostra
      }
      dst[j++] = src[i];
    }
    return dst;
  });
}

/**
 * Relógio do servidor (ms) ↔ quadro do AudioContext. Alimentado com pares `getOutputTimestamp()` (o quadro que está
 * SAINDO no alto-falante em `performanceTime`) convertidos para o relógio do servidor. Suavizado (o par oscila alguns
 * ms); salta quando a diferença passa de 20 ms (ex.: o contexto foi suspenso e retomado).
 */
export function createClockMap({ sampleRate }) {
  let offsetMs = null; // contextMs − serverMs
  return {
    observe(contextTimeSec, serverMs) {
      if (!Number.isFinite(contextTimeSec) || !Number.isFinite(serverMs)) return;
      const o = contextTimeSec * 1000 - serverMs;
      if (offsetMs === null || Math.abs(o - offsetMs) > 20) offsetMs = o;
      else offsetMs += (o - offsetMs) * 0.05;
    },
    get ready() {
      return offsetMs !== null;
    },
    get offsetMs() {
      return offsetMs;
    },
    /** Quadro do contexto em que o instante `serverMs` deve SAIR. */
    frameAt(serverMs) {
      return Math.round(((serverMs + offsetMs) / 1000) * sampleRate);
    },
    /** Instante do servidor em que o quadro `frame` sai. */
    serverAt(frame) {
      return (frame / sampleRate) * 1000 - offsetMs;
    },
  };
}
