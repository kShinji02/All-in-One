import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIdentity, pickUser } from '../identity.mjs';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { sendHello, splitHello } from './hello.mjs';

/*
 * Phase D · ID1/ID2 — identidade Discord (plano, 12.5), com o Discord SIMULADO (nenhuma chamada real).
 */
const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'node_modules', 'noop.js'));
const { WebSocket } = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP = '123456789012345678';
const SECRET = 'segredo-de-teste-nao-real';
const USERS = {
  'code-ana-0001': { token: 'tok-ana', app: APP, scopes: ['identify'], user: { id: '80351110224678912', username: 'ana', global_name: 'Ana', avatar: 'a'.repeat(32) } },
  'code-ana-0002': { token: 'tok-ana2', app: APP, scopes: ['identify'], user: { id: '80351110224678912', username: 'ana', global_name: 'Ana Nova', avatar: 'b'.repeat(32) } },
  'code-bia-0001': { token: 'tok-bia', app: APP, scopes: ['identify'], user: { id: '80351110224678999', username: 'bia', global_name: null, avatar: null } },
  'code-outro-app': { token: 'tok-outro', app: '999999999999999999', scopes: ['identify'], user: { id: '1', username: 'x' } },
  'code-sem-escopo': { token: 'tok-sem', app: APP, scopes: ['guilds'], user: { id: '2', username: 'y' } },
};
let discordMode = 'ok'; // 'ok' | '500' | '429' | 'down'
const calls = [];
async function fakeDiscord(url, init = {}) {
  calls.push({ url: String(url), body: init.body ? String(init.body) : null, auth: init.headers?.Authorization ?? null });
  if (discordMode === 'down') throw Object.assign(new Error('offline'), { name: 'TypeError' });
  const reply = (status, body, headers = {}) => ({ status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, json: async () => body });
  if (discordMode === '500') return reply(503, { message: 'indisponível' });
  if (discordMode === '429') return reply(429, { message: 'calma' }, { 'retry-after': '1.5' });
  if (String(url).endsWith('/oauth2/token')) {
    const code = new URLSearchParams(String(init.body)).get('code');
    const u = USERS[code];
    return u ? reply(200, { access_token: u.token, token_type: 'Bearer', scope: u.scopes.join(' ') }) : reply(400, { error: 'invalid_grant' });
  }
  if (String(url).endsWith('/v10/oauth2/@me')) {
    const u = Object.values(USERS).find((x) => `Bearer ${x.token}` === init.headers?.Authorization);
    return u ? reply(200, { application: { id: u.app }, scopes: u.scopes, user: u.user, expires: '2099-01-01T00:00:00Z' }) : reply(401, { message: '401' });
  }
  return reply(404, {});
}

describe('módulo de identidade (puro, Discord simulado)', () => {
  test('troca o código, valida em /oauth2/@me e devolve só id, username, global_name e avatar', async () => {
    const id = createIdentity({ clientId: APP, clientSecret: SECRET, fetchImpl: fakeDiscord });
    const { user, accessToken } = await id.exchange('code-ana-0001');
    assert.deepEqual(user, { id: '80351110224678912', username: 'ana', global_name: 'Ana', avatar: 'a'.repeat(32) });
    assert.equal(accessToken, 'tok-ana');
    assert.ok(calls.some((c) => c.url === 'https://discord.com/api/oauth2/token' && /client_secret=/.test(c.body) && /grant_type=authorization_code/.test(c.body)));
  });

  test('token de OUTRA aplicação, sem o escopo identify, código inválido ou sem segredo → recusado', async () => {
    const id = createIdentity({ clientId: APP, clientSecret: SECRET, fetchImpl: fakeDiscord });
    await assert.rejects(id.exchange('code-outro-app'), { reason: 'wrong_application' });
    await assert.rejects(id.exchange('code-sem-escopo'), { reason: 'missing_scope' });
    await assert.rejects(id.exchange('code-inexistente'), { reason: 'code_rejected' });
    await assert.rejects(id.exchange('a b<script>'), { reason: 'invalid_code' });
    await assert.rejects(createIdentity({ clientId: APP, clientSecret: null, fetchImpl: fakeDiscord }).exchange('code-ana-0001'), { reason: 'identity_disabled' });
  });

  test('Discord fora do ar, com erro 5xx ou limitando (429, com o tempo de espera)', async () => {
    const id = createIdentity({ clientId: APP, clientSecret: SECRET, fetchImpl: fakeDiscord });
    for (const [mode, reason] of [['down', 'discord_unreachable'], ['500', 'discord_unavailable'], ['429', 'discord_rate_limited']]) {
      discordMode = mode;
      await assert.rejects(id.exchange('code-ana-0001'), (e) => e.reason === reason && (mode !== '429' || e.retryAfterMs === 1500));
    }
    discordMode = 'ok';
  });

  test('autorização de uso único: 128 bits, presa à sala, expira em 60 s; reutilizada, de outra sala, vencida ou inventada → recusada', () => {
    let t = 1_000_000;
    const id = createIdentity({ clientId: APP, clientSecret: SECRET, fetchImpl: fakeDiscord, now: () => t });
    const user = pickUser(USERS['code-ana-0001'].user);
    const g = id.createGrant('sala-a', user);
    assert.match(g.token, /^[0-9a-f]{32}$/);
    assert.deepEqual(id.consumeGrant(g.token, 'sala-a'), user);
    assert.equal(id.consumeGrant(g.token, 'sala-a'), null, 'reutilizada');
    assert.equal(id.consumeGrant(id.createGrant('sala-a', user).token, 'sala-b'), null, 'outra sala');
    const late = id.createGrant('sala-a', user).token;
    t += 60_001;
    assert.equal(id.consumeGrant(late, 'sala-a'), null, 'vencida');
    assert.equal(id.consumeGrant('f'.repeat(32), 'sala-a'), null, 'inventada');
    assert.equal(id.consumeGrant('não-hex', 'sala-a'), null);
  });

  test('usuário com formato inesperado é recusado; textos de controle saem do nome', () => {
    assert.equal(pickUser({ id: 'abc', username: 'x' }), null);
    assert.equal(pickUser({ id: '1', username: 'a\u0000b', global_name: '\u0007', avatar: '../x' }).username, 'ab');
    assert.equal(pickUser({ id: '1', username: 'a', avatar: '../x' }).avatar, null);
  });
});

