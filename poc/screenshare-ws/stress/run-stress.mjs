/**
 * Bateria de estresse da PoC de várias telas (WebSocket + WebCodecs).
 *
 * Tudo é LOCAL (127.0.0.1): o servidor REAL da PoC roda num processo filho; cada participante é
 * uma página real (transmissor /share?fake=1 ou espectador /) num contexto isolado do Microsoft
 * Edge sem janela, com VideoEncoder/VideoDecoder reais. Nenhum tráfego sai da máquina, nada é
 * gravado, nenhuma tela real é capturada (a fonte é sintética).
 *
 * Uso:
 *   node poc/screenshare-ws/stress/run-stress.mjs                       # bateria completa (A–H + resiliência)
 *   node poc/screenshare-ws/stress/run-stress.mjs --scenarios=A,C --duration=60 --resilience=0
 *
 * Interrupção segura: Ctrl+C, ou criar o arquivo poc/screenshare-ws/stress/STOP. Em ambos os casos
 * o cenário atual é encerrado, as páginas, o navegador e o servidor são fechados e o que já foi
 * medido é salvo.
 */
import { execFile, fork } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createNodeViewer } from "./node-viewer.mjs";
import { createThrottleProxy } from "./throttle-proxy.mjs";
import { writeReport } from "./report.mjs";
import { decodingAll, edgePid, getCdp, openPage, openPublisher, openViewer, probe, PUBLISHER_PROBE, setLogger, setStopCheck, sleep, startBrowser, stopBrowser, VIEWER_PROBE, waitFor } from "./browser.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POC = path.resolve(HERE, "..");
const require = createRequire(path.resolve(POC, "..", "..", "server", "node_modules", "noop.js"));
const { WebSocket } = require("ws");

/* ------------------------------------------------------------------ *
 * Configuração
 * ------------------------------------------------------------------ */
const argv = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v = "1"] = a.replace(/^--/, "").split("=");
    return [k, v];
  }),
);
const PORT = Number(argv.port ?? 5191);
const DURATION_S = Number(argv.duration ?? 180);
const WARMUP_S = Number(argv.warmup ?? 15);
const SAMPLE_MS = 2000;
const RUN_RESILIENCE = argv.resilience !== "0";
const EDGE = argv.edge ?? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

export const SCENARIOS = {
  A: { publishers: 2, viewers: 2, preset: "720p30" },
  B: { publishers: 3, viewers: 2, preset: "720p30" },
  C: { publishers: 4, viewers: 2, preset: "720p30" },
  D: { publishers: 2, viewers: 2, preset: "1080p30" },
  E: { publishers: 3, viewers: 2, preset: "1080p30" },
  F: { publishers: 4, viewers: 2, preset: "1080p30" },
  G: { publishers: 4, viewers: 3, preset: "720p30" },
  H: { publishers: 4, viewers: 4, preset: "720p30" },
};
const selected = (argv.scenarios ?? Object.keys(SCENARIOS).join(",")).split(",").filter((id) => SCENARIOS[id]);

/** Critérios de proteção da máquina: acima deles o cenário é interrompido (e isso é registrado). */
const SAFETY = {
  systemCpuPct: 95, // média dos últimos 20 s
  systemCpuWindow: 10, // amostras
  minFreeMemBytes: 2 * 1024 ** 3,
  maxServerRssBytes: 800 * 1024 ** 2,
  collapseFps: 5, // FPS decodificado médio de todos os espectadores por 30 s seguidos
  collapseWindow: 15,
};
const STOP_FILE = path.join(HERE, "STOP");
const HARD_TIMEOUT_MS = (selected.length * (DURATION_S + WARMUP_S + 90) + (RUN_RESILIENCE ? 900 : 0) + 300) * 1000;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.join(POC, "stress-results", stamp);
mkdirSync(OUT, { recursive: true });
const SAMPLES_FILE = path.join(OUT, "samples.jsonl");

const log = (...parts) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${parts.join(" ")}`;
  console.log(line);
  appendFileSync(path.join(OUT, "run.log"), `${line}\n`);
};
let stopRequested = false;
const shouldStop = () => stopRequested || existsSync(STOP_FILE);
setLogger(log);
setStopCheck(shouldStop);


const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const round = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

/* ------------------------------------------------------------------ *
 * Servidor da PoC (processo filho) e suas métricas
 * ------------------------------------------------------------------ */
let serverProc = null;
let serverMetrics = null;
let serverLimits = null;
const serverListeners = new Set();

async function startServer() {
  serverProc = fork(path.join(HERE, "server-child.mjs"), [String(PORT)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  serverProc.on("message", (m) => {
    if (m.type === "metrics") serverMetrics = m.data;
    if (m.type === "ready") serverLimits = m.limits;
    for (const fn of serverListeners) fn(m);
  });
  await waitFor(() => serverLimits, { label: "servidor da PoC", timeoutMs: 15_000 });
  log(`servidor da PoC em http://127.0.0.1:${PORT} (pid ${serverProc.pid})`);
}

