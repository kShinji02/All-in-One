/**
 * Phase D · D3 — autoplay BLOQUEADO (matriz de testes, item 10): navegador SEM a opção de autoplay.
 * O AudioContext do espectador começa suspenso: aparece "Ativar áudio", nada toca nem se acumula antes do clique, e o
 * vídeo segue normal (sem fila, porque não há áudio tocando). Um clique de verdade (evento de mouse do navegador, que
 * conta como gesto do usuário) libera o som.
 * Rodar: node --test poc/screenshare-ws/e2e/audio-autoplay.e2e.mjs   (≈ 30 s; precisa do Microsoft Edge)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { getCdp, openPage, openViewer, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';

/** Clique de verdade (evento de mouse do navegador = gesto do usuário), não `element.click()`. */
async function realClick(page, id) {
  const box = await page.eval(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await getCdp().send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 }, page.sessionId);
}

const room = `auto-${Date.now().toString(36)}`;
let server;
const pages = {};
const state = () => pages.V1.eval(`(() => {
  const t = [...window.__poc.tiles.values()][0];
  const p = window.__poc.player;
  const s = t && p.stats(t.id);
  return { player: p.state, ctx: p.context?.state ?? null, activateVisible: !document.getElementById('audio-activate').hidden, barVisible: !document.getElementById('audio-bar').hidden,
    stateText: document.getElementById('audio-state').textContent, played: s?.sources.system?.underruns === undefined ? null : s, decodedVideo: t?.stats.decoded ?? 0, queue: t?.queue.length ?? 0, playing: t ? p.isPlaying(t.id) : false };
})()`);

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(); // SEM --autoplay-policy: o navegador bloqueia som sem gesto
  pages.V1 = await openViewer(base, room, 'V1');
  const key = await pages.V1.eval('window.__poc.publishKey');
  // O transmissor sintético precisa gerar som: no Edge sem janela a página dele também fica sem gesto, então o tom é
  // liberado com um clique de verdade nela também.
  pages.T1 = await openPage(`${base}/share?fake=1&fakeaudio=1#room=${room}&key=${key}`, 'T1');
  await pages.T1.eval(`(() => { document.getElementById('name').value = 'T1'; return true; })()`);
  await realClick(pages.T1, 'start');
  await waitFor(async () => [...server.rooms.get(room).streams.values()][0]?.audio.sources.system?.state === 'live', { timeoutMs: 15_000, label: 'transmissão com áudio' });
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await server.shutdown();
});

test('sem gesto: contexto suspenso, botão "Ativar áudio", nada toca nem se acumula; o vídeo segue sem fila', async () => {
  await sleep(3000);
  const s = await state();
  const t = [...(await pages.V1.eval('[...window.__poc.tiles.values()].map((x) => x.id)'))][0];
  const stats = await pages.V1.eval(`window.__poc.player.stats(${t})`);
  console.log(`    [sem gesto] player ${s.player}, contexto ${s.ctx}; botão visível ${s.activateVisible}; "${s.stateText}"; pacotes ${stats.packets}, escritos no worklet ${stats.sources.system?.bufferMs ?? '—'} ms; vídeo decodificado ${s.decodedVideo}`);
  assert.equal(s.player, 'suspended');
  assert.equal(s.activateVisible, true);
  assert.match(s.stateText, /toque em qualquer lugar/);
  assert.equal(s.playing, false);
  assert.ok(!stats.sources.system?.bufferMs, 'nada no buffer antes do clique');
  assert.equal(s.queue, 0, 'vídeo sem fila (não há áudio tocando)');
  assert.ok(s.decodedVideo > 30, 'vídeo seguindo');
});

test('um clique de verdade em "Ativar áudio" libera o som e o botão some', async () => {
  await realClick(pages.V1, 'audio-activate');
  await waitFor(async () => (await state()).player === 'running', { timeoutMs: 5000, label: 'áudio ativado' });
  await waitFor(async () => (await state()).playing, { timeoutMs: 5000, label: 'tocando' });
  const s = await state();
  console.log(`    [depois do clique] player ${s.player}; botão visível ${s.activateVisible}; "${s.stateText}"; tocando ${s.playing}`);
  assert.equal(s.activateVisible, false);
  assert.match(s.stateText, /Áudio ligado/);
});
