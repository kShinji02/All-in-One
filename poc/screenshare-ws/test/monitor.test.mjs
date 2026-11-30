import { after, before, describe, test } from 'node:test';
import { sendHello, splitHello } from './hello.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsPocServer, FRAME_VERSION, HEADER_BYTES, LIMITS } from '../server.mjs';
import { isLocalRequest, sanitizeMetrics, PUBLISHER_METRICS } from '../monitor.mjs';
import { evaluateAlerts } from '../src/painel-alerts.js';

/* Painel de monitoramento: coleta, segurança (só local, sem segredos), SSE com carga constante e alertas. */

const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 3000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await sleep(10);
  return cond();
};

let server;
let port;
before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: 'https://poc.exemplo.test', discordClientId: null, limits: { ...LIMITS, publisherIdleMs: 60_000, viewerIdleMs: 60_000 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});
after(() => server.shutdown());

function open(params) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: 'http://localhost:5190' });
  sendHello(ws, params); // ID2: segredos do transmissor no 1º `hello`, nunca na URL
  const c = { ws, messages: [] };
  ws.on('message', (d, bin) => !bin && c.messages.push(JSON.parse(d.toString())));
  ws.on('error', () => undefined);
  c.send = (m) => ws.send(JSON.stringify(m));
  return c;
}
function get(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] }));
    });
    req.on('error', reject);
  });
}
function frame(stream, seq) {
  const b = Buffer.alloc(HEADER_BYTES + 1000);
  b[0] = FRAME_VERSION;
  b[1] = seq === 1 ? 1 : 0;
  b.writeUInt16LE(stream, 2);
  b.writeUInt32LE(seq, 4);
  b.writeDoubleLE(Date.now(), 8);
  b.writeDoubleLE(seq * 33_333, 16);
  return b;
}
async function setup(room) {
  const v = open({ room, role: 'viewer' });
  await until(() => v.messages.some((m) => m.type === 'welcome'));
  const key = v.messages.find((m) => m.type === 'welcome').publishKey;
  const p = open({ room, role: 'publisher', key, name: 'Ana', owner: 'abcdefgh1234' });
  await until(() => p.messages.some((m) => m.type === 'welcome'));
  const welcome = p.messages.find((m) => m.type === 'welcome');
  p.stream = welcome.stream;
  p.resume = welcome.resume;
  p.send({ type: 'config', config: { codec: 'vp8', codedWidth: 1280, codedHeight: 720, svc: 'L1T3' } });
  v.send({ type: 'subscribe', stream: p.stream });
  await until(() => p.messages.some((m) => m.type === 'viewers' && m.count === 1));
  return { v, p, key };
}

