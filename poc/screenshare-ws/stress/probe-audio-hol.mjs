/**
 * Phase D · D1 — medição EXPLORATÓRIA (subsídio para a D6, não é critério de aceite):
 * quanto um quadro-chave grande de vídeo atrasa os pacotes de áudio que vêm atrás dele no MESMO WebSocket (TCP).
 *
 * Servidor real; transmissor e espectador sintéticos (Node). O espectador passa por um proxy local com banda limitada
 * e confirma os bytes (ACK), como um cliente da Fase C. Mede o atraso de chegada de cada pacote de áudio
 * (agora − captureMs, mesmo relógio, mesma máquina), separando "logo depois de um quadro-chave" do resto.
 *
 * Uso: node poc/screenshare-ws/stress/probe-audio-hol.mjs [Mbps=3] [segundos=20] [KB do quadro-chave=70]
 */
import { once } from "node:events";
import { sendHello, splitHello } from "../test/hello.mjs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWsPocServer, FRAME_VERSION, HEADER_BYTES } from "../server.mjs";
import { packAudio } from "../src/common.js";
import { createThrottleProxy } from "./throttle-proxy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(HERE, "..", "..", "..", "server", "node_modules", "noop.js"));
const { WebSocket } = require("ws");
const [mbps = 3, seconds = 20, keyKB = 70] = process.argv.slice(2).map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const proxy = createThrottleProxy({ targetPort: port, downBps: (mbps * 1e6) / 8 });
const viewerPort = await proxy.listen();

const open = (p, params) => sendHello(new WebSocket(`ws://127.0.0.1:${p}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: "http://localhost:5190" }), params);
const viewer = open(viewerPort, { room: "hol", role: "viewer" });
let bytes = 0;
let lastKeyArrival = -Infinity;
const samples = []; // { lag, sinceKey }
let publishKey = null;
viewer.on("message", (d, bin) => {
  if (!bin) {
    const m = JSON.parse(d.toString());
    if (m.type === "welcome") publishKey = m.publishKey;
    return;
  }
  bytes += d.length;
  const at = Date.now();
  if (d[0] === FRAME_VERSION && (d[1] & 1) === 1) lastKeyArrival = at;
  if (d[0] === 3) samples.push({ lag: at - d.readDoubleLE(8), sinceKey: at - lastKeyArrival });
});
const ackTimer = setInterval(() => viewer.readyState === WebSocket.OPEN && viewer.send(JSON.stringify({ type: "ack", bytes })), 20);
await once(viewer, "open");
while (!publishKey) await sleep(10);
const pub = open(port, { room: "hol", role: "publisher", key: publishKey, name: "T" });
let streamId = null;
pub.on("message", (d) => {
  const m = JSON.parse(d.toString());
  if (m.type === "welcome") streamId = m.stream;
});
while (!streamId) await sleep(10);
pub.send(JSON.stringify({ type: "config", config: { codec: "vp8", codedWidth: 1280, codedHeight: 720, svc: "L1T3" } }));
pub.send(JSON.stringify({ type: "audio_config", sources: [{ source: "system", codec: "opus", sampleRate: 48000, channels: 2, frameMs: 20, bitrate: 96000 }] }));
viewer.send(JSON.stringify({ type: "subscribe", stream: streamId, audio: true }));
await sleep(300);

// Vídeo: 30 fps, deltas de ~6 KB (~1,4 Mbps) e um quadro-chave de `keyKB` a cada 3 s; áudio: 20 ms, 240 B.
const L1T3 = [0, 2, 1, 2];
const t0 = Date.now();
let vseq = 0;
let aseq = 0;
let nextVideo = t0;
let nextAudio = t0;
while (Date.now() - t0 < seconds * 1000) {
  const at = Date.now();
  if (at >= nextVideo) {
    vseq += 1;
    const key = (vseq - 1) % 90 === 0;
    const b = Buffer.alloc(HEADER_BYTES + (key ? keyKB * 1024 : 6000));
    b[0] = FRAME_VERSION;
    b[1] = (key ? 1 : 0) | (L1T3[(vseq - 1) % 4] << 1);
    b.writeUInt16LE(streamId, 2);
    b.writeUInt32LE(vseq, 4);
    b.writeDoubleLE(at, 8);
    b.writeDoubleLE(vseq * 33_333, 16);
    pub.send(b);
    nextVideo += 1000 / 30;
  }
  if (at >= nextAudio) {
    aseq += 1;
    pub.send(Buffer.from(packAudio({ stream: streamId, source: "system", seq: aseq, captureMs: at, timestampUs: aseq * 20_000, data: new Uint8Array(240) })));
    nextAudio += 20;
  }
  await sleep(2);
}
await sleep(1500);

const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]);
};
const near = samples.filter((s) => s.sinceKey < 500).map((s) => s.lag);
const far = samples.filter((s) => s.sinceKey >= 500).map((s) => s.lag);
const st = server.rooms.get("hol").streams.get(streamId).audio.stats.system;
console.log(JSON.stringify({
  linkMbps: mbps,
  keyframeKB: keyKB,
  seconds,
  audioSent: aseq,
  audioReceived: samples.length,
  audioDroppedAtServer: { age: st.droppedAge, window: st.droppedWindow },
  audioLagMs: { all: { p50: pct(samples.map((s) => s.lag), 0.5), p95: pct(samples.map((s) => s.lag), 0.95), max: pct(samples.map((s) => s.lag), 1) }, within500msAfterKeyframe: { n: near.length, p50: pct(near, 0.5), p95: pct(near, 0.95), max: pct(near, 1) }, otherwise: { n: far.length, p50: pct(far, 0.5), p95: pct(far, 0.95), max: pct(far, 1) } },
  keyframeAtLinkRateMs: Math.round(((keyKB * 1024 * 8) / (mbps * 1e6)) * 1000),
}, null, 2));
clearInterval(ackTimer);
viewer.terminate();
pub.terminate();
await proxy.close();
await server.shutdown();
