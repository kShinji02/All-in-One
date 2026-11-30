import { after, before, test } from 'node:test';
import { sendHello, splitHello } from './hello.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsPocServer, LIMITS } from '../server.mjs';

/*
 * Vivacidade pela camada de rede (correção dos "93 reconectes"): um espectador numa aba oculta há muito tempo fica com
 * os temporizadores congelados (medido: ~1 por minuto) e para de mandar pings da página. O servidor manda ping do
 * PROTOCOLO e o pong (respondido pela pilha de rede, não pela página) conta como atividade. Rede caída = nem pong.
 * Valores encurtados para o teste: inatividade 400 ms, ping do protocolo a cada 100 ms.
 */
const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let server;
let base;
before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, viewerIdleMs: 400, publisherIdleMs: 400, protocolPingMs: 100, livenessCheckMs: 50 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `ws://127.0.0.1:${server.address().port}`;
});
after(() => server.shutdown());

function connect(params) {
  const ws = new WebSocket(`${base}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: 'http://localhost:5190' });
  sendHello(ws, params); // ID2: segredos do transmissor no 1º `hello`, nunca na URL
  const c = { ws, messages: [] };
  ws.on('message', (d, bin) => !bin && c.messages.push(JSON.parse(d.toString())));
  ws.on('error', () => undefined);
  c.closed = new Promise((r) => ws.on('close', () => r(Date.now())));
  return c;
}

test('espectador SEM nenhuma mensagem da página (temporizadores congelados), mas com a rede viva: continua conectado', async () => {
  const v = connect({ room: 'vivo-1', role: 'viewer' }); // o cliente ws responde pongs automaticamente, como o navegador
  await once(v.ws, 'open');
  await sleep(2000); // 5× o limite de inatividade
  assert.equal(v.ws.readyState, WebSocket.OPEN);
  v.ws.close();
});

test('rede realmente caída (nem pong volta): o espectador é derrubado por inatividade', async () => {
  const v = connect({ room: 'vivo-2', role: 'viewer' });
  await once(v.ws, 'open');
  v.ws._socket.pause(); // não lê nada: os pings do protocolo ficam sem resposta
  await sleep(1500); // > 400 ms de inatividade + verificação
  // O socket pausado nem "vê" o fim da conexão; ao retomar a leitura, o fechamento feito pelo servidor aparece.
  v.ws._socket.resume();
  const closedAt = await Promise.race([v.closed, sleep(1000).then(() => null)]);
  assert.ok(closedAt, 'o servidor derrubou a conexão sem pong');
});

test('transmissor estático (0 quadro/s) sem pings da página, mas com a rede viva: não entra em "reconectando"', async () => {
  const v = connect({ room: 'vivo-3', role: 'viewer' });
  await once(v.ws, 'open');
  await sleep(50);
  const key = v.messages.find((m) => m.type === 'welcome').publishKey;
  const p = connect({ room: 'vivo-3', role: 'publisher', key, name: 'Estatico' });
  await once(p.ws, 'open');
  await sleep(2000);
  assert.equal(p.ws.readyState, WebSocket.OPEN);
  assert.ok(!v.messages.some((m) => m.type === 'stream_state' && m.state === 'reconnecting'));
  p.ws.close(1000, 'stopped');
  v.ws.close();
});