function serverRequest(cmd, extra = {}, replyType) {
  return new Promise((resolve) => {
    const fn = (m) => {
      if (m.type === replyType) serverListeners.delete(fn), resolve(m);
    };
    serverListeners.add(fn);
    serverProc.send({ cmd, ...extra });
    setTimeout(() => (serverListeners.delete(fn), resolve(null)), 5000);
  });
}

async function stopServer({ kill = false } = {}) {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  serverLimits = null;
  if (kill) proc.kill("SIGKILL");
  else proc.send({ cmd: "shutdown" });
  await new Promise((resolve) => {
    proc.once("exit", resolve);
    setTimeout(() => (proc.kill("SIGKILL"), resolve()), 5000);
  });
}

/* ------------------------------------------------------------------ *
 * Monitor de recursos (máquina, navegador, orquestrador)
 * ------------------------------------------------------------------ */
function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const [k, v] of Object.entries(c.times)) {
      total += v;
      if (k === "idle") idle += v;
    }
  }
  return { idle, total };
}

function edgeMemory(pids) {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FO", "CSV", "/NH", "/FI", "IMAGENAME eq msedge.exe"], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (error) return resolve(null);
      let bytes = 0;
      for (const line of stdout.split(/\r?\n/)) {
        const cols = line.split('","').map((c) => c.replace(/"/g, ""));
        if (cols.length < 5 || !pids.has(Number(cols[1]))) continue;
        bytes += Number(cols[4].replace(/\D/g, "")) * 1024;
      }
      resolve(bytes);
    });
  });
}

function createResourceMonitor() {
  let lastSys = cpuTimes();
  let lastOrch = process.cpuUsage();
  let lastAt = performance.now();
  let lastBrowser = null;
  let lastMemAt = 0;
  let edgeMem = null;
  return async function sample() {
    const at = performance.now();
    const dt = at - lastAt;
    const sys = cpuTimes();
    const sysCpuPct = 100 * (1 - (sys.idle - lastSys.idle) / Math.max(1, sys.total - lastSys.total));
    lastSys = sys;
    const orch = process.cpuUsage(lastOrch);
    lastOrch = process.cpuUsage();
    const orchCpuPct = ((orch.user + orch.system) / 1000 / dt) * 100;
    let browserCpuPct = null;
    const byType = {};
    try {
      const { processInfo } = await getCdp().send("SystemInfo.getProcessInfo");
      const now = new Map(processInfo.map((p) => [p.id, p]));
      if (lastBrowser) {
        let sum = 0;
        for (const [id, p] of now) {
          const prev = lastBrowser.get(id);
          if (!prev) continue; // processo novo: sem base para a diferença (antes contava o tempo total dele)
          const d = Math.max(0, p.cpuTime - prev.cpuTime) * 1000;
          sum += d;
          byType[p.type] = (byType[p.type] ?? 0) + (d / dt) * 100;
        }
        browserCpuPct = (sum / dt) * 100;
      }
      lastBrowser = now;
      if (Date.now() - lastMemAt > 10_000) {
        lastMemAt = Date.now();
        const pids = new Set([...now.keys(), edgePid()]);
        edgeMemory(pids).then((bytes) => (edgeMem = bytes));
      }
    } catch {
      // navegador ocupado: amostra sem CPU do navegador
    }
    lastAt = at;
    const cores = os.cpus().length;
    return {
      sysCpuPct,
      freeMem: os.freemem(),
      orchCpuPct,
      browserCpuPct, // % de UM núcleo (somando processos)
      browserCpuMachinePct: browserCpuPct === null ? null : browserCpuPct / cores,
      browserCpuByType: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, round(v)])),
      edgeMemBytes: edgeMem,
    };
  };
}

/* ------------------------------------------------------------------ *
 * Cenários de carga
 * ------------------------------------------------------------------ */
