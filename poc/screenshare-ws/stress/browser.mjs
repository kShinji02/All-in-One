/**
 * Navegador para os testes (estresse e ciclo de vida): Microsoft Edge SEM janela, controlado pelo
 * DevTools Protocol. Cada participante é uma página real num contexto de navegador isolado.
 * Só abre endereços locais (127.0.0.1); perfil temporário, apagado no fim.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(HERE, "..", "..", "..", "server", "node_modules", "noop.js"));
const { WebSocket } = require("ws");

let log = () => undefined;
let stopCheck = () => false;
export const setLogger = (fn) => (log = fn);
export const setStopCheck = (fn) => (stopCheck = fn);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const getCdp = () => cdp;
export const edgePid = () => edgeProc?.pid;
// POC_BROWSER=caminho: outro navegador Chromium (ex.: Brave) com o MESMO harness, perfil temporário e as mesmas opções.
export const DEFAULT_EDGE = process.env.POC_BROWSER || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

/*
 * MODO SILENCIOSO (POC_SILENT, ligado por padrão; POC_SILENT=0 desliga): nenhum teste automatizado toca som nas
 * caixas. TODOS os navegadores dos testes saem daqui (startBrowser/openPage), então nenhum script escapa.
 * - Navegador SEM captura real de aba (quase todos): `--mute-audio`. O Web Audio continua rodando inteiro (decodificação,
 *   worklet, relógio, bipes medidos no grafo); só a saída física é zerada. Era assim antes; continua igual.
 * - Navegador COM captura real de aba (e2e/real-capture, e2e/independent-viewer): `--mute-audio` NÃO serve, porque ele
 *   também zera o som que a captura da aba recebe (medido: 0 bipes no espectador). O navegador abre sem ele e cada
 *   página recebe, antes dos scripts dela, SILENT_PAGE_SCRIPT:
 *     · `suppressLocalAudioPlayback: true` no getDisplayMedia (recurso padrão do Chromium): a aba capturada continua
 *       gerando o som e a captura o recebe, mas ele não sai pelo alto-falante enquanto é capturada;
 *     · AudioContext com ganho ZERO no fim (o que ia para `destination` passa por um GainNode(0)): dispositivo e relógio
 *       de hardware reais, grafo e worklet inteiros; só as amostras que saem são zero. Vale para o espectador;
 *     · a página-fonte da claquete (/diagnostico/claquete) mantém a saída: o som dela precisa chegar à captura, e é a
 *       captura que o silencia. Em modo silencioso, os testes só dão "play" nela depois que a captura começou.
 *   LIMITE MEDIDO: com a supressão, o Chromium toca a aba-fonte num destino virtual, de relógio menos regular. A
 *   claquete real passa a ter pares atípicos de 100–170 ms em cerca de metade das execuções (com a saída normal: 0).
 *   Por isso, em modo silencioso, o CRITÉRIO de tempo da claquete real (|p95|) não é avaliado (o teste fica marcado
 *   "exige POC_SILENT=0"); formato, pacotes, pares presentes e painel continuam conferidos. O critério não muda.
 *   (Silenciar a sessão no mixer do Windows foi testado e descartado: o Windows guarda o mudo por executável e ele
 *   passaria a valer para o Edge/Brave do próprio usuário.)
 * Cada página marca `window.__pocSilent = true`; os testes de captura real conferem isso (o modo não falha calado).
 */
export const SILENT = process.env.POC_SILENT !== "0";
export const SILENT_PAGE_SCRIPT = `(() => {
  window.__pocSilent = true;
  const md = navigator.mediaDevices;
  if (md && md.getDisplayMedia) {
    const orig = md.getDisplayMedia.bind(md);
    md.getDisplayMedia = (o = {}) => orig(o && o.audio ? { ...o, audio: { ...(typeof o.audio === 'object' ? o.audio : {}), suppressLocalAudioPlayback: true } } : o);
  }
  if (location.pathname.startsWith('/diagnostico/claquete')) return;
  const AC = window.AudioContext;
  if (!AC) return;
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    const mute = this.context && this.context.__pocMute;
    if (mute && dest === this.context.destination && this !== mute) return connect.call(this, mute, ...rest), dest;
    return connect.call(this, dest, ...rest);
  };
  window.AudioContext = class extends AC {
    constructor(opts) {
      super(opts);
      this.__pocMute = new GainNode(this, { gain: 0 });
      connect.call(this.__pocMute, this.destination);
    }
  };
})()`;
let silentPages = false; // navegador atual sem --mute-audio, em modo silencioso: as páginas recebem o script
export const silentPagesActive = () => silentPages;

