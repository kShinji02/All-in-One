/**
 * Fase C — testes de REDE reproduzíveis (controle de congestionamento adaptativo).
 *
 * Tudo local (127.0.0.1): servidor REAL da PoC (processo filho), páginas reais no Edge sem janela,
 * WebCodecs reais, fonte sintética. CADA participante passa por um proxy local próprio, que aplica o
 * perfil de rede dele: banda por sentido, atraso fixo e jitter (sem reordenar, como o TCP).
 *
 * Uso:
 *   node poc/screenshare-ws/stress/run-network.mjs                       # todos os cenários (~20 min)
 *   node poc/screenshare-ws/stress/run-network.mjs --only=N4,N4-off --measure=30
 * Interrupção segura: Ctrl+C ou o arquivo poc/screenshare-ws/stress/STOP.
 * Resultados: poc/screenshare-ws/stress-results/rede-<data-hora>/ (report.md, results.json, flows.csv, timeline.jsonl).
 */
import { fork } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCdp, openPublisher, openViewer, setLogger, setStopCheck, sleep, startBrowser, stopBrowser, VIEWER_PROBE, waitFor } from "./browser.mjs";
import { lateBreakdown } from "./diag-late.mjs";
import { createThrottleProxy } from "./throttle-proxy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POC = path.resolve(HERE, "..");
const argv = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v = "1"]) => [k, v]));
const PORT = Number(argv.port ?? 5192);
const MEASURE_S = Number(argv.measure ?? 40);
const WARMUP_S = Number(argv.warmup ?? 12);
const RECOVERY_MAX_S = 45;
const Mbps = (x) => (x * 1e6) / 8; // → bytes/s

/**
 * Cenários. `net` = perfil por participante (up/down em bytes/s; delayMs/jitterMs por sentido).
 * `lift` = depois da medição, remove o perfil do alvo e mede o tempo de recuperação.
 * `event` = ação no meio da medição (queda temporária).
 * `cc: false` = mesmo cenário SEM o controle da Fase C (servidor --no-cc e transmissores ?cc=0).
 */
