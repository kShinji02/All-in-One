/**
 * Segundo plano × congestionamento real, no navegador REAL com a redução de temporizadores LIGADA (como num
 * navegador comum): Edge sem janela, WebCodecs reais, fonte sintética, tudo em 127.0.0.1.
 *
 * Uma aba fica "oculta" de verdade quando outra aba é aberta na frente dela, na mesma janela
 * (document.visibilityState = 'hidden'; temporizadores a ~1/s; sem pintura). Cada espectador passa por um proxy
 * local próprio, que limita a banda DELE.
 *
 * Rodar: node --test poc/screenshare-ws/e2e/background.e2e.mjs   (≈ 2 min; precisa do Microsoft Edge)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { openPage, openPublisher, openViewer, sleep, startBrowser, stopBrowser, VIEWER_PROBE, waitFor } from '../stress/browser.mjs';
import { createThrottleProxy } from '../stress/throttle-proxy.mjs';
import { evaluateAlerts } from '../src/painel-alerts.js';

const room = `bg-${Date.now().toString(36)}`;
const Mbps = (x) => (x * 1e6) / 8;
let server;
let base;
const proxies = {};
const pages = {};
const covers = {};
const log = [];

const viewerLinks = () => Object.fromEntries([...server.rooms.get(room).viewers].map((ws) => [ws.monLabel, ws.link]));
/** E1/E2/E3 no servidor = V1/V2/V3 (abertos nessa ordem). */
const link = (v) => viewerLinks()[`E${v.slice(1)}`];
async function fps(names, ms = 3000) {
  const read = async () => Object.fromEntries(await Promise.all(names.map(async (n) => [n, (await pages[n].eval(VIEWER_PROBE)).tiles])));
  const a = await read();
  await sleep(ms);
  const b = await read();
  const out = {};
  for (const n of names) {
    out[n] = {};
    for (const t of b[n]) {
      const ta = a[n].find((x) => x.id === t.id);
      out[n][t.name] = ta ? { decodedFps: Math.round(((t.decoded - ta.decoded) * 10000) / ms) / 10, p95: t.lat.length ? [...t.lat].sort((x, y) => x - y)[Math.floor(t.lat.length * 0.95)] : null } : null;
    }
  }
  return out;
}
const publisherStats = () => Promise.all(['T1', 'T2'].map((n) => pages[n].eval('(() => { const s = window.__poc.session; return { keyframes: s.stats.keyframes, target: s.cc.target, rung: s.cc.rung.id, skippedNet: s.stats.skippedNet }; })()')));
async function hide(v) {
  covers[v] = await openPage(`${base}/?instance_id=capa-${v}`, `capa ${v}`, 'Boolean(window.__poc)', { sameContextAs: pages[v] });
  await waitFor(() => pages[v].eval("document.visibilityState === 'hidden'"), { label: `${v} oculto` });
}
async function show(v) {
  await covers[v].close();
  delete covers[v];
  await waitFor(() => pages[v].eval("document.visibilityState === 'visible'"), { label: `${v} visível` });
}

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(undefined, { realThrottling: true });
  for (const v of ['V1', 'V2', 'V3']) {
    proxies[v] = createThrottleProxy({ targetPort: server.address().port });
    pages[v] = await openViewer(`http://127.0.0.1:${await proxies[v].listen()}`, room, v);
  }
  const key = await pages.V1.eval('window.__poc.publishKey');
  pages.T1 = await openPublisher(base, room, key, 'T1', '720p30');
  pages.T2 = await openPublisher(base, room, key, 'T2', '720p30');
  await waitFor(async () => (await Promise.all(['V1', 'V2', 'V3'].map(async (v) => (await pages[v].eval(VIEWER_PROBE)).tiles.filter((t) => t.decoded > 0).length === 2))).every(Boolean), { timeoutMs: 30_000, label: 'todos decodificando' });
  await sleep(3000);
});
after(async () => {
  for (const c of Object.values(covers)) await c.close().catch(() => undefined);
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  for (const p of Object.values(proxies)) await p.close();
  await server.shutdown();
  console.log(log.map((l) => `    ${l}`).join('\n'));
});

