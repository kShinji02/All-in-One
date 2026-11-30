/**
 * Diagnóstico (D6): para cada pacote de áudio que chegou à decodificação depois de D, separa o atraso em
 *   rede+servidor (chegada no WebSocket − captura)  ×  página (decodificação − chegada),
 * e marca se houve tarefa longa (≥ 50 ms) da página nos 300 ms anteriores. Uso: await lateBreakdown(page, sinceMs).
 */
export async function lateBreakdown(page, since = 0) {
  return page.eval(`(() => {
    const p = window.__poc.player, d = window.__poc.diag, since = ${since};
    const ids = [...window.__poc.tiles.values()].map((x) => x.id);
    const late = ids.flatMap((id) => p.lateLog(id)).filter((x) => x.at >= since);
    const arr = d.arrival.filter((x) => x.at >= since); // todas as transmissões
    const lt = d.longTasks.filter((x) => x.at >= since - 300);
    const lags = arr.map((x) => x.lag).sort((a, b) => a - b);
    const dec = ids.flatMap((id) => p.decodeLatency(id)).filter((x) => x.at >= since).map((x) => x.ms).sort((a, b) => a - b);
    const q = (xs, f) => (xs.length ? Math.round(xs[Math.min(xs.length - 1, Math.floor(f * xs.length))]) : null);
    let withLong = 0;
    for (const e of late) if (lt.some((x) => x.at <= e.at && x.at + x.ms >= e.at - 300)) withLong += 1;
    return { late: late.length, lateDecodeMsMax: Math.max(0, ...late.map((x) => x.decodeMs ?? 0)), latePipelineMsMax: Math.max(0, ...late.map((x) => x.pipelineMs ?? 0)), decodeP50: q(dec, 0.5), decodeP95: q(dec, 0.95), decodeMax: q(dec, 1), lateWithLongTask: withLong, needMsMax: Math.max(0, ...late.map((x) => x.needMs)), lateDRange: late.length ? [Math.min(...late.map((x) => x.D)), Math.max(...late.map((x) => x.D))] : null,
      arrivalLagP50: q(lags, 0.5), arrivalLagP95: q(lags, 0.95), arrivalLagMax: q(lags, 1),
      longTasks: lt.length, longTaskMaxMs: Math.round(Math.max(0, ...lt.map((x) => x.ms))), longTaskTotalMs: Math.round(lt.reduce((a, x) => a + x.ms, 0)) };
  })()`);
}
