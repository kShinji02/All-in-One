import { after, before, describe, test } from 'node:test';
import { sendHello, splitHello } from './hello.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsPocServer, FRAME_VERSION, HEADER_BYTES, LIMITS } from '../server.mjs';
import { AUDIO_VERSION, packAudio, unpackAudio } from '../src/common.js';
import { createThrottleProxy } from '../stress/throttle-proxy.mjs';

/*
 * Phase D · D1 — protocolo de áudio (v3) e repasse no servidor, com pacotes SINTÉTICOS (não há captura nem
 * reprodução de áudio nesta etapa). Servidor real, clientes WebSocket reais.
 */

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 4000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await sleep(5);
  return cond();
};

const logs = [];
let server;
let port;
before(async () => {
  server = createWsPocServer({ log: (line) => logs.push(line), publicUrl: null, discordClientId: null, limits: { ...LIMITS, keyframeRequestIntervalMs: 0, publisherIdleMs: 60_000, viewerIdleMs: 60_000 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});
after(() => server.shutdown());

function open(params, viaPort = port) {
  const ws = new WebSocket(`ws://127.0.0.1:${viaPort}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: 'http://localhost:5190' });
  sendHello(ws, params); // ID2: segredos do transmissor no 1º `hello`, nunca na URL
  const c = { ws, messages: [], video: [], audio: [], bytes: 0, acking: true };
  ws.on('message', (d, bin) => {
    if (bin) {
      c.bytes += d.length;
      (d[0] === AUDIO_VERSION ? c.audio : c.video).push(d);
    } else c.messages.push(JSON.parse(d.toString()));
  });
  ws.on('error', () => undefined);
  c.closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  c.send = (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  return c;
}
/** Espectador que confirma os bytes (cliente da Fase C) — opcionalmente por um proxy com banda limitada. */
function viewer(room, { viaPort } = {}) {
  const v = open({ room, role: 'viewer' }, viaPort);
  v.timer = setInterval(() => v.acking && v.send({ type: 'ack', bytes: v.bytes }), 20);
  v.ws.on('close', () => clearInterval(v.timer));
  return v;
}
const L1T3 = [0, 2, 1, 2];
function videoFrame(stream, seq, size = 3000) {
  const b = Buffer.alloc(HEADER_BYTES + size);
  b[0] = FRAME_VERSION;
  b[1] = ((seq - 1) % 90 === 0 ? 1 : 0) | (L1T3[(seq - 1) % 4] << 1);
  b.writeUInt16LE(stream, 2);
  b.writeUInt32LE(seq, 4);
  b.writeDoubleLE(Date.now(), 8);
  b.writeDoubleLE(seq * 33_333, 16);
  return b;
}
function audioPacket(stream, seq, { source = 'system', size = 240, captureMs = Date.now(), marker = 0 } = {}) {
  const data = new Uint8Array(size).fill(marker);
  return Buffer.from(packAudio({ stream, source, seq, captureMs, timestampUs: seq * 20_000, data }));
}
const AUDIO_CONFIG = { type: 'audio_config', sources: [{ source: 'system', codec: 'opus', sampleRate: 48000, channels: 2, frameMs: 20, bitrate: 96000 }, { source: 'mic', codec: 'opus', sampleRate: 48000, channels: 1, frameMs: 20, bitrate: 32000 }] };

let n = 0;
async function setup({ viewers = [{}], audio = true } = {}) {
  const room = `aud-${(n += 1)}`;
  const vs = [];
  for (const opts of viewers) {
    const v = opts.legacy ? open({ room, role: 'viewer' }) : viewer(room, opts);
    await until(() => v.messages.some((m) => m.type === 'welcome'));
    vs.push(v);
  }
  const key = vs[0].messages.find((m) => m.type === 'welcome').publishKey;
  const p = open({ room, role: 'publisher', key, name: 'T1' });
  await until(() => p.messages.some((m) => m.type === 'welcome'));
  const welcome = p.messages.find((m) => m.type === 'welcome');
  p.stream = welcome.stream;
  p.resume = welcome.resume;
  p.send({ type: 'config', config: { codec: 'vp8', codedWidth: 1280, codedHeight: 720, svc: 'L1T3' } });
  if (audio) p.send(AUDIO_CONFIG);
  vs.forEach((v, i) => v.send({ type: 'subscribe', stream: p.stream, ...(viewers[i].legacy ? {} : { audio: viewers[i].audio ?? true }) }));
  await until(() => p.messages.some((m) => m.type === 'viewers' && m.count === vs.length));
  const wsOf = (i) => [...server.rooms.get(room).viewers][i];
  return { room, key, vs, p, wsOf, streamState: () => server.rooms.get(room).streams.get(p.stream) };
}
const lastStreams = (v) => [...v.messages].reverse().find((m) => m.type === 'streams' || m.type === 'welcome')?.streams ?? [];
const keyRequests = (p) => p.messages.filter((m) => m.type === 'keyframe').length;
const closeAll = (...xs) => xs.flat().forEach((x) => x.ws.close(1000, 'stopped'));

describe('Phase D · D1 — protocolo e repasse de áudio', () => {
  test('1. packAudio/unpackAudio: cabeçalho de 24 bytes + carga, campos preservados', () => {
    const data = new Uint8Array([9, 8, 7, 6]);
    const pkt = packAudio({ stream: 513, source: 'mic', seq: 70000, captureMs: 1234.5, timestampUs: 40_000, data });
    assert.equal(pkt.length, 28);
    const u = unpackAudio(pkt);
    assert.deepEqual({ ...u, data: [...u.data] }, { version: 3, source: 'mic', sourceId: 2, stream: 513, seq: 70000, captureMs: 1234.5, timestampUs: 40_000, data: [9, 8, 7, 6] });
  });

  test('2. v3 só para quem pediu áudio (bytes idênticos); o vídeo continua indo a todos os inscritos', async () => {
    const { vs: [withAudio, noAudio], p } = await setup({ viewers: [{ audio: true }, { audio: false }] });
    const pkt = audioPacket(p.stream, 1, { marker: 7 });
    p.ws.send(pkt);
    p.ws.send(videoFrame(p.stream, 1));
    assert.ok(await until(() => withAudio.audio.length === 1 && withAudio.video.length === 1 && noAudio.video.length === 1));
    await sleep(100);
    assert.ok(withAudio.audio[0].equals(pkt), 'bytes idênticos');
    assert.equal(noAudio.audio.length, 0, 'sem pedido de áudio, nenhum v3');
    closeAll(withAudio, noAudio, p);
  });

  test('3. espectador antigo (inscrição sem o campo `audio`) nunca recebe v3; o vídeo é o de sempre', async () => {
    const { vs: [legacy], p } = await setup({ viewers: [{ legacy: true }] });
    for (let i = 1; i <= 10; i += 1) {
      p.ws.send(audioPacket(p.stream, i));
      p.ws.send(videoFrame(p.stream, i));
    }
    assert.ok(await until(() => legacy.video.length === 10));
    await sleep(100);
    assert.equal(legacy.audio.length, 0);
    closeAll(legacy, p);
  });

  test('4. audio_subscribe liga e desliga só o áudio, sem pedir quadro-chave e sem mexer no vídeo', async () => {
    const { vs: [v], p } = await setup({ viewers: [{ audio: false }] });
    await sleep(50);
    const keys = keyRequests(p);
    v.send({ type: 'audio_subscribe', stream: p.stream, audio: true });
    await sleep(50);
    p.ws.send(audioPacket(p.stream, 1));
    assert.ok(await until(() => v.audio.length === 1));
    v.send({ type: 'audio_subscribe', stream: p.stream, audio: false });
    await sleep(50);
    p.ws.send(audioPacket(p.stream, 2));
    p.ws.send(videoFrame(p.stream, 1));
    assert.ok(await until(() => v.video.length === 1));
    await sleep(50);
    assert.equal(v.audio.length, 1, 'desligado: não chega mais áudio');
    assert.equal(keyRequests(p), keys, 'nenhum quadro-chave pedido');
    closeAll(v, p);
  });

  test('5. fonte não anunciada, carga vazia, carga > 2048 B e campos inválidos: descartados e contados; conexão e vídeo seguem', async () => {
    const { vs: [v], p, streamState } = await setup();
    p.send({ type: 'audio_config', sources: [{ source: 'system', codec: 'opus', sampleRate: 48000, channels: 2, frameMs: 20, bitrate: 96000 }] }); // só o sistema
    await sleep(50);
    p.ws.send(audioPacket(p.stream, 1, { source: 'mic' })); // não anunciada (agora)
    p.ws.send(Buffer.from(packAudio({ stream: p.stream, source: 'system', seq: 2, captureMs: Date.now(), timestampUs: 0, data: new Uint8Array(0) })));
    p.ws.send(audioPacket(p.stream, 3, { size: 2049 }));
    p.ws.send(Buffer.from(packAudio({ stream: p.stream, source: 'system', seq: 4, captureMs: NaN, timestampUs: 0, data: new Uint8Array(10) })));
    const unknown = audioPacket(p.stream, 5);
    unknown[1] = 9; // fonte inexistente
    p.ws.send(unknown);
    p.ws.send(videoFrame(p.stream, 1));
    p.ws.send(audioPacket(p.stream, 6)); // válido
    assert.ok(await until(() => v.video.length === 1 && v.audio.length === 1));
    const st = streamState().audio.stats;
    assert.equal(st.mic.droppedUndeclared, 1);
    assert.equal(st.unknown.droppedUndeclared, 1);
    assert.equal(st.system.droppedInvalid, 3);
    assert.equal(p.ws.readyState, WebSocket.OPEN, 'conexão mantida');
    assert.equal(unpackAudio(v.audio[0]).seq, 6);
    closeAll(v, p);
  });

  test('6. pacote de áudio com o id de outra transmissão derruba a conexão (como no vídeo)', async () => {
    const { vs: [v], p } = await setup();
    p.ws.send(audioPacket(p.stream + 1, 1));
    assert.deepEqual(await p.closed, { code: 4000, reason: 'wrong_stream' });
    closeAll(v);
  });

  test('7. limite de taxa por fonte: rajada de 300 pacotes → no máximo 120 por segundo passam; o resto é contado', async () => {
    const { vs: [v], p, streamState } = await setup();
    for (let i = 1; i <= 300; i += 1) p.ws.send(audioPacket(p.stream, i, { size: 40 }));
    await until(() => streamState().audio.stats.system?.in === 300);
    await sleep(100);
    const st = streamState().audio.stats.system;
    assert.ok(st.out <= 240 && st.out >= 120, `passaram ${st.out}`);
    assert.equal(st.out + st.droppedRate, 300);
    // A outra fonte tem limite próprio (isolamento por fonte).
    for (let i = 1; i <= 50; i += 1) p.ws.send(audioPacket(p.stream, i, { source: 'mic', size: 40 }));
    assert.ok(await until(() => streamState().audio.stats.mic?.out === 50));
    closeAll(v, p);
  });

  test('8. idade: pacote com 600 ms é obsoleto (descartado); com 100 ms passa', async () => {
    const { vs: [v], p, streamState } = await setup();
    p.ws.send(audioPacket(p.stream, 1, { captureMs: Date.now() - 600 }));
    p.ws.send(audioPacket(p.stream, 2, { captureMs: Date.now() - 100 }));
    assert.ok(await until(() => v.audio.length === 1));
    await sleep(50);
    assert.equal(unpackAudio(v.audio[0]).seq, 2);
    assert.equal(streamState().audio.stats.system.droppedAge, 1);
    closeAll(v, p);
  });

  test('9 e 10. prioridade sob congestionamento REAL (1 Mbps): vídeo reduzido, áudio ≥ 95%; em trânsito limitado; o espectador rápido recebe tudo', async () => {
    const proxy = createThrottleProxy({ targetPort: port, downBps: (1e6 / 8) });
    const slowPort = await proxy.listen();
    const { vs: [fast, slow], p, wsOf } = await setup({ viewers: [{}, { viaPort: slowPort }] });
    const slowLink = wsOf(1).link;
    let maxInflight = 0;
    const sentAudio = [];
    let seq = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      seq += 1;
      p.ws.send(videoFrame(p.stream, seq, 8000)); // ~2 Mbps de vídeo
      if (seq % 3 !== 0) {
        const a = audioPacket(p.stream, seq, { size: 240 }); // ~50 pacotes/s ≈ 100 kbps
        sentAudio.push(unpackAudio(a).seq);
        p.ws.send(a);
      }
      maxInflight = Math.max(maxInflight, slowLink.sent - slowLink.acked);
      await sleep(33);
    }
    await sleep(1500);
    const slowAudio = slow.audio.length / sentAudio.length;
    const slowVideo = slow.video.length / seq;
    const fastAudio = fast.audio.length / sentAudio.length;
    console.log(`    [prioridade] lento: áudio ${(slowAudio * 100).toFixed(1)}%, vídeo ${(slowVideo * 100).toFixed(1)}%; rápido: áudio ${(fastAudio * 100).toFixed(1)}%, vídeo ${((fast.video.length / seq) * 100).toFixed(1)}%; em trânsito máx. ${Math.round(maxInflight / 1024)} KB`);
    assert.ok(slowAudio >= 0.95, `áudio entregue ao lento: ${(slowAudio * 100).toFixed(1)}%`);
    assert.ok(slowVideo < 0.8, `o vídeo do lento foi reduzido (${(slowVideo * 100).toFixed(1)}%)`);
    assert.ok(maxInflight <= 1_500_000, `em trânsito limitado (${maxInflight} B)`);
    assert.equal(fast.audio.length, sentAudio.length, 'o rápido recebe 100% do áudio');
    assert.equal(fast.video.length, seq, 'o rápido recebe 100% do vídeo');
    closeAll(fast, slow, p);
    await proxy.close();
  });

  test('9b. descartar áudio NUNCA pede quadro-chave (só áudio, espectador travado)', async () => {
    const { vs: [v], p, streamState } = await setup();
    await sleep(100);
    const keys = keyRequests(p);
    v.acking = false; // trava: tudo além da janela + crédito é descartado
    // Ritmo VÁLIDO (100 pacotes/s, dentro do limite de taxa) com pacotes grandes: ~600 KB em 3 s, bem acima de janela + crédito.
    for (let i = 1; i <= 300; i += 1) {
      p.ws.send(audioPacket(p.stream, i, { size: 2000, captureMs: Date.now() }));
      await sleep(10);
    }
    await sleep(300);
    assert.equal(streamState().audio.stats.system.droppedRate, 0, 'nada caiu no limite de taxa (o teste mede a janela)');
    assert.ok(streamState().audio.stats.system.droppedWindow > 0, 'houve descarte por janela');
    assert.equal(keyRequests(p), keys, 'nenhum quadro-chave pedido por causa do áudio');
    closeAll(v, p);
  });

  test('11. espectador em segundo plano: vídeo só na camada base, áudio inteiro', async () => {
    const { vs: [v], p, wsOf } = await setup();
    v.send({ type: 'visibility', hidden: true });
    await until(() => wsOf(0).link.background);
    const v0 = v.video.length;
    for (let i = 1; i <= 40; i += 1) {
      p.ws.send(videoFrame(p.stream, i));
      p.ws.send(audioPacket(p.stream, i));
      await sleep(10);
    }
    assert.ok(await until(() => v.audio.length === 40));
    const layers = v.video.slice(v0).map((f) => (f[1] >> 1) & 3);
    assert.ok(layers.every((l) => l === 0), 'vídeo só na camada 0');
    closeAll(v, p);
  });

  test('12. ciclo de vida: queda → áudio "reconectando"; retomada → mesmo id com o áudio de volta; encerrada → some', async () => {
    const { room, key, vs: [v], p } = await setup();
    assert.ok(await until(() => lastStreams(v)[0]?.audio?.system?.state === 'live'));
    p.ws.terminate();
    assert.ok(await until(() => lastStreams(v)[0]?.audio?.system?.state === 'reconnecting'));
    const p2 = open({ room, role: 'publisher', key, name: 'T1', resume: p.resume });
    await until(() => p2.messages.some((m) => m.type === 'welcome'));
    assert.equal(p2.messages.find((m) => m.type === 'welcome').stream, p.stream);
    p2.send(AUDIO_CONFIG);
    assert.ok(await until(() => lastStreams(v)[0]?.audio?.system?.state === 'live'));
    p2.ws.send(audioPacket(p.stream, 1));
    assert.ok(await until(() => v.audio.length === 1), 'áudio volta no mesmo id');
    p2.ws.close(1000, 'stopped');
    assert.ok(await until(() => lastStreams(v).length === 0));
    closeAll(v);
  });

  test('13. o ACK da subida conta vídeo + áudio', async () => {
    const { vs: [v], p } = await setup();
    let total = 0;
    for (let i = 1; i <= 10; i += 1) {
      const a = audioPacket(p.stream, i);
      const f = videoFrame(p.stream, i);
      total += a.length + f.length;
      p.ws.send(a);
      p.ws.send(f);
    }
    assert.ok(await until(() => p.messages.filter((m) => m.type === 'ack').at(-1)?.bytes === total), `ACK = ${p.messages.filter((m) => m.type === 'ack').at(-1)?.bytes}, esperado ${total}`);
    closeAll(v, p);
  });

  test('14. privacidade: a carga do áudio não aparece em logs, mensagens JSON, painel nem relatórios', async () => {
    const { vs: [v], p } = await setup();
    const marker = 0xab;
    const payload = Buffer.alloc(64, marker);
    const pkt = Buffer.concat([Buffer.from(packAudio({ stream: p.stream, source: 'system', seq: 1, captureMs: Date.now(), timestampUs: 0, data: new Uint8Array(0).buffer })).subarray(0, HEADER_BYTES), payload]);
    p.ws.send(pkt);
    assert.ok(await until(() => v.audio.length === 1));
    const snap = JSON.stringify(server.monitor.tick());
    const needles = [payload.toString('hex').slice(0, 32), payload.toString('base64').slice(0, 24), payload.toString('latin1').slice(0, 16)];
    for (const hay of [logs.join('\n'), JSON.stringify(v.messages), JSON.stringify(p.messages), snap]) for (const needle of needles) assert.ok(!hay.includes(needle));
    closeAll(v, p);
  });

  test('15. painel: contadores de áudio por fonte (medidos no servidor) e por espectador; sem carga', async () => {
    const { vs: [v], p } = await setup();
    server.monitor.tick();
    for (let i = 1; i <= 25; i += 1) {
      p.ws.send(audioPacket(p.stream, i));
      await sleep(10);
    }
    await until(() => v.audio.length === 25);
    await sleep(200);
    // As TAXAS do snapshot dependem de quando foi o tick anterior (o servidor também faz um a cada 1 s, por conta
    // própria): o teste confere os CONTADORES exatos medidos no servidor e o formato do snapshot, sem depender da fase.
    const snap = server.monitor.tick();
    const stream = snap.rooms.flatMap((r) => r.streams).find((s) => s.id === p.stream);
    assert.ok(stream?.server.audio?.system, 'transmissão com áudio no snapshot');
    assert.equal(stream.server.audio.system.config.codec, 'opus');
    assert.equal(stream.server.audio.system.state, 'live');
    assert.ok(typeof stream.server.audio.system.packetsInPerSec === 'number' && typeof stream.server.audio.system.kbpsIn === 'number');
    const internal = [...server.rooms.values()].flatMap((r) => [...r.streams.values()]).find((s) => s.id === p.stream && s.audio.stats.system);
    assert.equal(internal.audio.stats.system.in, 25, '25 pacotes medidos na entrada do servidor');
    assert.equal(internal.audio.stats.system.out, 25, '25 repassados');
    assert.deepEqual(stream.server.audio.system.dropped, { age: 0, window: 0, undeclared: 0, rate: 0, invalid: 0 });
    assert.deepEqual(stream.viewers[0].server.audio, { subscribed: true, sent: 25, droppedWindow: 0 });
    closeAll(v, p);
  });
});