const SCENARIOS = [
  { id: "N1", title: "Rede estável — 3 transmissores, 1 espectador", publishers: 3, viewers: 1, net: {} },
  { id: "N2", title: "Espectador limitado a 10 Mbps (demanda ~7,5)", publishers: 3, viewers: 1, net: { V1: { down: Mbps(10) } }, lift: "V1" },
  { id: "N3", title: "Espectador limitado a 5 Mbps", publishers: 3, viewers: 1, net: { V1: { down: Mbps(5) } }, lift: "V1" },
  { id: "N4", title: "Espectador limitado a 2 Mbps", publishers: 3, viewers: 1, net: { V1: { down: Mbps(2) } }, lift: "V1" },
  { id: "N5", title: "Subida de UM transmissor limitada a 2 Mbps (precisa de 2,5)", publishers: 3, viewers: 1, net: { T1: { up: Mbps(2) } }, lift: "T1" },
  { id: "N6", title: "Subida de UM transmissor limitada a 1 Mbps", publishers: 3, viewers: 1, net: { T1: { up: Mbps(1) } }, lift: "T1" },
  { id: "N7", title: "Latência artificial: +80 ms por sentido em todos (≈ +160 ms ponta a ponta)", publishers: 3, viewers: 1, net: { "*": { delayMs: 80 } } },
  { id: "N8", title: "Jitter: 20 ms + 0–60 ms aleatórios por sentido em todos", publishers: 3, viewers: 1, net: { "*": { delayMs: 20, jitterMs: 60 } } },
  { id: "N9", title: "Queda temporária de T2 (2 s fora do ar) no meio da medição", publishers: 3, viewers: 1, net: {}, event: { atS: 15, target: "T2", outageMs: 2000 } },
  { id: "N10", title: "Rede estável — 4 transmissores, 2 espectadores", publishers: 4, viewers: 2, net: {} },
  { id: "N11", title: "4 transmissores, 2 espectadores: V2 limitado a 2 Mbps, V1 rápido", publishers: 4, viewers: 2, net: { V2: { down: Mbps(2) } }, lift: "V2" },
  // Phase D · D2: os mesmos cenários com ÁUDIO do sistema ligado nos transmissores (trilha estéreo sintética, Opus 96 kbps).
  // Desde a D3 os espectadores pedem e TOCAM o áudio: mede também esvaziamentos, D e a diferença A/V no espectador.
  { id: "N1A", title: "Rede estável com áudio nos 3 transmissores", publishers: 3, viewers: 1, net: {}, audio: true },
  { id: "N5A", title: "Subida de T1 limitada a 2 Mbps, com áudio (vídeo precisa caber em ~1,9 Mbps)", publishers: 3, viewers: 1, net: { T1: { up: Mbps(2) } }, lift: "T1", audio: true },
  // Phase D · D6 (matriz, item 11): rede limitada com áudio tocando no espectador.
  { id: "N3A", title: "Espectador limitado a 5 Mbps, com áudio", publishers: 3, viewers: 1, net: { V1: { down: Mbps(5) } }, lift: "V1", audio: true },
  { id: "N4A", title: "Espectador limitado a 2 Mbps, com áudio (o áudio ignora o teto de camadas)", publishers: 3, viewers: 1, net: { V1: { down: Mbps(2) } }, lift: "V1", audio: true },
  { id: "N10A", title: "4 transmissores com áudio, 2 espectadores", publishers: 4, viewers: 2, net: {}, audio: true },
  { id: "N4-off", title: "SEM CONTROLE — espectador limitado a 2 Mbps (comparação com N4)", publishers: 3, viewers: 1, net: { V1: { down: Mbps(2) } }, cc: false },
  { id: "N5-off", title: "SEM CONTROLE — subida de T1 limitada a 2 Mbps (comparação com N5)", publishers: 3, viewers: 1, net: { T1: { up: Mbps(2) } }, cc: false },
];
const selected = argv.only ? SCENARIOS.filter((s) => argv.only.split(",").includes(s.id)) : SCENARIOS;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.join(POC, "stress-results", `rede-${stamp}`);
mkdirSync(OUT, { recursive: true });
const STOP_FILE = path.join(HERE, "STOP");
let stopRequested = false;
const shouldStop = () => stopRequested || existsSync(STOP_FILE);
const log = (...parts) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${parts.join(" ")}`;
  console.log(line);
  appendFileSync(path.join(OUT, "run.log"), `${line}\n`);
};
setLogger(log);
setStopCheck(shouldStop);
process.on("SIGINT", () => (stopRequested = true));

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const r1 = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

/* ---------------- servidor ---------------- */
let serverProc = null;
let serverMetrics = null;
async function startServer(cc) {
  serverProc = fork(path.join(HERE, "server-child.mjs"), [String(PORT), ...(cc ? [] : ["--no-cc"])], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let ready = false;
  serverProc.on("message", (m) => {
    if (m.type === "ready") ready = true;
    if (m.type === "metrics") serverMetrics = m.data;
  });
  await waitFor(() => ready, { label: "servidor", timeoutMs: 15_000 });
  log(`servidor da PoC (${cc ? "com" : "SEM"} controle) em 127.0.0.1:${PORT}`);
}
async function stopServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  proc.send({ cmd: "shutdown" });
  await new Promise((resolve) => {
    proc.once("exit", resolve);
    setTimeout(() => (proc.kill("SIGKILL"), resolve()), 5000);
  });
}

/* ---------------- sondas ---------------- */
const PUB_PROBE = `(() => {
  const s = window.__poc.session;
  if (!s) return { active: false, status: document.getElementById('status').textContent };
  return { active: true, streamId: s.streamId, ...s.stats, rung: s.cc ? s.cc.rung.id : s.current.rung.id, target: s.cc ? s.cc.target : s.current.bitrate,
    state: s.cc ? s.cc.state(performance.now()) : 'off', reason: s.cc ? s.cc.reason : null, queueMs: s.net.queueMs, inflight: s.net.ackSeen ? s.net.sent - s.net.acked : null,
    deliveredBps: s.net.delivered ?? null, buffered: s.ws ? s.ws.bufferedAmount : 0, encodeQueue: s.encoder ? s.encoder.encodeQueueSize : 0, svc: s.svc, reconnects: s.reconnects || 0,
    audio: s.audio ? { state: s.audio.state, packets: s.audio.stats.packets, bytes: s.audio.stats.bytes, dropped: s.audio.stats.droppedAge + s.audio.stats.droppedBuffered + s.audio.stats.droppedOffline + s.audio.stats.blocksDropped } : null };
})()`;
const VIEWER_EXTRA = `(() => [...window.__poc.tiles.values()].map((t) => {
  const a = window.__poc.player?.stats(t.id);
  return { id: t.id, viewCap: t.viewCap, label: t.ui.label, quality: t.ui.quality, obsolete: t.stats.obsolete,
    audio: a ? { underruns: a.underruns, late: a.late, delayMs: a.delayMs, decoded: a.decoded, playing: window.__poc.player.isPlaying(t.id), sync: t.stats.syncSink.splice(0) } : null };
}))()`;

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) for (const [k, v] of Object.entries(c.times)) (total += v), k === "idle" && (idle += v);
  return { idle, total };
}

/* ---------------- um cenário ---------------- */
async function runScenario(sc) {
  const cc = sc.cc !== false;
  const room = `net-${sc.id}-${Date.now().toString(36)}`;
  const proxies = {};
  const pages = {};
  const timeline = [];
  const lat = new Map(); // "V1|T1" -> []
  const meta = { error: null, setupMs: null, recovery: null, event: null };
  const profileFor = (name) => ({ ...(sc.net["*"] ?? {}), ...(sc.net[name] ?? {}) });
  const via = async (name) => {
    const p = profileFor(name);
    proxies[name] = createThrottleProxy({ targetPort: PORT, upBps: p.up ?? Infinity, downBps: p.down ?? Infinity, delayMs: p.delayMs ?? 0, jitterMs: p.jitterMs ?? 0 });
    return `http://127.0.0.1:${await proxies[name].listen()}`;
  };
  const viewerNames = Array.from({ length: sc.viewers }, (_, i) => `V${i + 1}`);
  const pubNames = Array.from({ length: sc.publishers }, (_, i) => `T${i + 1}`);
  log(`== ${sc.id}: ${sc.title}${cc ? "" : " [sem controle]"}`);
  const t0 = Date.now();
  try {
    for (const v of viewerNames) pages[v] = await openViewer(await via(v), room, v);
    const key = await pages.V1.eval("window.__poc.publishKey");
    for (const t of pubNames) pages[t] = await openPublisher(await via(t), room, key, t, "720p30", `${cc ? "fake=1" : "fake=1&cc=0"}${sc.audio ? "&fakeaudio=1" : ""}`);
    await waitFor(
      async () => {
        for (const v of viewerNames) {
          const tiles = (await pages[v].eval(VIEWER_PROBE)).tiles;
          if (!pubNames.every((n) => tiles.some((t) => t.name === n && t.decoded > 0))) return false;
        }
        return true;
      },
      { label: "todos decodificando", timeoutMs: 60_000 },
    );
    meta.setupMs = Date.now() - t0;

    let lastSys = cpuTimes();
    let lastBrowser = null;
    const sample = async (phase) => {
      const at = Date.now();
      const viewers = {};
      for (const v of viewerNames) {
        const [probe, extra] = await Promise.all([pages[v].eval(VIEWER_PROBE), pages[v].eval(VIEWER_EXTRA)]);
        viewers[v] = probe.tiles.map((t) => {
          const x = extra.find((e) => e.id === t.id) ?? {};
          if (phase === "measure") {
            const k = `${v}|${t.name}`;
            const arr = lat.get(k) ?? [];
            if (arr.length < 50_000) arr.push(...t.lat);
            lat.set(k, arr);
          }
          return { name: t.name, id: t.id, decoded: t.decoded, received: t.received, bytes: t.bytes, dropped: t.dropped, obsolete: x.obsolete, viewCap: x.viewCap, label: x.label, quality: x.quality, decodeQueue: t.decodeQueue, state: t.state, audio: x.audio ?? null };
        });
      }
      const pubs = {};
      for (const t of pubNames) pubs[t] = await pages[t].eval(PUB_PROBE).catch((e) => ({ error: String(e.message) }));
      const sys = cpuTimes();
      const sysCpu = 100 * (1 - (sys.idle - lastSys.idle) / Math.max(1, sys.total - lastSys.total));
      lastSys = sys;
      let browserCores = null;
      try {
        const { processInfo } = await getCdp().send("SystemInfo.getProcessInfo");
        const now = new Map(processInfo.map((p) => [p.id, p.cpuTime]));
        if (lastBrowser) {
          let d = 0;
          for (const [id, c] of now) if (lastBrowser.map.has(id)) d += Math.max(0, c - lastBrowser.map.get(id));
          browserCores = d / ((at - lastBrowser.at) / 1000);
        }
        lastBrowser = { map: now, at };
      } catch {
        // sem amostra
      }
      const srvRoom = serverMetrics?.rooms?.find((r) => r.name === room);
      const row = {
        phase,
        t: at,
        sec: Math.round((at - t0) / 1000),
        viewers,
        pubs,
        server: serverMetrics ? { cpuPct: r1(serverMetrics.cpuPct), rssMB: r1(serverMetrics.rss / 1024 ** 2), streams: srvRoom?.streams ?? [], links: srvRoom?.viewers?.map((v) => v.link) ?? [] } : null,
        sysCpu: r1(sysCpu),
        browserCores: r1(browserCores, 2),
      };
      timeline.push(row);
      appendFileSync(path.join(OUT, "timeline.jsonl"), `${JSON.stringify({ scenario: sc.id, ...row })}\n`);
      return row;
    };

    await sample("warmup");
    const warmEnd = Date.now() + WARMUP_S * 1000;
    while (Date.now() < warmEnd && !shouldStop()) {
      await sleep(1000);
      await sample("warmup");
    }
    const measureStart = Date.now();
    const diagSince = sc.audio ? await pages.V1.eval("(window.__poc.diag.enable(), performance.now())").catch(() => null) : null;
    let eventDone = false;
    while (Date.now() - measureStart < MEASURE_S * 1000 && !shouldStop()) {
      if (sc.event && !eventDone && Date.now() - measureStart >= sc.event.atS * 1000) {
        eventDone = true;
        const proxy = proxies[sc.event.target];
        proxy.set({ refuse: true });
        proxy.cutAll();
        const cutAt = Date.now();
        setTimeout(() => proxy.set({ refuse: false }), sc.event.outageMs);
        meta.event = { target: sc.event.target, outageMs: sc.event.outageMs, cutAt };
      }
      const tick = Date.now();
      await sample("measure");
      await sleep(Math.max(0, 1000 - (Date.now() - tick)));
    }
    if (diagSince !== null) {
      // D6: de onde vem o atraso dos pacotes que passaram de D (rede/servidor × decodificação × saída), em V1.
      meta.lateBreakdown = await lateBreakdown(pages.V1, diagSince).catch(() => null);
      log(`   atrasos V1: ${JSON.stringify(meta.lateBreakdown)}`);
    }
    if (meta.event) {
      // Tempo até a transmissão que caiu voltar a ≥ 27 fps decodificados no espectador.
      meta.event.recoveredMs = firstGood(timeline, (row) => fpsOf(timeline, row, "V1", sc.event.target) >= 27, meta.event.cutAt + 500) - meta.event.cutAt;
    }
    if (sc.lift && !shouldStop()) {
      proxies[sc.lift].set({ upBps: Infinity, downBps: Infinity, delayMs: 0, jitterMs: 0 });
      const liftAt = Date.now();
      let fpsOkMs = null;
      let fullMs = null;
      while (Date.now() - liftAt < RECOVERY_MAX_S * 1000 && !shouldStop()) {
        const tick = Date.now();
        const row = await sample("recovery");
        const flows = sc.lift.startsWith("V") ? pubNames.map((n) => [sc.lift, n]) : viewerNames.map((v) => [v, sc.lift]);
        const fpsOk = flows.every(([v, n]) => fpsOf(timeline, row, v, n) >= 27);
        if (fpsOk && fpsOkMs === null) fpsOkMs = Date.now() - liftAt;
        const full = fpsOk && (sc.lift.startsWith("V") ? row.viewers[sc.lift].every((t) => t.viewCap === 2) : row.pubs[sc.lift].rung === "720p30" && row.pubs[sc.lift].target >= 2_400_000);
        if (full && fullMs === null) {
          fullMs = Date.now() - liftAt;
          break;
        }
        await sleep(Math.max(0, 1000 - (Date.now() - tick)));
      }
      meta.recovery = { target: sc.lift, fpsOkMs, fullQualityMs: fullMs, maxS: RECOVERY_MAX_S };
    }
  } catch (error) {
    meta.error = String(error.message ?? error);
    log(`   ERRO: ${meta.error}`);
  } finally {
    for (const p of Object.values(pages)) await p.close().catch(() => undefined);
    for (const p of Object.values(proxies)) await p.close();
    await sleep(1500);
  }
  const summary = summarize(sc, cc, timeline, lat, meta, viewerNames, pubNames);
  log(`   ${summary.flows.map((f) => `${f.viewer}/${f.stream} ${f.decodedFps}fps p95 ${f.latencyP95Ms}ms rótulo×${f.labelChanges}${f.audio ? ` · áudio ${f.audio.decodedPerSec} pac/s, esvaz. ${f.audio.underruns}, atras. ${f.audio.late}, D ${f.audio.delayMsMin}–${f.audio.delayMsMax} ms, A/V p50 ${f.audio.avSyncP50Ms} |p95| ${f.audio.avSyncAbsP95Ms} ms` : ""}`).join(" · ")}`);
  log(`   transmissores: ${summary.pubs.map((p) => `${p.name} alvo ${p.targetMbpsMin}→${p.targetMbpsEnd} Mbps, ${p.bitrateChanges} ajustes, degraus ${JSON.stringify(p.rungs)}${p.audio ? `, áudio ${p.audio.state} ${p.audio.packetsPerSec} pac/s ${p.audio.kbps} kbps desc. ${p.audio.dropped}` : ""}`).join(" · ")}`);
  if (meta.recovery) log(`   recuperação: ${JSON.stringify(meta.recovery)}`);
  if (meta.event) log(`   queda: ${JSON.stringify(meta.event)}`);
  return summary;
}