function summarizeScenario(id, sc, samples, latencies, meta) {
  const measured = samples.filter((s) => s.phase === "measure");
  const first = measured[0];
  const last = measured.at(-1);
  const result = { id, ...sc, ...meta, measuredSeconds: first && last ? round((last.t - first.t) / 1000, 0) : 0, samples: measured.length };
  if (!first || first === last) return { ...result, error: result.error ?? "sem amostras suficientes" };
  const dt = (last.t - first.t) / 1000;

  result.publishers = last.pubs.map((p, i) => {
    const a = first.pubs[i];
    const ok = p && a && !p.error && !a.error && p.active && a.active;
    const fps = (k) => (ok ? round((p[k] - a[k]) / dt) : null);
    const series = measured.map((s) => s.pubs[i]).filter((x) => x && x.active);
    return {
      name: meta.publisherNames[i],
      captureFps: fps("captured"),
      encodeInFps: fps("encodeIn"),
      encodeFps: fps("encoded"),
      sentFps: fps("sent"),
      bitrateMbps: ok ? round(((p.bytes - a.bytes) * 8) / dt / 1e6, 2) : null,
      dropped: ok ? p.dropped - a.dropped : null,
      keyframes: ok ? p.keyframes - a.keyframes : null,
      maxEncodeQueue: Math.max(0, ...series.map((x) => x.encodeQueue ?? 0)),
      maxWsBufferedKB: round(Math.max(0, ...series.map((x) => x.buffered ?? 0)) / 1024),
      reconnects: p?.reconnects ?? null,
      active: Boolean(p?.active),
    };
  });

  result.viewers = last.viewers.map((v, vi) => {
    const a = first.viewers[vi];
    const streams = (v?.tiles ?? []).map((t) => {
      const ta = a?.tiles?.find((x) => x.id === t.id);
      const key = `${vi}:${t.id}`;
      const lat = latencies.get(key) ?? [];
      const per = measured
        .map((s, k) => {
          if (k === 0) return null;
          const cur = s.viewers[vi]?.tiles?.find((x) => x.id === t.id);
          const prev = measured[k - 1].viewers[vi]?.tiles?.find((x) => x.id === t.id);
          return cur && prev ? ((cur.decoded - prev.decoded) * 1000) / (s.t - measured[k - 1].t) : null;
        })
        .filter((x) => x !== null);
      const queues = measured.map((s) => s.viewers[vi]?.tiles?.find((x) => x.id === t.id)?.decodeQueue).filter((x) => typeof x === "number");
      if (!ta) return { stream: t.name, error: "transmissão não existia no início da medição" };
      return {
        stream: t.name,
        resolution: `${t.w}x${t.h}`,
        receivedFps: round((t.received - ta.received) / dt),
        decodedFps: round((t.decoded - ta.decoded) / dt),
        paintedFps: round((t.painted - ta.painted) / dt),
        worstWindowDecodedFps: round(Math.min(...per)),
        mbps: round(((t.bytes - ta.bytes) * 8) / dt / 1e6, 2),
        droppedAtViewer: t.dropped - ta.dropped,
        latencyMeanMs: round(mean(lat)),
        latencyP50Ms: round(pct(lat, 50)),
        latencyP95Ms: round(pct(lat, 95)),
        latencyP99Ms: round(pct(lat, 99)),
        latencyMaxMs: round(lat.length ? Math.max(...lat) : null),
        latencySamples: lat.length,
        maxDecodeQueue: queues.length ? Math.max(...queues) : null,
      };
    });
    return { viewer: meta.viewerNames[vi], reconnects: v?.reconnects ?? null, rttMs: round(v?.rtt), streams };
  });

  // Servidor: CPU/RAM do processo; tráfego e descartes pelos contadores das transmissões da sala.
  const srv = measured.map((s) => s.server).filter(Boolean);
  const roomOf = (s) => s?.rooms?.find((r) => r.name === meta.room);
  const sumStreams = (s, k) => (roomOf(s)?.streams ?? []).reduce((acc, x) => acc + x[k], 0);
  result.server = {
    cpuAvgPct: round(mean(srv.map((s) => s.cpuPct))),
    cpuMaxPct: round(Math.max(...srv.map((s) => s.cpuPct))),
    rssAvgMB: round(mean(srv.map((s) => s.rss)) / 1024 ** 2),
    rssMaxMB: round(Math.max(...srv.map((s) => s.rss)) / 1024 ** 2),
    eventLoopP99MaxMs: round(Math.max(...srv.map((s) => s.loopP99Ms))),
    inMbps: round(((sumStreams(last.server, "bytesIn") - sumStreams(first.server, "bytesIn")) * 8) / dt / 1e6, 2),
    outMbps: round(((sumStreams(last.server, "bytesOut") - sumStreams(first.server, "bytesOut")) * 8) / dt / 1e6, 2),
    framesIn: sumStreams(last.server, "in") - sumStreams(first.server, "in"),
    framesOut: sumStreams(last.server, "out") - sumStreams(first.server, "out"),
    droppedByBackpressure: sumStreams(last.server, "dropped") - sumStreams(first.server, "dropped"),
    maxViewerQueueKB: round(Math.max(0, ...srv.flatMap((s) => (roomOf(s)?.viewers ?? []).map((v) => v.buffered))) / 1024),
    queueLimitKB: round(serverLimits.viewerBufferedLimit / 1024),
  };
  const res = measured.map((s) => s.res);
  result.machine = {
    systemCpuAvgPct: round(mean(res.map((r) => r.sysCpuPct))),
    systemCpuMaxPct: round(Math.max(...res.map((r) => r.sysCpuPct))),
    browserCpuAvgMachinePct: round(mean(res.map((r) => r.browserCpuMachinePct).filter((x) => x !== null))),
    browserCpuAvgCores: round(mean(res.map((r) => r.browserCpuPct).filter((x) => x !== null)) / 100, 2),
    rendererCpuAvgCores: round(mean(res.map((r) => r.browserCpuByType?.renderer).filter((x) => typeof x === "number")) / 100, 2),
    gpuProcessCpuAvgCores: round(mean(res.map((r) => r.browserCpuByType?.GPU ?? r.browserCpuByType?.gpu).filter((x) => typeof x === "number")) / 100, 2),
    edgeMemMaxMB: round(Math.max(0, ...res.map((r) => r.edgeMemBytes ?? 0)) / 1024 ** 2),
    minFreeMemGB: round(Math.min(...res.map((r) => r.freeMem)) / 1024 ** 3, 1),
    orchestratorCpuAvgPct: round(mean(res.map((r) => r.orchCpuPct))),
  };
  return result;
}

