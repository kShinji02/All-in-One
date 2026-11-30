/**
 * Fase C — controle adaptativo do TRANSMISSOR (puro: sem DOM, sem rede; testável no Node).
 *
 * Entradas (a cada ~500 ms), todas medidas:
 *  - queueMs: atraso de fila na subida, informado pelo servidor (atraso de chegada − mínimo recente);
 *  - netGated: o portão antes do codificador descartou quadros por excesso de bytes em trânsito;
 *  - throughputBps: vazão ENTREGUE ao servidor (bytes confirmados por segundo), se conhecida;
 *  - cpuSkipRatio: fração de quadros descartados porque o codificador não acompanhou.
 * Saídas: bitrate alvo do codificador e degrau da escada (resolução/FPS).
 */

export const LADDER = [
  { id: '1080p30', width: 1920, height: 1080, fps: 30, min: 2_500_000, max: 4_500_000 },
  { id: '720p30', width: 1280, height: 720, fps: 30, min: 1_200_000, max: 2_500_000 },
  { id: '720p24', width: 1280, height: 720, fps: 24, min: 900_000, max: 2_000_000 },
  { id: '480p24', width: 854, height: 480, fps: 24, min: 500_000, max: 1_200_000 },
  { id: '480p15', width: 854, height: 480, fps: 15, min: 250_000, max: 800_000 },
];

export const CC = Object.freeze({
  congestedQueueMs: 150, // acima disso, a subida está acumulando
  freeQueueMs: 40, // abaixo disso (e sem portão), pode subir
  decrease: 0.85, // redução multiplicativa por passo
  throughputFactor: 0.9, // nunca acima de 90% do que a rede ENTREGOU
  increase: 1.08, // aumento por passo
  increaseEveryMs: 1000,
  holdAfterDecreaseMs: 3000, // histerese: espera antes de voltar a subir
  downAfterMs: 3000, // congestionado no mínimo do degrau por este tempo → degrau abaixo
  upAfterMs: 8000, // sem congestionamento por este tempo (e no máximo do degrau) → degrau acima
  rungChangeGapMs: 10_000, // entre subidas de degrau
  minRungDwellMs: 2000, // entre descidas de degrau
  cpuSkipRatio: 0.1,
  minDeliveringBps: 100_000,
  adaptingShowMs: 5000, // a interface mostra "adaptando" por este tempo após uma mudança REAL de qualidade
  // --- Estado DECLARADO (só apresentação; não muda nenhuma decisão de bitrate/degrau) ---
  /** "Adaptando" só para mudança real: troca de degrau ou queda acumulada de bitrate ≥ 25% desde o último aviso. */
  adaptingDropRatio: 0.75,
  /** "Limitada" com histerese: entra abaixo de 60% do máximo do degrau por 3 s; sai acima de 75% por 5 s. */
  limitedEnterRatio: 0.6,
  limitedExitRatio: 0.75,
  limitedEnterMs: 3000,
  limitedExitMs: 5000,
});

export const rungIndex = (id) => LADDER.findIndex((r) => r.id === id);

