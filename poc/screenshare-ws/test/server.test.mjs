import { after, before, describe, test } from 'node:test';
import { sendHello, splitHello } from './hello.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsPocServer, FRAME_VERSION, HEADER_BYTES, LIMITS, originAllowed, sanitizeName, sanitizeReport } from '../server.mjs';

/* PoC (Fase B, multi-transmissão): servidor de repasse por WebSocket. Nada é gravado ou inspecionado. */

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const ORIGIN = 'http://localhost:5190';
const APP = '1574541125493202984';

let server;
let base;
before(async () => {
  server = createWsPocServer({
    discordClientId: APP,
    publicUrl: 'https://poc.exemplo.test',
    log: () => undefined,
    // Janela de tolerância curta: uma queda vira 'ended' em 300 ms (o ciclo completo está em lifecycle.test.mjs).
    limits: { ...LIMITS, maxViewersPerRoom: 4, viewerBufferedLimit: 300_000, keyframeRequestIntervalMs: 0, publisherGraceMs: 300, publisherIdleMs: 60_000, viewerIdleMs: 60_000 },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `ws://127.0.0.1:${server.address().port}`;
});
after(() => server.shutdown());

function open(params, origin = ORIGIN) {
  const ws = new WebSocket(`${base}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin });
  sendHello(ws, params); // ID2: segredos do transmissor no 1º `hello`, nunca na URL
  const messages = [];
  const frames = [];
  ws.on('message', (data, isBinary) => (isBinary ? frames.push(data) : messages.push(JSON.parse(data.toString()))));
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  ws.on('error', () => undefined);
  return { ws, messages, frames, closed, send: (m) => ws.send(JSON.stringify(m)) };
}
const until = async (cond, ms = 3000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 10));
  return cond();
};
function frame(stream, { key = false, seq = 1, size = 100 } = {}) {
  const buf = Buffer.alloc(HEADER_BYTES + size);
  buf[0] = FRAME_VERSION;
  buf[1] = key ? 1 : 0;
  buf.writeUInt16LE(stream, 2);
  buf.writeUInt32LE(seq, 4);
  buf.writeDoubleLE(Date.now(), 8);
  buf.writeDoubleLE(seq * 33_333, 16);
  return buf;
}
async function viewer(room) {
  const v = open({ room, role: 'viewer' });
  await until(() => v.messages.some((m) => m.type === 'welcome'));
  v.key = v.messages.find((m) => m.type === 'welcome').publishKey;
  return v;
}
async function publisher(room, key, extra = {}) {
  const p = open({ room, role: 'publisher', key, ...extra });
  await until(() => p.messages.some((m) => m.type === 'welcome'));
  p.stream = p.messages.find((m) => m.type === 'welcome')?.stream;
  return p;
}
const lastStreams = (v) => [...v.messages].reverse().find((m) => m.type === 'streams' || m.type === 'welcome')?.streams ?? [];

describe('conexão e validações', () => {
  test('origens: só o proxy do app de teste, o túnel e localhost', () => {
    const cfg = { discordClientId: APP, publicUrl: 'https://poc.exemplo.test' };
    assert.ok(originAllowed(`https://${APP}.discordsays.com`, cfg));
    assert.ok(originAllowed('https://poc.exemplo.test', cfg));
    for (const o of [undefined, 'null', 'https://evil.example', 'https://999.discordsays.com']) assert.equal(originAllowed(o, cfg), false, String(o));
  });

  test('nome do transmissor: texto curto, sem controles nem caracteres de direção', () => {
    assert.equal(sanitizeName('  Ana‮<b>  '), 'Ana<b>');
    assert.equal(sanitizeName('x'.repeat(60)).length, 32);
    assert.equal(sanitizeName(''), 'Participante');
  });

  test('chave errada é recusada; transmissor recebe um id próprio', async () => {
    const v = await viewer('sala-v');
    const wrong = open({ room: 'sala-v', role: 'publisher', key: 'errada' });
    assert.deepEqual(await wrong.closed, { code: 4003, reason: 'invalid_publish_key' });
    const p = await publisher('sala-v', v.key, { name: 'Ana' });
    assert.ok(Number.isInteger(p.stream) && p.stream > 0);
    assert.ok(await until(() => lastStreams(v).some((s) => s.id === p.stream && s.name === 'Ana')));
    p.ws.close();
    v.ws.close();
  });
});