async function runScenario(id) {
  const sc = SCENARIOS[id];
  const room = `stress-${id}-${Date.now().toString(36)}`;
  const base = `http://127.0.0.1:${PORT}`;
  const pages = [];
  const samples = [];
  const latencies = new Map();
  const meta = { room, startedAt: new Date().toISOString(), aborted: null, error: null, setupMs: null, publisherNames: [], viewerNames: [] };
  log(`== Cenário ${id}: ${sc.publishers} transmissores, ${sc.viewers} espectadores, ${sc.preset}, VP8, ${DURATION_S} s`);
  try {
    const setupStart = Date.now();
    const viewers = [];
    for (let i = 0; i < sc.viewers; i += 1) {
      const v = await openViewer(base, room, `V${i + 1}`);
      viewers.push(v);
      pages.push(v);
      meta.viewerNames.push(`V${i + 1}`);
    }
    const key = await viewers[0].eval("window.__poc.publishKey");
    const pubs = [];
    for (let i = 0; i < sc.publishers; i += 1) {
      const p = await openPublisher(base, room, key, `T${i + 1}`, sc.preset);
      pubs.push(p);
      pages.push(p);
      meta.publisherNames.push(`T${i + 1}`);
    }
    await waitFor(async () => (await Promise.all(viewers.map((v) => decodingAll(v, meta.publisherNames)))).every(Boolean), { label: "todos os espectadores decodificando", timeoutMs: 60_000 });
    meta.setupMs = Date.now() - setupStart;
    log(`   pronto em ${meta.setupMs} ms; aquecimento ${WARMUP_S} s`);

    const monitor = createResourceMonitor();
    await monitor();
    const startAt = Date.now();
    const endAt = startAt + (WARMUP_S + DURATION_S) * 1000;
    let lastLog = 0;
    while (Date.now() < endAt) {
      const tickStart = Date.now();
      const [pubStats, viewerStats, res] = await Promise.all([Promise.all(pubs.map(probe)), Promise.all(viewers.map(probe)), monitor()]);
      const phase = Date.now() - startAt < WARMUP_S * 1000 ? "warmup" : "measure";
      viewerStats.forEach((v, vi) => {
        for (const t of v?.tiles ?? []) {
          if (phase === "measure") {
            const key = `${vi}:${t.id}`;
            const arr = latencies.get(key) ?? [];
            if (arr.length < 50_000) arr.push(...t.lat);
            latencies.set(key, arr);
          }
          delete t.lat;
        }
      });
      const sample = { scenario: id, phase, t: Date.now(), pubs: pubStats, viewers: viewerStats, server: serverMetrics, res };
      samples.push(sample);
      appendFileSync(SAMPLES_FILE, `${JSON.stringify(sample)}\n`);

      // Proteção da máquina e detecção de colapso.
      const recent = samples.slice(-SAFETY.systemCpuWindow).map((s) => s.res.sysCpuPct);
      const elapsed = Math.round((Date.now() - startAt) / 1000);
      if (shouldStop()) meta.aborted = { reason: "interrompido pelo operador", atSecond: elapsed };
      else if (recent.length >= SAFETY.systemCpuWindow && mean(recent) >= SAFETY.systemCpuPct) meta.aborted = { reason: `CPU da máquina ≥ ${SAFETY.systemCpuPct}% por 20 s (média ${round(mean(recent))}%)`, atSecond: elapsed };
      else if (res.freeMem < SAFETY.minFreeMemBytes) meta.aborted = { reason: `memória livre < 2 GB (${round(res.freeMem / 1024 ** 3, 1)} GB)`, atSecond: elapsed };
      else if (serverMetrics && serverMetrics.rss > SAFETY.maxServerRssBytes) meta.aborted = { reason: `RAM do servidor > 800 MB`, atSecond: elapsed };
      else if (phase === "measure" && samples.length > SAFETY.collapseWindow) {
        const win = samples.slice(-SAFETY.collapseWindow);
        const a = win[0];
        const b = win.at(-1);
        const decodedA = a.viewers.flatMap((v) => v?.tiles ?? []).reduce((s, t) => s + t.decoded, 0);
        const decodedB = b.viewers.flatMap((v) => v?.tiles ?? []).reduce((s, t) => s + t.decoded, 0);
        const perStream = (decodedB - decodedA) / ((b.t - a.t) / 1000) / (sc.publishers * sc.viewers);
        if (perStream < SAFETY.collapseFps) meta.aborted = { reason: `colapso: ${round(perStream)} fps decodificados por fluxo em 30 s`, atSecond: elapsed };
      }
      if (meta.aborted) {
        log(`   INTERROMPIDO no segundo ${meta.aborted.atSecond}: ${meta.aborted.reason}`);
        break;
      }
      if (Date.now() - lastLog > 30_000) {
        lastLog = Date.now();
        const dec = viewerStats.flatMap((v) => v?.tiles ?? []).map((t) => t.decoded);
        log(`   t=${elapsed}s fase=${phase} CPU máquina ${round(res.sysCpuPct)}% · navegador ${round(res.browserCpuPct / 100, 1)} núcleos · servidor ${round(serverMetrics?.cpuPct)}% / ${round((serverMetrics?.rss ?? 0) / 1024 ** 2)} MB · decodificados ${dec.join(",")}`);
      }
      await sleep(Math.max(0, SAMPLE_MS - (Date.now() - tickStart)));
    }
  } catch (error) {
    meta.error = String(error.message ?? error);
    log(`   ERRO: ${meta.error}`);
  } finally {
    for (const p of pages.reverse()) await p.close();
    await sleep(2000); // deixa o servidor processar os fechamentos antes do próximo cenário
  }
  meta.finishedAt = new Date().toISOString();
  const summary = summarizeScenario(id, sc, samples, latencies, meta);
  log(`   fim do cenário ${id}: ${summary.measuredSeconds} s medidos`);
  return summary;
}