describe('identidade no servidor (WebSocket)', () => {
  let server;
  let base;
  const logs = [];
  before(async () => {
    server = createWsPocServer({ log: (s) => logs.push(String(s)), publicUrl: null, discordClientId: APP, discordClientSecret: SECRET, discordFetch: fakeDiscord, limits: { ...LIMITS, helloTimeoutMs: 400 } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `ws://127.0.0.1:${server.address().port}`;
  });
  after(() => server.shutdown());

  function open(params) {
    const ws = new WebSocket(`${base}/ws?${new URLSearchParams(splitHello(params).query)}`, { origin: 'http://localhost:5190' });
    if (!params.rawHello) sendHello(ws, params);
    const c = { ws, messages: [], send: (m) => ws.send(JSON.stringify(m)) };
    ws.on('message', (d, bin) => !bin && c.messages.push(JSON.parse(d.toString())));
    ws.on('error', () => undefined);
    c.closed = new Promise((r) => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
    c.next = async (type, ms = 2000) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(10)) {
        const i = c.messages.findIndex((m) => m.type === type);
        if (i >= 0) return c.messages.splice(i, 1)[0];
      }
      throw new Error(`sem ${type}`);
    };
    return c;
  }
  const lastStreams = (c) => [...c.messages].reverse().find((m) => m.type === 'streams' || m.type === 'welcome')?.streams ?? [];

  test('espectador se identifica pelo WebSocket; com a autorização, a transmissão aparece verificada', async () => {
    const v = open({ room: 'id-1', role: 'viewer' });
    const w = await v.next('welcome');
    assert.equal(w.identity, true);
    v.send({ type: 'auth', code: 'code-ana-0001' });
    const auth = await v.next('auth_result');
    assert.equal(auth.ok, true);
    assert.equal(auth.user.username, 'ana');
    v.send({ type: 'share_grant' });
    const g = await v.next('share_grant');
    assert.equal(g.ok, true);
    const p = open({ room: 'id-1', role: 'publisher', key: w.publishKey, name: 'Apelido da Ana', grant: g.grant });
    const pw = await p.next('welcome');
    assert.equal(pw.identity.username, 'ana');
    await sleep(100);
    const st = lastStreams(v).find((s) => s.id === pw.stream);
    assert.equal(st.name, 'Apelido da Ana', 'apelido');
    assert.deepEqual(st.identity, { id: '80351110224678912', username: 'ana', global_name: 'Ana', avatar: 'a'.repeat(32) });
    // A mesma autorização numa 2ª transmissão: recusada (uso único); a transmissão segue, sem verificação.
    const p2 = open({ room: 'id-1', role: 'publisher', key: w.publishKey, name: 'Ana', grant: g.grant });
    const pw2 = await p2.next('welcome');
    assert.equal(pw2.identity, null);
    assert.equal(pw2.identityError, 'grant_invalid');
    // Saiu e entrou com avatar novo: nome e avatar da transmissão atualizados, sem duplicar o cartão.
    const v2 = open({ room: 'id-1', role: 'viewer' });
    await v2.next('welcome');
    v2.send({ type: 'auth', code: 'code-ana-0002' });
    await v2.next('auth_result');
    await sleep(100);
    const updated = lastStreams(v2).filter((s) => s.id === pw.stream);
    assert.equal(updated.length, 1);
    assert.equal(updated[0].identity.avatar, 'b'.repeat(32));
    for (const c of [v, v2, p, p2]) c.ws.close();
  });

  test('a página não forja identidade: campos extras no hello são ignorados; sem autorização = "não verificado"', async () => {
    const v = open({ room: 'id-2', role: 'viewer' });
    const w = await v.next('welcome');
    const p = open({ room: 'id-2', role: 'publisher', rawHello: true });
    await once(p.ws, 'open');
    p.send({ type: 'hello', key: w.publishKey, name: '@ana', identity: { id: '80351110224678912', username: 'ana' }, user: { id: '1' } });
    const pw = await p.next('welcome');
    assert.equal(pw.identity, null);
    await sleep(100);
    assert.equal(lastStreams(v).find((s) => s.id === pw.stream).identity, null);
    v.ws.close();
    p.ws.close();
  });

  test('segredos nunca na URL: chave, retomada ou autorização na query → recusado; sem hello → derrubado', async () => {
    const v = open({ room: 'id-3', role: 'viewer' });
    const w = await v.next('welcome');
    const inQuery = new WebSocket(`${base}/ws?room=id-3&role=publisher&key=${w.publishKey}`, { origin: 'http://localhost:5190' });
    inQuery.on('error', () => undefined);
    const [code, reason] = await once(inQuery, 'close');
    assert.deepEqual([code, reason.toString()], [4000, 'secret_in_query']);
    const silent = open({ room: 'id-3', role: 'publisher', rawHello: true });
    assert.deepEqual(await silent.closed, { code: 4008, reason: 'hello_required' });
    v.ws.close();
  });

  test('espectador não identificado não recebe autorização; limites de autenticação e de autorizações por minuto', async () => {
    const v = open({ room: 'id-4', role: 'viewer' });
    await v.next('welcome');
    v.send({ type: 'share_grant' });
    assert.deepEqual(await v.next('share_grant'), { type: 'share_grant', ok: false, reason: 'not_identified' });
    v.send({ type: 'auth', code: 'code-bia-0001' });
    assert.equal((await v.next('auth_result')).ok, true);
    const results = [];
    for (let i = 0; i < 6; i += 1) {
      v.send({ type: 'share_grant' });
      results.push((await v.next('share_grant')).ok);
    }
    assert.deepEqual(results, [true, true, true, true, true, false], '5 por minuto');
    for (let i = 0; i < 6; i += 1) v.send({ type: 'auth', code: 'code-inexistente' });
    const reasons = [];
    for (let i = 0; i < 6; i += 1) reasons.push((await v.next('auth_result')).reason);
    assert.ok(reasons.includes('too_many_attempts'), JSON.stringify(reasons));
    v.ws.close();
  });

  test('Discord indisponível: a autenticação falha com motivo, e a transmissão funciona "não verificada"', async () => {
    const v = open({ room: 'id-5', role: 'viewer' });
    const w = await v.next('welcome');
    discordMode = '500';
    v.send({ type: 'auth', code: 'code-ana-0001' });
    assert.deepEqual(await v.next('auth_result'), { type: 'auth_result', ok: false, reason: 'discord_unavailable' });
    discordMode = '429';
    v.send({ type: 'auth', code: 'code-ana-0001' });
    assert.deepEqual(await v.next('auth_result'), { type: 'auth_result', ok: false, reason: 'discord_rate_limited', retryAfterMs: 1500 });
    discordMode = 'ok';
    const p = open({ room: 'id-5', role: 'publisher', key: w.publishKey, name: 'Sem Discord' });
    const pw = await p.next('welcome');
    assert.ok(pw.stream > 0);
    assert.equal(pw.identity, null);
    v.ws.close();
    p.ws.close();
  });

  test('nenhum código, token, segredo ou autorização em logs, painel ou lista de transmissões', async () => {
    const v = open({ room: 'id-6', role: 'viewer' });
    const w = await v.next('welcome');
    v.send({ type: 'auth', code: 'code-ana-0001' });
    await v.next('auth_result');
    v.send({ type: 'share_grant' });
    const g = await v.next('share_grant');
    const p = open({ room: 'id-6', role: 'publisher', key: w.publishKey, grant: g.grant });
    await p.next('welcome');
    await sleep(100);
    const snap = JSON.stringify(server.monitor.tick());
    const streams = JSON.stringify(lastStreams(v));
    for (const secret of ['code-ana-0001', 'tok-ana', SECRET, g.grant]) {
      assert.ok(!snap.includes(secret), `painel sem ${secret}`);
      assert.ok(!streams.includes(secret), `streams sem ${secret}`);
      assert.ok(!logs.join('\n').includes(secret), `logs sem ${secret}`);
    }
    v.ws.close();
    p.ws.close();
  });
});
