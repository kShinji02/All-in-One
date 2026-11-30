import { after, before, describe, test } from 'node:test';
import { sendHello, splitHello } from './hello.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsPocServer, FRAME_VERSION, HEADER_BYTES, LIMITS } from '../server.mjs';
import { evaluateAlerts } from '../src/painel-alerts.js';

/*
 * Espectador em segundo plano × congestionamento real (servidor real, clientes WebSocket reais).
 * O comportamento do NAVEGADOR em aba oculta (temporizador a 1/s, mensagens sem redução) é medido em
 * e2e/background.e2e.mjs e stress/probe-background.mjs.
 */

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 4000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await sleep(5);
  return cond();
};

let server;
let base;
before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, keyframeRequestIntervalMs: 0, publisherIdleMs: 60_000, viewerIdleMs: 60_000, linkMinWindowBytes: 32 * 1024 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `ws://127.0.0.1:${server.address().port}`;
});
after(() => server.shutdown());

function open(params) {
  const ws = new WebSocket(`${base}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: 'http://localhost:5190' });
  sendHello(ws, params); // ID2: segredos do transmissor no 1º `hello`, nunca na URL
  const c = { ws, messages: [], frames: [], bytes: 0, acking: true };
  ws.on('message', (d, bin) => {
    if (bin) (c.frames.push(d), (c.bytes += d.length));
    else c.messages.push({ ...JSON.parse(d.toString()), at: Date.now() });
  });
  ws.on('error', () => undefined);
  c.send = (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  return c;
}
function viewer(room) {
  const v = open({ room, role: 'viewer' });
  v.timer = setInterval(() => v.acking && v.send({ type: 'ack', bytes: v.bytes }), 20);
  v.ws.on('close', () => clearInterval(v.timer));
  return v;
}
const L1T3 = [0, 2, 1, 2];
function frame(stream, seq, size = 3000) {
  const b = Buffer.alloc(HEADER_BYTES + size);
  b[0] = FRAME_VERSION;
  b[1] = ((seq - 1) % 90 === 0 ? 1 : 0) | (L1T3[(seq - 1) % 4] << 1);
  b.writeUInt16LE(stream, 2);
  b.writeUInt32LE(seq, 4);
  b.writeDoubleLE(Date.now(), 8);
  b.writeDoubleLE(seq * 33_333, 16);
  return b;
}
let n = 0;
async function setup(viewers = 2, publishers = 1) {
  const room = `bg-${(n += 1)}`;
  const vs = [];
  for (let i = 0; i < viewers; i += 1) {
    // Um de cada vez: a ordem no servidor (links()) fica igual à ordem dos espectadores aqui.
    const v = viewer(room);
    await until(() => v.messages.some((m) => m.type === 'welcome'));
    vs.push(v);
  }
  const key = vs[0].messages.find((m) => m.type === 'welcome').publishKey;
  const ps = [];
  for (let i = 0; i < publishers; i += 1) {
    const p = open({ room, role: 'publisher', key, name: `T${i + 1}` });
    await until(() => p.messages.some((m) => m.type === 'welcome'));
    p.stream = p.messages.find((m) => m.type === 'welcome').stream;
    p.send({ type: 'config', config: { codec: 'vp8', codedWidth: 1280, codedHeight: 720, svc: 'L1T3' } });
    p.seq = 0;
    ps.push(p);
  }
  for (const v of vs) for (const p of ps) v.send({ type: 'subscribe', stream: p.stream });
  await until(() => ps.every((p) => p.messages.some((m) => m.type === 'viewers' && m.count === viewers)));
  const links = () => [...server.rooms.get(room).viewers].map((ws) => ws.link);
  return { room, vs, ps, links };
}
async function pump(ps, frames, size) {
  for (let i = 0; i < frames; i += 1) {
    for (const p of ps) p.ws.send(frame(p.stream, (p.seq += 1), size));
    await sleep(33);
  }
}
const layers = (v, from = 0) => v.frames.slice(from).map((f) => (f[1] >> 1) & 3);
const keyRequests = (p) => p.messages.filter((m) => m.type === 'keyframe');
const closeAll = (...xs) => xs.flat().forEach((x) => x.ws.close(1000, 'stopped'));

describe('espectador em segundo plano', () => {
  test('oculto: recebe só a camada base DE PROPÓSITO (não é congestionamento) e o outro espectador não muda', async () => {
    const { vs: [a, b], ps, links } = await setup(2);
    await pump(ps, 12);
    b.send({ type: 'visibility', hidden: true });
    await until(() => links()[1].background);
    const [la, lb] = links();
    assert.equal(lb.cap, 0);
    assert.equal(la.cap, 2);
    const fromA = a.frames.length;
    const fromB = b.frames.length;
    await pump(ps, 40);
    assert.deepEqual([...new Set(layers(b, fromB))], [0], 'oculto: só camada 0');
    assert.equal(a.frames.length - fromA, 40, 'o outro espectador recebe todos os quadros');
    assert.ok(b.messages.some((m) => m.type === 'link' && m.background === true), 'o espectador sabe que está em segundo plano');
    closeAll(a, b, ps);
  });

  test('oculto e sem confirmar (página congelada pelo navegador): não "desce" nada, não pede quadro-chave, não afeta o transmissor', async () => {
    const { vs: [a, b], ps, links } = await setup(2);
    await pump(ps, 6);
    b.send({ type: 'visibility', hidden: true });
    b.acking = false;
    await until(() => links()[1].background);
    const keys0 = keyRequests(ps[0]).length;
    b.send({ type: 'keyframe', stream: ps[0].stream }); // pedido de quem está oculto é ignorado
    await pump(ps, 45, 6000);
    assert.equal(keyRequests(ps[0]).length, keys0, 'nenhum quadro-chave pedido por causa do espectador oculto');
    assert.equal(links()[0].cap, 2);
    const acks = ps[0].messages.filter((m) => m.type === 'ack');
    assert.ok(acks.at(-1).queueMs < 100, 'a subida do transmissor não sente nada');
    closeAll(a, b, ps);
  });

  test('de volta ao primeiro plano: recupera um nível por segundo (gradual, mas rápido), sem rajada de quadros-chave', async () => {
    const { vs: [a, b], ps, links } = await setup(2, 3);
    await pump(ps, 6);
    b.send({ type: 'visibility', hidden: true });
    await until(() => links()[1].background);
    await pump(ps, 30);
    // Simula cadeia quebrada nas 3 transmissões (ex.: quadros obsoletos descartados enquanto oculto).
    for (const sub of [...server.rooms.values()].flatMap((r) => [...r.viewers]).find((ws) => ws.link === links()[1]).subs.values()) sub.needsKey = true;
    const t0 = Date.now();
    b.send({ type: 'visibility', hidden: false });
    const caps = [];
    const keyTimes = [];
    const k0 = ps.map((p) => keyRequests(p).length);
    for (let i = 0; i < 120; i += 1) {
      for (const p of ps) p.ws.send(frame(p.stream, (p.seq += 1)));
      if (caps.at(-1)?.cap !== links()[1].cap) caps.push({ ms: Date.now() - t0, cap: links()[1].cap });
      await sleep(33);
    }
    ps.forEach((p, i) => keyRequests(p).slice(k0[i]).forEach((m) => keyTimes.push(m.at)));
    keyTimes.sort((x, y) => x - y);
    assert.deepEqual(caps.map((c) => c.cap), [0, 1, 2], `subida gradual: ${JSON.stringify(caps)}`);
    assert.ok(caps[2].ms < 4000, `teto cheio em ${caps[2].ms} ms`);
    assert.ok(caps[2].ms - caps[1].ms >= 900, 'um nível por vez');
    assert.ok(keyTimes.length >= 3, `pediu quadro-chave para as 3 transmissões (${keyTimes.length})`);
    for (let i = 1; i < 3; i += 1) assert.ok(keyTimes[i] - keyTimes[i - 1] >= 280, `pedidos espaçados: ${keyTimes.map((t) => t - keyTimes[0])}`);
    closeAll(a, b, ps);
  });

  test('congestionamento REAL continua detectado: em primeiro plano desce o teto; oculto com fila real, a volta não é "rápida"', async () => {
    const { vs: [a, b], ps, links } = await setup(2);
    await pump(ps, 6);
    b.acking = false; // a rede dele parou de entregar (primeiro plano)
    await pump(ps, 45, 8000);
    assert.ok(links()[1].cap < 2, 'primeiro plano: congestionamento detectado');
    assert.equal(links()[0].cap, 2, 'o outro espectador não foi afetado');
    // Oculto com fila REAL (ACKs chegando, mas atrasados): registrado para a volta.
    b.acking = true;
    b.send({ type: 'visibility', hidden: true });
    await until(() => links()[1].background);
    links()[1].bgCongestedAt = Date.now(); // fila real enquanto oculto (medida no tick; aqui forçada para o teste)
    b.send({ type: 'visibility', hidden: false });
    await sleep(50);
    assert.equal(links()[1].upAfter >= LIMITS.linkUpAfterMs, true, 'volta com o controle normal (lento), não com a recuperação rápida');
    closeAll(a, b, ps);
  });

  test('o estado oculto também chega no ACK (se o aviso de visibilidade se perder)', async () => {
    const { vs: [a, b], ps, links } = await setup(2);
    await pump(ps, 6);
    b.send({ type: 'ack', bytes: b.bytes, hidden: true });
    assert.ok(await until(() => links()[1].background));
    b.send({ type: 'ack', bytes: b.bytes, hidden: false });
    assert.ok(await until(() => !links()[1].background));
    closeAll(a, b, ps);
  });
});

describe('painel: segundo plano não é congestionamento', () => {
  const snap = (server) => ({ t: 1000, rooms: [{ label: 's', viewers: 1, streams: [{ id: 1, name: 'Ana', state: 'live', quality: { fps: 30 }, server: { lastFrameAgoMs: 50, reconnections: 0, uplinkQueueMs: 5 }, publisher: { sentFps: 30, skippedNet: 0, skippedCpu: 0 }, viewers: [{ viewer: 'E1', server, client: { decodedFps: 7.5, stale: false }, reconnects: 0 }] }] }] });
  test('oculto a 7,5 fps: só aviso informativo, sem alerta de queda de FPS nem de congestionamento', () => {
    const h = [1, 2, 3, 4].map(() => snap({ linkCap: 0, decodeCap: 2, linkQueueMs: 10, linkStalled: false, background: true }));
    assert.deepEqual(evaluateAlerts(h).map((a) => `${a.level}:${a.kind}`), ['info:segundo_plano']);
  });
  test('oculto COM fila real: o congestionamento aparece', () => {
    const h = [snap({ linkCap: 0, decodeCap: 2, linkQueueMs: 900, linkStalled: false, background: true })];
    assert.deepEqual(evaluateAlerts(h).map((a) => `${a.level}:${a.kind}`).sort(), ['info:segundo_plano', 'warning:congestionamento']);
  });
});