describe('coleta e segurança', () => {
  test('lista branca: só métricas conhecidas, números finitos e textos de lista fechada', () => {
    const out = sanitizeMetrics(PUBLISHER_METRICS, { captureFps: 29.97, sentKbps: 1e12, rung: '720p30', state: '<script>', publishKey: 'x', token: 'y', ip: '10.0.0.1', encodeFps: -5, rttMs: NaN });
    assert.deepEqual(out, { captureFps: 30, sentKbps: 200_000, rung: '720p30' });
  });

  test('snapshot junta servidor + transmissor + espectador, sem chave, token de retomada, marca de dono ou IP', async () => {
    const { v, p, key } = await setup('sala-painel-1');
    for (let i = 1; i <= 15; i += 1) p.ws.send(frame(p.stream, i));
    p.send({ type: 'metrics', m: { captureFps: 30, encodeFps: 30, sentFps: 30, sentKbps: 2400, rung: '720p30', state: 'stable', publishKey: key, resume: p.resume } });
    v.send({ type: 'metrics', m: { reconnects: 0, rttMs: 12, streams: { [p.stream]: { decodedFps: 29, latencyP95Ms: 40, level: 'excellent' }, 999: { decodedFps: 30 } } } });
    await sleep(100);
    server.monitor.tick();
    await sleep(300);
    const snap = server.monitor.tick();
    const json = JSON.stringify(snap);
    for (const secret of [key, p.resume, 'abcdefgh1234', '127.0.0.1']) assert.ok(!json.includes(secret), `vazou: ${secret}`);
    const room = snap.rooms.find((r) => r.streams.some((s) => s.name === 'Ana'));
    const stream = room.streams.find((s) => s.name === 'Ana');
    assert.equal(stream.publisher.captureFps, 30);
    assert.equal(stream.config.svc, 'L1T3');
    assert.equal(stream.viewers.length, 1);
    assert.equal(stream.viewers[0].client.decodedFps, 29);
    assert.equal(stream.viewers[0].client.latencyP95Ms, 40);
    assert.ok(!json.includes('"999"'), 'métricas de transmissão em que o espectador não está inscrito são descartadas');
    assert.equal(room.label.length <= 10, true, 'sala aparece encurtada');
    [v, p].forEach((x) => x.ws.close(1000, 'stopped'));
  });

  test('métrica ausente não é inventada: sem relatório do cliente, o campo é null', async () => {
    const { v, p } = await setup('sala-painel-2');
    const snap = server.monitor.tick();
    const stream = snap.rooms.flatMap((r) => r.streams).find((s) => s.id === p.stream && s.name === 'Ana');
    assert.equal(stream.publisher, null);
    assert.equal(stream.viewers[0].client, null);
    [v, p].forEach((x) => x.ws.close(1000, 'stopped'));
  });

  test('painel e dados só por acesso local direto: pelo túnel/proxy (Host público ou cabeçalhos da Cloudflare) = 404', async () => {
    assert.equal((await get('/poc-api/painel/estado')).status, 200);
    assert.notEqual((await get('/painel')).status, 404);
    for (const headers of [{ host: 'abc.trycloudflare.com' }, { 'cf-connecting-ip': '203.0.113.5' }, { 'x-forwarded-for': '203.0.113.5' }, { host: '1574541125493202984.discordsays.com' }]) {
      for (const p of ['/painel', '/assets/painel.js', '/poc-api/painel/estado', '/poc-api/painel/eventos']) assert.equal((await get(p, headers)).status, 404, `${p} ${JSON.stringify(headers)}`);
    }
    // As páginas da Activity continuam públicas.
    assert.equal((await get('/', { host: 'abc.trycloudflare.com' })).status, 200);
    assert.equal(isLocalRequest({ socket: { remoteAddress: '10.0.0.2' }, headers: { host: 'localhost' } }), false);
  });
});

describe('Server-Sent Events: carga constante', () => {
  test('cada painel recebe o histórico e depois um snapshot por segundo; abrir mais painéis não multiplica o trabalho do servidor', async () => {
    const streams = [];
    const open = () =>
      new Promise((resolve) => {
        const events = [];
        const req = http.get({ host: '127.0.0.1', port, path: '/poc-api/painel/eventos', headers: { host: `localhost:${port}` } }, (res) => {
          res.setEncoding('utf8');
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              events.push(buf.slice(0, i));
              buf = buf.slice(i + 2);
            }
          });
          resolve({ req, events, type: res.headers['content-type'] });
        });
        streams.push(req);
      });
    const a = await open();
    const b = await open();
    const c = await open();
    assert.match(a.type, /text\/event-stream/);
    const builds0 = server.monitor.builds;
    await sleep(3200);
    const builds = server.monitor.builds - builds0;
    assert.ok(builds >= 2 && builds <= 4, `${builds} snapshots em ~3 s com 3 painéis abertos (1 por segundo, compartilhado)`);
    for (const s of [a, b, c]) {
      assert.ok(s.events[0].startsWith('event: history'));
      assert.ok(s.events.length >= 3, `${s.events.length} eventos`);
    }
    streams.forEach((r) => r.destroy());
  });

  test('no máximo 5 painéis simultâneos', async () => {
    const reqs = [];
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push(
        await new Promise((resolve) => {
          const req = http.get({ host: '127.0.0.1', port, path: '/poc-api/painel/eventos', headers: { host: `localhost:${port}` } }, (res) => resolve(res.statusCode));
          reqs.push(req);
        }),
      );
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
    reqs.forEach((r) => r.destroy());
    await sleep(100);
  });
});

