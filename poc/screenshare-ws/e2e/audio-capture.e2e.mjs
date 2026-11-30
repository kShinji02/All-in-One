/**
 * Phase D · D2 — áudio do sistema no transmissor, ponta a ponta, com WebCodecs REAIS (Edge sem janela):
 * trilha estéreo sintética (440 Hz esquerda / 880 Hz direita) → MediaStreamTrackProcessor → AudioEncoder (Opus) →
 * pacotes v3 → servidor real → um "ouvinte de teste" (página que só DECODIFICA e mede; não é a reprodução da D3).
 *
 * A captura real (getDisplayMedia com aba/janela/tela) exige escolha humana no diálogo: fica para o teste manual.
 * Rodar: node --test poc/screenshare-ws/e2e/audio-capture.e2e.mjs   (≈ 1 min; precisa do Microsoft Edge)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { openPage, openPublisher, openViewer, sleep, startBrowser, stopBrowser, VIEWER_PROBE, waitFor } from '../stress/browser.mjs';
import { createThrottleProxy } from '../stress/throttle-proxy.mjs';

const room = `aud2-${Date.now().toString(36)}`;
let server;
let base;
let proxy;
const pages = {};
const streamOf = () => [...server.rooms.get(room).streams.values()].find((s) => s.name === 'T1');

/** Ouvinte de teste: conecta como espectador COM áudio, decodifica com AudioDecoder e mede (nada é tocado). */
const LISTENER = (roomName) => `(async () => {
  const L = (window.__listener = { packets: [], decoded: 0, errors: [], streams: null, rms: [0, 0], zc: [0, 0], frames: 0, lags: [], steps: [] });
  const ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws?room=${roomName}&role=viewer');
  ws.binaryType = 'arraybuffer';
  let decoder = null;
  let lastCapture = null;
  let lastSign = [0, 0];
  const setup = (cfg) => {
    decoder = new AudioDecoder({
      output: (a) => {
        L.decoded += 1;
        const n = a.numberOfFrames;
        for (let ch = 0; ch < Math.min(2, a.numberOfChannels); ch += 1) {
          const b = new Float32Array(n);
          a.copyTo(b, { planeIndex: ch, format: 'f32-planar' });
          let sum = 0;
          for (let i = 0; i < n; i += 1) {
            sum += b[i] * b[i];
            const sign = b[i] >= 0 ? 1 : -1;
            if (sign !== lastSign[ch]) L.zc[ch] += 1;
            lastSign[ch] = sign;
          }
          L.rms[ch] = Math.max(L.rms[ch], Math.sqrt(sum / n));
        }
        L.frames += n;
        L.channels = a.numberOfChannels;
        L.sampleRate = a.sampleRate;
        a.close();
      },
      error: (e) => L.errors.push(String(e)),
    });
    decoder.configure({ codec: cfg.codec, sampleRate: cfg.sampleRate, numberOfChannels: cfg.channels });
    L.config = cfg;
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      const m = JSON.parse(ev.data);
      if (m.type === 'welcome' || m.type === 'streams') {
        L.streams = m.streams;
        for (const s of m.streams) {
          if (!L.subscribed && s.name === 'T1') { ws.send(JSON.stringify({ type: 'subscribe', stream: s.id, audio: true })); L.subscribed = s.id; }
          if (s.name === 'T1' && s.audio?.system && !decoder) setup(s.audio.system);
        }
      }
      return;
    }
    L.bytes = (L.bytes ?? 0) + ev.data.byteLength; // confirma TUDO o que recebe (como um cliente real da Fase C)
    const v = new DataView(ev.data);
    if (v.getUint8(0) !== 3) return; // ignora vídeo
    const captureMs = v.getFloat64(8, true);
    L.packets.push({ seq: v.getUint32(4, true), bytes: ev.data.byteLength, at: Date.now() });
    L.lags.push(Date.now() - captureMs); // mesma máquina: mesmo relógio do servidor
    if (lastCapture !== null) L.steps.push(captureMs - lastCapture);
    lastCapture = captureMs;
    if (decoder?.state === 'configured') decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: v.getFloat64(16, true), data: new Uint8Array(ev.data, 24) }));
  };
  setInterval(() => ws.readyState === 1 && L.bytes && ws.send(JSON.stringify({ type: 'ack', bytes: L.bytes })), 100);
  return true;
})()`;
const listener = () => pages.listener.eval('(() => { const L = window.__listener; return { packets: L.packets.length, lastSeq: L.packets.at(-1)?.seq ?? null, decoded: L.decoded, errors: L.errors, rms: L.rms, zc: L.zc, frames: L.frames, channels: L.channels, sampleRate: L.sampleRate, config: L.config, lags: L.lags.slice(-200), steps: L.steps.slice(-200), streams: L.streams }; })()');
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const pubState = () => pages.T1.eval('(() => { const s = window.__poc.session; return s && { audioState: s.audio?.state ?? null, config: s.audio?.config ?? null, stats: s.audio ? { ...s.audio.stats } : null, offsetMs: s.audio?.timebase.offsetMs ?? null, jitterMs: s.audio?.timebase.deliveryJitterMs ?? null, inflight: s.net.sent - s.net.acked, ackSeen: s.net.ackSeen, skippedNet: s.stats.skippedNet, audioStatus: document.getElementById("audio-status").textContent }; })()');

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, pacedFragments: process.env.POC_PACED !== '0' } }); // POC_PACED=0: comparação A/B
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
  pages.V1 = await openViewer(base, room, 'V1'); // espectador ATUAL (não pede áudio)
  const key = await pages.V1.eval('window.__poc.publishKey');
  proxy = createThrottleProxy({ targetPort: server.address().port });
  pages.T1 = await openPublisher(`http://127.0.0.1:${await proxy.listen()}`, room, key, 'T1', '720p30', 'fake=1&fakeaudio=1');
  pages.T2 = await openPublisher(base, room, key, 'T2', '720p30'); // sem áudio
  pages.listener = await openPage(`${base}/diagnostico/activity`, 'ouvinte', 'true');
  await pages.listener.eval(LISTENER(room), true);
  await waitFor(async () => (await listener()).decoded > 50, { timeoutMs: 20_000, label: 'ouvinte decodificando' });
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await proxy?.close();
  await server.shutdown();
});

