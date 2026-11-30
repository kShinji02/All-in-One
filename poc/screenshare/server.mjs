/**
 * PROVA DE CONCEITO (Fase A) — compartilhamento de tela por WebRTC.
 *
 * Isolada do All-in-One: não usa a autenticação, o chat, o aceite nem o banco. Só serve as
 * páginas da PoC e repassa a SINALIZAÇÃO (SDP/ICE) entre o transmissor e os espectadores.
 * Nenhuma mídia passa por aqui: o vídeo vai direto entre os navegadores (P2P), com STUN
 * público e gratuito (stun.cloudflare.com). Não há serviço pago, TURN nem gravação.
 *
 * Uso: node server.mjs   (variáveis opcionais: POC_PORT, POC_PUBLIC_URL, POC_DISCORD_CLIENT_ID)
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

export const LIMITS = Object.freeze({
  maxRooms: 50,
  maxPeersPerRoom: 12,
  maxQueuedPerPeer: 200,
  maxBodyBytes: 64 * 1024,
  roomTtlMs: 30 * 60_000,
  /** Espectador que parou de consultar a sala (fechou a Activity, caiu) é removido. */
  peerIdleMs: 15_000,
});

/** Só ICE servers gratuitos e sem conta. */
export const ICE_SERVERS = Object.freeze([{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] }]);

const ROOM_NAME = /^[A-Za-z0-9-]{1,120}$/;
const PEER_ID = /^[a-z0-9]{8,32}$/;
const MESSAGE_TYPES = new Set(["join", "offer", "answer", "ice", "ended", "leave"]);
const STATIC = {
  "/": ["dist/viewer.html", "text/html; charset=utf-8"],
  "/share": ["dist/share.html", "text/html; charset=utf-8"],
  "/assets/viewer.js": ["dist/viewer.js", "text/javascript; charset=utf-8"],
  "/assets/publisher.js": ["dist/publisher.js", "text/javascript; charset=utf-8"],
};

const id = (bytes = 8) => randomBytes(bytes).toString("hex");
const sameSecret = (a, b) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Campos aceitos nos relatórios (diagnóstico sem IPs nem SDP). */
const REPORT_FIELDS = new Set([
  "role", "event", "inDiscord", "sdkReady", "hasRTCPeerConnection", "hasGetDisplayMedia", "displayCaptureAllowed",
  "candidateTypes", "iceState", "connectionState", "localCandidateType", "remoteCandidateType", "protocol",
  "width", "height", "fps", "bitrateKbps", "jitterMs", "packetsLost", "packetLossPct", "rttMs", "framesDecoded",
  "framesDropped", "qualityLimitationReason", "codec", "error", "userAgent", "elapsedMs", "viewers",
]);

export function sanitizeReport(input) {
  const out = {};
  if (typeof input !== "object" || input === null) return out;
  for (const [key, value] of Object.entries(input)) {
    if (!REPORT_FIELDS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[key] = Math.round(value * 100) / 100;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = value.replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "<ip>").replace(/[0-9a-f]{0,4}(:[0-9a-f]{0,4}){3,7}/gi, "<ip>").slice(0, 160);
    else if (Array.isArray(value)) out[key] = value.filter((v) => typeof v === "string").map((v) => v.slice(0, 20)).slice(0, 10);
  }
  return out;
}

/**
 * Configuração local opcional (fora do Git, em dist/): { "publicUrl": "https://….trycloudflare.com",
 * "discordClientId": "<Client ID do aplicativo de TESTE>" }. Variáveis de ambiente têm prioridade.
 * Os dois valores são públicos (endereço do túnel e Client ID), nunca segredos.
 */
function readLocalConfig() {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, "dist", "poc-config.json"), "utf8"));
  } catch {
    return {};
  }
}

