/**
 * Phase D · D8 — segundo plano com áudio (matriz de testes, item 12), com a redução de temporizadores LIGADA:
 * o espectador fica oculto de verdade (outra aba na frente, na mesma janela). Esperado (plano, 5.5 e 6): o áudio
 * continua INTEIRO (o AudioContext não é limitado), o vídeo cai para 7,5 fps de propósito, e na volta a sincronia é
 * retomada sem acumular atraso.
 * Rodar: node --test poc/screenshare-ws/e2e/audio-background.e2e.mjs   (≈ 1 min; precisa do Microsoft Edge)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { openPage, openPublisher, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';

const room = `abg-${Date.now().toString(36)}`;
let server;
const pages = {};
const audio = () => pages.V1.eval(`(() => { const t = [...window.__poc.tiles.values()][0]; const p = window.__poc.player; const s = p.stats(t.id);
  return { hidden: document.visibilityState === 'hidden', decoded: s.decoded, underruns: s.underruns, late: s.late, D: s.delayMs, level: s.sources.system.level, playing: p.isPlaying(t.id), ctx: p.context.state, sync: t.stats.syncSink.splice(0), videoDecoded: t.stats.decoded }; })()`);
const serverSide = () => {
  const st = [...server.rooms.get(room).streams.values()][0];
  const v = [...server.rooms.get(room).viewers].find((x) => x.subs.has(st.id));
  return { videoOut: st.stats.out, audioOut: v.subs.get(st.id).audioStats?.out ?? 0, background: v.link.background };
};
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(undefined, { realThrottling: true, extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
  pages.V1 = await openPage(`${base}/?instance_id=${room}`, 'V1');
  await waitFor(() => pages.V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1' });
  pages.T1 = await openPublisher(base, room, await pages.V1.eval('window.__poc.publishKey'), 'T1', '720p30', 'fake=1&fakeaudio=1');
  await waitFor(async () => (await audio()).playing, { timeoutMs: 20_000, label: 'tocando' });
  await sleep(3000);
  pages.cover = { base };
});
after(async () => {
  for (const p of Object.values(pages)) await p.close?.().catch(() => undefined);
  await stopBrowser();
  await server.shutdown();
});

test('oculto: o áudio continua inteiro (50 pacotes/s, sem cortes) e o vídeo cai para ~7,5 fps; na volta, a sincronia é retomada', async () => {
  const visible = await audio();
  pages.cover = await openPage(`${pages.cover.base}/diagnostico/tom`, 'capa', 'true', { sameContextAs: pages.V1 });
  await waitFor(async () => (await audio()).hidden, { label: 'V1 oculto' });
  await sleep(4000); // o servidor percebe o segundo plano
  const a = await audio();
  const s1 = serverSide();
  await sleep(15_000);
  const b = await audio();
  const s2 = serverSide();
  const audioPps = (b.decoded - a.decoded) / 15;
  const serverAudioPps = (s2.audioOut - s1.audioOut) / 15;
  console.log(`    [oculto] contexto ${b.ctx}; áudio decodificado ${audioPps.toFixed(1)} pac/s (servidor → espectador ${serverAudioPps.toFixed(1)}/s); cortes ${a.underruns} → ${b.underruns}; nível ${b.level.toFixed(3)}; D ${b.D} ms; servidor: segundo plano ${s2.background}`);
  assert.equal(b.ctx, 'running', 'o AudioContext não foi suspenso');
  assert.ok(audioPps > 45, `áudio inteiro (${audioPps} pac/s)`);
  assert.equal(b.underruns - a.underruns, 0, 'sem cortes em segundo plano');
  assert.ok(b.level > 0.05, 'som saindo');
  assert.equal(s2.background, true);
  const videoFps = (s2.videoOut - s1.videoOut) / 15;
  console.log(`    [oculto] vídeo entregue pelo servidor: ${videoFps.toFixed(1)} quadros/s`);
  assert.ok(videoFps > 4 && videoFps < 11, `vídeo a ~7,5 fps (${videoFps})`);
  // Volta: o vídeo retoma o ritmo e a fila do relógio do áudio; a sincronia fica dentro da meta em poucos segundos.
  await pages.cover.close();
  await waitFor(async () => !(await audio()).hidden, { label: 'V1 visível' });
  await sleep(3000);
  const c = await audio();
  const syncs = c.sync.slice(-60);
  console.log(`    [volta] A/V p50 ${pct(syncs, 0.5)?.toFixed(1)} / |p95| ${pct(syncs.map(Math.abs), 0.95)?.toFixed(1)} ms; cortes ${c.underruns}; antes de ocultar ${visible.underruns}`);
  assert.ok(syncs.length > 30, 'vídeo pintando de novo');
  assert.ok(pct(syncs.map(Math.abs), 0.95) <= 40, 'sincronia retomada');
});