describe('várias transmissões simultâneas', () => {
  test('2, 3 e 4 transmissores na mesma sala; o 5º é recusado; ids e nomes independentes', async () => {
    const v = await viewer('sala-m');
    const pubs = [];
    for (const [i, name] of ['Ana', 'Bia', 'Caio', 'Duda'].entries()) {
      pubs.push(await publisher('sala-m', v.key, { name }));
      assert.ok(await until(() => lastStreams(v).length === i + 1), `${i + 1} transmissões`);
    }
    assert.equal(new Set(pubs.map((p) => p.stream)).size, 4);
    assert.deepEqual(lastStreams(v).map((s) => s.name).sort(), ['Ana', 'Bia', 'Caio', 'Duda']);
    const fifth = open({ room: 'sala-m', role: 'publisher', key: v.key, name: 'Eva' });
    assert.deepEqual(await fifth.closed, { code: 4009, reason: 'too_many_streams' });
    for (const p of pubs) p.ws.close();
    v.ws.close();
  });

  test('cada espectador só recebe as transmissões em que se inscreveu, começando por quadro-chave', async () => {
    const a = await viewer('sala-s');
    const b = await viewer('sala-s');
    const p1 = await publisher('sala-s', a.key, { name: 'Um' });
    const p2 = await publisher('sala-s', a.key, { name: 'Dois' });
    a.send({ type: 'subscribe', stream: p1.stream });
    a.send({ type: 'subscribe', stream: p2.stream });
    b.send({ type: 'subscribe', stream: p2.stream });
    assert.ok(await until(() => p1.messages.some((m) => m.type === 'keyframe') && p2.messages.some((m) => m.type === 'keyframe')), 'inscrição pede quadro-chave');
    p1.ws.send(frame(p1.stream, { seq: 1 })); // delta antes da chave: descartado
    p1.ws.send(frame(p1.stream, { key: true, seq: 2 }));
    p2.ws.send(frame(p2.stream, { key: true, seq: 1 }));
    p2.ws.send(frame(p2.stream, { seq: 2 }));
    assert.ok(await until(() => a.frames.length === 3 && b.frames.length === 2));
    const streamsOf = (v) => v.frames.map((f) => f.readUInt16LE(2));
    assert.deepEqual(streamsOf(a).sort(), [p1.stream, p2.stream, p2.stream].sort());
    assert.deepEqual(streamsOf(b), [p2.stream, p2.stream], 'B não recebe a transmissão 1');
    // Cancelar a inscrição para de receber, sem afetar o outro espectador.
    a.send({ type: 'unsubscribe', stream: p2.stream });
    await new Promise((r) => setTimeout(r, 100));
    p2.ws.send(frame(p2.stream, { seq: 3 }));
    assert.ok(await until(() => b.frames.length === 3));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.frames.filter((f) => f.readUInt16LE(2) === p2.stream).length, 2);
    for (const x of [a, b, p1, p2]) x.ws.close();
  });

  test('um transmissor não injeta quadros na transmissão de outro (id conferido)', async () => {
    const v = await viewer('sala-f');
    const p1 = await publisher('sala-f', v.key);
    const p2 = await publisher('sala-f', v.key);
    p1.ws.send(frame(p2.stream, { key: true }));
    assert.deepEqual(await p1.closed, { code: 4000, reason: 'wrong_stream' });
    assert.ok(await until(() => lastStreams(v).length === 1 && lastStreams(v)[0].id === p2.stream), 'a transmissão 2 segue viva');
    p2.ws.close();
    v.ws.close();
  });

  test('um transmissor desconectando (ou encerrando) não derruba os outros', async () => {
    const v = await viewer('sala-d');
    const pubs = [await publisher('sala-d', v.key), await publisher('sala-d', v.key), await publisher('sala-d', v.key)];
    for (const p of pubs) v.send({ type: 'subscribe', stream: p.stream });
    await new Promise((r) => setTimeout(r, 100));
    pubs[1].ws.terminate(); // queda abrupta: 'reconectando' na hora e encerrada depois da janela (300 ms aqui)
    assert.ok(await until(() => v.messages.some((m) => m.type === 'stream_state' && m.stream === pubs[1].stream && m.state === 'reconnecting')));
    assert.ok(await until(() => v.messages.some((m) => m.type === 'ended' && m.stream === pubs[1].stream)));
    pubs[0].ws.send(frame(pubs[0].stream, { key: true }));
    pubs[2].ws.send(frame(pubs[2].stream, { key: true }));
    assert.ok(await until(() => v.frames.length === 2), 'as outras duas continuam chegando');
    pubs[0].ws.close(1000, 'stopped'); // encerramento individual
    assert.ok(await until(() => lastStreams(v).map((s) => s.id).join() === String(pubs[2].stream)));
    pubs[2].ws.send(frame(pubs[2].stream, { seq: 2 }));
    assert.ok(await until(() => v.frames.length === 3));
    pubs[2].ws.close();
    v.ws.close();
  });

  test('um espectador desconectando não afeta os outros', async () => {
    const a = await viewer('sala-e');
    const b = await viewer('sala-e');
    const p = await publisher('sala-e', a.key);
    a.send({ type: 'subscribe', stream: p.stream });
    b.send({ type: 'subscribe', stream: p.stream });
    await new Promise((r) => setTimeout(r, 100));
    a.ws.terminate();
    await new Promise((r) => setTimeout(r, 100));
    p.ws.send(frame(p.stream, { key: true }));
    assert.ok(await until(() => b.frames.length === 1));
    assert.ok(await until(() => p.messages.some((m) => m.type === 'viewers' && m.count === 1)), 'o transmissor vê 1 inscrito');
    p.ws.close();
    b.ws.close();
  });

  test('limites: espectador não envia quadros; cabeçalho de versão errada; sala cheia', async () => {
    const v = await viewer('sala-l');
    v.ws.send(frame(1, { key: true }));
    assert.deepEqual(await v.closed, { code: 4000, reason: 'binary_not_allowed' });
    const v2 = await viewer('sala-l');
    const p = await publisher('sala-l', v2.key);
    const bad = frame(p.stream, { key: true });
    bad[0] = 1;
    p.ws.send(bad);
    assert.deepEqual(await p.closed, { code: 4000, reason: 'invalid_frame' });
    const others = [await viewer('sala-l'), await viewer('sala-l'), await viewer('sala-l')];
    const full = open({ room: 'sala-l', role: 'viewer' });
    assert.deepEqual(await full.closed, { code: 4029, reason: 'room_full' });
    for (const x of [v2, ...others]) x.ws.close();
  });
});