/* ------------------------------------------------------------------ *
 * Resiliência
 * ------------------------------------------------------------------ */
async function fpsByName(page, ms = 5000) {
  const a = await page.eval(VIEWER_PROBE);
  await sleep(ms);
  const b = await page.eval(VIEWER_PROBE);
  const out = {};
  for (const t of b.tiles) {
    const ta = a.tiles.find((x) => x.id === t.id);
    if (ta && t.subscribed) out[t.name] = { decodedFps: round(((t.decoded - ta.decoded) * 1000) / ms), droppedAtViewer: t.dropped - ta.dropped, latencyP95Ms: round(pct(t.lat, 95)), latencyMeanMs: round(mean(t.lat)) };
  }
  return out;
}

/**
 * Linha do tempo de UMA transmissão vista por um espectador depois de uma queda: entra em "reconectando"
 * (mesmo cartão), ou some e reaparece com id novo; termina quando volta a decodificar.
 */
async function watchStream(page, name, t0, timeoutMs = 60_000) {
  const out = { reconnectingMs: null, goneMs: null, newTileMs: null, decodingMs: null, sameTile: null, maxTiles: 0 };
  let firstId = null;
  let lastDecoded = null;
  while (Date.now() - t0 < timeoutMs) {
    const tiles = await page.eval(`[...window.__poc.tiles.values()].filter((t) => t.meta.name === ${JSON.stringify(name)}).map((t) => [t.id, t.stats.decoded, t.state])`).catch(() => []);
    const now = Date.now() - t0;
    out.maxTiles = Math.max(out.maxTiles, tiles.length);
    if (firstId === null) firstId = tiles[0]?.[0] ?? -1;
    const tile = tiles.at(-1);
    if (!tile && out.goneMs === null) out.goneMs = now;
    if (tile?.[2] === "reconnecting" && out.reconnectingMs === null) out.reconnectingMs = now;
    if (tile && tile[0] !== firstId && out.newTileMs === null) out.newTileMs = now;
    const interrupted = out.reconnectingMs !== null || out.goneMs !== null || (tile && tile[0] !== firstId);
    if (tile && tile[2] === "live" && interrupted) {
      if (lastDecoded !== null && tile[1] > lastDecoded) {
        out.decodingMs = now;
        out.sameTile = tile[0] === firstId;
        return out;
      }
      lastDecoded = tile[1];
    }
    await sleep(50);
  }
  return out;
}

