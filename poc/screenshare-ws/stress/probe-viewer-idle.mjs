/**
 * Sonda (diagnóstico): espectador numa aba OCULTA, numa sala onde a transmissão NÃO manda quadros (como uma aba
 * estática compartilhada, que gera 0 quadro/s). Sem tráfego de vídeo, a única atividade do espectador é o ping por
 * temporizador — que o navegador reduz em abas ocultas há muito tempo ("intensive wake-up throttling", 1/min depois de
 * 5 min; aqui encurtado para 10 s com uma opção de linha de comando do Chromium, só para a sonda).
 *
 * Mede: reconexões do espectador, ritmo real do temporizador na aba e encerramentos por inatividade no servidor.
 * Uso: node poc/screenshare-ws/stress/probe-viewer-idle.mjs [segundos=90]
 */
import { once } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWsPocServer } from "../server.mjs";
import { openPage, openViewer, sleep, startBrowser, stopBrowser } from "./browser.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(HERE, "..", "..", "..", "server", "node_modules", "noop.js"));
const { WebSocket } = require("ws");
const seconds = Number(process.argv[2] ?? 90);

const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
let terminations = 0;
const origTerminate = WebSocket.prototype.terminate;
WebSocket.prototype.terminate = function patched(...args) {
  if (this.role === "viewer") terminations += 1;
  return origTerminate.apply(this, args);
};

await startBrowser(undefined, { realThrottling: true, extraFlags: ["--enable-features=IntensiveWakeUpThrottling:grace_period_seconds/10"] });
try {
  const viewer = await openViewer(`http://127.0.0.1:${port}`, "idle", "V");
  const key = await viewer.eval("window.__poc.publishKey");
  // Transmissor "estático": conectado e vivo (ping), mas sem quadros.
  const pub = new WebSocket(`ws://127.0.0.1:${port}/ws?room=idle&role=publisher`, { origin: "http://localhost:5190" });
  pub.once("open", () => pub.send(JSON.stringify({ type: "hello", key, name: "Estatico" }))); // ID2: segredo no hello
  pub.on("message", () => undefined);
  await once(pub, "open");
  const pubPing = setInterval(() => pub.send(JSON.stringify({ type: "ping", t0: 0 })), 1000);
  pub.send(JSON.stringify({ type: "config", config: { codec: "vp8", codedWidth: 1280, codedHeight: 720 } }));
  await sleep(1500);
  await viewer.eval(`(() => { window.__ticks = 0; setInterval(() => window.__ticks++, 1000); return true; })()`);
  const cover = await openPage(`http://127.0.0.1:${port}/diagnostico/tom`, "capa", "true", { sameContextAs: viewer });
  const t0 = Date.now();
  const samples = [];
  while (Date.now() - t0 < seconds * 1000) {
    await sleep(10_000);
    const v = await viewer.eval(`({ vis: document.visibilityState, reconnects: window.__poc.reconnects, ticks: window.__ticks, ws: window.__poc.ws?.readyState })`);
    samples.push({ s: Math.round((Date.now() - t0) / 1000), ...v, serverTerminations: terminations });
    console.log(JSON.stringify(samples.at(-1)));
  }
  clearInterval(pubPing);
  pub.terminate();
  await cover.close();
  await viewer.close();
} finally {
  await stopBrowser();
  await server.shutdown();
}
