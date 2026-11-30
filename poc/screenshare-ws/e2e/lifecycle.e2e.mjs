/**
 * Ciclo de vida das transmissões NA INTERFACE REAL (incidente de 2026-11-24: cartão "fantasma").
 *
 * Servidor real da PoC (com a janela de tolerância PADRÃO de 5 s), páginas reais do espectador e do
 * transmissor no Edge sem janela, WebCodecs reais, fonte sintética. Cada transmissor passa por um proxy local
 * próprio, que derruba, silencia ou bloqueia a conexão DELE. Tudo em 127.0.0.1.
 *
 * Rodar: node --test poc/screenshare-ws/e2e/          (≈ 1–2 min; precisa do Microsoft Edge)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { openPublisher, openViewer, sleep, startBrowser, stopBrowser, VIEWER_PROBE, waitFor } from '../stress/browser.mjs';
import { createThrottleProxy } from '../stress/throttle-proxy.mjs';

const GRACE = LIMITS.publisherGraceMs; // 5000: o valor real, não um atalho de teste
const room = `e2e-${Date.now().toString(36)}`;
let server;
let base;
const proxies = {};
const pages = {};

const tiles = async (page) => (await page.eval(VIEWER_PROBE)).tiles;
const tileOf = async (page, name) => (await tiles(page)).filter((t) => t.name === name);
const domTiles = (page) => page.eval("[...document.querySelectorAll('#grid .tile')].map((el) => el.querySelector('.tile-name').textContent)");
/** Alfa do pixel central do canvas do cartão (0 = imagem apagada). */
const centerAlpha = (page, name) =>
  page.eval(`(() => { const t = [...window.__poc.tiles.values()].find((x) => x.meta.name === ${JSON.stringify(name)}); const c = t?.canvas; if (!c || !c.width) return 0; return c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data[3]; })()`);
async function fps(page, names, ms = 2000) {
  const a = await tiles(page);
  await sleep(ms);
  const b = await tiles(page);
  return Object.fromEntries(names.map((n) => {
    const ta = a.find((t) => t.name === n);
    const tb = b.find((t) => t.name === n);
    return [n, ta && tb && ta.id === tb.id ? Math.round(((tb.decoded - ta.decoded) * 1000) / ms) : 0];
  }));
}
const live = async (page, name) => {
  const ts = await tileOf(page, name);
  return ts.length === 1 && ts[0].state === 'live' && ts[0].hasFrame && ts[0].decoded > 0 && ts[0];
};
/** Observa um cartão a cada 50 ms até `stop()`; registra os estados vistos e o maior "decodificado" em cada um. */
function watch(page, name) {
  const seen = [];
  let running = true;
  (async () => {
    while (running) {
      const ts = await tileOf(page, name).catch(() => []);
      const t = ts[0];
      seen.push({ at: Date.now(), count: ts.length, id: t?.id ?? null, state: t?.state ?? 'removed', hasFrame: t?.hasFrame ?? false, decoded: t?.decoded ?? null, placeholder: t?.placeholder ?? '' });
      await sleep(50);
    }
  })();
  return { seen, stop: () => (running = false) };
}

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser();
  pages.V1 = await openViewer(base, room, 'V1');
  pages.V2 = await openViewer(base, room, 'V2');
  const key = await pages.V1.eval('window.__poc.publishKey');
  for (const name of ['T1', 'T2', 'T3', 'T4']) {
    proxies[name] = createThrottleProxy({ targetPort: server.address().port });
    pages[name] = await openPublisher(`http://127.0.0.1:${await proxies[name].listen()}`, room, key, name, '720p30');
  }
  for (const v of [pages.V1, pages.V2]) await waitFor(async () => (await Promise.all(['T1', 'T2', 'T3', 'T4'].map((n) => live(v, n)))).every(Boolean), { timeoutMs: 30_000, label: '4 ao vivo' });
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  for (const p of Object.values(proxies)) await p.close();
  await server.shutdown();
});