describe('D2 — áudio do sistema no transmissor (pipeline real, áudio sintético)', () => {
  test('o transmissor anuncia Opus 48 kHz estéreo 96 kbps e o servidor publica só os metadados', async () => {
    const p = await pubState();
    assert.equal(p.audioState, 'live');
    assert.deepEqual(p.config, { codec: 'opus', sampleRate: 48000, channels: 2, frameMs: 20, bitrate: 96000 });
    assert.match(p.audioStatus, /ATIVO — 48 kHz, estéreo, Opus 96 kbps/);
    const meta = (await listener()).streams.find((s) => s.name === 'T1').audio.system;
    assert.deepEqual(meta, { codec: 'opus', sampleRate: 48000, channels: 2, state: 'live' });
    assert.equal((await listener()).streams.find((s) => s.name === 'T2').audio, null, 'transmissão sem áudio não anuncia áudio');
  });

  test('o painel local recebe a evidência: navegador, tipo de fonte e as métricas do áudio (as usadas nos testes manuais)', async () => {
    // Métricas do transmissor a cada ~1 s; a taxa é da JANELA de cada relatório (a 1ª pode pegar a partida):
    // espera um relatório com o ritmo de regime, sem baixar o limite.
    const { value: t1 } = await waitFor(async () => {
      const snap = await (await fetch(`${base}/poc-api/painel/estado`)).json();
      const s = snap.rooms.flatMap((r) => r.streams).find((x) => x.name === 'T1');
      return s?.publisher?.audioPacketsPerSec > 40 ? s : null;
    }, { timeoutMs: 6000, intervalMs: 500, label: 'relatório do transmissor em regime' });
    const p = t1.publisher;
    console.log(`    [painel] ${JSON.stringify({ browser: p.browser, surface: p.surface, audioState: p.audioState, audioChannels: p.audioChannels, audioSampleRate: p.audioSampleRate, audioPacketsPerSec: p.audioPacketsPerSec, audioSentKbps: p.audioSentKbps, audioDropped: p.audioDropped, server: t1.server.audio })}`);
    assert.equal(p.browser, 'edge');
    assert.equal(p.surface, 'sintético');
    assert.equal(p.audioState, 'live');
    assert.equal(p.audioChannels, 2);
    assert.equal(p.audioSampleRate, 48000);
    assert.ok(p.audioPacketsPerSec > 40);
  });

  test('o áudio chega com conteúdo real e os dois canais separados (440 Hz à esquerda, 880 Hz à direita)', async () => {
    const a = await listener();
    await sleep(3000);
    const b = await listener();
    const seconds = (b.frames - a.frames) / 48000;
    const freq = (ch) => (b.zc[ch] - a.zc[ch]) / 2 / seconds; // cruzamentos por zero / 2 = Hz
    console.log(`    [áudio] ${b.channels} canais, ${b.sampleRate} Hz; nível ${b.rms.map((r) => r.toFixed(3))}; frequência estimada E ${freq(0).toFixed(0)} Hz / D ${freq(1).toFixed(0)} Hz; erros ${b.errors.length}`);
    assert.equal(b.errors.length, 0);
    assert.equal(b.channels, 2);
    assert.equal(b.sampleRate, 48000);
    assert.ok(b.rms[0] > 0.05 && b.rms[1] > 0.05, `nível ${b.rms}`);
    assert.ok(Math.abs(freq(0) - 440) < 20, `esquerda ${freq(0)} Hz`);
    assert.ok(Math.abs(freq(1) - 880) < 30, `direita ${freq(1)} Hz`);
  });

  test('ritmo, relógio e atraso: ~50 pacotes/s, captura avançando 20 ms por pacote, atraso local pequeno', async () => {
    const a = await listener();
    await sleep(4000);
    const b = await listener();
    const rate = (b.packets - a.packets) / 4;
    const p = await pubState();
    const stepP50 = pct(b.steps, 0.5);
    const lagP95 = pct(b.lags, 0.95);
    console.log(`    [relógio] ${rate.toFixed(1)} pacotes/s; passo da captura p50 ${stepP50.toFixed(2)} ms (min ${Math.min(...b.steps).toFixed(1)}, max ${Math.max(...b.steps).toFixed(1)}); atraso de chegada p50 ${pct(b.lags, 0.5).toFixed(1)} / p95 ${lagP95.toFixed(1)} ms; base de tempo: diferença ${p.offsetMs?.toFixed(1)} ms, variação ${p.jitterMs?.toFixed(1)} ms`);
    assert.ok(rate > 45 && rate < 55, `${rate} pacotes/s`);
    assert.ok(Math.abs(stepP50 - 20) < 1, `passo ${stepP50} ms`);
    assert.ok(lagP95 < 150, `atraso p95 ${lagP95} ms`);
    assert.ok(Number.isFinite(p.offsetMs));
    assert.equal(p.stats.droppedAge + p.stats.droppedBuffered, 0, 'nada descartado por idade ou fila');
  });

  test('compatibilidade: um espectador antigo (inscrição SEM o campo de áudio) não recebe áudio e o vídeo segue', async () => {
    // Desde a D3 o espectador da PoC pede o áudio; o contrato da D1 continua: quem não pede, não recebe pacote v3.
    const st = streamOf();
    const old = await pages.listener.eval(`(async () => {
      const ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws?room=${room}&role=viewer');
      ws.binaryType = 'arraybuffer';
      const r = { video: 0, audio: 0, bytes: 0 };
      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          const m = JSON.parse(ev.data);
          if (m.type === 'welcome') ws.send(JSON.stringify({ type: 'subscribe', stream: ${st.id} }));
          return;
        }
        r.bytes += ev.data.byteLength;
        new DataView(ev.data).getUint8(0) === 3 ? (r.audio += 1) : (r.video += 1);
      };
      const ack = setInterval(() => ws.readyState === 1 && r.bytes && ws.send(JSON.stringify({ type: 'ack', bytes: r.bytes })), 100);
      await new Promise((res) => setTimeout(res, 3000));
      clearInterval(ack);
      ws.close();
      return r;
    })()`, true);
    console.log(`    [antigo] em 3 s: ${old.video} quadros de vídeo, ${old.audio} pacotes de áudio`);
    assert.equal(old.audio, 0, 'sem áudio para quem não pediu');
    assert.ok(old.video > 30, 'vídeo normal');
    assert.ok(st.audio.stats.system.out > 0, 'o áudio segue para quem pediu');
  });

  test('o ACK da subida conta o áudio (sem diferença fantasma) e o áudio não aciona o portão do vídeo', async () => {
    await sleep(1000);
    const p = await pubState();
    assert.ok(p.ackSeen);
    assert.ok(p.inflight < 200 * 1024, `em trânsito ${p.inflight} B`);
    assert.equal(p.skippedNet, 0);
  });

  test('queda da conexão do transmissor: na volta (mesma transmissão) o áudio é reanunciado e volta a chegar', async () => {
    const before = (await listener()).packets;
    proxy.cutAll();
    await waitFor(async () => streamOf()?.state === 'reconnecting', { timeoutMs: 5000, label: 'reconectando' });
    await waitFor(async () => streamOf()?.state === 'live' && streamOf()?.audio.sources.system?.state === 'live', { timeoutMs: 10_000, label: 'de volta com áudio' });
    await waitFor(async () => (await listener()).packets > before + 50, { timeoutMs: 10_000, label: 'áudio chegando de novo' });
  });

  test('a trilha de áudio termina sozinha: estado "encerrado", vídeo continua', async () => {
    await pages.T1.eval('window.__poc.session.audioTrack.stop()');
    await waitFor(async () => (await pubState()).audioState === 'ended', { timeoutMs: 5000, label: 'áudio encerrado' });
    await waitFor(async () => streamOf().audio.sources.system?.state === 'ended', { timeoutMs: 5000, label: 'servidor sabe' });
    const a = (await listener()).packets;
    const v = (await pages.V1.eval(VIEWER_PROBE)).tiles.find((t) => t.name === 'T1').decoded;
    const s0 = { ...streamOf().stats };
    const sub0 = (() => { for (const w of server.rooms.get(room).viewers) if (w.subs.get(streamOf().id) && w.caps) return { ...w.subs.get(streamOf().id), drops: w.link.drops + w.link.windowDrops }; return null; })();
    const p0 = await pages.T1.eval('({ ...window.__poc.session.stats })');
    await sleep(2000);
    const s1 = streamOf().stats;
    const sub1 = (() => { for (const w of server.rooms.get(room).viewers) if (w.subs.get(streamOf().id) && w.caps) return { ...w.subs.get(streamOf().id), drops: w.link.drops + w.link.windowDrops, vq: w.link.vqBytes }; return null; })();
    const p1 = await pages.T1.eval('({ ...window.__poc.session.stats })');
    console.log(`    [fim do áudio · 2 s] transmissor: enviados ${p1.sent - p0.sent}, pulados rede ${p1.skippedNet - p0.skippedNet}, CPU ${p1.skippedCpu - p0.skippedCpu}, pedaços ${(p1.fragments ?? 0) - (p0.fragments ?? 0)} · servidor: entrada ${s1.in - s0.in}, saída ${s1.out - s0.out}, desc. janela ${s1.droppedWindow - s0.droppedWindow}, desc. ${s1.dropped - s0.dropped} · V1: desc. ${sub1 && sub0 ? sub1.dropped - sub0.dropped : '?'}, espera quadro-chave ${sub1?.needsKey}, fila ${sub1?.vq}`);
    assert.ok((await listener()).packets - a <= 2, 'áudio parou');
    const v2 = (await pages.V1.eval(VIEWER_PROBE)).tiles.find((t) => t.name === 'T1').decoded;
    console.log(`    [fim do áudio] vídeo decodificado em 2 s depois do fim da trilha: ${v2 - v} quadros`);
    // ≥ 45 em 2 s (~22 fps): protege a vazão do vídeo na cadência D6 (c) (com o ACK pulado: 19–40; sem a cadência: 61)
    assert.ok(v2 >= v + 45, `vídeo continuou a ~30 fps (${v2 - v} quadros em 2 s)`);
    assert.match((await pubState()).audioStatus, /encerrado/);
  });

  test('opção de áudio marcada, mas a fonte não traz áudio: aviso "não trouxe áudio", estado "missing" no painel, vídeo segue', async () => {
    const key = await pages.V1.eval('window.__poc.publishKey');
    pages.T3 = await openPage(`${base}/share?fake=1#room=${encodeURIComponent(room)}&key=${key}`, 'T3');
    await pages.T3.eval(`(() => {
      document.getElementById('name').value = 'T3';
      document.getElementById('preset').value = '720p30';
      document.getElementById('codec').value = 'vp8';
      document.getElementById('audio').checked = true;
      document.getElementById('start').click();
    })()`);
    const t3 = () => [...server.rooms.get(room).streams.values()].find((x) => x.name === 'T3');
    await waitFor(async () => t3()?.state === 'live', { timeoutMs: 10_000, label: 'T3 ao vivo' });
    await sleep(1500);
    const st = await pages.T3.eval("({ status: document.getElementById('audio-status').textContent, state: document.getElementById('audio-status').dataset.state, audio: window.__poc.session.audio ?? null, wanted: window.__poc.session.audioWanted })");
    assert.equal(st.wanted, true);
    assert.equal(st.audio, null);
    assert.equal(st.state, 'missing');
    assert.match(st.status, /não trouxe áudio/);
    assert.equal(t3().audio.sources.system, undefined, 'servidor não anuncia áudio');
    assert.equal(t3().audio.stats.system, undefined);
    await waitFor(async () => ((await pages.V1.eval(VIEWER_PROBE)).tiles.find((t) => t.name === 'T3')?.decoded ?? 0) > 30, { timeoutMs: 10_000, label: 'vídeo de T3 decodificando' });
    await pages.T3.eval("document.getElementById('stop').click()");
    await waitFor(async () => !t3(), { timeoutMs: 5000, label: 'T3 encerrada' });
  });

  test('encerrar a transmissão encerra todas as trilhas', async () => {
    await pages.T1.eval("document.getElementById('stop').click()");
    await waitFor(async () => !streamOf(), { timeoutMs: 5000, label: 'transmissão encerrada' });
    assert.match(await pages.T1.eval("document.getElementById('audio-status').textContent"), /desligado/);
  });

  test('parar com o áudio AO VIVO libera tudo: trilhas, emissor de áudio, conexão e a transmissão no servidor', async () => {
    const key = await pages.V1.eval('window.__poc.publishKey');
    pages.T4 = await openPublisher(base, room, key, 'T4', '720p30', 'fake=1&fakeaudio=1');
    const t4 = () => [...(server.rooms.get(room)?.streams.values() ?? [])].find((x) => x.name === 'T4');
    await waitFor(async () => t4()?.audio.sources.system?.state === 'live', { timeoutMs: 10_000, label: 'T4 com áudio' });
    const inBefore = t4().audio.stats.system.in;
    await sleep(1000);
    assert.ok(t4().audio.stats.system.in > inBefore + 30, 'servidor recebendo áudio de T4');
    await pages.T4.eval('(() => { window.__keep = window.__poc.session; return true; })()');
    await pages.T4.eval("document.getElementById('stop').click()");
    await waitFor(async () => !t4(), { timeoutMs: 5000, label: 'T4 removida do servidor' });
    const k = await pages.T4.eval("(() => { const s = window.__keep; return { track: s.audioTrack?.readyState ?? null, audioState: s.audio?.state ?? null, ws: s.ws?.readyState ?? null, tracks: (s.stream?.getTracks() ?? []).map((t) => t.readyState), status: document.getElementById('audio-status').textContent }; })()");
    console.log(`    [limpeza] ${JSON.stringify(k)}`);
    assert.equal(k.track, 'ended', 'trilha de áudio encerrada');
    assert.equal(k.audioState, 'ended', 'emissor de áudio encerrado');
    assert.ok(k.ws === null || k.ws >= 2, `WebSocket fechado (${k.ws})`);
    assert.ok(k.tracks.every((x) => x === 'ended'));
    assert.match(k.status, /desligado/);
  });
});
