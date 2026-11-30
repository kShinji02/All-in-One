/**
 * Phase D · D2 — base de tempo POR TRILHA (puro; testável no Node).
 *
 * A D0 mediu que cada trilha tem o próprio relógio: o áudio vem no relógio da página com uma diferença constante que
 * muda conforme o tipo de captura (−10 ms na tela/janela, +21 ms na aba), e o vídeo vem no relógio do sistema.
 * Aqui, para cada trilha, guardamos o "envelope inferior" de (chegada − timestamp) numa janela móvel: o menor atraso
 * visto recentemente. Assim, timestamp + offset = instante de captura no relógio da página, sem o atraso variável de
 * entrega (que só pode aumentar o valor, nunca diminuir). A janela móvel acompanha uma deriva lenta entre relógios.
 */
export function createTimebase({ windowMs = 10_000, bucketMs = 1000, pageClockToleranceMs = 1000 } = {}) {
  const buckets = []; // { slot, min } — um mínimo por intervalo de bucketMs
  let last = null; // último (chegada − timestamp), para medir o "jitter" de entrega
  let samples = 0;

  function offsetMs() {
    if (!buckets.length) return null;
    let min = Infinity;
    for (const b of buckets) if (b.min < min) min = b.min;
    return min;
  }

  return {
    /** Registra um bloco: timestamp da trilha (µs) e a hora em que chegou à página (performance.now, ms). */
    observe(timestampUs, arrivalPerfMs) {
      if (!Number.isFinite(timestampUs) || !Number.isFinite(arrivalPerfMs)) return;
      const d = arrivalPerfMs - timestampUs / 1000;
      const slot = Math.floor(arrivalPerfMs / bucketMs);
      const tail = buckets.at(-1);
      if (tail?.slot === slot) tail.min = Math.min(tail.min, d);
      else buckets.push({ slot, min: d });
      while (buckets.length && (slot - buckets[0].slot) * bucketMs >= windowMs) buckets.shift();
      last = d;
      samples += 1;
    },
    /** Diferença atual (ms) entre o relógio da página e o timestamp da trilha (envelope inferior). */
    get offsetMs() {
      return offsetMs();
    },
    /** Atraso de entrega do último bloco acima do mínimo recente (ms). */
    get deliveryJitterMs() {
      const o = offsetMs();
      return o === null || last === null ? null : last - o;
    },
    get samples() {
      return samples;
    },
    /**
     * A trilha já está no relógio da página? (D0: o áudio capturado vem nele, a poucos ms; o vídeo vem num relógio do
     * sistema, a dias de distância.) Nesse caso o timestamp JÁ é o instante de captura: somar o envelope somaria o
     * atraso de entrega (D4, claquete: era um erro sistemático de dezenas de ms no áudio).
     */
    get pageClock() {
      const o = offsetMs();
      return o !== null && Math.abs(o) < pageClockToleranceMs;
    },
    /** Timestamp da trilha (µs) → instante de captura no relógio da página (ms). null até a 1ª observação. */
    toPerfMs(timestampUs) {
      const o = offsetMs();
      if (o === null) return null;
      return Math.abs(o) < pageClockToleranceMs ? timestampUs / 1000 : timestampUs / 1000 + o;
    },
  };
}
