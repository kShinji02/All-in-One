import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsPocServer, FRAGMENT_HEADER_BYTES, FRAGMENT_VERSION, FRAME_VERSION, HEADER_BYTES, LIMITS } from '../server.mjs';
import { AUDIO_VERSION, packAudio } from '../src/common.js';
import { sendHello, splitHello } from './hello.mjs';

/*
 * Phase D · D6 (c) — fragmentação CADENCIADA do vídeo no servidor → espectador. Servidor real, clientes reais.
 * Com `caps.frag` e áudio ativo, quadros grandes saem em pedaços v4 só enquanto o que está em trânsito cabe na
 * janela, e o áudio passa entre os pedaços. Sem `caps.frag` (espectadores antigos) ou sem áudio: nada muda.
 */

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 4000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await sleep(5);
  return cond();
};

let server;
let port;
before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, keyframeRequestIntervalMs: 0, publisherIdleMs: 60_000, viewerIdleMs: 60_000 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});
after(() => server.shutdown());

function open(params) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: 'http://localhost:5190' });
  sendHello(ws, params);
  const c = { ws, messages: [], bin: [], bytes: 0, acking: true };
  ws.on('message', (d, isBinary) => {
    if (isBinary) {
      c.bytes += d.length;
      c.bin.push(Buffer.from(d));
    } else c.messages.push(JSON.parse(d.toString()));
  });
  ws.on('error', () => undefined);
  c.send = (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  return c;
}
function viewer(room, { frag = true } = {}) {
  const v = open({ room, role: 'viewer' });
  v.ws.once('open', () => frag && v.send({ type: 'caps', frag: true }));
  v.timer = setInterval(() => v.acking && v.send({ type: 'ack', bytes: v.bytes }), 20);
  v.ws.on('close', () => clearInterval(v.timer));
  return v;
}
function videoFrame(stream, seq, { size = 3000, key = false, fill = seq & 255 } = {}) {
  const b = Buffer.alloc(HEADER_BYTES + size, fill);
  b[0] = FRAME_VERSION;
  b[1] = key ? 1 : 0;
  b.writeUInt16LE(stream, 2);
  b.writeUInt32LE(seq, 4);
  b.writeDoubleLE(Date.now(), 8);
  b.writeDoubleLE(seq * 33_333, 16);
  return b;
}
const audioPacket = (stream, seq) => Buffer.from(packAudio({ stream, source: 'system', seq, captureMs: Date.now(), timestampUs: seq * 20_000, data: new Uint8Array(240) }));

/** Remonta o vídeo recebido (v2 inteiro ou pedaços v4), na ordem de chegada. */
function reassemble(bin) {
  const frames = [];
  let cur = null;
  for (const d of bin) {
    if (d[0] === FRAME_VERSION) frames.push(d);
    else if (d[0] === FRAGMENT_VERSION) {
      const index = d.readUInt16LE(2);
      if (index === 0) cur = [];
      assert.ok(cur && cur.length === index, 'pedaços em ordem');
      cur.push(d.subarray(FRAGMENT_HEADER_BYTES));
      if (d[1] & 1) frames.push(Buffer.concat(cur)), (cur = null);
    }
  }
  return frames;
}

let n = 0;
async function setup(opts = {}) {
  const room = `frag-${(n += 1)}`;
  const v = viewer(room, opts);
  await until(() => v.messages.some((m) => m.type === 'welcome'));
  const p = open({ room, role: 'publisher', key: v.messages.find((m) => m.type === 'welcome').publishKey, name: 'T1' });
  await until(() => p.messages.some((m) => m.type === 'welcome'));
  p.stream = p.messages.find((m) => m.type === 'welcome').stream;
  p.send({ type: 'config', config: { codec: 'vp8', codedWidth: 1280, codedHeight: 720 } });
  p.send({ type: 'audio_config', sources: [{ source: 'system', codec: 'opus', sampleRate: 48000, channels: 2, frameMs: 20, bitrate: 96000 }] });
  v.send({ type: 'subscribe', stream: p.stream, audio: opts.audio ?? true });
  await until(() => p.messages.some((m) => m.type === 'viewers' && m.count === 1));
  // aquecimento: link ativo (ACK) e, se pedido, áudio recente para este espectador
  p.ws.send(videoFrame(p.stream, 1, { key: true }));
  if (opts.audio ?? true) p.ws.send(audioPacket(p.stream, 1));
  await until(() => v.bin.length >= ((opts.audio ?? true) ? 2 : 1));
  await sleep(150);
  v.bin.length = 0;
  const wsOf = () => [...server.rooms.get(room).viewers][0];
  return { v, p, wsOf };
}
const closeAll = (...xs) => xs.forEach((x) => x.ws.close(1000, 'stopped'));