export async function waitFor(fn, { timeoutMs = 30_000, intervalMs = 250, label = "condição" } = {}) {
  const start = Date.now();
  for (;;) {
    let value = null;
    try {
      value = await fn();
    } catch {
      value = null;
    }
    if (value) return { value, ms: Date.now() - start };
    if (Date.now() - start > timeoutMs) throw new Error(`timeout esperando ${label} (${timeoutMs} ms)`);
    if (stopCheck()) throw new Error("interrompido");
    await sleep(intervalMs);
  }
}

/* ------------------------------------------------------------------ *
 * Navegador (Edge sem janela) via DevTools Protocol
 * ------------------------------------------------------------------ */
let edgeProc = null;
let edgeUserDir = null;
let cdp = null;

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString("utf8"));
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject, timer } = this.pending.get(m.id);
        this.pending.delete(m.id);
        clearTimeout(timer);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.pending.delete(id) && reject(new Error(`CDP timeout: ${method}`)), 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

/**
 * @param {{ realThrottling?: boolean, extraFlags?: string[] }} options realThrottling: mantém a redução de temporizadores/pintura que o
 *   navegador aplica a abas ocultas (para testar o comportamento REAL em segundo plano).
 */
export async function startBrowser(EDGE = DEFAULT_EDGE, { realThrottling = false, extraFlags = [], muteAudio = true } = {}) {
  if (!existsSync(EDGE)) throw new Error(`Edge não encontrado em ${EDGE} (use --edge=caminho)`);
  edgeUserDir = mkdtempSync(path.join(os.tmpdir(), "poc-stress-edge-"));
  const flags = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${edgeUserDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    ...(muteAudio ? ["--mute-audio"] : []), // a captura de aba de verdade (e2e/real-capture) precisa do som da aba (ver SILENT)
    // Sem tráfego para terceiros: nada de atualização, sincronização, telemetria ou serviços em segundo plano.
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--disable-features=msSmartScreenProtection,msEdgeShopping,EdgeCollections,Translate,OptimizationHints,MediaRouter",
    // Sem redução de temporizadores/pintura para páginas "em segundo plano" (todas são participantes ativos).
    ...(realThrottling ? [] : ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"]),
    "--renderer-process-limit=64",
    ...extraFlags, // ex.: "--autoplay-policy=no-user-gesture-required" (só nos testes de áudio)
    "about:blank",
  ];
  silentPages = SILENT && !muteAudio; // POC_SILENT=0: comportamento antigo (captura real toca nas caixas)
  edgeProc = spawn(EDGE, flags, { stdio: "ignore" });
  const portFile = path.join(edgeUserDir, "DevToolsActivePort");
  const { value } = await waitFor(() => existsSync(portFile) && readFileSync(portFile, "utf8").trim().split(/\r?\n/), { label: "Edge sem janela", timeoutMs: 20_000 });
  const ws = new WebSocket(`ws://127.0.0.1:${value[0]}${value[1]}`, { perMessageDeflate: false });
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  cdp = new Cdp(ws);
  const version = await cdp.send("Browser.getVersion");
  log(`navegador: ${version.product} (sem janela)`);
  return version;
}

export async function stopBrowser() {
  try {
    await cdp?.send("Browser.close");
  } catch {
    // já fechado
  }
  await sleep(500);
  try {
    edgeProc?.kill();
  } catch {
    // já encerrado
  }
  await sleep(500);
  if (edgeUserDir) rmSync(edgeUserDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  cdp = null;
  edgeProc = null;
}

/** Uma página = um participante, num contexto de navegador PRÓPRIO (armazenamento isolado). */
export async function openPage(url, label, ready = "Boolean(window.__poc)", { sameContextAs = null } = {}) {
  // sameContextAs: abre como outra ABA da mesma janela (a aba nova fica na frente e a anterior fica oculta).
  const { browserContextId } = sameContextAs ? { browserContextId: sameContextAs.browserContextId } : await cdp.send("Target.createBrowserContext", { disposeOnDetach: false });
  // Modo silencioso com captura real: abre em branco, instala o script antes de qualquer script da página, e navega.
  const { targetId } = await cdp.send("Target.createTarget", { url: silentPages ? "about:blank" : url, browserContextId });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  if (silentPages) {
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: SILENT_PAGE_SCRIPT }, sessionId);
    await cdp.send("Page.navigate", { url }, sessionId);
  }
  const page = {
    label,
    targetId,
    browserContextId,
    sessionId,
    closed: false,
    async eval(expression, awaitPromise = false) {
      const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async close() {
      if (page.closed) return;
      page.closed = true;
      await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
      if (!sameContextAs) await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => undefined); // aba extra não fecha a janela dos outros
    },
  };
  await waitFor(() => page.eval(`document.readyState === 'complete' && ${ready}`), { label: `página ${label}`, timeoutMs: 20_000 });
  return page;
}

