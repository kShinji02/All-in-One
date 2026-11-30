import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createPocServer, ICE_SERVERS, LIMITS, sanitizeReport } from '../server.mjs';

/* PoC (Fase A): servidor de sinalização. Nenhuma mídia passa por ele. */

let server;
let base;
const logs = [];

before(async () => {
  server = createPocServer({ publicUrl: 'https://poc.exemplo.test', discordClientId: '123', log: (line) => logs.push(line) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

describe('configuração', () => {
  test('só STUN público e gratuito; nenhum TURN ou serviço com conta', async () => {
    const { body } = await call('GET', '/poc-api/config');
    assert.deepEqual(body.iceServers, ICE_SERVERS);
    assert.ok(body.iceServers.every((s) => s.urls.every((u) => u.startsWith('stun:'))));
    assert.ok(!JSON.stringify(body).includes('turn:'));
  });
});

describe('salas e sinalização', () => {
  test('fluxo completo: espectador entra, transmissor publica com a chave, ofertas/respostas/ICE chegam', async () => {
    const room = 'i-123-gc-1-2';
    const viewer = await call('POST', `/poc-api/rooms/${room}/join`);
    assert.equal(viewer.status, 201);
    assert.match(viewer.body.peer, /^[a-f0-9]{16}$/);
    assert.match(viewer.body.publishKey, /^[a-f0-9]{32}$/);

    const pub = await call('POST', `/poc-api/rooms/${room}/publish`, { publishKey: viewer.body.publishKey });
    assert.deepEqual(pub.body, { peer: 'publisher', viewers: [viewer.body.peer] });
    const key = viewer.body.publishKey;
    // O "join" de quem chegou antes do transmissor fica guardado para ele.
    const pending = await call('GET', `/poc-api/rooms/${room}/messages?peer=publisher&key=${key}`);
    assert.deepEqual(pending.body.messages, [{ type: 'join', from: viewer.body.peer }]);

    assert.equal((await call('POST', `/poc-api/rooms/${room}/messages?peer=publisher&key=${key}`, { to: viewer.body.peer, type: 'offer', data: { sdp: 'v=0', type: 'offer' } })).status, 202);
    const toViewer = await call('GET', `/poc-api/rooms/${room}/messages?peer=${viewer.body.peer}`);
    assert.deepEqual(toViewer.body.messages, [{ type: 'offer', from: 'publisher', data: { sdp: 'v=0', type: 'offer' } }]);
    assert.deepEqual((await call('GET', `/poc-api/rooms/${room}/messages?peer=${viewer.body.peer}`)).body.messages, [], 'a fila é esvaziada ao ler');

    assert.equal((await call('POST', `/poc-api/rooms/${room}/messages?peer=${viewer.body.peer}`, { to: 'publisher', type: 'answer', data: { sdp: 'v=0', type: 'answer' } })).status, 202);
    const toPub = await call('GET', `/poc-api/rooms/${room}/messages?peer=publisher&key=${key}`);
    assert.equal(toPub.body.messages[0].type, 'answer');
  });

  test('sem a chave da sala não dá para transmitir nem ler as mensagens do transmissor', async () => {
    const room = 'sala-chave';
    const viewer = await call('POST', `/poc-api/rooms/${room}/join`);
    assert.equal((await call('POST', `/poc-api/rooms/${room}/publish`, { publishKey: 'errada' })).status, 403);
    await call('POST', `/poc-api/rooms/${room}/publish`, { publishKey: viewer.body.publishKey });
    assert.equal((await call('GET', `/poc-api/rooms/${room}/messages?peer=publisher&key=errada`)).status, 403);
  });

  test('isolamento: a chave de uma sala não vale em outra; espectador não fala com outro espectador', async () => {
    const a = await call('POST', '/poc-api/rooms/sala-a/join');
    const b = await call('POST', '/poc-api/rooms/sala-b/join');
    assert.equal((await call('POST', '/poc-api/rooms/sala-b/publish', { publishKey: a.body.publishKey })).status, 403);
    const b2 = await call('POST', '/poc-api/rooms/sala-b/join');
    assert.equal((await call('POST', `/poc-api/rooms/sala-b/messages?peer=${b.body.peer}`, { to: b2.body.peer, type: 'offer' })).status, 403);
    assert.equal((await call('GET', `/poc-api/rooms/sala-a/messages?peer=${b.body.peer}`)).status, 403, 'peer de outra sala');
  });

  test('validações: nome de sala, tipo de mensagem, corpo grande, sala cheia', async () => {
    assert.equal((await call('POST', '/poc-api/rooms/..%2F..%2Fetc/join')).status, 404);
    const v = await call('POST', '/poc-api/rooms/sala-v/join');
    assert.equal((await call('POST', `/poc-api/rooms/sala-v/messages?peer=${v.body.peer}`, { to: 'publisher', type: 'script' })).status, 400);
    const big = await fetch(`${base}/poc-api/rooms/sala-v/messages?peer=${v.body.peer}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 'publisher', type: 'ice', data: 'x'.repeat(LIMITS.maxBodyBytes) }) });
    assert.equal(big.status, 413);
    for (let i = 1; i < LIMITS.maxPeersPerRoom; i += 1) await call('POST', '/poc-api/rooms/sala-v/join');
    assert.equal((await call('POST', '/poc-api/rooms/sala-v/join')).status, 429);
  });

  test('respostas sem cache e com nosniff; rotas desconhecidas em JSON', async () => {
    const res = await call('GET', '/poc-api/nada');
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });
});

describe('relatórios de diagnóstico', () => {
  test('só campos conhecidos; IPs são mascarados; SDP e outros dados são descartados', async () => {
    const clean = sanitizeReport({
      role: 'viewer', event: 'diagnostic', inDiscord: true, candidateTypes: ['host/udp', 'srflx/udp'],
      error: 'falhou em 203.0.113.7 e 2001:db8::1', sdp: 'v=0 c=IN IP4 198.51.100.4', token: 'segredo', fps: 59.94,
    });
    assert.deepEqual(clean, { role: 'viewer', event: 'diagnostic', inDiscord: true, candidateTypes: ['host/udp', 'srflx/udp'], error: 'falhou em <ip> e <ip>', fps: 59.94 });
    await call('POST', '/poc-api/report', { role: 'viewer', event: 'x', sdp: '198.51.100.4' });
    assert.ok(logs.every((line) => !line.includes('198.51.100.4')));
  });
});

describe('participantes fantasmas', () => {
  test('espectador que parou de consultar some da sala e o transmissor recebe "leave"', async () => {
    let t = 1_000_000;
    const local = createPocServer({ now: () => t, log: () => undefined });
    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    const url = `http://127.0.0.1:${local.address().port}`;
    const req = async (method, p, body) => {
      const res = await fetch(`${url}${p}`, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    try {
      const ativo = await req('POST', '/poc-api/rooms/sala-f/join');
      const sumiu = await req('POST', '/poc-api/rooms/sala-f/join');
      const key = ativo.body.publishKey;
      await req('POST', '/poc-api/rooms/sala-f/publish', { publishKey: key });
      await req('GET', `/poc-api/rooms/sala-f/messages?peer=publisher&key=${key}`); // consome os "join"
      t += LIMITS.peerIdleMs - 1_000;
      await req('GET', `/poc-api/rooms/sala-f/messages?peer=${ativo.body.peer}`); // o ativo continua consultando
      t += 2_000;
      local.sweep();
      const { body } = await req('GET', `/poc-api/rooms/sala-f/messages?peer=publisher&key=${key}`);
      assert.deepEqual(body.messages, [{ type: 'leave', from: sumiu.body.peer }]);
      assert.equal((await req('GET', `/poc-api/rooms/sala-f/messages?peer=${sumiu.body.peer}`)).status, 403, 'removido da sala');
      const pub = await req('POST', '/poc-api/rooms/sala-f/publish', { publishKey: key });
      assert.deepEqual(pub.body.viewers, [ativo.body.peer]);
    } finally {
      local.close();
    }
  });
});
