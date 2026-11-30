/**
 * Phase D · ID1–ID3 — identidade na interface real (Edge sem janela), com o SDK do Discord SIMULADO no espectador
 * (`?mock`) e o Discord simulado no servidor (nenhuma chamada real). O fluxo no cliente do Discord de verdade (consentimento,
 * segredo do app de teste) fica para o teste manual.
 * Rodar: node --test poc/screenshare-ws/e2e/identity.e2e.mjs   (≈ 25 s; precisa do Microsoft Edge)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { openPage, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';

const APP = '123456789012345678';
const room = `ide-${Date.now().toString(36)}`;
const user = { id: '80351110224678912', username: 'teste', global_name: 'Pessoa Teste', avatar: null };
async function fakeDiscord(url, init = {}) {
  const reply = (status, body) => ({ status, headers: { get: () => null }, json: async () => body });
  if (String(url).endsWith('/oauth2/token')) return new URLSearchParams(String(init.body)).get('code') === 'mockcode-000001' ? reply(200, { access_token: 'tok-teste' }) : reply(400, {});
  if (String(url).endsWith('/v10/oauth2/@me')) return init.headers?.Authorization === 'Bearer tok-teste' ? reply(200, { application: { id: APP }, scopes: ['identify'], user }) : reply(401, {});
  return reply(404, {});
}
let server;
let base;
const pages = {};

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: APP, discordClientSecret: 'segredo-de-teste', discordFetch: fakeDiscord });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser();
  pages.V1 = await openPage(`${base}/?instance_id=${room}&mock=1`, 'V1');
  await waitFor(() => pages.V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1 conectado' });
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await server.shutdown();
});

test('ID1: o espectador se identifica sozinho (authorize prompt none → código pelo WebSocket → servidor valida)', async () => {
  await waitFor(() => pages.V1.eval('Boolean(window.__poc.me)'), { timeoutMs: 8000, label: 'identificado' });
  const s = await pages.V1.eval(`({ me: window.__poc.me, text: document.getElementById('me').textContent, people: document.querySelectorAll('#participants .person').length, imgsWithSrc: [...document.querySelectorAll('#participants img')].filter((i) => i.src).length })`);
  console.log(`    [ID1] "${s.text}"; participantes na interface ${s.people}; avatares carregados de fora ${s.imgsWithSrc}`);
  assert.deepEqual(s.me, user);
  assert.match(s.text, /✓ @teste/);
  assert.equal(s.people, 2, 'lista de participantes (só interface)');
  assert.equal(s.imgsWithSrc, 0, 'fora do Discord nada é buscado no CDN');
});

test('ID2/ID3: o link de transmissão leva a autorização no fragmento; a transmissão aparece verificada, com apelido', async () => {
  await pages.V1.eval(`document.getElementById('share').click()`);
  const { value: url } = await waitFor(() => pages.V1.eval('window.__pocOpened?.[0] ?? null'), { timeoutMs: 5000, label: 'link aberto' });
  assert.match(url, /\/share#room=.+&key=[0-9a-f]+&owner=\w+&grant=[0-9a-f]{32}$/);
  assert.ok(!url.split('#')[0].includes('grant'), 'a autorização não vai na parte da URL que sai do navegador');
  const local = url.replace(/^https?:\/\/[^/]+/, base).replace('/share#', '/share?fake=1#');
  pages.T1 = await openPage(local, 'T1', "Boolean(document.getElementById('start'))");
  assert.ok(!(await pages.T1.eval('location.hash')).includes('grant'), 'a autorização some da barra de endereço');
  await pages.T1.eval(`(() => { document.getElementById('name').value = 'Apelido'; document.getElementById('start').click(); })()`);
  await waitFor(async () => /✓ @teste/.test(await pages.T1.eval(`document.getElementById('identity').textContent`)), { timeoutMs: 8000, label: 'transmissor verificado' });
  await waitFor(async () => (await pages.V1.eval(`[...document.querySelectorAll('.tile .tile-verified')].map((x) => x.textContent).join('|')`)).includes('✓ @teste'), { timeoutMs: 5000, label: 'cartão verificado' });
  const tile = await pages.V1.eval(`(() => { const t = document.querySelector('.tile'); return { name: t.querySelector('.tile-name').textContent, badge: t.querySelector('.tile-verified').textContent }; })()`);
  console.log(`    [ID3] cartão: "${tile.name}" ${tile.badge}`);
  assert.equal(tile.name, 'Apelido');
});

test('ID3: transmissão sem autorização aparece "não verificado"', async () => {
  const key = await pages.V1.eval('window.__poc.publishKey');
  pages.T2 = await openPage(`${base}/share?fake=1#room=${room}&key=${key}`, 'T2', "Boolean(document.getElementById('start'))");
  await pages.T2.eval(`(() => { document.getElementById('name').value = 'Sem Discord'; document.getElementById('start').click(); })()`);
  await waitFor(async () => (await pages.V1.eval(`[...document.querySelectorAll('.tile')].some((t) => t.querySelector('.tile-name').textContent === 'Sem Discord' && t.querySelector('.tile-verified').textContent === 'não verificado')`)), { timeoutMs: 8000, label: 'cartão não verificado' });
  assert.match(await pages.T2.eval(`document.getElementById('identity').textContent`), /Não verificado/);
});

test('a transmissão sem identidade segue normal (nunca depende do Discord)', async () => {
  // A transmissão aberta pelo link DESTE espectador é a própria tela: não é assistida por padrão (economiza banda).
  const q = `[...window.__poc.tiles.values()].filter((t) => t.meta.owner !== window.__poc.ownerTag).map((t) => ({ name: t.meta.name, decoded: t.stats.decoded }))`;
  const s = await pages.V1.eval(q);
  await sleep(1000);
  const s2 = await pages.V1.eval(q);
  assert.ok(s2.length >= 1);
  for (const t of s2) assert.ok(t.decoded > (s.find((x) => x.name === t.name)?.decoded ?? 0), `${t.name} decodificando`);
});
