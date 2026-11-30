/**
 * Phase D · D6 (c) — fragmentação cadenciada pelo NAVEGADOR real (Edge sem janela), nos dois sentidos:
 * transmissor sintético 720p30 com áudio (quadros-chave bem acima de 16 KB) → servidor (remonta) → espectador atrás de
 * um proxy a 3 Mbps (o servidor cadencia e o espectador remonta). Quadros-chave pedidos pelo espectador garantem
 * quadros grandes. Confere integridade (decodificação sem erro), contadores, fila limitada e áudio tocando.
 * Rodar: node --test poc/screenshare-ws/e2e/fragments.e2e.mjs   (≈ 40 s; precisa do Microsoft Edge)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { openPage, openPublisher, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';
import { createThrottleProxy } from '../stress/throttle-proxy.mjs';
import { lateBreakdown } from '../stress/diag-late.mjs';

const room = `frg-${Date.now().toString(36)}`;
let server;
let proxy;
const pages = {};
const stream = () => [...server.rooms.get(room).streams.values()][0];
const viewerWs = () => [...server.rooms.get(room).viewers][0];
const tile = (expr) => pages.V1.eval(`(() => { const t = [...window.__poc.tiles.values()][0]; const p = window.__poc.player; return ${expr}; })()`);

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, pacedFragments: process.env.POC_PACED !== '0' } }); // POC_PACED=0: comparação A/B
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  proxy = createThrottleProxy({ targetPort: server.address().port, downBps: 3e6 / 8 });
  await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
  pages.V1 = await openPage(`http://127.0.0.1:${await proxy.listen()}/?instance_id=${room}`, 'V1');
  await waitFor(() => pages.V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1' });
  pages.T1 = await openPublisher(base, room, await pages.V1.eval('window.__poc.publishKey'), 'T1', '720p30', 'fake=1&fakeaudio=1');
  await waitFor(() => tile('t && p.isPlaying(t.id)'), { timeoutMs: 20_000, label: 'tocando' });
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await proxy?.close();
  await server.shutdown();
});

test('pedaços nos dois sentidos, remontados sem perda; o vídeo decodifica sem erro e o áudio continua tocando', async () => {
  const d0 = await tile('({ decoded: t.stats.decoded, under: p.stats(t.id).underruns })');
  const since = await pages.V1.eval('(window.__poc.diag.enable(), performance.now())');
  const queueMax = { viewer: 0 };
  const sampler = setInterval(() => (queueMax.viewer = Math.max(queueMax.viewer, viewerWs()?.link.vqBytes ?? 0)), 50);
  for (let i = 0; i < 4; i += 1) {
    await pages.V1.eval(`window.__poc.ws.send(JSON.stringify({ type: 'keyframe', stream: [...window.__poc.tiles.values()][0].id }))`);
    await sleep(2500);
  }
  clearInterval(sampler);
  const up = await pages.T1.eval('({ fragments: window.__poc.session.stats.fragments ?? 0, keyframes: window.__poc.session.stats.keyframes, agreed: window.__poc.session.fragments })');
  const st = stream().stats;
  const link = viewerWs().link;
  const down = await pages.V1.eval('({ ...window.__poc.fragmentStats })');
  const d1 = await tile('({ decoded: t.stats.decoded, under: p.stats(t.id).underruns, errors: p.stats(t.id).decodeErrors, playing: p.isPlaying(t.id), fps: t.stats.decoded })');
  console.log(`    [subida] ${up.fragments} pedaços, ${st.fragmentedIn ?? 0} quadros remontados, ${st.fragmentsDiscarded ?? 0} descartados (${up.keyframes} quadros-chave) · [descida] servidor ${link.fragmentsSent} pedaços → espectador ${down.frames} quadros remontados, ${down.discarded} descartados; fila cadenciada máx. ${Math.round(queueMax.viewer / 1024)} KB · vídeo +${d1.decoded - d0.decoded} quadros em 10 s; áudio: cortes +${d1.under - d0.under}, erros ${d1.errors}`);
  console.log(`    [atrasos] ${JSON.stringify(await lateBreakdown(pages.V1, since))}`);
  assert.equal(up.agreed, true);
  assert.ok(up.fragments > 0 && st.fragmentedIn > 0, 'subida em pedaços, remontada no servidor');
  assert.equal(st.fragmentsDiscarded ?? 0, 0, 'nenhum quadro da subida perdido na remontagem');
  assert.ok(link.fragmentsSent > 0 && down.frames > 0, 'descida em pedaços, remontada no espectador');
  assert.equal(down.discarded, 0, 'nenhum quadro da descida perdido na remontagem');
  assert.ok(d1.decoded - d0.decoded > 100, 'o vídeo segue decodificando (remontagem íntegra)');
  assert.ok(queueMax.viewer < 2 * 1024 * 1024, 'fila cadenciada limitada');
  assert.equal(d1.errors, 0);
  assert.equal(d1.playing, true);
});
