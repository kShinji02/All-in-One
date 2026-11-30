/**
 * Processo filho dos testes de estresse: roda o servidor REAL da PoC (createWsPocServer) numa
 * porta local e envia ao orquestrador, por IPC, métricas do próprio processo e das salas.
 * Não grava nada; não abre nada além de 127.0.0.1.
 *
 * Comandos (IPC): { cmd: "dropAll" } derruba todos os WebSockets (simula queda geral);
 *                 { cmd: "shutdown" } encerra.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createWsPocServer, LIMITS } from "../server.mjs";

const port = Number(process.argv[2] ?? 5191);

// --no-cc: servidor sem o controle da Fase C (para comparações "antes × depois").
const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, congestionControl: !process.argv.includes("--no-cc"), pacedFragments: process.env.POC_PACED !== "0" } }); // POC_PACED=0: sem a D6 (c), para comparar
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();

let lastCpu = process.cpuUsage();
let lastAt = performance.now();

function snapshot() {
  const at = performance.now();
  const cpu = process.cpuUsage(lastCpu);
  const cpuPct = ((cpu.user + cpu.system) / 1000 / (at - lastAt)) * 100; // % de UM núcleo
  lastCpu = process.cpuUsage();
  lastAt = at;
  const mem = process.memoryUsage();
  const rooms = [];
  for (const [name, room] of server.rooms) {
    rooms.push({
      name,
      streams: [...room.streams.values()].map((s) => ({ id: s.id, name: s.name, ...s.stats })),
      viewers: [...room.viewers].map((v) => ({
        buffered: v.bufferedAmount,
        link: v.link ? { active: v.link.active, cap: v.link.cap, inflight: v.link.sent - v.link.acked, queueMs: Number.isFinite(v.link.queueMs) ? Math.round(v.link.queueMs) : null, kbps: Math.round((v.link.rate * 8) / 1000), windowDrops: v.link.windowDrops } : null,
        subs: [...v.subs.entries()].map(([id, sub]) => ({ id, dropped: sub.dropped, thinned: sub.thinned ?? 0, decodeCap: sub.decodeCap, needsKey: sub.needsKey })),
      })),
    });
  }
  const snap = {
    t: Date.now(),
    cpuPct,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    external: mem.external,
    arrayBuffers: mem.arrayBuffers,
    loopP99Ms: loop.percentile(99) / 1e6,
    loopMaxMs: loop.max / 1e6,
    rooms,
  };
  loop.reset();
  return snap;
}

server.listen(port, "127.0.0.1", () => {
  process.send?.({ type: "ready", port, limits: LIMITS });
});
const timer = setInterval(() => process.send?.({ type: "metrics", data: snapshot() }), 1000);

process.on("message", async (message) => {
  if (message?.cmd === "dropAll") {
    for (const room of server.rooms.values()) {
      for (const s of room.streams.values()) s.ws.terminate();
      for (const v of room.viewers) v.terminate();
    }
    process.send?.({ type: "dropped" });
  }
  if (message?.cmd === "publishKey") {
    process.send?.({ type: "publishKey", room: message.room, key: server.rooms.get(message.room)?.publishKey ?? null });
  }
  if (message?.cmd === "shutdown") {
    clearInterval(timer);
    await server.shutdown();
    process.exit(0);
  }
});
process.on("disconnect", () => process.exit(0)); // orquestrador morreu: não fica processo órfão