async function runResilience() {
  const results = [];
  const base = `http://127.0.0.1:${PORT}`;
  const room = `stress-R-${Date.now().toString(36)}`;
  const proxies = {};
  const pages = {};
  const nodeViewers = [];
  const record = (test, data) => {
    results.push({ test, ...data });
    log(`   [${data.ok === false ? "FALHOU" : data.ok === true ? "ok" : "info"}] ${test}: ${JSON.stringify(data).slice(0, 400)}`);
  };
  const via = async (label) => {
    const proxy = createThrottleProxy({ targetPort: PORT });
    proxies[label] = proxy;
    return `http://127.0.0.1:${await proxy.listen()}`;
  };
  const viewersOk = async (names, labels = ["V1", "V2"]) => (await Promise.all(labels.map((l) => decodingAll(pages[l], names)))).every(Boolean);
  const serverRoom = () => serverMetrics?.rooms?.find((r) => r.name === room);

  log("== Resiliência: 4 transmissores 720p30 VP8 + 2 espectadores (cada participante atrás de um proxy local próprio)");
  try {
    pages.V1 = await openViewer(await via("V1"), room, "V1");
    pages.V2 = await openViewer(await via("V2"), room, "V2");
    const key = await pages.V1.eval("window.__poc.publishKey");
    for (const name of ["T1", "T2", "T3", "T4"]) pages[name] = await openPublisher(await via(name), room, key, name, "720p30");
    let active = ["T1", "T2", "T3", "T4"];
    await waitFor(() => viewersOk(active), { label: "4 transmissões decodificando", timeoutMs: 60_000 });
    await sleep(5000);
    record("Linha de base (5 s)", { V1: await fpsByName(pages.V1), V2: await fpsByName(pages.V2) });

    // 1. Queda abrupta de UM transmissor (rede cai sem fechamento do WebSocket).
    {
      const t0 = Date.now();
      proxies.T2.cutAll();
      const timeline = watchStream(pages.V2, "T2", t0);
      const others = fpsByName(pages.V1, 6000);
      const back = await waitFor(() => viewersOk(active), { label: "T2 de volta", timeoutMs: 60_000 }).catch((e) => ({ error: e.message }));
      const o = await others;
      const pub = await probe(pages.T2);
      const othersOk = ["T1", "T3", "T4"].every((n) => (o[n]?.decodedFps ?? 0) >= 25);
      record("Queda abrupta de um transmissor (T2)", { ok: !back.error && othersOk, recoveryMs: back.error ? null : back.ms, timelineV2: await timeline, othersFpsDuringFailureV1: o, publisherReconnects: pub.reconnects, error: back.error });
    }
    // 2. Tab do transmissor fechada (participante sai sem encerrar).
    // (feito depois, junto com o encerramento, para manter 4 transmissões nos outros testes)

    // 3. Queda abrupta de UM espectador.
    {
      const t0 = Date.now();
      proxies.V1.cutAll();
      const v2 = fpsByName(pages.V2, 6000);
      const back = await waitFor(() => decodingAll(pages.V1, active), { label: "V1 de volta", timeoutMs: 60_000 }).catch((e) => ({ error: e.message }));
      const o = await v2;
      const v2Ok = active.every((n) => (o[n]?.decodedFps ?? 0) >= 25);
      record("Queda abrupta de um espectador (V1)", { ok: !back.error && v2Ok, recoveryMs: back.error ? null : back.ms, otherViewerFps: o, error: back.error });
    }
    // 4. Queda simultânea de TODAS as conexões (o servidor derruba todos os sockets).
    {
      const t0 = Date.now();
      await serverRequest("dropAll", {}, "dropped");
      const back = await waitFor(() => viewersOk(active), { label: "todas de volta", timeoutMs: 90_000, intervalMs: 200 }).catch((e) => ({ error: e.message }));
      record("Queda simultânea de todas as conexões", { ok: !back.error, recoveryMs: back.error ? null : Date.now() - t0, error: back.error });
      await sleep(3000);
    }
    // 5. Encerramento de UMA transmissão (botão "Parar").
    {
      const t0 = Date.now();
      await pages.T3.eval("document.getElementById('stop').click()");
      const gone = await waitFor(
        async () => (await Promise.all([pages.V1, pages.V2].map((p) => p.eval("[...window.__poc.tiles.values()].every((t) => t.meta.name !== 'T3')")))).every(Boolean),
        { label: "T3 removida", timeoutMs: 15_000, intervalMs: 50 },
      ).catch((e) => ({ error: e.message }));
      active = ["T1", "T2", "T4"];
      const o = await fpsByName(pages.V1, 5000);
      record("Encerramento de uma transmissão (T3)", { ok: !gone.error && active.every((n) => (o[n]?.decodedFps ?? 0) >= 25), removedFromGridMs: gone.error ? null : gone.ms, othersFpsAfter: o, error: gone.error });
    }
    // 6. Novo espectador entra no meio.
    {
      const t0 = Date.now();
      pages.V3 = await openViewer(base, room, "V3");
      const ready = await waitFor(() => decodingAll(pages.V3, active), { label: "V3 decodificando", timeoutMs: 30_000 }).catch((e) => ({ error: e.message }));
      record("Novo espectador entra (V3)", { ok: !ready.error, timeToDecodeAllMs: ready.error ? null : Date.now() - t0, note: "inclui abrir a página e aguardar o quadro-chave de cada transmissão", error: ready.error });
    }
    // 7. Novo transmissor entra na vaga liberada.
    {
      const t0 = Date.now();
      pages.T5 = await openPublisher(await via("T5"), room, key, "T5", "720p30");
      active = ["T1", "T2", "T4", "T5"];
      const ready = await waitFor(() => viewersOk(["T5"], ["V1", "V2", "V3"]), { label: "T5 em todos", timeoutMs: 30_000 }).catch((e) => ({ error: e.message }));
      record("Novo transmissor entra (T5)", { ok: !ready.error, timeToVisibleForAllMs: ready.error ? null : Date.now() - t0, error: ready.error });
    }
    // 8. Quinto transmissor tenta entrar com a sala cheia.
    {
      pages.T6 = await openPublisher(base, room, key, "T6", "720p30");
      const refused = await waitFor(() => pages.T6.eval("!window.__poc.session && /máximo/.test(document.getElementById('status').textContent) && document.getElementById('status').textContent"), {
        label: "recusa do 5º",
        timeoutMs: 15_000,
      }).catch((e) => ({ error: e.message }));
      const o = await fpsByName(pages.V1, 4000);
      record("Quinto transmissor com a sala cheia (T6)", { ok: !refused.error && (serverRoom()?.streams.length ?? 0) === 4 && active.every((n) => (o[n]?.decodedFps ?? 0) >= 25), statusShown: refused.value ?? null, streamsOnServer: serverRoom()?.streams.length, othersFps: o, error: refused.error });
      await pages.T6.close();
    }
    // 9. Espectador com conexão lenta (4 Mbps de descida para ~10 Mbps assinados).
    {
      proxies.V2.set({ downBps: 4e6 / 8 });
      const [v2, v1] = await Promise.all([fpsByName(pages.V2, 20_000), fpsByName(pages.V1, 20_000)]);
      const queue = Math.max(0, ...(serverRoom()?.viewers ?? []).map((v) => v.buffered));
      proxies.V2.set({ downBps: Infinity });
      const t0 = Date.now();
      const back = await waitFor(async () => {
        const f = await fpsByName(pages.V2, 2000);
        return active.every((n) => (f[n]?.decodedFps ?? 0) >= 25);
      }, { label: "V2 normal", timeoutMs: 30_000, intervalMs: 0 }).catch((e) => ({ error: e.message }));
      record("Espectador com conexão lenta (V2 limitado a 4 Mbps por 20 s)", {
        ok: active.every((n) => (v1[n]?.decodedFps ?? 0) >= 25) && !back.error && active.every((n) => (v2[n]?.latencyP95Ms ?? Infinity) <= 1000),
        isolationOk: active.every((n) => (v1[n]?.decodedFps ?? 0) >= 25),
        slowViewerLatencyBounded: active.every((n) => (v2[n]?.latencyP95Ms ?? Infinity) <= 1000),
        criterion: "outro espectador ≥ 25 fps E latência p95 do espectador lento ≤ 1 s (descartar é aceitável; acumular atraso não)",
        slowViewerFps: v2,
        otherViewerFps: v1,
        serverQueueMaxKBAtEnd: round(queue / 1024),
        recoveryAfterRestoreMs: back.error ? null : Date.now() - t0,
        error: back.error,
      });
    }
    // 10. Espectador que deixa de consumir quadros (Node, só transporte) por 45 s.
    {
      const nv = createNodeViewer({ port: PORT, room });
      nodeViewers.push(nv);
      await waitFor(() => nv.open && [...nv.streams.values()].every((s) => s.frames > 0) && nv.streams.size >= 4, { label: "espectador Node recebendo", timeoutMs: 20_000 });
      const rss0 = serverMetrics.rss;
      nv.stall();
      const queues = [];
      const rss = [];
      const t0 = Date.now();
      const v1p = fpsByName(pages.V1, 40_000);
      while (Date.now() - t0 < 45_000) {
        const r = serverRoom();
        queues.push(Math.max(0, ...(r?.viewers ?? []).map((v) => v.buffered)));
        rss.push(serverMetrics.rss);
        await sleep(1000);
      }
      const v1 = await v1p;
      const limitKB = serverLimits.viewerBufferedLimit / 1024;
      const maxQ = Math.max(...queues) / 1024;
      record("Espectador que deixa de consumir (Node, transporte) por 45 s", {
        ok: maxQ <= limitKB + 1024 && active.every((n) => (v1[n]?.decodedFps ?? 0) >= 25),
        serverQueueMaxKB: round(maxQ),
        queueLimitKB: round(limitKB),
        serverRssStartMB: round(rss0 / 1024 ** 2),
        serverRssMaxMB: round(Math.max(...rss) / 1024 ** 2),
        serverRssEndMB: round(rss.at(-1) / 1024 ** 2),
        otherViewerFps: v1,
        note: "a fila do servidor para esse espectador fica no limite configurado + o socket do SO; o restante é descartado",
      });
      nv.close();
    }
    // 11. Backpressure em UMA transmissão: subida de T1 limitada a 1,5 Mbps (ela precisa de ~2,5 Mbps).
    {
      proxies.T1.set({ upBps: 1.5e6 / 8 });
      const before = await probe(pages.T1);
      const [v1, v2] = await Promise.all([fpsByName(pages.V1, 20_000), fpsByName(pages.V2, 20_000)]);
      const after = await probe(pages.T1);
      proxies.T1.set({ upBps: Infinity });
      const othersOk = ["T2", "T4", "T5"].every((n) => (v1[n]?.decodedFps ?? 0) >= 25 && (v2[n]?.decodedFps ?? 0) >= 25);
      record("Backpressure em uma transmissão (subida de T1 limitada a 1,5 Mbps por 20 s)", {
        ok: othersOk && (v1.T1?.latencyP95Ms ?? Infinity) <= 1000,
        isolationOk: othersOk,
        t1LatencyBounded: (v1.T1?.latencyP95Ms ?? Infinity) <= 1000,
        criterion: "as outras transmissões ≥ 25 fps E latência p95 de T1 ≤ 1 s",
        t1PublisherDropped: after.dropped - before.dropped,
        t1MaxWsBufferedKB: round(after.buffered / 1024),
        V1: v1,
        V2: v2,
      });
      await sleep(4000);
    }
    // 12. Participantes saem fechando a aba (sem "Parar").
    {
      const t0 = Date.now();
      await pages.T5.close();
      active = ["T1", "T2", "T4"];
      const gone = await waitFor(async () => (await pages.V1.eval("[...window.__poc.tiles.values()].every((t) => t.meta.name !== 'T5')")), { label: "T5 removida", timeoutMs: 40_000, intervalMs: 100 }).catch((e) => ({ error: e.message }));
      const o = await fpsByName(pages.V1, 4000);
      await pages.V3.close();
      record("Transmissor fecha a aba sem encerrar (T5) e espectador fecha a aba (V3)", { ok: !gone.error && active.every((n) => (o[n]?.decodedFps ?? 0) >= 25), removedFromGridMs: gone.error ? null : gone.ms, othersFps: o, error: gone.error });
    }
    // 13. Reinicialização do servidor (processo morto e iniciado de novo na mesma porta).
    {
      const t0 = Date.now();
      await stopServer({ kill: true });
      await sleep(1000);
      await startServer();
      const viewerBack = await waitFor(() => pages.V1.eval("window.__poc.ws && window.__poc.ws.readyState === 1"), { label: "V1 reconectado", timeoutMs: 40_000 }).catch((e) => ({ error: e.message }));
      await sleep(15_000);
      const pubs = await Promise.all(["T1", "T2", "T4"].map((n) => probe(pages[n])));
      const v1 = await pages.V1.eval(VIEWER_PROBE);
      record("Reinicialização do servidor", {
        ok: null,
        viewerReconnectMs: viewerBack.error ? null : viewerBack.ms + 1000,
        streamsVisibleToV1After15s: v1.tiles.map((t) => t.name),
        publishers: pubs.map((p, i) => ({ name: ["T1", "T2", "T4"][i], active: p.active, status: p.status })),
        elapsedMs: Date.now() - t0,
        note: "a sala e a chave de transmissão vivem só na memória do servidor",
      });
    }
  } catch (error) {
    record("Erro na bateria de resiliência", { ok: false, error: String(error.message ?? error) });
  } finally {
    for (const nv of nodeViewers) nv.close();
    for (const p of Object.values(pages)) await p.close();
    for (const proxy of Object.values(proxies)) await proxy.close();
  }
  return results;
}