export function createRateController({ ceilingId = '720p30', now = 0 } = {}) {
  const ceiling = Math.max(0, rungIndex(ceilingId));
  let rung = ceiling;
  let target = LADDER[rung].max;
  let lastDecrease = -Infinity;
  let lastIncrease = -Infinity;
  let lastRungChange = now;
  let lastCongested = -Infinity;
  let lastCpu = -Infinity;
  let lastAdapt = -Infinity;
  let congestedSince = null;
  let cpuSince = null;
  let reason = null;
  // Estado declarado (interface e aviso aos espectadores), separado das decisões de controle.
  let adaptingUntil = -Infinity;
  let announced = target; // bitrate do último aviso de "adaptando"
  let belowSince = null;
  let aboveSince = null;
  let limitedFlag = false;

  /** Atualiza o estado declarado depois de um passo do controle (histerese; nada aqui atrasa o controle). */
  function trackDisplay(t, rungChanged) {
    if (rungChanged) {
      adaptingUntil = t + CC.adaptingShowMs;
      announced = target;
    } else if (target <= announced * CC.adaptingDropRatio) {
      adaptingUntil = t + CC.adaptingShowMs; // queda grande acumulada: aí sim é "adaptando"
      announced = target;
    } else if (target > announced) announced = target; // subidas reposicionam a referência, sem aviso
    const max = LADDER[rung].max;
    const below = target < max * CC.limitedEnterRatio;
    const above = target >= max * CC.limitedExitRatio;
    if (below) belowSince ??= t;
    else belowSince = null;
    if (above) aboveSince ??= t;
    else aboveSince = null;
    if (!limitedFlag && belowSince !== null && t - belowSince >= CC.limitedEnterMs) limitedFlag = true;
    if (limitedFlag && aboveSince !== null && t - aboveSince >= CC.limitedExitMs) limitedFlag = false;
  }

  function state(t) {
    if (t < adaptingUntil) return 'adapting';
    if (rung > ceiling || limitedFlag || (belowSince !== null && t - belowSince >= CC.limitedEnterMs)) return 'limited';
    return 'stable';
  }

  return {
    get rung() {
      return LADDER[rung];
    },
    get ceiling() {
      return LADDER[ceiling];
    },
    get target() {
      return Math.round(target);
    },
    get reason() {
      return reason;
    },
    state,
    /** Um passo do controle. Retorna o que mudou. */
    update({ queueMs = null, netGated = false, throughputBps = null, cpuSkipRatio = 0 }, t) {
      const r = LADDER[rung];
      const congested = netGated || (queueMs ?? 0) > CC.congestedQueueMs;
      const cpu = cpuSkipRatio > CC.cpuSkipRatio;
      let bitrateChanged = false;
      let rungChanged = false;

      if (congested) {
        lastCongested = t;
        congestedSince ??= t;
        let next = target * CC.decrease;
        if (throughputBps) next = Math.min(next, throughputBps * CC.throughputFactor);
        next = Math.max(r.min, next);
        if (next < target * 0.98) {
          target = next;
          bitrateChanged = true;
          lastDecrease = t;
          lastAdapt = t;
        }
        reason = 'rede';
      } else congestedSince = null;
      if (cpu) {
        lastCpu = t;
        cpuSince ??= t;
        reason = 'cpu';
      } else cpuSince = null;

      // Descer de degrau: só quando o bitrate já não resolve (rede) ou a CPU não acompanha.
      if (rung < LADDER.length - 1 && t - lastRungChange >= CC.minRungDwellMs) {
        // Só com vazão MEDIDA (> 0): conexão que entrega pouco = limite de capacidade. Conexão que não entrega
        // nada é queda (o ciclo de vida trata), não motivo para baixar a resolução.
        const delivering = throughputBps !== null && throughputBps > CC.minDeliveringBps;
        const netDown = delivering && congestedSince !== null && target <= r.min * 1.05 && t - congestedSince >= CC.downAfterMs;
        const cpuDown = cpuSince !== null && t - cpuSince >= CC.downAfterMs;
        if (netDown || cpuDown) {
          rung += 1;
          target = Math.min(target, LADDER[rung].max);
          rungChanged = bitrateChanged = true;
          lastRungChange = lastAdapt = lastDecrease = t; // descer de degrau também conta para a histerese
          congestedSince = congested ? t : null;
          cpuSince = cpu ? t : null;
          reason = cpuDown ? 'cpu' : 'rede';
        }
      }

      // Subir o bitrate devagar, com histerese.
      const free = !congested && !cpu && (queueMs ?? 0) < CC.freeQueueMs;
      if (free && !rungChanged && t - lastDecrease >= CC.holdAfterDecreaseMs && t - lastIncrease >= CC.increaseEveryMs && target < LADDER[rung].max) {
        target = Math.min(LADDER[rung].max, target * CC.increase);
        lastIncrease = t;
        bitrateChanged = true;
      }

      // Subir de degrau: no máximo do degrau atual, sem congestionamento nem CPU por um bom tempo.
      if (rung > ceiling && free && !rungChanged && target >= LADDER[rung].max * 0.95 && t - lastCongested >= CC.upAfterMs && t - lastCpu >= CC.upAfterMs && t - lastRungChange >= CC.rungChangeGapMs) {
        rung -= 1;
        target = LADDER[rung].min;
        rungChanged = bitrateChanged = true;
        lastRungChange = lastAdapt = t;
      }
      if (!congested && !cpu && t - lastAdapt >= CC.adaptingShowMs) reason = null;
      trackDisplay(t, rungChanged);
      return { bitrateChanged, rungChanged, state: state(t), reason };
    },
  };
}

/* ------------------------------------------------------------------ *
 * Indicador do cartão do espectador: estável visualmente, sem atrasar o controle.
 * Recebe medições BRUTAS a cada ~1 s e decide o rótulo com: suavização (só para classificar; o bitrate
 * exibido continua o real), histerese nos limites, permanência mínima e exceção para degradação crítica.
 * ------------------------------------------------------------------ */
export const UI = Object.freeze({
  minDwellMs: 5000, // tempo mínimo num rótulo antes de trocar (exceto piora crítica)
  smoothTauMs: 4000, // constante de tempo da média móvel usada para classificar
  excellentEnter: { fps: 0.93, p95: 120 }, // entra em "Excelente" acima/abaixo disso (médias suavizadas)
  excellentExit: { fps: 0.85, p95: 180 }, // só sai de "Excelente" além disso (faixa de histerese)
  criticalFps: 0.5, // FPS bruto < 50% do esperado…
  criticalP95: 1000, // …ou p95 bruto > 1 s…
  criticalTicks: 2, // …por 2 medições seguidas = piora crítica (troca imediata)
  adaptingShowMs: 5000,
  autoHideMs: 10_000, // "auto" só some depois de 10 s sem adaptação
});

