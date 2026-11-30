/**
 * Phase D · D3/D4 — reprodução do áudio no espectador e sincronização com o vídeo, ponta a ponta, no Edge real:
 * transmissor sintético (vídeo + áudio estéreo, com "claquete": quadro branco + bipe no mesmo instante a cada 2 s) →
 * servidor real → espectador: AudioDecoder (Opus) → AudioWorklet (buffer por tempo, mixer) → saída do AudioContext.
 *
 * O Edge sem janela não tem alto-falante: a "saída" é o fim do grafo do Web Audio (o que o worklet entrega) e o
 * instante de saída é o que o navegador informa (`getOutputTimestamp`). A latência do dispositivo de som real NÃO
 * entra aqui; fica para o teste manual no Discord.
 * Rodar: node --test poc/screenshare-ws/e2e/audio-playback.e2e.mjs   (≈ 1,5 min; precisa do Microsoft Edge)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { openPage, openPublisher, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';
import { createThrottleProxy } from '../stress/throttle-proxy.mjs';

const room = `aud3-${Date.now().toString(36)}`;
let server;
let base;
let proxy;
const pages = {};
const streamOf = (name) => [...(server.rooms.get(room)?.streams.values() ?? [])].find((s) => s.name === name);
const viewerAudio = (page, name) => page.eval(`(() => {
  const t = [...window.__poc.tiles.values()].find((x) => x.meta.name === ${JSON.stringify(name)});
  if (!t) return null;
  const p = window.__poc.player;
  const s = p.stats(t.id);
  return { id: t.id, player: p.state, playing: p.isPlaying(t.id), stats: s, delay: p.delayMs(t.id), sync: t.stats.syncSink.slice(), flashes: (t.flashes ?? []).slice(), beeps: p.beeps(t.id).slice(),
    obsolete: t.stats.presentObsolete, overflow: t.stats.presentOverflow, queue: t.queue.length, decoded: t.stats.decoded, painted: t.stats.painted, row: !t.el.querySelector('.tile-audio').hidden,
    barActivate: !document.getElementById('audio-activate').hidden, echo: window.__poc.echoGuard };
})()`);
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);
/** Pares claquete: cada quadro branco com o bipe mais próximo (± 500 ms). > 0 = vídeo atrasado em relação ao som. */
function claquetePairs(flashes, beeps) {
  const out = [];
  for (const f of flashes) {
    let best = null;
    for (const b of beeps) if (Math.abs(f - b) < 500 && (best === null || Math.abs(f - b) < Math.abs(f - best))) best = b;
    if (best !== null) out.push(f - best);
  }
  return out;
}

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, pacedFragments: process.env.POC_PACED !== '0' } }); // POC_PACED=0: A/B
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
  pages.V1 = await openPage(`${base}/?instance_id=${room}&claquete=1`, 'V1');
  await waitFor(() => pages.V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1 conectado' });
  const key = await pages.V1.eval('window.__poc.publishKey');
  proxy = createThrottleProxy({ targetPort: server.address().port });
  pages.T1 = await openPublisher(`http://127.0.0.1:${await proxy.listen()}`, room, key, 'T1', '720p30', 'fake=1&fakeaudio=1&claquete=1');
  await waitFor(async () => (await viewerAudio(pages.V1, 'T1'))?.stats?.decoded > 100, { timeoutMs: 20_000, label: 'áudio decodificado no espectador' });
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await proxy?.close();
  await server.shutdown();
});