describe('backpressure e memória com várias transmissões', () => {
  test('espectador lento: fila limitada, descartes por transmissão, volta por quadro-chave; o rápido recebe tudo das 4', async () => {
    const fast = await viewer('sala-bp');
    const slow = await viewer('sala-bp');
    const pubs = [];
    for (let i = 0; i < 4; i += 1) pubs.push(await publisher('sala-bp', fast.key, { name: `P${i}` }));
    for (const p of pubs) {
      fast.send({ type: 'subscribe', stream: p.stream });
      slow.send({ type: 'subscribe', stream: p.stream });
    }
    await new Promise((r) => setTimeout(r, 150));
    const room = server.rooms.get('sala-bp');
    const slowServer = [...room.viewers].at(-1);
    slow.ws._socket.pause();
    const total = 30;
    // Ritmo de uma transmissão real: 30 quadros por segundo em cada uma das 4.
    for (let i = 1; i <= total; i += 1) {
      for (const p of pubs) p.ws.send(frame(p.stream, { key: i === 1, seq: i, size: 40_000 }));
      await new Promise((r) => setTimeout(r, 33));
    }
    assert.ok(await until(() => fast.frames.length === total * pubs.length, 8000), `rápido recebeu ${fast.frames.length}/${total * pubs.length}`);
    await new Promise((r) => setTimeout(r, 200));
    const dropped = [...room.streams.values()].map((s) => s.stats.dropped);
    assert.ok(dropped.every((d) => d > 0), `cada transmissão teve descartes para o lento (${dropped})`);
    assert.ok(slowServer.bufferedAmount <= 300_000 + 4 * 45_000, `fila do lento limitada (${slowServer.bufferedAmount} bytes)`);
    assert.ok(pubs.every((p) => p.messages.some((m) => m.type === 'keyframe')), 'cada transmissor foi chamado a mandar quadro-chave');
    // O lento volta a ler: o próximo quadro de cada transmissão para ele é um quadro-chave.
    slow.ws._socket.resume();
    await until(() => slowServer.bufferedAmount === 0, 5000);
    const before = slow.frames.length;
    for (const p of pubs) {
      p.ws.send(frame(p.stream, { seq: 99 }));
      p.ws.send(frame(p.stream, { key: true, seq: 100 }));
    }
    assert.ok(await until(() => slow.frames.length >= before + 4));
    const resumed = slow.frames.slice(before);
    assert.ok(resumed.every((f) => f[1] === 1), 'retoma por quadro-chave em todas');
    for (const x of [fast, slow, ...pubs]) x.ws.close();
  });
});

describe('relógio e relatórios', () => {
  test('ping/pong (transmissor e espectador) e relatórios filtrados', async () => {
    const v = await viewer('sala-c');
    v.send({ type: 'ping', t0: 7.5 });
    assert.ok(await until(() => v.messages.some((m) => m.type === 'pong' && m.t0 === 7.5)));
    v.ws.close();
    assert.deepEqual(sanitizeReport({ role: 'viewer', stream: '3', fps: 29.97, sdp: 'x', key: 'segredo' }), { role: 'viewer', stream: '3', fps: 29.97 });
  });
});
