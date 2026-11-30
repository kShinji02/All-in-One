/**
 * Phase D · D2/D4 — CAPTURA REAL de aba no Edge sem janela: `getDisplayMedia` de verdade (o Chromium escolhe a aba
 * pelo título, com uma opção de linha de comando só de teste: `--auto-select-tab-capture-source-by-title`), com as
 * restrições da D2, e a página `/diagnostico/claquete` (clarão + bipe no mesmo instante) como conteúdo.
 * Mede ponta a ponta, pelo caminho real de captura: formato e tratamentos aplicados pelo navegador, pacotes, e a
 * diferença quadro branco × bipe no espectador.
 *
 * NÃO substitui o teste manual: aqui ninguém escolhe no diálogo, não há janela nem tela inteira, e o navegador é
 * só o Edge; a saída de som é o fim do grafo do Web Audio (sem alto-falante).
 * Rodar: node --test poc/screenshare-ws/e2e/real-capture.e2e.mjs   (≈ 45 s; precisa do Microsoft Edge)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { openPage, SILENT, silentPagesActive, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';

const room = `real-${Date.now().toString(36)}`;
let server;
const pages = {};
let claqueteP95 = null;
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);

before(async () => {
  // POC_PACED=0: sem a D6 (c), para a comparação A/B
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, pacedFragments: process.env.POC_PACED !== '0' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(undefined, { muteAudio: false, extraFlags: ['--autoplay-policy=no-user-gesture-required', '--auto-select-tab-capture-source-by-title=Claquete', '--enable-features=AutoSelectTabCaptureSourceByTitle'] });
  pages.V1 = await openPage(`${base}/?instance_id=${room}&claquete=1`, 'V1');
  await waitFor(() => pages.V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1' });
  pages.C = await openPage(`${base}/diagnostico/claquete`, 'claquete', "Boolean(document.getElementById('play'))");
  // Modo silencioso: a claquete só toca depois que a captura começa (aí o som vai só para a captura, nunca às caixas).
  // Com POC_SILENT=0, a ordem original (a aba já toca quando a captura começa).
  if (!SILENT) await pages.C.eval(`document.getElementById('play').click()`);
  pages.T1 = await openPage(`${base}/share#room=${room}&key=${await pages.V1.eval('window.__poc.publishKey')}`, 'T1', "Boolean(document.getElementById('start'))");
  await pages.T1.eval(`(() => { document.getElementById('audio').checked = true; document.getElementById('name').value = 'Captura real'; document.getElementById('start').click(); })()`);
  await waitFor(async () => /ATIVO/.test(await pages.T1.eval(`document.getElementById('audio-status').textContent`)), { timeoutMs: 15_000, label: 'áudio real ativo' });
  if (SILENT) await pages.C.eval(`document.getElementById('play').click()`);
});
after(async () => {
  await pages.C?.close().catch(() => undefined); // a fonte do bipe fecha ANTES da captura terminar (senão voltaria às caixas)
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await server.shutdown();
});

test('modo silencioso (POC_SILENT): ativo em todas as páginas; a captura não devolve o som da aba às caixas', { skip: !SILENT && 'POC_SILENT=0: som nas caixas, de propósito' }, async () => {
  assert.equal(silentPagesActive(), true);
  for (const p of Object.values(pages)) assert.equal(await p.eval('window.__pocSilent === true'), true, `página ${p.label}`);
  const sup = await pages.T1.eval(`document.getElementById('preview').srcObject?.getAudioTracks()[0]?.getSettings().suppressLocalAudioPlayback`);
  assert.equal(sup, true, 'suppressLocalAudioPlayback na trilha capturada');
});

test('captura real de aba: estéreo, 48 kHz, tratamentos de voz desligados (aplicados pelo navegador), Opus a ~50 pacotes/s', async () => {
  await sleep(4000);
  const p = await pages.T1.eval(`(() => { const s = window.__poc.session; return { status: document.getElementById('audio-status').textContent, surface: s.audioSurface, after: s.audioPrep.after, apply: s.audioPrep.applyConstraints, packets: s.audio.stats.packets, dropped: s.audio.stats.droppedAge + s.audio.stats.droppedBuffered + s.audio.stats.droppedOffline + s.audio.stats.blocksDropped }; })()`);
  const st = [...server.rooms.get(room).streams.values()][0];
  const in0 = st.audio.stats.system.in;
  await sleep(2000);
  const pps = (st.audio.stats.system.in - in0) / 2;
  console.log(`    [real] ${p.status}; fonte ${p.surface}; trilha ${JSON.stringify(p.after)}; applyConstraints ${p.apply}; servidor ${pps} pac/s; descartes ${p.dropped}`);
  assert.equal(p.surface, 'browser');
  assert.deepEqual([p.after.channelCount, p.after.sampleRate, p.after.echoCancellation, p.after.noiseSuppression, p.after.autoGainControl], [2, 48000, false, false, false]);
  assert.ok(pps > 45 && pps < 55, `${pps} pac/s`);
  assert.equal(p.dropped, 0);
});

test('claquete pela captura real: quadro branco × bipe medidos no espectador', async () => {
  await waitFor(() => pages.V1.eval('(() => { const t = [...window.__poc.tiles.values()][0]; return t && window.__poc.player.isPlaying(t.id); })()'), { timeoutMs: 10_000, label: 'tocando' });
  await sleep(20_000);
  const r = await pages.V1.eval(`(() => { const t = [...window.__poc.tiles.values()][0]; const p = window.__poc.player; return { flashes: (t.flashes ?? []).slice(), beeps: p.beeps(t.id).slice(), sync: t.stats.syncSink.slice(-600), D: p.delayMs(t.id), under: p.stats(t.id).underruns }; })()`);
  const pairs = [];
  for (const f of r.flashes) {
    let best = null;
    for (const b of r.beeps) if (Math.abs(f - b) < 500 && (best === null || Math.abs(f - b) < Math.abs(f - best))) best = b;
    if (best !== null) pairs.push(f - best);
  }
  console.log(`    [claquete real] ${pairs.length} pares (clarões ${r.flashes.length}, bipes ${r.beeps.length}); vídeo − áudio: mediana ${pct(pairs, 0.5)?.toFixed(1)} ms, min ${Math.min(...pairs).toFixed(1)}, max ${Math.max(...pairs).toFixed(1)}, |p95| ${pct(pairs.map(Math.abs), 0.95)?.toFixed(1)} ms · contínua |p95| ${pct(r.sync.map(Math.abs), 0.95)?.toFixed(1)} ms · D ${r.D} ms · cortes ${r.under}`);
  assert.ok(pairs.length >= 5, `pares ${pairs.length}`); // o bipe atravessa a captura real até o espectador (vale nos dois modos)
  claqueteP95 = pct(pairs.map(Math.abs), 0.95);
});

test('claquete pela captura real: meta local do plano |p95| ≤ 40 ms', { skip: SILENT && 'exige POC_SILENT=0: em modo silencioso a aba-fonte toca num destino virtual do Chromium (relógio irregular) e o tempo da claquete real deixa de ser comparável; ver MODO-SILENCIOSO.md' }, () => {
  assert.ok(claqueteP95 <= 40, `meta local do plano: |p95| ≤ 40 ms (${claqueteP95})`);
});