export function createPocServer({
  now = Date.now,
  publicUrl = process.env.POC_PUBLIC_URL ?? readLocalConfig().publicUrl ?? null,
  discordClientId = process.env.POC_DISCORD_CLIENT_ID ?? readLocalConfig().discordClientId ?? null,
  log = console.log,
} = {}) {
  /** rooms: name -> { publishKey, peers: Map<peerId, { role, queue: [] }>, touchedAt } */
  const rooms = new Map();

  function sweep() {
    const at = now();
    for (const [name, room] of rooms) {
      if (at - room.touchedAt > LIMITS.roomTtlMs) {
        rooms.delete(name);
        continue;
      }
      // Sem participantes fantasmas: quem sumiu sai da sala e o transmissor é avisado.
      for (const [peerId, peer] of room.peers) {
        if (peer.role === "viewer" && at - peer.lastSeen > LIMITS.peerIdleMs) {
          room.peers.delete(peerId);
          enqueue(room, "publisher", { type: "leave", from: peerId });
        }
      }
    }
  }

  function getRoom(name, { create = false } = {}) {
    sweep();
    let room = rooms.get(name);
    if (!room && create) {
      if (rooms.size >= LIMITS.maxRooms) return null;
      room = { publishKey: id(16), peers: new Map(), touchedAt: now() };
      rooms.set(name, room);
    }
    if (room) room.touchedAt = now();
    return room ?? null;
  }

  function send(res, status, body, type = "application/json; charset=utf-8") {
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  }

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > LIMITS.maxBodyBytes) throw Object.assign(new Error("too_large"), { status: 413 });
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      throw Object.assign(new Error("invalid_json"), { status: 400 });
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://poc.local");
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      try {
        return send(res, 200, await readFile(path.join(ROOT, file)), type);
      } catch {
        return send(res, 500, { error: "build_missing", hint: "rode: node build.mjs" });
      }
    }

    if (parts[0] !== "poc-api") return send(res, 404, { error: "not_found" });

    if (req.method === "GET" && parts[1] === "config" && parts.length === 2) {
      return send(res, 200, { publicUrl, discordClientId, iceServers: ICE_SERVERS });
    }

    if (req.method === "POST" && parts[1] === "report" && parts.length === 2) {
      const report = sanitizeReport(await readJson(req));
      log(`[poc] ${JSON.stringify(report)}`);
      return send(res, 204, "");
    }

    // /poc-api/rooms/:name/...
    if (parts[1] !== "rooms" || !ROOM_NAME.test(parts[2] ?? "")) return send(res, 404, { error: "not_found" });
    const name = parts[2];
    const action = parts[3];

    if (req.method === "POST" && action === "join" && parts.length === 4) {
      // Espectador: entra na sala (criada se não existir) e recebe a chave de transmissão.
      const room = getRoom(name, { create: true });
      if (!room) return send(res, 503, { error: "too_many_rooms" });
      if (room.peers.size >= LIMITS.maxPeersPerRoom) return send(res, 429, { error: "room_full" });
      const peer = id(8);
      room.peers.set(peer, { role: "viewer", queue: [], lastSeen: now() });
      // Avisa o transmissor (se já estiver lá ou chegar depois: a fila fica guardada).
      enqueue(room, "publisher", { type: "join", from: peer });
      return send(res, 201, { peer, publishKey: room.publishKey });
    }

    const room = getRoom(name);
    if (!room) return send(res, 404, { error: "room_not_found" });

    if (req.method === "POST" && action === "publish" && parts.length === 4) {
      const body = await readJson(req);
      if (!sameSecret(body.publishKey, room.publishKey)) return send(res, 403, { error: "invalid_publish_key" });
      if (!room.peers.has("publisher")) room.peers.set("publisher", { role: "publisher", queue: [], lastSeen: now() });
      // Entregas que chegaram antes do transmissor (ex.: "join" de quem já estava assistindo).
      if (room.pendingForPublisher?.length) room.peers.get("publisher").queue.push(...room.pendingForPublisher.splice(0));
      sweep();
      const viewers = [...room.peers].filter(([, p]) => p.role === "viewer").map(([peerId]) => peerId);
      return send(res, 200, { peer: "publisher", viewers });
    }

    if (action === "messages" && parts.length === 4) {
      const peer = url.searchParams.get("peer") ?? "";
      const entry = room.peers.get(peer);
      if (!entry) return send(res, 403, { error: "unknown_peer" });
      if (entry.role === "publisher" && !sameSecret(url.searchParams.get("key") ?? "", room.publishKey)) {
        return send(res, 403, { error: "invalid_publish_key" });
      }
      entry.lastSeen = now();
      if (req.method === "GET") {
        const messages = entry.queue.splice(0, entry.queue.length);
        return send(res, 200, { messages });
      }
      if (req.method === "POST") {
        const body = await readJson(req);
        const to = body.to;
        if (!MESSAGE_TYPES.has(body.type) || typeof to !== "string" || (to !== "publisher" && !PEER_ID.test(to))) {
          return send(res, 400, { error: "invalid_message" });
        }
        // Espectador só fala com o transmissor; o transmissor fala com qualquer espectador.
        if (entry.role === "viewer" && to !== "publisher") return send(res, 403, { error: "forbidden_target" });
        if (to !== "publisher" && !room.peers.has(to)) return send(res, 404, { error: "unknown_target" });
        if (!enqueue(room, to, { type: body.type, from: peer, data: body.data ?? null })) return send(res, 429, { error: "queue_full" });
        if (body.type === "leave" && entry.role === "viewer") room.peers.delete(peer);
        return send(res, 202, { ok: true });
      }
    }

    return send(res, 404, { error: "not_found" });
  }

  function enqueue(room, to, message) {
    if (to === "publisher" && !room.peers.has("publisher")) {
      // O transmissor ainda não chegou: guarda numa fila de espera.
      room.pendingForPublisher ??= [];
      if (room.pendingForPublisher.length >= LIMITS.maxQueuedPerPeer) return false;
      room.pendingForPublisher.push(message);
      return true;
    }
    const target = room.peers.get(to);
    if (!target) return false;
    if (to === "publisher" && room.pendingForPublisher?.length) target.queue.push(...room.pendingForPublisher.splice(0));
    if (target.queue.length >= LIMITS.maxQueuedPerPeer) return false;
    target.queue.push(message);
    return true;
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => send(res, error.status ?? 500, { error: error.status ? error.message : "internal_error" }));
  });
  // Limpeza periódica (salas vencidas e espectadores que sumiram).
  const sweeper = setInterval(sweep, 5_000);
  sweeper.unref?.();
  server.on("close", () => clearInterval(sweeper));
  server.rooms = rooms;
  server.sweep = sweep;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.POC_PORT ?? 5190);
  createPocServer().listen(port, "127.0.0.1", () => console.log(`[poc] http://127.0.0.1:${port}  (espectador: /   transmissor: /share)`));
}