function fpsOf(timeline, row, viewer, name) {
  const i = timeline.indexOf(row);
  const prev = timeline[i - 1];
  const a = prev?.viewers[viewer]?.find((t) => t.name === name);
  const b = row.viewers[viewer]?.find((t) => t.name === name);
  if (!a || !b || a.id !== b.id) return 0;
  return ((b.decoded - a.decoded) * 1000) / (row.t - prev.t);
}
function firstGood(timeline, pred, after) {
  for (const row of timeline) if (row.t >= after && timeline.indexOf(row) > 0 && pred(row)) return row.t;
  return null;
}

function summarize(sc, cc, timeline, lat, meta, viewerNames, pubNames) {
  const m = timeline.filter((r) => r.phase === "measure");
  const first = m[0];
  const last = m.at(-1);
  const out = { id: sc.id, title: sc.title, cc, publishers: sc.publishers, viewers: sc.viewers, net: sc.net, ...meta, measuredS: first && last ? Math.round((last.t - first.t) / 1000) : 0, flows: [], pubs: [] };
  if (!first || first === last) return out;
  const dt = (last.t - first.t) / 1000;
  for (const v of viewerNames) {
    for (const n of pubNames) {
      const a = first.viewers[v]?.find((t) => t.name === n);
      const b = last.viewers[v]?.find((t) => t.name === n);
      if (!a || !b) continue;
      const sameId = a.id === b.id;
      const l = lat.get(`${v}|${n}`) ?? [];
      const perSec = m.slice(1).map((row) => fpsOf(timeline, row, v, n));
      const caps = m.map((row) => row.viewers[v]?.find((t) => t.name === n)?.viewCap).filter((x) => typeof x === "number");
      const labels = {};
      let labelChanges = 0;
      let prevLabel = null;
      for (const row of m) {
        const lb = row.viewers[v]?.find((t) => t.name === n)?.label;
        if (lb) labels[lb] = (labels[lb] ?? 0) + 1;
        if (lb && prevLabel && lb !== prevLabel) labelChanges += 1;
        if (lb) prevLabel = lb;
      }
      const ax = (row) => row.viewers[v]?.find((t) => t.name === n)?.audio ?? null;
      const aa = ax(first);
      const ab = ax(last);
      const syncs = m.flatMap((row) => ax(row)?.sync ?? []);
      const delays = m.map((row) => ax(row)?.delayMs).filter((x) => typeof x === "number");
      out.flows.push({
        viewer: v,
        stream: n,
        ...(aa && ab && sameId ? { audio: { underruns: ab.underruns - aa.underruns, late: ab.late - aa.late, decodedPerSec: r1((ab.decoded - aa.decoded) / dt), playing: ab.playing, delayMsMin: r1(Math.min(...delays)), delayMsMax: r1(Math.max(...delays)), avSyncP50Ms: r1(pct(syncs, 50)), avSyncAbsP95Ms: r1(pct(syncs.map(Math.abs), 95)), avSyncSamples: syncs.length } } : {}),
        decodedFps: sameId ? r1((b.decoded - a.decoded) / dt) : null,
        worstSecondFps: perSec.length ? r1(Math.min(...perSec)) : null,
        mbps: sameId ? r1(((b.bytes - a.bytes) * 8) / dt / 1e6, 2) : null,
        droppedAtViewer: sameId ? b.dropped - a.dropped : null,
        obsolete: sameId ? (b.obsolete ?? 0) - (a.obsolete ?? 0) : null,
        latencyMeanMs: r1(mean(l)),
        latencyP50Ms: r1(pct(l, 50)),
        latencyP95Ms: r1(pct(l, 95)),
        latencyP99Ms: r1(pct(l, 99)),
        latencyMaxMs: r1(l.length ? Math.max(...l) : null),
        latencySamples: l.length,
        viewCapMin: caps.length ? Math.min(...caps) : null,
        viewCapMean: r1(mean(caps), 2),
        labels,
        labelChanges,
        restarted: !sameId,
      });
    }
  }
  for (const n of pubNames) {
    const a = first.pubs[n];
    const b = last.pubs[n];
    if (!a?.active || !b?.active) {
      out.pubs.push({ name: n, error: "transmissor inativo no início ou no fim" });
      continue;
    }
    const series = m.map((row) => row.pubs[n]).filter((x) => x?.active);
    const rungs = {};
    for (const x of series) rungs[x.rung] = (rungs[x.rung] ?? 0) + 1;
    out.pubs.push({
      name: n,
      sentFps: r1((b.sent - a.sent) / dt),
      encodedMbps: r1(((b.bytes - a.bytes) * 8) / dt / 1e6, 2),
      targetMbpsMin: r1(Math.min(...series.map((x) => x.target)) / 1e6, 2),
      targetMbpsEnd: r1(b.target / 1e6, 2),
      skippedNet: b.skippedNet - a.skippedNet,
      skippedCpu: b.skippedCpu - a.skippedCpu,
      keyframes: b.keyframes - a.keyframes,
      rungChanges: (b.rungChanges ?? 0) - (a.rungChanges ?? 0),
      bitrateChanges: (b.bitrateChanges ?? 0) - (a.bitrateChanges ?? 0),
      rungs,
      rungEnd: b.rung,
      uplinkQueueMsMax: Math.max(0, ...series.map((x) => x.queueMs ?? 0)),
      inflightKBMax: r1(Math.max(0, ...series.map((x) => x.inflight ?? 0)) / 1024),
      svc: b.svc,
      reconnects: b.reconnects,
      audio: b.audio && a.audio ? { state: b.audio.state, packetsPerSec: r1((b.audio.packets - a.audio.packets) / dt), kbps: r1(((b.audio.bytes - a.audio.bytes) * 8) / dt / 1000), dropped: b.audio.dropped - a.audio.dropped } : null,
    });
  }
  const srv = m.map((r) => r.server).filter(Boolean);
  const sumStat = (row, k) => (row.server?.streams ?? []).reduce((s, x) => s + (x[k] ?? 0), 0);
  out.server = {
    cpuAvgPct: r1(mean(srv.map((s) => s.cpuPct))),
    cpuMaxPct: r1(Math.max(...srv.map((s) => s.cpuPct))),
    rssMaxMB: r1(Math.max(...srv.map((s) => s.rssMB))),
    droppedWindow: sumStat(last, "droppedWindow") - sumStat(first, "droppedWindow"),
    thinned: sumStat(last, "thinned") - sumStat(first, "thinned"),
    droppedTotal: sumStat(last, "dropped") - sumStat(first, "dropped"),
    framesIn: sumStat(last, "in") - sumStat(first, "in"),
    linkInflightKBMax: r1(Math.max(0, ...m.flatMap((r) => (r.server?.links ?? []).map((l) => l?.inflight ?? 0))) / 1024),
  };
  out.machine = { sysCpuAvg: r1(mean(m.map((r) => r.sysCpu))), sysCpuMax: r1(Math.max(...m.map((r) => r.sysCpu))), browserCoresAvg: r1(mean(m.map((r) => r.browserCores).filter((x) => x !== null)), 2) };
  return out;
}