describe('D3 — reprodução básica', () => {
  test('o espectador pede o áudio, decodifica Opus e o worklet toca sem esvaziamentos; o buffer fica perto de D', async () => {
    await sleep(4000);
    const a = await viewerAudio(pages.V1, 'T1');
    const sys = a.stats.sources.system;
    const st = streamOf('T1');
    const sub = [...server.rooms.get(room).viewers][0].subs.get(st.id);
    console.log(`    [D3] caminho de saída ${a.stats.pipelineMs?.toFixed(1)} ms; player ${a.player}; pacotes ${a.stats.packets}, decodificados ${a.stats.decoded}, atrasados ${a.stats.late}, recomeços ${a.stats.resets}, ajustes ${a.stats.adjusts}; D ${a.delay} ms; buffer ${sys.bufferMs} ms; esvaziamentos ${sys.underruns}; nível de saída ${sys.level.toFixed(3)}`);
    assert.equal(sub.audio, true, 'inscrito com áudio');
    assert.equal(a.player, 'running');
    assert.equal(a.playing, true);
    assert.ok(a.row, 'controles de áudio no cartão');
    assert.equal(a.barActivate, false, 'sem "Ativar áudio" com o contexto rodando');
    assert.ok(a.stats.decoded > 200 && a.stats.decodeErrors === 0);
    assert.equal(sys.underruns, 0, 'sem esvaziamentos');
    assert.ok(sys.level > 0.001, `há sinal na saída (${sys.level}; tons de fundo baixos por causa da claquete)`);
    assert.ok(a.delay >= 60 && a.delay <= 400, `D ${a.delay}`);
    assert.ok(sys.bufferMs > 0 && sys.bufferMs <= a.delay + 200, `buffer ${sys.bufferMs} ms ≤ D + 200`);
  });

  test('mudo e volume da transmissão e mudo geral têm efeito em ≤ 300 ms (relatório do worklet a cada 200 ms); nada vaza com mudo', async () => {
    const level = async () => (await viewerAudio(pages.V1, 'T1')).stats.sources.system.level;
    const before = await level();
    await pages.V1.eval(`document.querySelector('.tile .act-mute').click()`);
    await sleep(450);
    const muted = await level();
    await pages.V1.eval(`document.querySelector('.tile .act-mute').click()`);
    await sleep(450);
    const back = await level();
    await pages.V1.eval(`document.getElementById('audio-master').click()`);
    await sleep(100);
    const masterMuted = await pages.V1.eval('window.__poc.player.master.muted');
    await pages.V1.eval(`document.getElementById('audio-master').click()`);
    console.log(`    [mudo] nível ${before.toFixed(4)} → mudo ${muted.toFixed(5)} → de volta ${back.toFixed(4)}; mudo geral aplicado: ${masterMuted}`);
    assert.ok(muted < before / 50, 'mudo zera a saída da transmissão');
    assert.ok(back > before / 2, 'desmudo volta');
    assert.equal(masterMuted, true);
  });

  test('a própria transmissão nunca toca: com a marca do dono, o espectador não pede o áudio dela', async () => {
    const tag = await pages.V1.eval('window.__poc.ownerTag');
    const key = await pages.V1.eval('window.__poc.publishKey');
    pages.OWN = await openPage(`${base}/share?fake=1&fakeaudio=1#room=${room}&key=${key}&owner=${tag}`, 'OWN');
    await pages.OWN.eval(`(() => { document.getElementById('name').value = 'Minha'; document.getElementById('start').click(); })()`);
    await waitFor(async () => streamOf('Minha')?.audio.sources.system?.state === 'live', { timeoutMs: 10_000, label: 'transmissão própria com áudio' });
    await sleep(1500);
    const st = streamOf('Minha');
    const sub = [...server.rooms.get(room).viewers][0].subs.get(st.id);
    assert.ok(!sub || sub.audio !== true, 'sem áudio da própria transmissão');
    const own = await viewerAudio(pages.V1, 'Minha');
    assert.equal(own.stats, null, 'nenhum decodificador para a própria transmissão');
  });

  test('D8 — regra anti-eco: transmitindo o áudio do sistema, as outras transmissões ficaram mudas, com aviso', async () => {
    await waitFor(() => pages.V1.eval('window.__poc.echoGuard'), { timeoutMs: 5000, label: 'regra anti-eco' });
    const a = await viewerAudio(pages.V1, 'T1');
    const note = await pages.V1.eval(`!document.getElementById('echo-note').hidden`);
    const muted = await pages.V1.eval(`window.__poc.player.streamGain(${a.id}).muted`);
    const tileNote = await pages.V1.eval(`document.querySelector('.tile .audio-note').textContent`);
    assert.equal(a.echo, true, 'regra ativa');
    assert.equal(note, true, 'aviso geral visível');
    assert.equal(muted, true, 'T1 mudo pela regra');
    assert.match(tileNote, /eco/, 'aviso no cartão');
    // O usuário reativa: a regra respeita a escolha.
    await pages.V1.eval(`document.querySelector('.tile .act-mute').click()`);
    await sleep(300);
    assert.equal(await pages.V1.eval(`window.__poc.player.streamGain(${a.id}).muted`), false);
    // A transmissão própria termina: a regra deixa de valer e o aviso some.
    await pages.OWN.eval(`document.getElementById('stop').click()`);
    await waitFor(async () => !(await pages.V1.eval('window.__poc.echoGuard')), { timeoutMs: 6000, label: 'regra anti-eco desligada' });
    assert.equal(await pages.V1.eval(`document.getElementById('echo-note').hidden`), true);
    await pages.OWN.close();
    delete pages.OWN;
  });
});