/* ------------------------------------------------------------------ *
 * Principal
 * ------------------------------------------------------------------ */
async function cleanup() {
  await stopBrowser().catch(() => undefined);
  await stopServer().catch(() => undefined);
}

async function main() {
  const hard = setTimeout(async () => {
    log("tempo máximo total atingido: encerrando");
    stopRequested = true;
  }, HARD_TIMEOUT_MS);
  hard.unref();
  process.on("SIGINT", () => {
    log("Ctrl+C: encerrando com segurança…");
    stopRequested = true;
  });
  if (existsSync(STOP_FILE)) rmSync(STOP_FILE);

  const env = {
    startedAt: new Date().toISOString(),
    node: process.version,
    os: `${os.type()} ${os.release()}`,
    cpu: os.cpus()[0]?.model?.trim(),
    logicalCores: os.cpus().length,
    totalMemGB: round(os.totalmem() / 1024 ** 3, 1),
    durationS: DURATION_S,
    warmupS: WARMUP_S,
    sampleMs: SAMPLE_MS,
    scenarios: selected,
    safety: SAFETY,
    transport: "local (127.0.0.1): sem túnel e sem o proxy do Discord",
  };
  const results = { env, scenarios: [], resilience: [] };
  const save = () => writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  try {
    await startServer();
    env.limits = serverLimits;
    const version = await startBrowser(EDGE);
    env.browser = version.product;
    env.userAgent = version.userAgent;
    // Capacidades do navegador (WebCodecs e aceleração), medidas numa página real.
    const probePage = await openPage(`http://127.0.0.1:${PORT}/share?fake=1#room=x&key=x`, "probe");
    env.webcodecs = await probePage.eval(
      `(async () => {
        const out = { hasVideoEncoder: typeof VideoEncoder === 'function', hasVideoDecoder: typeof VideoDecoder === 'function' };
        for (const [w, h] of [[1280, 720], [1920, 1080]]) {
          for (const hw of ['prefer-hardware', 'prefer-software']) {
            const e = await VideoEncoder.isConfigSupported({ codec: 'vp8', width: w, height: h, bitrate: 2500000, framerate: 30, latencyMode: 'realtime', hardwareAcceleration: hw }).catch(() => ({ supported: false }));
            const d = await VideoDecoder.isConfigSupported({ codec: 'vp8', codedWidth: w, codedHeight: h, hardwareAcceleration: hw }).catch(() => ({ supported: false }));
            out[\`vp8 \${h}p encoder \${hw}\`] = e.supported; out[\`vp8 \${h}p decoder \${hw}\`] = d.supported;
          }
        }
        return out;
      })()`,
      true,
    );
    await probePage.close();
    log(`WebCodecs: ${JSON.stringify(env.webcodecs)}`);
    save();

    for (const id of selected) {
      if (shouldStop()) break;
      results.scenarios.push(await runScenario(id));
      save();
    }
    if (RUN_RESILIENCE && !shouldStop()) {
      results.resilience = await runResilience();
      save();
    }
  } catch (error) {
    results.fatal = String(error.stack ?? error);
    log(`ERRO FATAL: ${results.fatal}`);
  } finally {
    env.finishedAt = new Date().toISOString();
    save();
    await cleanup();
    writeReport(results, OUT);
    log(`resultados em ${OUT}`);
    process.exit(0);
  }
}

main();