/* ------------------------------------------------------------------ */
function snap(t, { state = 'live', lastFrameAgoMs = 100, reconnections = 0, uplinkQueueMs = 10, pub = { sentFps: 30, skippedNet: 0, skippedCpu: 0 }, viewer = { linkCap: 2, decodeCap: 2, linkQueueMs: 20, linkStalled: false, client: { decodedFps: 30, stale: false }, reconnects: 0 } } = {}) {
  return {
    t,
    rooms: [{ label: 'sala', viewers: 1, streams: [{ id: 1, name: 'Ana', state, quality: { fps: 30 }, server: { lastFrameAgoMs, reconnections, uplinkQueueMs }, publisher: pub, viewers: viewer ? [{ viewer: 'E1', server: { linkCap: viewer.linkCap, decodeCap: viewer.decodeCap, linkQueueMs: viewer.linkQueueMs, linkStalled: viewer.linkStalled }, client: viewer.client, reconnects: viewer.reconnects }] : [] }] }],
  };
}
const kinds = (alerts) => alerts.map((a) => `${a.level}:${a.kind}`).sort();

describe('alertas', () => {
  test('tudo normal: nenhum alerta', () => {
    assert.deepEqual(evaluateAlerts([1, 2, 3, 4, 5].map((i) => snap(i * 1000))), []);
  });

  test('perda de sinal: reconectando, ou ao vivo sem quadros há mais de 2 s', () => {
    assert.deepEqual(kinds(evaluateAlerts([snap(1000, { state: 'reconnecting' })])), ['critical:perda_sinal']);
    assert.deepEqual(kinds(evaluateAlerts([snap(1000, { lastFrameAgoMs: 2500 })])), ['critical:perda_sinal']);
  });

  test('reconexão no último minuto (contador do servidor)', () => {
    const h = [snap(1000), snap(2000, { reconnections: 1 })];
    assert.deepEqual(kinds(evaluateAlerts(h)), ['warning:reconexao']);
  });

  test('congestionamento: fila de subida, quadros não codificados, conexão do espectador limitada ou travada', () => {
    assert.deepEqual(kinds(evaluateAlerts([snap(1000, { uplinkQueueMs: 300 })])), ['warning:congestionamento']);
    const skips = [snap(1000), snap(6000, { pub: { sentFps: 30, skippedNet: 12, skippedCpu: 0 } })];
    assert.deepEqual(kinds(evaluateAlerts(skips)), ['warning:congestionamento']);
    assert.deepEqual(kinds(evaluateAlerts([snap(1000, { viewer: { linkCap: 1, decodeCap: 2, linkQueueMs: 50, linkStalled: false, client: { decodedFps: 15 }, reconnects: 0 } })])), ['warning:congestionamento']);
    assert.deepEqual(kinds(evaluateAlerts([snap(1000, { viewer: { linkCap: 0, decodeCap: 2, linkQueueMs: null, linkStalled: true, client: null, reconnects: null } })])), ['critical:congestionamento']);
  });

  test('queda de FPS só quando sustentada (4 snapshots) e relativa ao FPS que aquele espectador deveria receber', () => {
    const low = (t, fps, cap = 2) => snap(t, { viewer: { linkCap: cap, decodeCap: 2, linkQueueMs: 20, linkStalled: false, client: { decodedFps: fps }, reconnects: 0 } });
    assert.deepEqual(kinds(evaluateAlerts([low(1, 30), low(2, 12), low(3, 30), low(4, 12)])), [], 'oscilação isolada não alerta');
    assert.deepEqual(kinds(evaluateAlerts([low(1, 12), low(2, 12), low(3, 12), low(4, 12)])), ['warning:queda_fps']);
    // Teto 1 = 15 fps esperados: 14 fps não é queda (só o aviso de conexão limitada).
    assert.deepEqual(kinds(evaluateAlerts([low(1, 14, 1), low(2, 14, 1), low(3, 14, 1), low(4, 14, 1)])), ['warning:congestionamento']);
  });

  test('sem dados do cliente, alertas que dependem deles não são avaliados (nada é presumido)', () => {
    const h = [1, 2, 3, 4].map((i) => snap(i * 1000, { pub: null, viewer: { linkCap: 2, decodeCap: 2, linkQueueMs: 20, linkStalled: false, client: null, reconnects: null } }));
    assert.deepEqual(evaluateAlerts(h), []);
  });
});