describe('D4 — sincronização', () => {
  test('claquete: quadro branco × bipe medidos no espectador; |p95| ≤ 40 ms (meta local)', async () => {
    await sleep(20_000); // ~10 claquetes
    const a = await viewerAudio(pages.V1, 'T1');
    const pairs = claquetePairs(a.flashes, a.beeps);
    const abs = pairs.map(Math.abs);
    const avs = a.sync.slice(-600);
    console.log(`    [claquete] ${pairs.length} pares (quadros brancos ${a.flashes.length}, bipes ${a.beeps.length}); diferença (vídeo − áudio) mediana ${pct(pairs, 0.5)?.toFixed(1)} ms, min ${Math.min(...pairs).toFixed(1)}, max ${Math.max(...pairs).toFixed(1)}, |p95| ${pct(abs, 0.95)?.toFixed(1)} ms · contínua (captura do quadro − captura do áudio saindo) p50 ${pct(avs, 0.5)?.toFixed(1)} / |p95| ${pct(avs.map(Math.abs), 0.95)?.toFixed(1)} ms · D ${a.delay} ms · fila: obsoletos ${a.obsolete}, excesso ${a.overflow}`);
    assert.ok(pairs.length >= 6, `pares ${pairs.length}`);
    assert.ok(pct(abs, 0.95) <= 40, `|p95| ${pct(abs, 0.95)} ms`);
    assert.ok(pct(avs.map(Math.abs), 0.95) <= 40, 'diferença contínua dentro da meta');
  });

  test('D adaptativo: fica perto do mínimo em rede local estável e o vídeo segue a ~30 fps com a fila ligada', async () => {
    const a1 = await viewerAudio(pages.V1, 'T1');
    await sleep(3000);
    const a2 = await viewerAudio(pages.V1, 'T1');
    const fps = (a2.painted - a1.painted) / 3;
    console.log(`    [D] ${a2.delay} ms; vídeo ${fps.toFixed(1)} quadros/s pintados com a fila; fila ${a2.queue}`);
    assert.ok(a2.delay <= 120, `D ${a2.delay} ms (inicial 150, mínimo 60)`);
    assert.ok(fps >= 25, `fps ${fps}`);
  });

  test('subida do transmissor limitada a 1,5 Mbps: D sobe, o áudio segue sem acumular e volta a descer depois', async () => {
    const before = await viewerAudio(pages.V1, 'T1');
    proxy.set({ upBps: 1.5e6 / 8 });
    await sleep(12_000);
    const during = await viewerAudio(pages.V1, 'T1');
    proxy.set({ upBps: Infinity });
    await sleep(15_000);
    const afterLimit = await viewerAudio(pages.V1, 'T1');
    const u = (x) => x.stats.sources.system.underruns;
    console.log(`    [rede] D ${before.delay} → ${during.delay} (limitado) → ${afterLimit.delay} ms; esvaziamentos ${u(before)} → ${u(during)} → ${u(afterLimit)}; buffer ${during.stats.sources.system.bufferMs} ms (D + 200 = ${during.delay + 200})`);
    assert.ok(during.stats.sources.system.bufferMs <= during.delay + 200, 'buffer nunca passa de D + 200 ms');
    assert.ok(afterLimit.delay <= during.delay, 'D não fica alto depois que a rede volta');
  });

  test('reconexão do transmissor: buffers esvaziados, D volta ao inicial e a sincronia é recuperada em ≤ 2 s', async () => {
    proxy.cutAll();
    await waitFor(async () => streamOf('T1')?.state === 'reconnecting', { timeoutMs: 5000, label: 'reconectando' });
    await waitFor(async () => streamOf('T1')?.state === 'live', { timeoutMs: 10_000, label: 'de volta' });
    const t0 = Date.now();
    const base0 = (await viewerAudio(pages.V1, 'T1')).sync.length;
    const back = await waitFor(async () => {
      const a = await viewerAudio(pages.V1, 'T1');
      const fresh = a.sync.slice(base0);
      return a.playing && fresh.length >= 10 && fresh.slice(-10).every((x) => Math.abs(x) <= 40);
    }, { timeoutMs: 10_000, intervalMs: 100, label: 'sincronia recuperada' }).catch(async (error) => {
      const a = await viewerAudio(pages.V1, 'T1');
      console.log(`    [reconexão:falha] tocando ${a.playing}; D ${a.delay}; amostras novas ${a.sync.length - base0}: ${JSON.stringify(a.sync.slice(base0).slice(-12).map((x) => Math.round(x)))}; stats ${JSON.stringify({ ...a.stats, sources: undefined })}; fonte ${JSON.stringify(a.stats.sources.system)}`);
      throw error;
    });
    const a = await viewerAudio(pages.V1, 'T1');
    console.log(`    [reconexão] sincronia recuperada em ${Date.now() - t0} ms depois da volta; D ${a.delay} ms; esvaziamentos ${a.stats.sources.system.underruns}`);
    assert.ok(back.ms <= 2000, `${back.ms} ms`);
  });
});
