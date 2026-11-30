/**
 * Phase D · D2 — o detector do C7 no NAVEGADOR REAL (Edge sem janela), com sinais conhecidos.
 * Os tons são gerados por osciladores (Web Audio) e entram numa trilha (MediaStreamDestination) que passa pelo MESMO
 * caminho da captura: MediaStreamTrackProcessor → janelas de 100 ms → Goertzel → veredito. Também verifica que o
 * resultado é gravado pelo servidor (POST /poc-api/d0/resultado).
 *
 * Isto valida a FERRAMENTA, não o isolamento: o isolamento do áudio de janela só se mede com uma captura real
 * (diálogo do navegador, escolha humana) — continua sendo um teste manual.
 * Rodar: node --test poc/screenshare-ws/e2e/c7-detector.e2e.mjs   (≈ 40 s; precisa do Microsoft Edge)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'poc-c7-'));
process.env.POC_D0_DIR = dir;
const { createWsPocServer } = await import('../server.mjs');
const { openPage, startBrowser, stopBrowser } = await import('../stress/browser.mjs');

let server;
let page;
before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
  page = await openPage(`http://127.0.0.1:${server.address().port}/diagnostico/captura`, 'c7', 'Boolean(window.__d0tools)');
});
after(async () => {
  await page?.close();
  await stopBrowser();
  await server.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

/** Toca a mistura pedida numa trilha e roda o analisador real por 5 s. `tones`: [freq, ganho, bipes?]. */
const run = (tones, surface = 'window') => page.eval(`(async () => {
  const ctx = new AudioContext({ sampleRate: 48000 });
  await ctx.resume();
  const dest = ctx.createMediaStreamDestination();
  for (const [freq, gain, beeps] of ${JSON.stringify(tones)}) {
    const osc = ctx.createOscillator();
    osc.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.value = beeps ? 0 : gain;
    if (beeps) for (let i = 0; i < 20; i += 1) { g.gain.setValueAtTime(gain, ctx.currentTime + 0.05 + i); g.gain.setValueAtTime(0, ctx.currentTime + 0.3 + i); }
    osc.connect(g).connect(dest);
    osc.start();
  }
  const track = dest.stream.getAudioTracks()[0];
  const analysis = await window.__d0tools.analyzeTones(track, [660, 1000, 1300], { seconds: 5 });
  const verdict = window.__d0tools.classifyIsolation({ surface: ${JSON.stringify(surface)}, analysis });
  track.stop();
  await ctx.close();
  return { analysis, verdict, state: ctx.state };
})()`, true);

const summary = (r) => Object.fromEntries([660, 1000, 1300].map((f) => [f, `${r.analysis.tones[f].present ? 'P' : '-'} ${r.analysis.tones[f].levelDbfs}dBFS S/R ${r.analysis.tones[f].snrDb}`]));
const results = {};

describe('C7: detector com sinais conhecidos (navegador real)', () => {
  test('só os bipes (660 Hz) → ISOLADO', async () => {
    const r = (results.isolated = await run([[660, 0.12, true]]));
    assert.ok(r.analysis.blocks >= 45, `blocos ${r.analysis.blocks}`);
    assert.equal(r.analysis.sampleRate, 48000);
    assert.equal(r.verdict.code, 'isolated', JSON.stringify(summary(r)));
    assert.equal(r.analysis.predominantHz, 660);
  });
  test('bipes + 1000 Hz → outras janelas do mesmo navegador', async () => {
    const r = (results.same = await run([[660, 0.12, true], [1000, 0.08]]));
    assert.equal(r.verdict.code, 'same_browser', JSON.stringify(summary(r)));
  });
  test('bipes + 1000 Hz + 1300 Hz fraco (−40 dBFS) → sistema', async () => {
    const r = (results.system = await run([[660, 0.12, true], [1000, 0.08], [1300, 0.01]]));
    assert.equal(r.verdict.code, 'system', JSON.stringify(summary(r)));
  });
  test('silêncio (trilha viva, amostras nulas) → INVÁLIDO (silent)', async () => {
    const r = (results.silent = await run([[660, 0]]));
    assert.ok(r.analysis.blocks >= 45);
    assert.equal(r.verdict.code, 'silent', JSON.stringify(r.analysis));
  });
  test('trilha sem nenhuma fonte (não entrega amostras) → INVÁLIDO (no_samples)', async () => {
    const r = await run([]);
    assert.equal(r.analysis.blocks, 0);
    assert.equal(r.verdict.code, 'no_samples');
  });
  test('tons certos, mas capturando uma ABA → INVÁLIDO (wrong_surface)', async () => {
    const r = await run([[660, 0.12, true]], 'browser');
    assert.equal(r.verdict.code, 'wrong_surface');
  });
  test('o resultado é gravado pelo servidor como JSON', async () => {
    const res = await page.eval(`fetch('/poc-api/d0/resultado', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ page: 'captura', steps: { C7: ${JSON.stringify({ surface: 'window', code: results.isolated.verdict.code, tones: results.isolated.analysis })} } }) }).then((r) => r.json())`, true);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.equal(files[0], res.file);
    const saved = JSON.parse(readFileSync(path.join(dir, files[0]), 'utf8'));
    assert.equal(saved.steps.C7.code, 'isolated');
    assert.equal(saved.steps.C7.tones.tones[660].present, true);
    console.log('C7 detector (navegador):', JSON.stringify(Object.fromEntries(Object.entries(results).map(([k, r]) => [k, { code: r.verdict.code, predominantHz: r.analysis.predominantHz, rmsDbfs: r.analysis.rmsDbfs, blocks: r.analysis.blocks, ...summary(r) }]))));
  });
});