const SEVERITY = { excellent: 0, stable: 1, adapting: 2, limited: 3 };
const LABELS = {
  excellent: 'Excelente',
  stable: 'Estável',
  adapting: 'Adaptando qualidade',
  'limited:viewer': 'Conexão limitada (sua)',
  'limited:publisher': 'Conexão limitada (transmissor)',
};

export function createIndicator() {
  let shown = null; // chave do rótulo exibido
  let since = -Infinity;
  let lastT = null;
  let fpsS = null; // razão FPS/esperado, suavizada
  let p95S = null;
  let excellent = false;
  let criticalCount = 0;
  let lastCap = null;
  let lastRungIdx = null;
  let adaptingUntil = -Infinity;
  let auto = false;
  let autoClearSince = null;

  return {
    /**
     * @param {{t:number, fps:number, targetFps:number, p95:number|null, viewCap:number, rung?:string, ceiling?:string, publisherState?:string}} m
     * @returns {{key:string, text:string, level:string, auto:boolean, changed:boolean}}
     */
    update({ t, fps, targetFps, p95 = null, viewCap = 2, rung = null, ceiling = null, publisherState = null }) {
      const dt = lastT === null ? null : Math.max(1, t - lastT);
      lastT = t;
      const ratio = targetFps > 0 ? fps / targetFps : 1;
      const a = dt === null ? 1 : 1 - Math.exp(-dt / UI.smoothTauMs);
      fpsS = fpsS === null ? ratio : fpsS + a * (ratio - fpsS);
      if (p95 !== null && Number.isFinite(p95)) p95S = p95S === null ? p95 : p95S + a * (p95 - p95S);

      // Mudança REAL de nível de qualidade (teto de camadas ou degrau): é evento, não ruído.
      const rungIdx = rung ? rungIndex(rung) : null;
      const capDropped = lastCap !== null && viewCap < lastCap;
      const rungDropped = lastRungIdx !== null && rungIdx !== null && rungIdx > lastRungIdx;
      if ((lastCap !== null && viewCap !== lastCap) || (lastRungIdx !== null && rungIdx !== null && rungIdx !== lastRungIdx)) adaptingUntil = t + UI.adaptingShowMs;
      lastCap = viewCap;
      lastRungIdx = rungIdx;

      // "Excelente" com histerese sobre as médias suavizadas.
      if (!excellent && fpsS >= UI.excellentEnter.fps && p95S !== null && p95S < UI.excellentEnter.p95) excellent = true;
      else if (excellent && (fpsS < UI.excellentExit.fps || (p95S !== null && p95S > UI.excellentExit.p95))) excellent = false;

      const limitedBy = viewCap < 2 ? 'viewer' : publisherState === 'limited' || (rung && ceiling && rung !== ceiling) ? 'publisher' : null;
      const adapting = t < adaptingUntil || publisherState === 'adapting';
      const candidate = adapting ? 'adapting' : limitedBy ? `limited:${limitedBy}` : excellent ? 'excellent' : 'stable';

      // Piora crítica (medições BRUTAS, sem suavizar): troca imediata, ignorando a permanência mínima.
      const rawBad = (targetFps > 0 && ratio < UI.criticalFps) || (p95 !== null && p95 > UI.criticalP95);
      criticalCount = rawBad ? criticalCount + 1 : 0;
      const critical = criticalCount >= UI.criticalTicks || capDropped || rungDropped;

      let changed = false;
      if (candidate !== shown) {
        const worse = shown === null || SEVERITY[candidate.split(':')[0]] > SEVERITY[shown.split(':')[0]];
        if (shown === null || t - since >= UI.minDwellMs || (critical && worse)) {
          shown = candidate;
          since = t;
          changed = true;
        }
      }

      // "auto": aparece na hora em que há adaptação; só some depois de 10 s seguidos sem ela.
      const adaptedNow = viewCap < 2 || (rung && ceiling && rung !== ceiling);
      if (adaptedNow) {
        auto = true;
        autoClearSince = null;
      } else if (auto) {
        autoClearSince ??= t;
        if (t - autoClearSince >= UI.autoHideMs) auto = false;
      }
      const level = shown.split(':')[0];
      return { key: shown, text: LABELS[shown], level, auto, changed };
    },
  };
}

/** Rótulo do estado para a interface (espectador ou transmissor). */
export function connectionLabel({ adapting, limitedBy, fps, p95, targetFps = 30 }) {
  if (adapting) return { text: 'Adaptando qualidade', level: 'adapting' };
  if (limitedBy === 'viewer') return { text: 'Conexão limitada (sua)', level: 'limited' };
  if (limitedBy === 'publisher') return { text: 'Conexão limitada (transmissor)', level: 'limited' };
  if (fps >= targetFps * 0.9 && p95 !== null && p95 < 150) return { text: 'Excelente', level: 'excellent' };
  return { text: 'Estável', level: 'stable' };
}
