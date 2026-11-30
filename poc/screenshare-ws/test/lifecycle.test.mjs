import { after, before, describe, test } from 'node:test';
import { sendHello, splitHello } from './hello.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsPocServer, FRAME_VERSION, HEADER_BYTES, LIMITS } from '../server.mjs';

/*
 * Ciclo de vida das transmissões (incidente de 2026-11-24: cartão "fantasma" depois de uma queda).
 * Servidor REAL da PoC, clientes WebSocket reais. Janela de tolerância curta (400 ms) para o teste ser rápido;
 * o comportamento é o mesmo com os 5 s do padrão.
 */

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const ORIGIN = 'http://localhost:5190';
const GRACE = 400;
const IDLE = 300;

let server;
let base;
before(async () => {
  server = createWsPocServer({
    log: () => undefined,
    publicUrl: null,
    discordClientId: null,
    limits: { ...LIMITS, keyframeRequestIntervalMs: 0, publisherGraceMs: GRACE, publisherIdleMs: IDLE, viewerIdleMs: 60_000, livenessCheckMs: 50 },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `ws://127.0.0.1:${server.address().port}`;
});
after(() => server.shutdown());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function open(params) {
  const ws = new WebSocket(`${base}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: ORIGIN });
  sendHello(ws, params); // ID2: segredos do transmissor no 1º `hello`, nunca na URL
  const messages = [];
  const frames = [];
  ws.on('message', (data, isBinary) => (isBinary ? frames.push(data) : messages.push({ ...JSON.parse(data.toString()), at: Date.now() })));
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  ws.on('error', () => undefined);
  // Como os clientes reais, manda ping periodicamente (o servidor derruba quem fica mudo).
  const pinger = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'ping', t0: 0 })), IDLE / 3);
  ws.on('close', () => clearInterval(pinger));
  return { ws, messages, frames, closed, send: (m) => ws.send(JSON.stringify(m)), mute: () => clearInterval(pinger) };
}
const until = async (cond, ms = 3000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await sleep(5);
  return cond();
};
function frame(stream, { key = false, seq = 1 } = {}) {
  const buf = Buffer.alloc(HEADER_BYTES + 50);
  buf[0] = FRAME_VERSION;
  buf[1] = key ? 1 : 0;
  buf.writeUInt16LE(stream, 2);
  buf.writeUInt32LE(seq, 4);
  buf.writeDoubleLE(Date.now(), 8);
  buf.writeDoubleLE(seq * 33_333, 16);
  return buf;
}
let roomSeq = 0;
async function setup(nPublishers = 1) {
  const room = `life-${(roomSeq += 1)}`;
  const v = open({ room, role: 'viewer' });
  await until(() => v.messages.some((m) => m.type === 'welcome'));
  const key = v.messages.find((m) => m.type === 'welcome').publishKey;
  const pubs = [];
  for (let i = 0; i < nPublishers; i += 1) pubs.push(await publisher(room, key, { name: `T${i + 1}` }));
  for (const p of pubs) {
    p.send({ type: 'config', config: { codec: 'vp8', codedWidth: 1280, codedHeight: 720 } });
    v.send({ type: 'subscribe', stream: p.stream });
  }
  await until(() => lastStreams(v).length === nPublishers && pubs.every((p) => p.messages.some((m) => m.type === 'viewers' && m.count === 1)));
  return { room, key, v, pubs };
}
async function publisher(room, key, extra = {}) {
  const p = open({ room, role: 'publisher', key, ...extra });
  await until(() => p.messages.some((m) => m.type === 'welcome'));
  const welcome = p.messages.find((m) => m.type === 'welcome');
  p.stream = welcome?.stream;
  p.resume = welcome?.resume;
  return p;
}
const lastStreams = (v) => [...v.messages].reverse().find((m) => m.type === 'streams' || m.type === 'welcome')?.streams ?? [];
const framesOf = (v, id) => v.frames.filter((f) => f.readUInt16LE(2) === id);
const stateMsgs = (v, id) => v.messages.filter((m) => m.type === 'stream_state' && m.stream === id).map((m) => m.state);
const closeAll = (...xs) => xs.flat().forEach((x) => x.ws.close(1000, 'stopped'));

describe('ciclo de vida das transmissões', () => {
  test('o transmissor recebe um token de retomada que NÃO aparece para os espectadores', async () => {
    const { v, pubs } = await setup(1);
    assert.match(pubs[0].resume, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(v.messages).includes(pubs[0].resume));
    assert.equal(lastStreams(v)[0].state, 'live');
    closeAll(v, pubs);
  });

  test('queda temporária e reconexão dentro da janela: mesmo id, mesmo cartão, pede quadro-chave', async () => {
    const { room, key, v, pubs } = await setup(1);
    const [p] = pubs;
    const t0 = Date.now();
    p.ws.terminate(); // queda abrupta (sem fechamento do WebSocket)
    assert.ok(await until(() => stateMsgs(v, p.stream).includes('reconnecting')), 'espectador notificado');
    const notifiedMs = v.messages.find((m) => m.type === 'stream_state').at - t0;
    assert.ok(notifiedMs < 200, `notificação imediata (${notifiedMs} ms)`);
    assert.equal(lastStreams(v).length, 1);
    assert.equal(lastStreams(v)[0].state, 'reconnecting');

    const p2 = await publisher(room, key, { name: 'T1', resume: p.resume });
    assert.equal(p2.stream, p.stream, 'mesma transmissão');
    assert.ok(await until(() => stateMsgs(v, p.stream).at(-1) === 'live'));
    assert.ok(await until(() => p2.messages.some((m) => m.type === 'keyframe')), 'pediu um quadro-chave ao transmissor que voltou');
    await sleep(GRACE + 200); // passou a janela: não pode ser encerrada depois de retomada
    assert.ok(!v.messages.some((m) => m.type === 'ended'));
    const list = lastStreams(v);
    assert.equal(list.length, 1, 'sem cartão duplicado');
    assert.deepEqual([list[0].id, list[0].state], [p.stream, 'live']);
    closeAll(v, p2);
  });

  test('queda sem reconexão: encerrada depois da janela de tolerância (e a vaga é liberada)', async () => {
    const { v, pubs } = await setup(1);
    const t0 = Date.now();
    pubs[0].ws.terminate();
    assert.ok(await until(() => v.messages.some((m) => m.type === 'ended' && m.stream === pubs[0].stream), GRACE * 4));
    const ms = Date.now() - t0;
    assert.ok(ms >= GRACE - 20 && ms < GRACE + 300, `encerrada em ${ms} ms (janela ${GRACE} ms)`);
    assert.equal(lastStreams(v).length, 0);
    closeAll(v);
  });

  test('retomada depois da janela não ressuscita o id antigo: vira uma transmissão nova', async () => {
    const { room, key, v, pubs } = await setup(1);
    pubs[0].ws.terminate();
    assert.ok(await until(() => v.messages.some((m) => m.type === 'ended'), GRACE * 4));
    const p2 = await publisher(room, key, { resume: pubs[0].resume });
    assert.notEqual(p2.stream, pubs[0].stream);
    await until(() => lastStreams(v).length === 1);
    assert.deepEqual(lastStreams(v).map((s) => s.id), [p2.stream]);
    closeAll(v, p2);
  });

  test('transmissor fechando normalmente (Encerrar): some na hora, sem "reconectando"', async () => {
    const { v, pubs } = await setup(1);
    const t0 = Date.now();
    pubs[0].ws.close(1000, 'stopped');
    assert.ok(await until(() => v.messages.some((m) => m.type === 'ended')));
    assert.ok(Date.now() - t0 < GRACE / 2, 'imediato, sem esperar a janela');
    assert.deepEqual(stateMsgs(v, pubs[0].stream), []);
    closeAll(v);
  });

  test('só os espectadores inscritos recebem o aviso de estado; todos recebem a lista atualizada', async () => {
    const { room, v, pubs } = await setup(1);
    const other = open({ room, role: 'viewer' }); // não se inscreve
    await until(() => other.messages.some((m) => m.type === 'welcome'));
    pubs[0].ws.terminate();
    assert.ok(await until(() => stateMsgs(v, pubs[0].stream).includes('reconnecting')));
    assert.ok(await until(() => lastStreams(other)[0]?.state === 'reconnecting'));
    assert.deepEqual(stateMsgs(other, pubs[0].stream), []);
    closeAll(v, other);
  });

  test('queda "silenciosa" (sem fechamento TCP): detectada por inatividade, não pelo heartbeat de 15 s', async () => {
    const { v, pubs } = await setup(1);
    // A rede "some": nada chega do transmissor — nem os pings da página nem os pongs da camada de rede.
    pubs[0].mute();
    pubs[0].ws._socket.pause();
    const t0 = Date.now();
    assert.ok(await until(() => stateMsgs(v, pubs[0].stream).includes('reconnecting'), IDLE * 5));
    assert.ok(Date.now() - t0 < IDLE + 300, `detectada em ${Date.now() - t0} ms`);
    pubs[0].ws.terminate();
    closeAll(v);
  });

  test('retomada antes de o servidor perceber a queda: assume a transmissão, sem duplicar, e ignora o socket antigo', async () => {
    const { room, key, v, pubs } = await setup(1);
    const [old] = pubs;
    const p2 = await publisher(room, key, { resume: old.resume }); // o antigo ainda está "aberto" no servidor
    assert.equal(p2.stream, old.stream);
    await old.closed; // o servidor fecha o socket antigo
    await until(() => lastStreams(v).length === 1 && lastStreams(v)[0].state === 'live');
    assert.equal(lastStreams(v).length, 1, 'sem cartão duplicado');
    closeAll(v, p2);
  });

  test('quadro antigo não é apresentado como atual: depois da volta, só passa a partir de um quadro-chave', async () => {
    const { room, key, v, pubs } = await setup(1);
    const [p] = pubs;
    p.ws.send(frame(p.stream, { key: true, seq: 1 }));
    await until(() => framesOf(v, p.stream).length === 1);
    p.ws.terminate();
    await until(() => stateMsgs(v, p.stream).includes('reconnecting'));
    const p2 = await publisher(room, key, { resume: p.resume });
    await until(() => stateMsgs(v, p.stream).at(-1) === 'live');
    const before = framesOf(v, p.stream).length;
    p2.ws.send(frame(p.stream, { key: false, seq: 2 })); // delta que dependeria de quadros da conexão antiga
    p2.ws.send(frame(p.stream, { key: false, seq: 3 }));
    p2.ws.send(frame(p.stream, { key: true, seq: 4 }));
    p2.ws.send(frame(p.stream, { key: false, seq: 5 }));
    await until(() => framesOf(v, p.stream).length === before + 2);
    await sleep(50);
    const after = framesOf(v, p.stream).slice(before);
    assert.deepEqual(after.map((f) => [f.readUInt32LE(4), f[1]]), [[4, 1], [5, 0]], 'começa pelo quadro-chave novo');
    closeAll(v, p2);
  });

  test('queda de UMA transmissão enquanto outras três continuam: as três seguem recebendo, sem interrupção', async () => {
    const { v, pubs } = await setup(4);
    let seq = 0;
    const pump = setInterval(() => {
      seq += 1;
      for (const p of pubs) if (p.ws.readyState === WebSocket.OPEN) p.ws.send(frame(p.stream, { key: seq === 1 || seq % 30 === 0, seq }));
    }, 20);
    await sleep(200);
    const counts = () => pubs.map((p) => framesOf(v, p.stream).length);
    const a = counts();
    pubs[1].ws.terminate();
    await until(() => stateMsgs(v, pubs[1].stream).includes('reconnecting'));
    await sleep(GRACE + 300); // T2 não volta: encerrada
    const b = counts();
    clearInterval(pump);
    assert.ok(v.messages.some((m) => m.type === 'ended' && m.stream === pubs[1].stream));
    for (const i of [0, 2, 3]) assert.ok(b[i] - a[i] >= 20, `T${i + 1} continuou: ${b[i] - a[i]} quadros`);
    assert.deepEqual(lastStreams(v).map((s) => s.id).sort(), [pubs[0].stream, pubs[2].stream, pubs[3].stream].sort());
    closeAll(v, pubs);
  });

  test('queda simultânea de todas e reconexões rápidas repetidas: mesmos ids, nenhum duplicado', async () => {
    const { room, key, v, pubs } = await setup(4);
    const ids = pubs.map((p) => p.stream);
    let current = pubs;
    for (let round = 0; round < 3; round += 1) {
      for (const p of current) p.ws.terminate();
      await until(() => lastStreams(v).every((s) => s.state === 'reconnecting'));
      current = await Promise.all(current.map((p, i) => publisher(room, key, { name: `T${i + 1}`, resume: p.resume })));
      assert.deepEqual(current.map((p) => p.stream), ids, `rodada ${round + 1}: mesmos ids`);
      await until(() => lastStreams(v).length === 4 && lastStreams(v).every((s) => s.state === 'live'));
    }
    await sleep(GRACE + 200);
    assert.equal(lastStreams(v).length, 4);
    assert.ok(!v.messages.some((m) => m.type === 'ended'));
    closeAll(v, current);
  });

  test('transmissão em "reconectando" ainda ocupa a vaga (ninguém toma o lugar de quem caiu por segundos)', async () => {
    const { room, key, v, pubs } = await setup(4);
    pubs[0].ws.terminate();
    await until(() => stateMsgs(v, pubs[0].stream).includes('reconnecting'));
    const fifth = open({ room, role: 'publisher', key });
    assert.equal((await fifth.closed).reason, 'too_many_streams');
    closeAll(v, pubs.slice(1));
  });
});