describe('segundo plano × congestionamento real (temporizadores reduzidos de verdade)', () => {
  test('1. primeiro plano: todos a ~30 fps, teto 2, ninguém em segundo plano', async () => {
    const f = await fps(['V1', 'V2', 'V3']);
    for (const v of ['V1', 'V2', 'V3']) for (const t of ['T1', 'T2']) assert.ok(f[v][t].decodedFps >= 27, `${v}/${t}: ${f[v][t].decodedFps}`);
    for (const v of ['V1', 'V2', 'V3']) assert.deepEqual([link(v).cap, link(v).background], [2, false]);
    log.push(`primeiro plano: ${JSON.stringify(f)}`);
  });

  test('2 e 6. um espectador oculto (V2): servidor sabe que é segundo plano (não congestionamento); V1, V3 e os transmissores não mudam', async () => {
    const before = await publisherStats();
    const t0 = Date.now();
    await hide('V2');
    await waitFor(() => link('V2').background, { label: 'servidor vê segundo plano', timeoutMs: 3000 });
    const detectedMs = Date.now() - t0;
    const timer = await pages.V2.eval('(async () => { let n = 0; const id = setInterval(() => n++, 100); await new Promise((r) => setTimeout(r, 3000)); clearInterval(id); return n / 3; })()', true);
    const f = await fps(['V1', 'V2', 'V3'], 6000);
    const afterStats = await publisherStats();
    const l2 = link('V2');
    log.push(`oculto: detectado em ${detectedMs} ms; temporizador de 100 ms na aba oculta = ${timer.toFixed(1)}/s; fps ${JSON.stringify(f)}; V2 teto ${l2.cap} fila ${Math.round(l2.queueMs)} ms`);
    assert.ok(timer <= 2, `a aba está mesmo com temporizadores reduzidos (${timer}/s)`);
    for (const t of ['T1', 'T2']) {
      assert.ok(f.V1[t].decodedFps >= 27 && f.V3[t].decodedFps >= 27, `V1/V3 ${t}: ${f.V1[t].decodedFps}/${f.V3[t].decodedFps}`);
      assert.ok(f.V2[t].decodedFps >= 5 && f.V2[t].decodedFps <= 10, `V2 oculto recebe a camada base (${f.V2[t].decodedFps} fps)`);
    }
    assert.equal(l2.cap, 0);
    assert.ok(Number.isFinite(l2.queueMs) && l2.queueMs < 150, `sem fila: os ACKs seguem chegando com a aba oculta (${l2.queueMs})`);
    assert.deepEqual([link('V1').cap, link('V3').cap], [2, 2]);
    afterStats.forEach((s, i) => {
      assert.equal(s.target, before[i].target, 'bitrate dos transmissores não mudou');
      assert.ok(s.keyframes - before[i].keyframes <= 5, `sem quadros-chave extras (${s.keyframes - before[i].keyframes} em ~10 s; periódico = 1 a cada 3 s)`);
    });
    const snapshot = server.monitor.tick();
    const alerts = evaluateAlerts([snapshot]);
    assert.ok(alerts.some((a) => a.kind === 'segundo_plano' && a.viewer === 'E2'));
    assert.ok(!alerts.some((a) => a.kind === 'congestionamento' || a.kind === 'queda_fps'), JSON.stringify(alerts));
  });

  test('3. de volta ao primeiro plano: reavalia, sobe aos poucos (0 → 1 → 2) sem rajada de quadros-chave', async () => {
    const before = await publisherStats();
    const t0 = Date.now();
    await show('V2');
    const caps = [];
    while (Date.now() - t0 < 6000) {
      const c = link('V2').cap;
      if (caps.at(-1)?.cap !== c) caps.push({ ms: Date.now() - t0, cap: c });
      await sleep(50);
    }
    const f = await fps(['V1', 'V2', 'V3']);
    const afterStats = await publisherStats();
    log.push(`volta: tetos ${JSON.stringify(caps)}; fps ${JSON.stringify(f)}; quadros-chave em ~9 s: ${afterStats.map((s, i) => s.keyframes - before[i].keyframes)}`);
    assert.equal(link('V2').background, false);
    assert.deepEqual(caps.map((c) => c.cap).slice(-2), [1, 2], 'passa por 1 antes de 2');
    assert.ok(caps.at(-1).ms < 5000, `teto cheio em ${caps.at(-1).ms} ms`);
    for (const t of ['T1', 'T2']) assert.ok(f.V2[t].decodedFps >= 27, `V2/${t} recuperou: ${f.V2[t].decodedFps}`);
    afterStats.forEach((s, i) => assert.ok(s.keyframes - before[i].keyframes <= 5, `sem rajada: ${s.keyframes - before[i].keyframes} quadros-chave em ~9 s`));
  });

  test('4. rede REALMENTE limitada (visível): o controle continua detectando e só V2 é reduzido', async () => {
    proxies.V2.set({ downBps: Mbps(2) });
    await waitFor(() => link('V2').cap < 2, { label: 'congestionamento detectado', timeoutMs: 8000 });
    await sleep(4000);
    const f = await fps(['V1', 'V2', 'V3'], 4000);
    const snapshot = server.monitor.tick();
    const alerts = evaluateAlerts([snapshot]);
    log.push(`rede limitada (visível): V2 teto ${link('V2').cap}, fila ${Math.round(link('V2').queueMs)} ms; fps ${JSON.stringify(f)}; alertas ${alerts.map((a) => `${a.viewer}:${a.kind}`)}`);
    assert.equal(link('V2').background, false);
    assert.ok(link('V2').cap < 2);
    for (const t of ['T1', 'T2']) assert.ok(f.V1[t].decodedFps >= 27 && f.V3[t].decodedFps >= 27, `V1/V3 ${t} não afetados`);
    assert.ok(alerts.some((a) => a.viewer === 'E2' && a.kind === 'congestionamento'), 'painel mostra congestionamento real');
    assert.ok(!alerts.some((a) => a.kind === 'segundo_plano'));
  });

  test('5. oculto COM rede limitada: a fila real é registrada e, de volta, o teto não volta ao máximo enquanto a rede não deixa', async () => {
    proxies.V2.set({ downBps: Mbps(1) });
    await hide('V2');
    await waitFor(() => link('V2').background, { label: 'segundo plano', timeoutMs: 3000 });
    const inflight = [];
    for (let i = 0; i < 16; i += 1) {
      inflight.push(link('V2').sent - link('V2').acked);
      await sleep(500);
    }
    const sawRealQueue = Date.now() - link('V2').bgCongestedAt < 9000;
    await show('V2');
    await sleep(8000);
    const capAfter = link('V2').cap;
    const f = await fps(['V1', 'V3'], 3000);
    log.push(`oculto + 1 Mbps: em trânsito máx. ${Math.round(Math.max(...inflight) / 1024)} KB, fila real registrada=${sawRealQueue}; 8 s após voltar com a rede ainda limitada: teto ${capAfter}; V1/V3 ${JSON.stringify(f)}`);
    assert.ok(Math.max(...inflight) < 600 * 1024, 'a janela continua limitando o que fica preso no caminho');
    assert.ok(capAfter < 2, `rede ainda limitada: o teto não ficou no máximo (${capAfter})`);
    for (const t of ['T1', 'T2']) assert.ok(f.V1[t].decodedFps >= 27 && f.V3[t].decodedFps >= 27);
    // Libera a rede: recupera.
    proxies.V2.set({ downBps: Infinity });
    await waitFor(() => link('V2').cap === 2, { label: 'recuperação após liberar a rede', timeoutMs: 45_000, intervalMs: 250 });
  });
});
