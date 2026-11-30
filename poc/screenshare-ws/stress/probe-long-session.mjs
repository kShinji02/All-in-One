/**
 * Phase D · D8 — sessão longa (matriz de testes, item 13): 1 transmissor sintético com áudio e claquete + 1 espectador
 * tocando o áudio, por N minutos (padrão 30). A cada minuto: memória (JS do espectador e do transmissor, servidor),
 * D, esvaziamentos, diferença A/V (contínua e claquete), FPS. Critério do plano: sem deriva acumulada da sincronia e
 * memória estável.
 * Uso: node poc/screenshare-ws/stress/probe-long-session.mjs [minutos=30]
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWsPocServer } from "../server.mjs";
import { getCdp, openPage, openPublisher, sleep, startBrowser, stopBrowser, waitFor } from "./browser.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const minutes = Number(process.argv[2] ?? 30);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.join(HERE, "..", "stress-results", `sessao-longa-${stamp}`);
mkdirSync(OUT, { recursive: true });
const log = (line) => {
  console.log(line);
  appendFileSync(path.join(OUT, "run.log"), `${line}\n`);
};
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);
const r1 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);

const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
await startBrowser(undefined, { extraFlags: ["--autoplay-policy=no-user-gesture-required", "--enable-precise-memory-info"] });
const samples = [];
try {
  const V = await openPage(`${base}/?instance_id=longa&claquete=1`, "V");
  await waitFor(() => V.eval("Boolean(window.__poc.publishKey)"));
  const T = await openPublisher(base, "longa", await V.eval("window.__poc.publishKey"), "T1", "720p30", "fake=1&fakeaudio=1&claquete=1");
  await waitFor(async () => (await V.eval("(() => { const t=[...window.__poc.tiles.values()][0]; return t ? window.__poc.player.isPlaying(t.id) : false; })()")), { timeoutMs: 20_000, label: "tocando" });
  const heap = async (page) => (await getCdp().send("Runtime.getHeapUsage", {}, page.sessionId)).usedSize / 1e6;
  const t0 = Date.now();
  let prev = null;
  for (let m = 1; m <= minutes; m += 1) {
    await sleep(60_000);
    const v = await V.eval(`(() => { const t=[...window.__poc.tiles.values()][0]; const p=window.__poc.player; const s=p.stats(t.id);
      const sync = t.stats.syncSink.splice(0); const flashes = (t.flashes ?? []).splice(0); const beeps = p.beeps(t.id).slice();
      return { D: s.delayMs, under: s.underruns, late: s.late, decoded: s.decoded, painted: t.stats.painted, sync, flashes, beeps, overflow: t.stats.presentOverflow, queue: t.queue.length, buffer: s.sources.system.bufferMs }; })()`);
    const pairs = v.flashes.map((f) => v.beeps.reduce((b, x) => (Math.abs(f - x) < Math.abs(f - b) ? x : b), Infinity) - f).filter((d) => Math.abs(d) < 500).map((d) => -d);
    const row = {
      min: m,
      viewerHeapMB: r1(await heap(V)),
      publisherHeapMB: r1(await heap(T)),
      serverRssMB: r1(process.memoryUsage().rss / 1e6),
      D: r1(v.D),
      bufferMs: v.buffer,
      underrunsTotal: v.under,
      lateTotal: v.late,
      fps: prev ? r1((v.painted - prev.painted) / 60) : null,
      avSyncP50: r1(pct(v.sync, 0.5)),
      avSyncAbsP95: r1(pct(v.sync.map(Math.abs), 0.95)),
      claqueteP50: r1(pct(pairs, 0.5)),
      claquetePairs: pairs.length,
      queueOverflowTotal: v.overflow,
    };
    prev = v;
    samples.push(row);
    log(JSON.stringify(row));
  }
  const first = samples[1] ?? samples[0];
  const last = samples.at(-1);
  const summary = {
    minutes,
    elapsedMin: r1((Date.now() - t0) / 60000),
    claqueteDriftMs: first && last ? r1(last.claqueteP50 - first.claqueteP50) : null,
    avSyncDriftMs: first && last ? r1(last.avSyncP50 - first.avSyncP50) : null,
    viewerHeapGrowthMB: first && last ? r1(last.viewerHeapMB - first.viewerHeapMB) : null, // depende da fase da serra do GC
    // indicador de vazamento: piso (mínimo) dos 5 últimos minutos − piso dos 5 primeiros
    viewerHeapFloorGrowthMB: samples.length >= 10 ? r1(Math.min(...samples.slice(-5).map((x) => x.viewerHeapMB)) - Math.min(...samples.slice(0, 5).map((x) => x.viewerHeapMB))) : null,
    publisherHeapGrowthMB: first && last ? r1(last.publisherHeapMB - first.publisherHeapMB) : null,
    serverRssGrowthMB: first && last ? r1(last.serverRssMB - first.serverRssMB) : null,
    underrunsAfterMinute1: last && first ? last.underrunsTotal - first.underrunsTotal : null,
  };
  log(`RESUMO ${JSON.stringify(summary)}`);
  writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ summary, samples }, null, 2));
} finally {
  await stopBrowser();
  await server.shutdown();
}
