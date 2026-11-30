/**
 * Espectador de TRANSPORTE (Node, sem decodificação): fala o protocolo real da PoC, inscreve-se
 * nas transmissões e conta quadros/bytes/latência de chegada. Usado só nos testes de
 * "espectador que para de consumir" e "conexão lenta" sem navegador. Os resultados dele são
 * de transporte, NUNCA de decodificação.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(ROOT, "..", "..", "..", "server", "node_modules", "noop.js"));
const { WebSocket } = require("ws");

export function createNodeViewer({ port, room }) {
  const origin = `http://127.0.0.1:${port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?room=${encodeURIComponent(room)}&role=viewer`, { origin, perMessageDeflate: false });
  const streams = new Map(); // id -> { frames, bytes, keys, lat: [] }
  const state = { open: false, closed: false, publishKey: null, ws, streams };
  ws.on("open", () => {
    state.open = true;
  });
  ws.on("close", () => (state.closed = true));
  ws.on("error", () => undefined);
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      const id = data.readUInt16LE(2);
      const s = streams.get(id) ?? { frames: 0, bytes: 0, keys: 0, lat: [] };
      s.frames += 1;
      s.bytes += data.length;
      if (data[1] === 1) s.keys += 1;
      const captureMs = data.readDoubleLE(8);
      if (s.lat.length < 5000) s.lat.push(Date.now() - captureMs); // mesmo relógio (mesma máquina)
      streams.set(id, s);
      return;
    }
    const message = JSON.parse(data.toString("utf8"));
    if (message.type === "welcome") state.publishKey = message.publishKey;
    const list = message.type === "welcome" || message.type === "streams" ? message.streams : null;
    if (list) for (const meta of list) if (!streams.has(meta.id)) streams.set(meta.id, { frames: 0, bytes: 0, keys: 0, lat: [] }), ws.send(JSON.stringify({ type: "subscribe", stream: meta.id }));
  });
  /** Para de LER do socket (o processo continua vivo): o servidor vê a fila desse espectador crescer. */
  state.stall = () => ws._socket?.pause();
  state.resume = () => ws._socket?.resume();
  state.close = () => ws.terminate();
  return state;
}