describe('Phase D · D6 (c) — vídeo em pedaços cadenciados', () => {
  test('1. quadro grande → pedaços v4 de até 16 KB, em ordem, que remontam o pacote original; quadro pequeno segue v2', async () => {
    const { v, p } = await setup();
    const big = videoFrame(p.stream, 2, { size: 100_000, key: true });
    const small = videoFrame(p.stream, 3, { size: 2000 });
    p.ws.send(big);
    p.ws.send(small);
    assert.ok(await until(() => reassemble(v.bin).length === 2));
    const pieces = v.bin.filter((d) => d[0] === FRAGMENT_VERSION);
    assert.ok(pieces.length >= 7, `${pieces.length} pedaços`);
    assert.ok(pieces.every((d) => d.length <= LIMITS.fragmentBytes + FRAGMENT_HEADER_BYTES));
    const [a, b] = reassemble(v.bin);
    assert.ok(a.equals(big), 'quadro grande remontado byte a byte');
    assert.ok(b.equals(small) && v.bin.at(-1)[0] === FRAME_VERSION, 'quadro pequeno inteiro (v2), depois do grande');
    closeAll(v, p);
  });

  test('2. sem ACK, só a janela vai para o TCP; o áudio passa À FRENTE dos pedaços que ainda esperam', async () => {
    const { v, p, wsOf } = await setup();
    v.acking = false;
    await sleep(60);
    p.ws.send(videoFrame(p.stream, 2, { size: 180_000, key: true }));
    await sleep(150);
    const link = wsOf().link;
    const before = v.bin.length;
    assert.ok(link.vqBytes > 0, `fila cadenciada com ${link.vqBytes} B`);
    assert.ok(link.sent - link.acked <= Math.max(LIMITS.linkMinWindowAudioBytes, 64 * 1024) + LIMITS.fragmentBytes + FRAGMENT_HEADER_BYTES, `em trânsito ${link.sent - link.acked} B`);
    p.ws.send(audioPacket(p.stream, 2));
    assert.ok(await until(() => v.bin.some((d) => d[0] === AUDIO_VERSION)), 'áudio entregue com o vídeo parado na fila');
    assert.ok(link.vqBytes > 0, 'o resto do quadro continua na fila, atrás do áudio');
    assert.equal(v.bin.slice(before).filter((d) => d[0] === AUDIO_VERSION).length, 1);
    v.acking = true;
    assert.ok(await until(() => reassemble(v.bin).length === 1), 'com o ACK de volta, o quadro termina e remonta');
    assert.equal(link.vqBytes, 0);
    closeAll(v, p);
  });

  test('3. compatível: espectador sem `caps.frag`, ou sem áudio, recebe o quadro grande inteiro (v2)', async () => {
    for (const opts of [{ frag: false }, { audio: false }]) {
      const { v, p } = await setup(opts);
      const big = videoFrame(p.stream, 2, { size: 100_000, key: true });
      p.ws.send(big);
      assert.ok(await until(() => v.bin.length === 1), JSON.stringify(opts));
      assert.ok(v.bin[0].equals(big), `inteiro: ${JSON.stringify(opts)}`);
      closeAll(v, p);
    }
  });

  test('4. cancelar a inscrição tira da fila os quadros ainda não iniciados (o que já começou termina)', async () => {
    const { v, p, wsOf } = await setup();
    v.acking = false;
    await sleep(60);
    p.ws.send(videoFrame(p.stream, 2, { size: 120_000, key: true }));
    p.ws.send(videoFrame(p.stream, 3, { size: 30_000 }));
    await until(() => wsOf().link.vq.length === 2);
    v.send({ type: 'unsubscribe', stream: p.stream });
    await until(() => wsOf().link.vq.length === 1);
    const link = wsOf().link;
    assert.equal(link.vq.length, 1, 'só o quadro já iniciado');
    assert.equal(link.vqBytes, link.vq[0].data.length - link.vq[0].off, "a fila guarda só o que falta do quadro iniciado");
    v.acking = true;
    assert.ok(await until(() => link.vqBytes === 0));
    assert.equal(reassemble(v.bin).length, 1);
    closeAll(v, p);
  });

  test('5. subida: o servidor anuncia `fragments`, remonta os pedaços do transmissor e repassa o quadro inteiro; o ACK conta os pedaços', async () => {
    const { v, p, wsOf } = await setup({ frag: false });
    assert.equal(p.messages.find((m) => m.type === 'welcome').fragments, true);
    const big = videoFrame(p.stream, 2, { size: 40_000, key: true });
    const pieces = [];
    for (let off = 0, i = 0; off < big.length; off += 16 * 1024, i += 1) {
      const part = big.subarray(off, Math.min(big.length, off + 16 * 1024));
      const h = Buffer.alloc(FRAGMENT_HEADER_BYTES);
      h[0] = FRAGMENT_VERSION;
      h[1] = off + part.length === big.length ? 1 : 0;
      h.writeUInt16LE(i, 2);
      h.writeUInt32LE(77, 4);
      pieces.push(Buffer.concat([h, part]));
    }
    const st = [...server.rooms.values()].flatMap((r) => [...r.streams.values()]).find((x) => x.id === p.stream && wsOf().subs.has(x.id));
    const bytes0 = st.net.bytes;
    p.ws.send(pieces[0]);
    p.ws.send(audioPacket(p.stream, 2)); // áudio entre pedaços da subida
    for (const piece of pieces.slice(1)) p.ws.send(piece);
    assert.ok(await until(() => v.bin.some((d) => d[0] === FRAME_VERSION)));
    assert.ok(v.bin.find((d) => d[0] === FRAME_VERSION).equals(big), 'quadro remontado byte a byte (espectador sem caps.frag: v2 inteiro)');
    assert.ok(v.bin.findIndex((d) => d[0] === AUDIO_VERSION) < v.bin.findIndex((d) => d[0] === FRAME_VERSION), 'o áudio chegou antes do fim do quadro');
    await sleep(50);
    assert.equal(st.net.bytes - bytes0, pieces.reduce((a, x) => a + x.length, 0) + audioPacket(p.stream, 3).length, 'ACK da subida: pedaços + áudio');
    // pedaço fora de ordem: o quadro inteiro é descartado, a conexão continua
    const n0 = v.bin.length;
    p.ws.send(pieces[0]);
    p.ws.send(pieces[2]);
    p.ws.send(videoFrame(p.stream, 3, { size: 500 }));
    assert.ok(await until(() => v.bin.length === n0 + 1));
    assert.equal(v.bin.at(-1).readUInt32LE(4), 3, 'só o quadro inteiro seguinte');
    assert.equal(st.stats.fragmentsDiscarded, 1);
    closeAll(v, p);
  });

  test('6. subida: incompleto expirado, quadro inteiro no meio e pedaços de outra transmissão nunca viram quadro', async () => {
    const { v, p, wsOf } = await setup({ frag: false });
    const st = [...server.rooms.values()].flatMap((r) => [...r.streams.values()]).find((x) => x.id === p.stream && wsOf().subs.has(x.id));
    const piece = (frame, off, len, index, id, last) => {
      const h = Buffer.alloc(FRAGMENT_HEADER_BYTES);
      h[0] = FRAGMENT_VERSION;
      h[1] = last ? 1 : 0;
      h.writeUInt16LE(index, 2);
      h.writeUInt32LE(id, 4);
      return Buffer.concat([h, frame.subarray(off, off + len)]);
    };
    const f = videoFrame(p.stream, 2, { size: 20_000, key: true });
    // (a) quadro inteiro no meio de um em pedaços: o incompleto é descartado; o inteiro passa
    p.ws.send(piece(f, 0, 10_000, 0, 1, false));
    p.ws.send(videoFrame(p.stream, 3, { size: 400, key: true }));
    p.ws.send(piece(f, 10_000, f.length - 10_000, 1, 1, true)); // resto órfão
    assert.ok(await until(() => v.bin.length === 1));
    await sleep(50);
    assert.equal(v.bin.length, 1);
    assert.equal(v.bin[0].readUInt32LE(4), 3);
    assert.equal(st.stats.fragmentsDiscarded, 2, 'incompleto + órfão');
    // (b) expirado: o 1º pedaço fica parado mais que fragmentMaxAgeMs
    p.ws.send(piece(f, 0, 10_000, 0, 2, false));
    await sleep(LIMITS.fragmentMaxAgeMs + 100);
    p.ws.send(piece(f, 10_000, f.length - 10_000, 1, 2, true));
    await sleep(80);
    assert.equal(v.bin.length, 1, 'nada repassado');
    assert.equal(st.stats.fragmentsDiscarded, 4);
    assert.equal(wsOf().link.vq.length, 0);
    // (c) pedaços que remontam um quadro de OUTRA transmissão: conexão encerrada (wrong_stream), nada repassado
    const other = videoFrame(p.stream + 1, 4, { size: 20_000, key: true });
    const closed = new Promise((r) => p.ws.once('close', (code, reason) => r(reason.toString())));
    p.ws.send(piece(other, 0, 10_000, 0, 3, false));
    p.ws.send(piece(other, 10_000, other.length - 10_000, 1, 3, true));
    assert.equal(await closed, 'wrong_stream');
    assert.equal(v.bin.length, 1);
    closeAll(v);
  });

  test('8. o áudio parou (> 2 s): a fila cadenciada esvazia na hora, sem esperar ACK, e o vídeo volta ao envio direto', async () => {
    const { v, p, wsOf } = await setup();
    v.acking = false;
    await sleep(60);
    p.ws.send(videoFrame(p.stream, 2, { size: 150_000, key: true }));
    await sleep(100);
    const link = wsOf().link;
    assert.ok(link.vqBytes > 0, 'com áudio recente: cadenciado');
    await sleep(LIMITS.audioActiveMs + 300); // sem áudio, ainda sem ACK
    p.ws.send(videoFrame(p.stream, 3, { size: 1000 })); // qualquer quadro novo dispara o esvaziamento
    assert.ok(await until(() => link.vqBytes === 0 && link.vq.length === 0, 1000), `fila esvaziada sem ACK (${link.vqBytes} B)`);
    assert.ok(await until(() => reassemble(v.bin).length >= 1), 'o quadro grande chegou inteiro');
    v.acking = true;
    await until(() => link.sent === link.acked, 2000);
    const n0 = v.bin.length;
    const small = videoFrame(p.stream, 4, { size: 20_000, key: true }); // o delta 3 foi descartado sem ACK: a cadeia recomeça por quadro-chave
    p.ws.send(small);
    assert.ok(await until(() => v.bin.length > n0));
    assert.equal(v.bin.length, n0 + 1, 'sem áudio: o quadro de 20 KB vai inteiro (v2), sem pedaços');
    assert.ok(v.bin.at(-1).equals(small));
    assert.equal(link.vq.length, 0);
    closeAll(v, p);
  });

  test('7. painel: contadores REAIS de pedaços (subida remontada, descartes, pedaços enviados, fila) por transmissão e espectador', async () => {
    const { v, p } = await setup();
    const big = videoFrame(p.stream, 2, { size: 40_000, key: true });
    p.ws.send(Buffer.concat([Buffer.from([FRAGMENT_VERSION, 0, 0, 0, 9, 0, 0, 0]), big.subarray(0, 20_000)]));
    p.ws.send(Buffer.concat([Buffer.from([FRAGMENT_VERSION, 1, 1, 0, 9, 0, 0, 0]), big.subarray(20_000)]));
    assert.ok(await until(() => reassemble(v.bin).length === 1));
    // Cada leitura do painel começa DEPOIS que o espectador já remontou o quadro (antes, um fetch disparado no meio
    // do envio podia chegar atrasado com um retrato antigo: corrida do próprio teste, sob carga).
    let st = null;
    for (let i = 0; i < 40 && !(st && st.server.fragmentedIn === 1); i += 1) {
      const snap = await (await fetch(`http://127.0.0.1:${port}/poc-api/painel/estado`)).json();
      st = snap.rooms.flatMap((r) => r.streams).find((x) => x.id === p.stream && x.name === 'T1' && x.viewers.length);
      if (!(st && st.server.fragmentedIn === 1)) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(st && st.server.fragmentedIn === 1, 'snapshot do painel');
    assert.equal(st.server.fragmentsDiscarded, 0);
    assert.equal(st.viewers[0].server.paced, true);
    assert.ok(st.viewers[0].server.fragmentsSent >= 3, `pedaços ao espectador: ${st.viewers[0].server.fragmentsSent} · ${JSON.stringify({ srv: st.server, v: st.viewers[0].server, bin: v.bin.map((d) => [d[0], d[1], d.length]) })}`);
    assert.equal(st.viewers[0].server.pacedQueueKB, 0);
    closeAll(v, p);
  });
});
