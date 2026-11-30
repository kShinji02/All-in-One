import { after, before, describe, test } from 'node:test';
import { sendHello, splitHello } from './hello.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CC, connectionLabel, createRateController, LADDER } from '../src/cc.js';
import { createWsPocServer, FRAME_VERSION, HEADER_BYTES, LIMITS } from '../server.mjs';

/* Fase C — controle de congestionamento: controlador do transmissor (puro) e controle por espectador no servidor. */

describe('controlador do transmissor (bitrate + escada)', () => {
  const step = (cc, sig, from, to, every = 500) => {
    let last;
    for (let t = from; t <= to; t += every) last = cc.update(sig, t);
    return last;
  };

  test('começa no teto escolhido (720p30 por padrão), no bitrate máximo do degrau', () => {
    const cc = createRateController({ now: 0 });
    assert.equal(cc.rung.id, '720p30');
    assert.equal(cc.target, 2_500_000);
    assert.equal(createRateController({ ceilingId: '1080p30' }).rung.id, '1080p30');
  });

  test('congestionamento reduz aos poucos e nunca acima de 90% da vazão ENTREGUE', () => {
    const cc = createRateController({ now: 0 });
    cc.update({ queueMs: 300, throughputBps: 1_800_000 }, 500);
    assert.equal(cc.target, Math.round(1_800_000 * 0.9));
    cc.update({ queueMs: 300, throughputBps: 5_000_000 }, 1000);
    assert.equal(cc.target, Math.round(1_800_000 * 0.9 * CC.decrease), 'sem vazão limitante: −15% por passo');
  });

  test('não desce abaixo do mínimo do degrau; desce de degrau após 3 s no mínimo com a rede ENTREGANDO pouco', () => {
    const cc = createRateController({ now: 0 });
    step(cc, { netGated: true, throughputBps: 900_000 }, 500, 2000);
    assert.equal(cc.rung.id, '720p30');
    assert.equal(cc.target, LADDER[1].min);
    step(cc, { netGated: true, throughputBps: 900_000 }, 2500, 5500);
    assert.equal(cc.rung.id, '720p24', 'só baixou o FPS depois de o bitrate não bastar');
    step(cc, { netGated: true, throughputBps: 400_000 }, 6000, 30_000);
    assert.equal(cc.rung.id, '480p15', 'chega ao último degrau, não além');
  });

  test('queda total (nada entregue) NÃO baixa a resolução: é caso do ciclo de vida, não de capacidade', () => {
    const cc = createRateController({ now: 0 });
    step(cc, { netGated: true, throughputBps: 0 }, 500, 20_000);
    assert.equal(cc.rung.id, '720p30');
    step(cc, { netGated: true, throughputBps: null }, 20_500, 40_000);
    assert.equal(cc.rung.id, '720p30');
  });

  test('CPU do transmissor (descartes no codificador > 10% por 3 s) baixa um degrau mesmo com rede livre', () => {
    const cc = createRateController({ now: 0 });
    step(cc, { queueMs: 0, cpuSkipRatio: 0.3 }, 500, 3500);
    assert.equal(cc.rung.id, '720p24');
    assert.equal(cc.reason, 'cpu');
  });

  test('recuperação gradual com histerese: espera 3 s após reduzir, sobe 8% por segundo, degrau só depois de 8 s livre', () => {
    const cc = createRateController({ now: 0 });
    step(cc, { netGated: true, throughputBps: 900_000 }, 500, 6000); // → 720p24
    assert.equal(cc.rung.id, '720p24');
    const atMin = cc.target;
    // Última redução foi em t=4000 (a vazão de 0,9 Mbps limitou o alvo ao mínimo de 720p24).
    cc.update({ queueMs: 0, throughputBps: 900_000 }, 6500);
    assert.equal(cc.target, atMin, 'ainda segurando: menos de 3 s desde a última redução');
    cc.update({ queueMs: 0, throughputBps: 900_000 }, 7000);
    assert.ok(cc.target > atMin && cc.target <= atMin * CC.increase + 1, 'depois de 3 s, sobe só um passo pequeno (+8%)');
    const once = cc.target;
    cc.update({ queueMs: 0 }, 7500);
    assert.equal(cc.target, once, 'no máximo um aumento por segundo');
    step(cc, { queueMs: 0 }, 10_000, 40_000);
    assert.equal(cc.rung.id, '720p30', 'voltou ao teto');
    step(cc, { queueMs: 0 }, 40_500, 120_000);
    assert.equal(cc.rung.id, '720p30', 'nunca acima do teto escolhido');
    assert.equal(cc.target, LADDER[1].max);
  });

  test('sinais alternando a cada passo não fazem a resolução oscilar', () => {
    const cc = createRateController({ now: 0 });
    let changes = 0;
    let prev = cc.rung.id;
    for (let t = 500; t <= 60_000; t += 500) {
      cc.update(t % 1000 === 0 ? { queueMs: 300, throughputBps: 2_000_000 } : { queueMs: 0 }, t);
      if (cc.rung.id !== prev) (changes += 1), (prev = cc.rung.id);
    }
    assert.ok(changes <= 1, `${changes} trocas de degrau em 60 s`);
  });

  test('estados e rótulos', () => {
    const cc = createRateController({ now: 0 });
    assert.equal(cc.state(10_000), 'stable');
    cc.update({ queueMs: 400, throughputBps: 1_000_000 }, 10_500);
    assert.equal(cc.state(11_000), 'adapting');
    assert.equal(cc.state(20_000), 'limited', 'bitrate bem abaixo do máximo do degrau');
    assert.equal(connectionLabel({ adapting: false, limitedBy: null, fps: 30, p95: 40 }).text, 'Excelente');
    assert.equal(connectionLabel({ adapting: false, limitedBy: null, fps: 22, p95: 40 }).text, 'Estável');
    assert.equal(connectionLabel({ adapting: false, limitedBy: 'viewer', fps: 15, p95: 40 }).text, 'Conexão limitada (sua)');
    assert.equal(connectionLabel({ adapting: true, limitedBy: 'viewer', fps: 15, p95: 40 }).text, 'Adaptando qualidade');
  });
});