export const VIEWER_PROBE = `(() => {
  const p = window.__poc;
  if (!p) return null;
  const out = { reconnects: p.reconnects, rtt: p.clockRtt, wsState: p.ws ? p.ws.readyState : -1, status: document.getElementById('status').textContent, tiles: [] };
  for (const t of p.tiles.values()) {
    const s = t.stats;
    out.tiles.push({ id: t.id, name: t.meta.name, subscribed: t.subscribed, state: t.state, stale: t.stale, hasFrame: t.el.classList.contains('has-frame'), placeholder: t.el.querySelector('.placeholder').textContent, decoderState: t.decoder ? t.decoder.state : null, inDom: t.el.isConnected, received: s.received, decoded: s.decoded, painted: s.painted, dropped: s.dropped, bytes: s.bytes, decodeQueue: t.decoder ? t.decoder.decodeQueueSize : null, w: t.canvas.width, h: t.canvas.height, lat: s.latSink.splice(0) });
  }
  return out;
})()`;

export const PUBLISHER_PROBE = `(() => {
  const s = window.__poc.session;
  const status = document.getElementById('status').textContent;
  if (!s) return { active: false, status };
  return { active: true, status, streamId: s.streamId, ...s.stats, encodeQueue: s.encoder ? s.encoder.encodeQueueSize : 0, buffered: s.ws ? s.ws.bufferedAmount : 0, viewers: s.viewers, reconnects: s.reconnects || 0, rtt: s.clock.rtt };
})()`;

export async function openViewer(base, room, label) {
  const page = await openPage(`${base}/?instance_id=${encodeURIComponent(room)}`, label);
  page.role = "viewer";
  await waitFor(() => page.eval("Boolean(window.__poc.publishKey)"), { label: `${label} conectado` });
  return page;
}

export async function openPublisher(base, room, key, name, preset, query = 'fake=1') {
  const page = await openPage(`${base}/share?${query}#room=${encodeURIComponent(room)}&key=${key}`, name);
  page.role = "publisher";
  page.name = name;
  await page.eval(`(() => {
    document.getElementById('name').value = ${JSON.stringify(name)};
    document.getElementById('preset').value = ${JSON.stringify(preset)};
    document.getElementById('codec').value = 'vp8';
    document.getElementById('start').click();
  })()`);
  return page;
}

export const probe = (page) => page.eval(page.role === "viewer" ? VIEWER_PROBE : PUBLISHER_PROBE).catch((error) => ({ error: String(error.message ?? error) }));

/** Espectador decodificando AGORA as transmissões `names` (o contador de decodificados avança). */
export async function decodingAll(page, names) {
  const a = await page.eval(VIEWER_PROBE);
  await sleep(400);
  const b = await page.eval(VIEWER_PROBE);
  return names.every((name) => {
    const ta = a.tiles.find((t) => t.name === name && t.subscribed);
    const tb = b.tiles.find((t) => t.name === name && t.subscribed);
    return ta && tb && tb.id === ta.id && tb.decoded > ta.decoded;
  });
}
