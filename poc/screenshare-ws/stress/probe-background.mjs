/**
 * Sonda: o que o navegador faz com um espectador numa aba OCULTA (Edge sem janela, com a redução real de
 * temporizadores ligada). Mede, na mesma página: temporizador de 100 ms, eventos de mensagem do WebSocket,
 * saídas do decodificador e pinturas (requestAnimationFrame), em primeiro plano e oculta.
 * Uso: node poc/screenshare-ws/stress/probe-background.mjs [segundos-oculta]
 */
import { once } from "node:events";
import { createWsPocServer } from "../server.mjs";
import { openPage, openPublisher, openViewer, sleep, startBrowser, stopBrowser } from "./browser.mjs";

const hiddenSeconds = Number(process.argv[2] ?? 20);
const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
await startBrowser(undefined, { realThrottling: true });
const INSTRUMENT = `(() => {
  if (window.__probe) return true;
  const p = (window.__probe = { timer: 0, messages: 0 });
  setInterval(() => (p.timer += 1), 100);
  const ws = window.__poc.ws;
  ws.addEventListener('message', () => (p.messages += 1));
  return true;
})()`;
const READ = `(() => { const t = [...window.__poc.tiles.values()][0]; return { vis: document.visibilityState, timer: window.__probe.timer, messages: window.__probe.messages, decoded: t?.stats.decoded ?? 0, painted: t?.stats.painted ?? 0, received: t?.stats.received ?? 0 }; })()`;
try {
  const viewer = await openViewer(base, "probe", "V");
  const key = await viewer.eval("window.__poc.publishKey");
  const pub = await openPublisher(base, "probe", key, "T", "720p30");
  await sleep(4000);
  await viewer.eval(INSTRUMENT);
  const measure = async (label, seconds) => {
    const a = await viewer.eval(READ);
    await sleep(seconds * 1000);
    const b = await viewer.eval(READ);
    const r = (k) => ((b[k] - a[k]) / seconds).toFixed(1);
    const link = [...server.rooms.get("probe").viewers][0].link;
    console.log(`${label.padEnd(26)} visibilidade=${b.vis.padEnd(7)} timer100ms=${r("timer")}/s  mensagens WS=${r("messages")}/s  recebidos=${r("received")}/s  decodificados=${r("decoded")}/s  pintados=${r("painted")}/s  | servidor: teto=${link.cap} fila=${Number.isFinite(link.queueMs) ? Math.round(link.queueMs) : "travada"} ms`);
  };
  await measure("primeiro plano", 5);
  const cover = await openPage(`${base}/?instance_id=outra-sala`, "capa", "Boolean(window.__poc)", { sameContextAs: viewer });
  await sleep(1500);
  for (let i = 0; i < Math.ceil(hiddenSeconds / 5); i += 1) await measure(`oculta (${(i + 1) * 5} s)`, 5);
  await cover.close();
  await sleep(1000);
  await measure("de volta (primeiro plano)", 5);
  await pub.close();
  await viewer.close();
} finally {
  await stopBrowser();
  await server.shutdown();
}