/* ------------------------------------------------------------------ */

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 3000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await sleep(5);
  return cond();
};

let server;
let base;
before(async () => {
  server = createWsPocServer({
    log: () => undefined,
    publicUrl: null,
    discordClientId: null,
    limits: { ...LIMITS, keyframeRequestIntervalMs: 0, publisherIdleMs: 60_000, viewerIdleMs: 60_000, linkUpAfterMs: 400, linkUpGapMs: 500, linkDownGapMs: 100, linkMinWindowBytes: 32 * 1024 },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `ws://127.0.0.1:${server.address().port}`;
});
after(() => server.shutdown());

function open(params) {
  const ws = new WebSocket(`${base}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: 'http://localhost:5190' });
  sendHello(ws, params); // ID2: segredos do transmissor no 1º `hello`, nunca na URL
  const c = { ws, messages: [], frames: [], bytes: 0 };
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      c.frames.push(data);
      c.bytes += data.length;
    } else c.messages.push(JSON.parse(data.toString()));
  });
  ws.on('error', () => undefined);
  c.send = (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  return c;
}
/** Espectador da Fase C: confirma os bytes recebidos a cada 20 ms (ou não, se `ack` for falso). */
function ccViewer(room, { ack = true } = {}) {
  const v = open({ room, role: 'viewer' });
  v.acking = ack;
  v.timer = setInterval(() => v.acking && v.send({ type: 'ack', bytes: v.bytes }), 20);
  ws_close_cleanup(v);
  return v;
}
function ws_close_cleanup(c) {
  c.ws.on('close', () => clearInterval(c.timer));
}
function frame(stream, { key = false, layer = 0, seq = 1, size = 4000, lagMs = 0 } = {}) {
  const buf = Buffer.alloc(HEADER_BYTES + size);
  buf[0] = FRAME_VERSION;
  buf[1] = (key ? 1 : 0) | (layer << 1);
  buf.writeUInt16LE(stream, 2);
  buf.writeUInt32LE(seq, 4);
  buf.writeDoubleLE(Date.now() - lagMs, 8);
  buf.writeDoubleLE(seq * 33_333, 16);
  return buf;
}
const L1T3 = [0, 2, 1, 2]; // padrão medido no Edge: K0 d2 d1 d2 d0 …
let roomSeq = 0;
async function setup(viewerOpts = [{}]) {
  const room = `cc-${(roomSeq += 1)}`;
  const viewers = viewerOpts.map((o) => (o.legacy ? open({ room, role: 'viewer' }) : ccViewer(room, o)));
  await until(() => viewers.every((v) => v.messages.some((m) => m.type === 'welcome')));
  const key = viewers[0].messages.find((m) => m.type === 'welcome').publishKey;
  const p = open({ room, role: 'publisher', key, name: 'T1' });
  await until(() => p.messages.some((m) => m.type === 'welcome'));
  p.stream = p.messages.find((m) => m.type === 'welcome').stream;
  p.send({ type: 'config', config: { codec: 'vp8', codedWidth: 1280, codedHeight: 720, svc: 'L1T3' } });
  for (const v of viewers) v.send({ type: 'subscribe', stream: p.stream });
  await until(() => p.messages.some((m) => m.type === 'viewers' && m.count === viewers.length));
  return { room, viewers, p };
}
/** Manda `n` quadros no ritmo de 30 fps, no padrão L1T3, com quadro-chave a cada 90. */
async function pump(p, n, { size = 4000, startSeq = 1, lagMs = 0 } = {}) {
  for (let i = 0; i < n; i += 1) {
    const seq = startSeq + i;
    p.ws.send(frame(p.stream, { key: (seq - 1) % 90 === 0, layer: L1T3[(seq - 1) % 4], seq, size, lagMs }));
    await sleep(33);
  }
}
const layersOf = (v) => v.frames.map((f) => (f[1] >> 1) & 3);
const lastLink = (v) => [...v.messages].reverse().find((m) => m.type === 'link');
const closeAll = (...xs) => xs.flat().forEach((x) => x.ws.close(1000, 'stopped'));

describe('controle por espectador no servidor (janela por ACK + camadas temporais)', () => {
  test('espectador que confirma rápido recebe todas as camadas; o teto dele fica em 2', async () => {
    const { viewers: [v], p } = await setup();
    await pump(p, 60);
    await until(() => v.frames.length >= 60);
    assert.equal(v.frames.length, 60);
    assert.equal(lastLink(v)?.cap, 2);
    closeAll(v, p);
  });

  test('espectador sem ACK (cliente antigo) não é afetado pelo controle', async () => {
    const { viewers: [v], p } = await setup([{ legacy: true }]);
    await pump(p, 40, { size: 20_000 });
    await until(() => v.frames.length >= 40);
    assert.equal(v.frames.length, 40);
    closeAll(v, p);
  });

  test('espectador que para de confirmar: em trânsito fica limitado à janela; teto de camadas desce; descarte respeita as camadas', async () => {
    const { viewers: [v], p } = await setup();
    await pump(p, 10, { size: 8000 });
    v.acking = false; // a rede dele "travou": nada mais é confirmado
    const before = v.frames.length;
    await pump(p, 60, { size: 8000, startSeq: 11 });
    const link = server.rooms.get([...server.rooms.keys()].at(-1)).viewers.values().next().value.link;
    const inflight = link.sent - link.acked;
    assert.ok(inflight <= 32 * 1024 * 4 + 8100, `em trânsito limitado: ${inflight} bytes`);
    assert.ok(v.frames.length - before < 20, `poucos quadros passaram: ${v.frames.length - before}`);
    assert.ok(await until(() => (lastLink(v)?.cap ?? 2) < 2), 'teto de camadas reduzido');
    // A rede volta: recupera aos poucos (histerese), sem acumular.
    v.acking = true;
    await pump(p, 100, { size: 4000, startSeq: 71 });
    assert.ok(await until(() => lastLink(v)?.cap === 2, 4000), `teto voltou a 2 (agora ${lastLink(v)?.cap})`);
    closeAll(v, p);
  });

  test('subida de nível que falha: volta só um nível e a próxima tentativa espera o dobro (sem oscilar)', async () => {
    const { room, viewers: [v], p } = await setup();
    const link = [...server.rooms.get(room).viewers][0].link;
    link.cap = 2;
    link.lastUp = Date.now() - 100; // acabou de subir para 2…
    link.lastChange = 0;
    v.acking = false; // …e não coube: nada é confirmado
    await pump(p, 20, { size: 8000 });
    assert.ok(await until(() => link.cap === 1));
    assert.equal(link.upAfter, 800, 'espera dobrada (400 → 800 ms)');
    // Enquanto o prazo de espera do servidor não vence, o teto fica em 1 mesmo com o congestionamento continuando.
    const holdUntil = link.downHoldUntil;
    const seen = [];
    const check = setInterval(() => Date.now() < holdUntil - 30 && seen.push(link.cap), 20);
    await pump(p, 25, { size: 8000, startSeq: 21 });
    clearInterval(check);
    assert.ok(seen.length > 0 && seen.every((c) => c === 1), `não desceu outro nível enquanto a fila da tentativa esvaziava (${[...new Set(seen)]})`);
    v.acking = true;
    closeAll(v, p);
  });

  test('teto 1 = só camadas 0–1 (15 fps); teto 0 = só camada 0; quadros-chave sempre passam', async () => {
    const { room, viewers: [v], p } = await setup();
    const viewerWs = [...server.rooms.get(room).viewers][0];
    viewerWs.link.cap = 1;
    viewerWs.link.lastChange = Date.now() + 60_000; // congela o teto para o teste
    await pump(p, 40);
    await until(() => v.frames.length >= 20);
    await sleep(100);
    assert.ok(!layersOf(v).includes(2), 'camada 2 não enviada');
    assert.equal(v.frames.length, 20);
    viewerWs.link.cap = 0;
    const n0 = v.frames.length;
    await pump(p, 40, { startSeq: 41 });
    await sleep(100);
    assert.deepEqual([...new Set(layersOf(v).slice(n0))], [0]);
    assert.equal(v.frames.length - n0, 10);
    closeAll(v, p);
  });

  test('um espectador lento NÃO reduz o que os outros recebem nem o bitrate do transmissor', async () => {
    const { viewers: [slow, fast], p } = await setup([{}, {}]);
    slow.acking = false;
    await pump(p, 90, { size: 8000 });
    await until(() => fast.frames.length >= 90);
    assert.equal(fast.frames.length, 90, 'o rápido recebeu tudo, todas as camadas');
    assert.ok(slow.frames.length < 40, `o lento recebeu menos (${slow.frames.length})`);
    const acks = p.messages.filter((m) => m.type === 'ack');
    assert.ok(acks.length > 0 && acks.at(-1).queueMs < 100, 'a subida do transmissor segue livre: nenhum sinal para reduzir o bitrate');
    closeAll(slow, fast, p);
  });

  test('ACK ao transmissor: bytes recebidos e atraso de fila na subida (atraso acima do mínimo recente)', async () => {
    const { viewers: [v], p } = await setup();
    await pump(p, 30, { size: 3000 });
    assert.ok(await until(() => p.messages.filter((m) => m.type === 'ack').at(-1)?.bytes === 30 * (3000 + HEADER_BYTES)));
    assert.ok(p.messages.filter((m) => m.type === 'ack').at(-1).queueMs < 50);
    await pump(p, 20, { size: 3000, startSeq: 31, lagMs: 400 }); // quadros chegando 400 ms mais atrasados
    assert.ok(await until(() => p.messages.filter((m) => m.type === 'ack').at(-1)?.queueMs >= 300), `fila medida: ${p.messages.filter((m) => m.type === 'ack').at(-1)?.queueMs} ms`);
    closeAll(v, p);
  });

  test('qualidade do transmissor chega aos espectadores (só nas mudanças); valores inválidos são ignorados', async () => {
    const { viewers: [v], p } = await setup();
    p.send({ type: 'quality', quality: { rung: '720p24', ceiling: '720p30', fps: 24, bitrate: 1_100_000, state: 'adapting', reason: 'rede' } });
    assert.ok(await until(() => v.messages.some((m) => m.type === 'streams' && m.streams[0]?.quality?.rung === '720p24')));
    const count = v.messages.filter((m) => m.type === 'streams').length;
    p.send({ type: 'quality', quality: { rung: '720p24', ceiling: '720p30', fps: 24, bitrate: 1_050_000, state: 'adapting', reason: 'rede' } });
    p.send({ type: 'quality', quality: { rung: '4k999', state: 'x' } });
    await sleep(100);
    assert.equal(v.messages.filter((m) => m.type === 'streams').length, count, 'sem nova lista para mudança só de bitrate ou valor inválido');
    closeAll(v, p);
  });

  test('CPU de decodificação de um espectador reduz só aquela transmissão para ele', async () => {
    const { room, viewers: [v], p } = await setup();
    v.send({ type: 'feedback', stream: p.stream, decodeQueue: 5 });
    await sleep(50);
    const sub = [...server.rooms.get(room).viewers][0].subs.get(p.stream);
    assert.equal(sub.decodeCap, 1);
    await pump(p, 40);
    await sleep(100);
    assert.ok(!layersOf(v).includes(2));
    closeAll(v, p);
  });
});
