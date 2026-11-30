/**
 * Painel de monitoramento na interface REAL: servidor da PoC, 2 transmissores (fonte sintética, WebCodecs reais),
 * 1 espectador e a página /painel, tudo no Edge sem janela, em 127.0.0.1. Um transmissor passa por um proxy local
 * para simular a queda da conexão dele.
 *
 * Rodar: node --test poc/screenshare-ws/e2e/painel.e2e.mjs   (≈ 30 s; precisa do Microsoft Edge)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { openPage, openPublisher, openViewer, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';
import { createThrottleProxy } from '../stress/throttle-proxy.mjs';

const room = `painel-${Date.now().toString(36)}`;
let server;
let base;
let proxy;
let key;
const pages = {};

const panelState = () =>
  pages.painel.eval(`(() => ({
    streams: [...document.querySelectorAll('#streams .stream')].map((el) => ({ name: el.querySelector('h3').textContent, state: el.dataset.state, text: el.textContent, paths: el.querySelectorAll('svg path').length, charts: el.querySelectorAll('svg').length })),
    alerts: [...document.querySelectorAll('#alerts li')].map((li) => li.textContent),
    server: document.getElementById('server').textContent,
    history: window.__painel.history.length,
    html: document.body.innerHTML,
  }))()`);

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser();
  pages.V1 = await openViewer(base, room, 'V1');
  key = await pages.V1.eval('window.__poc.publishKey');
  pages.T1 = await openPublisher(base, room, key, 'Ana', '720p30');
  proxy = createThrottleProxy({ targetPort: server.address().port });
  pages.T2 = await openPublisher(`http://127.0.0.1:${await proxy.listen()}`, room, key, 'Bia', '720p30');
  // O painel é aberto como na máquina do servidor: http://localhost:PORTA/painel
  pages.painel = await openPage(`http://localhost:${server.address().port}/painel`, 'painel', 'Boolean(window.__painel)');
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await proxy?.close();
  await server.shutdown();
});

describe('painel de monitoramento (Edge + WebCodecs reais)', () => {
  test('mostra as duas transmissões com métricas reais de transmissor, servidor e espectador, e os gráficos', async () => {
    const { value } = await waitFor(
      async () => {
        const s = await panelState();
        const ok = s.streams.length === 2 && s.streams.every((x) => /FPS captura · codificação · envio\s*\d/.test(x.text) && /E1/.test(x.text) && x.paths >= 4);
        return ok && s;
      },
      { timeoutMs: 20_000, intervalMs: 500, label: 'painel preenchido' },
    );
    assert.deepEqual(value.streams.map((s) => s.name).sort(), ['Ana', 'Bia']);
    for (const s of value.streams) {
      assert.ok(s.charts >= 4, `${s.name}: ${s.charts} gráficos`);
      assert.match(s.text, /1280×720 · vp8 · L1T3/);
      assert.match(s.text, /720p30/);
    }
    assert.match(value.server, /CPU .* · RAM \d+ MB · painéis abertos 1/);
    assert.ok(value.alerts.some((a) => /Nenhum alerta/.test(a)), value.alerts.join(' | '));
  });

  test('valores coerentes com a realidade: ~30 fps capturados, codificados, recebidos e decodificados; latência p95 medida', async () => {
    await sleep(3000);
    const snap = await (await fetch(`http://localhost:${server.address().port}/poc-api/painel/estado`)).json();
    const streams = snap.rooms.flatMap((r) => r.streams);
    for (const s of streams) {
      assert.ok(s.publisher.captureFps >= 25 && s.publisher.encodeFps >= 25, `${s.name}: captura ${s.publisher.captureFps}, codificação ${s.publisher.encodeFps}`);
      assert.ok(s.server.fpsIn >= 25, `${s.name}: chegada no servidor ${s.server.fpsIn}`);
      const v = s.viewers[0];
      assert.ok(v.client.decodedFps >= 25, `${s.name}: decodificado ${v.client.decodedFps}`);
      assert.ok(v.client.latencyP95Ms > 0 && v.client.latencyP95Ms < 300, `${s.name}: p95 ${v.client.latencyP95Ms}`);
      assert.ok(s.server.mbpsIn > 0.5);
    }
  });

  test('queda de um transmissor: alerta crítico de perda de sinal em segundos; depois da volta, alerta de reconexão', async () => {
    proxy.set({ refuse: true });
    proxy.cutAll();
    const loss = await waitFor(async () => (await panelState()).alerts.some((a) => /Crítico.*Bia/.test(a)), { timeoutMs: 5000, intervalMs: 200, label: 'alerta de perda' });
    assert.ok(loss.ms < 3000, `alerta em ${loss.ms} ms`);
    assert.ok((await panelState()).streams.find((s) => s.name === 'Bia').state === 'reconnecting');
    // A outra transmissão segue sem alerta próprio.
    assert.ok(!(await panelState()).alerts.some((a) => /Ana/.test(a)));
    proxy.set({ refuse: false });
    await waitFor(async () => (await panelState()).alerts.some((a) => /Bia: transmissor reconectou/.test(a)) && !(await panelState()).alerts.some((a) => /Crítico.*Bia/.test(a)), { timeoutMs: 15_000, intervalMs: 300, label: 'volta' });
  });

  test('a página do painel não contém a chave de transmissão nem tokens', async () => {
    const s = await panelState();
    assert.ok(!s.html.includes(key));
    const snap = JSON.stringify(await (await fetch(`http://localhost:${server.address().port}/poc-api/painel/estado`)).json());
    assert.ok(!snap.includes(key));
    assert.ok(!/"resume"\s*:|"publishKey"|"owner"|"key"\s*:/.test(snap), 'nenhum campo de segredo ("resumes" é só o contador de retomadas)');
    // Os tokens de retomada reais (que só os transmissores conhecem) também não aparecem em lugar nenhum.
    const tokens = await Promise.all(['T1', 'T2'].map((n) => pages[n].eval('window.__poc.session?.resume ?? null')));
    for (const token of tokens.filter(Boolean)) assert.ok(!snap.includes(token) && !s.html.includes(token));
  });
});