/* ---------------- relatório ---------------- */
const fmt = (x, s = "") => (x === null || x === undefined ? "—" : `${String(x).replace(".", ",")}${s}`);
function writeReport(results) {
  const L = [];
  L.push(`# Fase C — testes de rede (${results.env.startedAt.slice(0, 19).replace("T", " ")} UTC)`, "");
  L.push(`Ambiente: ${results.env.cpu} · ${results.env.cores} núcleos lógicos · ${results.env.browser ?? "—"} sem janela · VP8 por software · tudo em 127.0.0.1 (sem túnel, sem internet, sem proxy do Discord) · ${MEASURE_S} s medidos por cenário após ${WARMUP_S} s.`, "");
  L.push("Latência = do quadro entrar no codificador até sair do decodificador do espectador (relógios sincronizados por ping; mesma máquina). Inclui o atraso artificial dos cenários N7/N8. Medida, não estimada.", "");
  L.push("Perfis de rede aplicados por um proxy local POR participante (banda por sentido, atraso fixo e jitter por sentido, sem reordenar), com fila de até 256 KB no gargalo (como um roteador).", "");
  L.push("## Resumo por cenário", "", "| Cenário | Controle | FPS decodificado (pior fluxo · pior segundo) | Latência p95 (pior fluxo) | Latência média | Mbps por fluxo | Descartes servidor (janela · camadas) | Teto de camadas mín. | Recuperação | CPU máquina méd. | Servidor CPU / RAM |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of results.scenarios) {
    const fl = s.flows ?? [];
    const worstFps = fl.length ? Math.min(...fl.map((f) => f.decodedFps ?? 0)) : null;
    const worstSec = fl.length ? Math.min(...fl.map((f) => f.worstSecondFps ?? 0)) : null;
    const p95 = fl.length ? Math.max(...fl.map((f) => f.latencyP95Ms ?? 0)) : null;
    const meanLat = fl.length ? r1(mean(fl.map((f) => f.latencyMeanMs ?? 0))) : null;
    const mb = fl.length ? `${fmt(r1(Math.min(...fl.map((f) => f.mbps ?? 0)), 2))}–${fmt(r1(Math.max(...fl.map((f) => f.mbps ?? 0)), 2))}` : "—";
    const capMin = fl.length ? Math.min(...fl.map((f) => f.viewCapMin ?? 2)) : null;
    const rec = s.recovery ? `FPS ≥ 27 em ${fmt(s.recovery.fpsOkMs !== null ? r1(s.recovery.fpsOkMs / 1000) : null, " s")}; qualidade cheia em ${s.recovery.fullQualityMs !== null ? fmt(r1(s.recovery.fullQualityMs / 1000), " s") : `> ${s.recovery.maxS} s`}` : s.event ? `queda de ${s.event.outageMs / 1000} s: ≥ 27 fps ${fmt(s.event.recoveredMs !== null ? r1(s.event.recoveredMs / 1000) : null, " s")} após o corte` : "—";
    L.push(`| **${s.id}** ${s.title}${s.error ? ` — ERRO: ${s.error}` : ""} | ${s.cc ? "sim" : "**não**"} | ${fmt(worstFps)} · ${fmt(worstSec)} | ${fmt(p95, " ms")} | ${fmt(meanLat, " ms")} | ${mb} | ${fmt(s.server?.droppedWindow)} · ${fmt(s.server?.thinned)} | ${fmt(capMin)} | ${rec} | ${fmt(s.machine?.sysCpuAvg, "%")} | ${fmt(s.server?.cpuAvgPct, "%")} / ${fmt(s.server?.rssMaxMB, " MB")} |`);
  }
  L.push("", "Teto de camadas: 2 = 30 fps, 1 = 15 fps, 0 = 7,5 fps (por espectador, decidido pelo servidor).", "");
  for (const s of results.scenarios) {
    L.push(`## ${s.id} — ${s.title}${s.cc ? "" : " (SEM controle)"}`, "");
    if (s.error) L.push(`**Erro:** ${s.error}`, "");
    L.push(`Medido: ${fmt(s.measuredS, " s")} · preparação ${fmt(s.setupMs, " ms")} · servidor: em trânsito máx. por espectador ${fmt(s.server?.linkInflightKBMax, " KB")}, ${fmt(s.server?.framesIn)} quadros recebidos, descartes por janela ${fmt(s.server?.droppedWindow)}, quadros de camada não enviados ${fmt(s.server?.thinned)} · máquina ${fmt(s.machine?.sysCpuAvg, "%")} méd. / ${fmt(s.machine?.sysCpuMax, "%")} máx., navegador ${fmt(s.machine?.browserCoresAvg)} núcleos`, "");
    L.push("| Espectador | Transmissão | FPS decod. | Pior segundo | Mbps | Latência média | p50 | p95 | p99 | máx. | Descartes no espectador (obsoletos) | Teto mín./méd. | Rótulos exibidos (s) |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const f of s.flows ?? []) L.push(`| ${f.viewer} | ${f.stream} | ${fmt(f.decodedFps)} | ${fmt(f.worstSecondFps)} | ${fmt(f.mbps)} | ${fmt(f.latencyMeanMs)} | ${fmt(f.latencyP50Ms)} | ${fmt(f.latencyP95Ms)} | ${fmt(f.latencyP99Ms)} | ${fmt(f.latencyMaxMs)} | ${fmt(f.droppedAtViewer)} (${fmt(f.obsolete)}) | ${fmt(f.viewCapMin)} / ${fmt(f.viewCapMean)} | ${Object.entries(f.labels).map(([k, v]) => `${k}: ${v}`).join("; ") || "—"} |`);
    L.push("", "| Transmissor | FPS enviado | Mbps codificado | Alvo mín. → fim (Mbps) | Degraus (amostras) | Trocas de degrau / bitrate | Pulados rede / CPU | Quadros-chave | Fila subida máx. | Em trânsito máx. | Camadas |", "|---|---|---|---|---|---|---|---|---|---|---|");
    for (const p of s.pubs ?? []) L.push(p.error ? `| ${p.name} | ${p.error} ||||||||||` : `| ${p.name} | ${fmt(p.sentFps)} | ${fmt(p.encodedMbps)} | ${fmt(p.targetMbpsMin)} → ${fmt(p.targetMbpsEnd)} | ${Object.entries(p.rungs).map(([k, v]) => `${k}: ${v}`).join(", ")} | ${p.rungChanges} / ${p.bitrateChanges} | ${p.skippedNet} / ${p.skippedCpu} | ${p.keyframes} | ${fmt(p.uplinkQueueMsMax, " ms")} | ${fmt(p.inflightKBMax, " KB")} | ${p.svc ?? "—"} |`);
    if (s.recovery) L.push("", `Recuperação após remover o limite de ${s.recovery.target}: FPS ≥ 27 em ${fmt(s.recovery.fpsOkMs, " ms")}; qualidade cheia (teto 2 / 720p30 ≥ 2,4 Mbps) em ${s.recovery.fullQualityMs === null ? `mais de ${s.recovery.maxS} s` : `${s.recovery.fullQualityMs} ms`}.`);
    if (s.event) L.push("", `Queda de ${s.event.target} por ${s.event.outageMs} ms: voltou a ≥ 27 fps ${fmt(s.event.recoveredMs, " ms")} após o corte.`);
    L.push("");
  }
  writeFileSync(path.join(OUT, "report.md"), `${L.join("\n")}\n`);
  const csv = ["cenario;controle;espectador;transmissao;fps_decod;pior_segundo;mbps;lat_media;lat_p50;lat_p95;lat_p99;lat_max;descartes_espectador;obsoletos;teto_min;teto_medio"];
  for (const s of results.scenarios) for (const f of s.flows ?? []) csv.push([s.id, s.cc ? 1 : 0, f.viewer, f.stream, f.decodedFps, f.worstSecondFps, f.mbps, f.latencyMeanMs, f.latencyP50Ms, f.latencyP95Ms, f.latencyP99Ms, f.latencyMaxMs, f.droppedAtViewer, f.obsolete, f.viewCapMin, f.viewCapMean].map((x) => x ?? "").join(";"));
  writeFileSync(path.join(OUT, "flows.csv"), `${csv.join("\n")}\n`);
}

/* ---------------- principal ---------------- */
async function main() {
  if (existsSync(STOP_FILE)) rmSync(STOP_FILE);
  const results = { env: { startedAt: new Date().toISOString(), cpu: os.cpus()[0]?.model?.trim(), cores: os.cpus().length, measureS: MEASURE_S, warmupS: WARMUP_S }, scenarios: [] };
  const save = () => writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  const hard = setTimeout(() => (stopRequested = true), (selected.length * (MEASURE_S + WARMUP_S + RECOVERY_MAX_S + 60) + 120) * 1000);
  hard.unref();
  let serverCc = null;
  try {
    // Autoplay liberado só para a trilha de áudio SINTÉTICA dos cenários com áudio (não afeta o vídeo).
    const version = await startBrowser(argv.edge, { extraFlags: ["--autoplay-policy=no-user-gesture-required"] });
    results.env.browser = version.product;
    for (const sc of selected) {
      if (shouldStop()) break;
      const cc = sc.cc !== false;
      if (serverCc !== cc) {
        await stopServer();
        await startServer(cc);
        serverCc = cc;
      }
      results.scenarios.push(await runScenario(sc));
      save();
    }
  } catch (error) {
    results.fatal = String(error.stack ?? error);
    log(`ERRO FATAL: ${results.fatal}`);
  } finally {
    results.env.finishedAt = new Date().toISOString();
    save();
    await stopBrowser().catch(() => undefined);
    await stopServer().catch(() => undefined);
    writeReport(results);
    log(`resultados em ${OUT}`);
    process.exit(0);
  }
}
main();
