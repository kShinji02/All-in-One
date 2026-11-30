/**
 * Roteiro manual M2/M3 — o fluxo de DUAS abas: a 1ª aba do espectador só gera o link do transmissor ("Compartilhar
 * minha tela"); uma 2ª aba, aberta digitando o endereço, é o espectador independente que assiste e mede a claquete.
 *
 * Protege o comportamento que invalidou a 1ª execução do M2: o espectador reconhece o link que ele mesmo gerou como
 * a PRÓPRIA transmissão (marca de dono por aba, em `sessionStorage`) e, de propósito, não a assina nem toca o próprio
 * áudio. Uma aba nova tem outra marca e assiste normalmente, com o áudio, e as métricas da claquete chegam ao painel.
 *
 * Pela captura REAL de aba (Edge, `--auto-select-tab-capture-source-by-title`), com o link exato da 1ª aba e a caixa
 * "Medir claquete" marcada pela interface (sem `?claquete`). NÃO substitui o teste manual (ninguém escolhe no
 * diálogo; a saída de som é o fim do grafo do Web Audio).
 * Rodar: node --test poc/screenshare-ws/e2e/independent-viewer.e2e.mjs   (≈ 60 s; precisa do Microsoft Edge)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { openPage, SILENT, silentPagesActive, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';

const room = `indep-${Date.now().toString(36)}`;
let server;
let base;
let link;
const pages = {};
let panelP95 = null;
const panel = async () => (await fetch(`${base}/poc-api/painel/estado`)).json();
const streamOf = (snap) => snap.rooms.flatMap((r) => r.streams).find((s) => s.name === 'Claquete M2');

before(async () => {
  // POC_PACED=0: sem a D6 (c), para a comparação A/B
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, pacedFragments: process.env.POC_PACED !== '0' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(undefined, { muteAudio: false, extraFlags: ['--autoplay-policy=no-user-gesture-required', '--auto-select-tab-capture-source-by-title=Claquete', '--enable-features=AutoSelectTabCaptureSourceByTitle'] });
  // Aba 1: só gera o link, pelo botão, como no roteiro.
  pages.V1 = await openPage(`${base}/?instance_id=${room}`, 'V1');
  await waitFor(() => pages.V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1' });
  await pages.V1.eval(`document.getElementById('share').click()`);
  await waitFor(async () => /\/share#/.test(await pages.V1.eval(`document.getElementById('link').textContent`)), { label: 'link' });
  link = await pages.V1.eval(`document.getElementById('link').textContent`);
  // Aba 2: aberta à parte (outra aba = outro sessionStorage), marca "Medir claquete" pela caixa do rodapé.
  pages.V2 = await openPage(`${base}/?instance_id=${room}`, 'V2');
  await waitFor(() => pages.V2.eval('Boolean(window.__poc.publishKey)'), { label: 'V2' });
  await pages.V2.eval(`(() => { const c = document.getElementById('claquete-toggle'); if (!c.checked) c.click(); })()`);
  pages.C = await openPage(`${base}/diagnostico/claquete`, 'claquete', "Boolean(document.getElementById('play'))");
  // Modo silencioso: a claquete só toca depois que a captura começa (aí o som vai só para a captura, nunca às caixas).
  // Com POC_SILENT=0, a ordem original (a aba já toca quando a captura começa).
  if (!SILENT) await pages.C.eval(`document.getElementById('play').click()`);
  pages.T1 = await openPage(link, 'T1', "Boolean(document.getElementById('start'))");
  await pages.T1.eval(`(() => { document.getElementById('audio').checked = true; document.getElementById('name').value = 'Claquete M2'; document.getElementById('start').click(); })()`);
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

test('cada aba tem a sua marca de dono; o link leva a marca da aba que o gerou', async () => {
  const [t1, t2] = [await pages.V1.eval('window.__poc.ownerTag'), await pages.V2.eval('window.__poc.ownerTag')];
  assert.match(link, new RegExp(`&owner=${t1}(&|$)`));
  assert.notEqual(t1, t2, 'abas diferentes, marcas diferentes');
  await waitFor(() => pages.V2.eval(`[...window.__poc.tiles.values()].some((t) => t.meta.name === 'Claquete M2')`), { label: 'cartão em V2' });
  const own = await pages.V1.eval(`[...window.__poc.tiles.values()].map((t) => ({ owner: t.meta.owner === window.__poc.ownerTag, subscribed: t.subscribed }))`);
  const other = await pages.V2.eval(`[...window.__poc.tiles.values()].map((t) => ({ owner: t.meta.owner === window.__poc.ownerTag, subscribed: t.subscribed }))`);
  console.log(`    [dono] V1 ${JSON.stringify(own)} · V2 ${JSON.stringify(other)}`);
  assert.deepEqual(own, [{ owner: true, subscribed: false }], 'a aba que gerou o link não assiste à própria transmissão (o que invalidou o 1º M2)');
  assert.deepEqual(other, [{ owner: false, subscribed: true }], 'a aba independente assiste');
});

test('o espectador independente assina vídeo E áudio, e o áudio toca', async () => {
  await waitFor(() => pages.V2.eval('(() => { const t = [...window.__poc.tiles.values()][0]; return t && window.__poc.player.isPlaying(t.id); })()'), { timeoutMs: 10_000, label: 'tocando em V2' });
  await sleep(3000);
  const st = streamOf(await panel());
  assert.ok(st, 'transmissão no painel');
  console.log(`    [servidor] assinantes ${st.server.subscribers}; áudio ${JSON.stringify(st.server.audio && { state: st.server.audio.state ?? null, keys: Object.keys(st.server.audio) })}; espectadores ${st.viewers.map((v) => JSON.stringify(v.server.audio)).join(' ')}`);
  assert.equal(st.server.subscribers, 1, 'só a aba independente');
  assert.ok(st.server.audio, 'áudio anunciado no servidor');
  assert.equal(st.viewers.length, 1);
  assert.equal(st.viewers[0].server.audio.subscribed, true);
  assert.ok(st.viewers[0].server.audio.sent > 0, 'pacotes de áudio enviados ao espectador');
  const p = await pages.V2.eval('(() => { const t = [...window.__poc.tiles.values()][0]; const s = window.__poc.player.stats(t.id); return { state: window.__poc.player.state, s }; })()');
  console.log(`    [V2] player ${p.state}; ${JSON.stringify(p.s)}`);
  assert.equal(p.state, 'running');
  // (vazão do vídeo: a captura de aba só entrega quadros quando a imagem muda, e a claquete muda a cada 2 s; a vazão
  // com a cadência ligada é conferida no e2e audio-capture, com fonte sintética em movimento)
  // a aba que gerou o link não recebe nada da própria transmissão
  assert.equal(await pages.V1.eval(`[...window.__poc.tiles.values()][0].stats.decoded ?? 0`), 0);
  // D6 (c) pelo navegador real, nos dois sentidos: transmissor → servidor (remontado) e servidor → espectador
  const up = await pages.T1.eval('window.__poc.session.stats.fragments ?? 0');
  const srv = [...server.rooms.get(room).streams.values()][0].stats;
  const down = await pages.V2.eval('({ ...window.__poc.fragmentStats })');
  console.log(`    [pedaços] subida ${up} pedaços → ${srv.fragmentedIn ?? 0} quadros remontados, ${srv.fragmentsDiscarded ?? 0} descartados · descida ${down.pieces} pedaços → ${down.frames} quadros, ${down.discarded} descartados`);
  assert.equal(srv.fragmentsDiscarded ?? 0, 0);
  assert.equal(down.discarded, 0);
  // Pedaços só aparecem com quadros > 16 KB (na claquete, raros): aqui se confere o acordo dos dois lados. O uso
  // real dos pedaços no navegador, nos dois sentidos, é medido em `e2e/fragments.e2e.mjs` (quadros grandes).
  const agreed = { publisher: await pages.T1.eval('window.__poc.session.fragments'), viewer: [...server.rooms.get(room).viewers].map((v) => v.caps?.frag === true) };
  if (process.env.POC_PACED !== '0') assert.deepEqual(agreed, { publisher: true, viewer: [true, true] }, 'D6 (c) combinada com o transmissor e os dois espectadores');
  else assert.ok(!agreed.publisher && up === 0 && down.pieces === 0, 'sem a D6 (c): nenhum pedaço');
});

test('as métricas da claquete do espectador independente aparecem no painel (critério do M2)', async () => {
  let v = null;
  await waitFor(async () => {
    const st = streamOf(await panel());
    v = st?.viewers?.[0]?.client ?? null;
    return v && v.claquetePairs >= 8;
  }, { timeoutMs: 45_000, intervalMs: 1000, label: 'claquetePairs ≥ 8 no painel' });
  console.log(`    [painel] claquetePairs ${v.claquetePairs}; claqueteP50Ms ${v.claqueteP50Ms}; claqueteAbsP95Ms ${v.claqueteAbsP95Ms}; audioPlayer ${v.audioPlayer}; D ${v.audioDelayMs} ms; cortes ${v.audioUnderruns}; A/V |p95| ${v.avSyncAbsP95Ms} ms`);
  assert.ok(Number.isFinite(v.claqueteAbsP95Ms), 'claqueteAbsP95Ms presente');
  assert.equal(v.audioPlayer, 'running');
  panelP95 = v.claqueteAbsP95Ms;
});

test('claquete do espectador independente: critério do M2 claqueteAbsP95Ms ≤ 80 ms', { skip: SILENT && 'exige POC_SILENT=0: em modo silencioso a aba-fonte toca num destino virtual do Chromium (relógio irregular) e o tempo da claquete real deixa de ser comparável; ver MODO-SILENCIOSO.md' }, () => {
  // Sem afrouxar: o critério do roteiro (rede real) é ≤ 80 ms; a meta local do plano (≤ 40) fica no real-capture.
  assert.ok(panelP95 <= 80, `claqueteAbsP95Ms ${panelP95}`);
});