describe('ciclo de vida das transmissões na interface (Edge + WebCodecs reais)', () => {
  test('a interface usa a janela de tolerância do servidor (5 s)', async () => {
    assert.equal(await pages.V1.eval('window.__poc.graceMs'), 5000);
  });

  test('queda temporária (< 5 s): "Reconectando…" sem imagem antiga, volta no MESMO cartão; as outras 3 seguem', async () => {
    const before = await tileOf(pages.V1, 'T2');
    const w = watch(pages.V1, 'T2');
    proxies.T2.set({ refuse: true }); // a rede "cai": as tentativas de volta são recusadas por 1,5 s
    const t0 = Date.now();
    proxies.T2.cutAll();
    const r = await waitFor(async () => (await tileOf(pages.V1, 'T2'))[0]?.state === 'reconnecting', { intervalMs: 20, label: 'reconectando' });
    assert.ok(r.ms < 500, `estado "reconectando" em ${r.ms} ms`);
    const [t] = await tileOf(pages.V1, 'T2');
    assert.equal(t.hasFrame, false, 'a imagem antiga não fica na tela');
    assert.equal(await centerAlpha(pages.V1, 'T2'), 0, 'canvas apagado');
    assert.match(t.placeholder, /Reconectando/);
    assert.equal(t.decoderState, null, 'decodificador da conexão antiga liberado');
    const others = await fps(pages.V1, ['T1', 'T3', 'T4'], 1000);
    for (const [n, f] of Object.entries(others)) assert.ok(f >= 25, `${n} continuou a ${f} fps`);
    proxies.T2.set({ refuse: false });
    const back = await waitFor(() => live(pages.V1, 'T2'), { timeoutMs: GRACE + 3000, intervalMs: 50, label: 'T2 de volta' });
    w.stop();
    const total = Date.now() - t0;
    assert.ok(total < GRACE, `voltou em ${total} ms, dentro da janela`);
    assert.equal(back.value.id, before[0].id, 'mesmo id = mesmo cartão');
    assert.deepEqual((await domTiles(pages.V1)).sort(), ['T1', 'T2', 'T3', 'T4'], 'nenhum cartão duplicado');
    // Enquanto "reconectando", nenhum quadro novo foi desenhado (nada antigo apresentado como atual).
    const rec = w.seen.filter((s) => s.state === 'reconnecting');
    assert.ok(rec.length > 0 && rec.every((s) => !s.hasFrame), 'sem imagem durante a interrupção');
    assert.equal(new Set(rec.map((s) => s.decoded)).size, 1, 'nenhum quadro decodificado enquanto reconectava');
    assert.ok(w.seen.every((s) => s.count <= 1), 'nunca dois cartões de T2');
    assert.ok(await waitFor(() => live(pages.V2, 'T2'), { timeoutMs: 5000 }), 'o outro espectador também recuperou');
  });

  test('queda silenciosa (rede some sem fechar o TCP): "Sem sinal" em ~2,5 s e "Reconectando…" em ~4 s, depois volta', async () => {
    const w = watch(pages.V1, 'T2');
    const t0 = Date.now();
    proxies.T2.set({ upBps: 0 }); // nada mais sai do transmissor, mas nenhuma conexão é fechada
    const stale = await waitFor(async () => (await tileOf(pages.V1, 'T2'))[0]?.stale === true, { timeoutMs: 6000, intervalMs: 50, label: 'sem sinal' });
    const [s] = await tileOf(pages.V1, 'T2');
    assert.equal(s.hasFrame, false, '"Sem sinal" apaga a imagem congelada');
    assert.match(s.placeholder, /Sem sinal/);
    const rec = await waitFor(async () => (await tileOf(pages.V1, 'T2'))[0]?.state === 'reconnecting', { timeoutMs: 8000, intervalMs: 50, label: 'reconectando' });
    proxies.T2.set({ upBps: Infinity });
    await waitFor(() => live(pages.V1, 'T2'), { timeoutMs: GRACE + 3000, intervalMs: 50, label: 'T2 de volta' });
    w.stop();
    console.log(`    [silenciosa] sem sinal em ${stale.ms} ms; reconectando ~${stale.ms + rec.ms} ms após o corte; de volta em ${Date.now() - t0} ms`);
    assert.ok(stale.ms < 4000, `sem sinal em ${stale.ms} ms`);
    assert.ok(w.seen.every((x) => x.count <= 1), 'nunca dois cartões');
    assert.deepEqual((await domTiles(pages.V1)).sort(), ['T1', 'T2', 'T3', 'T4']);
  });

  test('queda simultânea de todos os transmissores e reconexões rápidas: mesmos cartões, nenhum duplicado', async () => {
    const ids = Object.fromEntries((await tiles(pages.V1)).map((t) => [t.name, t.id]));
    for (let round = 0; round < 2; round += 1) {
      for (const n of ['T1', 'T2', 'T3', 'T4']) proxies[n].cutAll();
      await waitFor(async () => (await tiles(pages.V1)).every((t) => t.state === 'reconnecting' || t.state === 'live'), { intervalMs: 20 });
      for (const v of [pages.V1, pages.V2]) await waitFor(async () => (await Promise.all(['T1', 'T2', 'T3', 'T4'].map((n) => live(v, n)))).every(Boolean), { timeoutMs: GRACE + 3000, intervalMs: 50, label: `rodada ${round + 1}` });
      const now = Object.fromEntries((await tiles(pages.V1)).map((t) => [t.name, t.id]));
      assert.deepEqual(now, ids, `rodada ${round + 1}: mesmos ids`);
      assert.equal((await domTiles(pages.V1)).length, 4);
    }
  });

  test('o ESPECTADOR cai: todos os cartões mostram "Reconectando…" (sem imagem congelada) e voltam sem duplicar', async () => {
    const ids = (await tiles(pages.V2)).map((t) => t.id).sort();
    // Derruba só o socket do V2 no servidor: V2 é o espectador cujo último welcome chegou por último.
    const sockets = [...[...server.rooms.values()].find((r) => r.viewers.size === 2).viewers];
    sockets.at(-1).terminate();
    const r = await waitFor(async () => (await tiles(pages.V2)).every((t) => t.state === 'reconnecting'), { intervalMs: 20, timeoutMs: 3000, label: 'V2 reconectando' });
    assert.ok((await tiles(pages.V2)).every((t) => !t.hasFrame), 'nenhuma imagem antiga');
    await waitFor(async () => (await Promise.all(['T1', 'T2', 'T3', 'T4'].map((n) => live(pages.V2, n)))).every(Boolean), { timeoutMs: 10_000, intervalMs: 50, label: 'V2 de volta' });
    assert.deepEqual((await tiles(pages.V2)).map((t) => t.id).sort(), ids);
    assert.equal((await domTiles(pages.V2)).length, 4);
    const v1 = await fps(pages.V1, ['T1', 'T2', 'T3', 'T4'], 1000);
    for (const [n, f] of Object.entries(v1)) assert.ok(f >= 25, `V1/${n} não foi afetado: ${f} fps`);
    void r;
  });

  test('queda SEM reconexão: cartão removido depois de ~5 s, recursos liberados; as outras seguem; se voltar depois, é uma transmissão nova', async () => {
    const [old] = await tileOf(pages.V1, 'T3');
    proxies.T3.set({ refuse: true });
    const t0 = Date.now();
    proxies.T3.cutAll();
    await waitFor(async () => (await tileOf(pages.V1, 'T3'))[0]?.state === 'reconnecting', { intervalMs: 20 });
    const gone = await waitFor(async () => !(await domTiles(pages.V1)).includes('T3'), { timeoutMs: GRACE + 4000, intervalMs: 50, label: 'T3 removido' });
    const removedAt = Date.now() - t0;
    assert.ok(removedAt >= GRACE - 300 && removedAt < GRACE + 1500, `removido em ${removedAt} ms (janela ${GRACE} ms)`);
    assert.equal(await pages.V1.eval(`window.__poc.tiles.has(${old.id})`), false, 'cartão, decodificador e canvas liberados');
    assert.deepEqual((await domTiles(pages.V1)).sort(), ['T1', 'T2', 'T4']);
    const others = await fps(pages.V1, ['T1', 'T2', 'T4'], 1000);
    for (const [n, f] of Object.entries(others)) assert.ok(f >= 25, `${n} a ${f} fps`);
    proxies.T3.set({ refuse: false }); // o transmissor volta DEPOIS da janela: transmissão nova, id novo
    const back = await waitFor(() => live(pages.V1, 'T3'), { timeoutMs: 15_000, intervalMs: 100, label: 'T3 nova' });
    assert.notEqual(back.value.id, old.id, 'id antigo não é reaproveitado');
    assert.equal((await tileOf(pages.V1, 'T3')).length, 1);
    void gone;
  });

  test('transmissor fechando normalmente (Encerrar): some na hora, sem "Reconectando…"', async () => {
    const w = watch(pages.V1, 'T4');
    const t0 = Date.now();
    await pages.T4.eval("document.getElementById('stop').click()");
    await waitFor(async () => !(await domTiles(pages.V1)).includes('T4'), { timeoutMs: 3000, intervalMs: 20 });
    const ms = Date.now() - t0;
    w.stop();
    assert.ok(ms < 1000, `removido em ${ms} ms`);
    assert.ok(!w.seen.some((s) => s.state === 'reconnecting'), 'nunca mostrou "Reconectando…"');
  });

  test('transmissor fecha a ABA: tratado como encerramento (some na hora)', async () => {
    const t0 = Date.now();
    await pages.T1.close();
    await waitFor(async () => !(await domTiles(pages.V1)).includes('T1'), { timeoutMs: GRACE + 3000, intervalMs: 20 });
    const ms = Date.now() - t0;
    console.log(`    [aba fechada] removido em ${ms} ms`);
    assert.ok(ms < 1500, `removido em ${ms} ms (sem esperar a janela)`);
    assert.deepEqual((await domTiles(pages.V1)).sort(), ['T2', 'T3']);
  });
});
