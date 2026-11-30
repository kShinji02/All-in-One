/**
 * Phase D · D5 — microfone, ponta a ponta no Edge real, com o microfone FALSO do navegador (bipes) e a permissão
 * concedida automaticamente (opções de teste do Chromium; o microfone real e o diálogo de permissão ficam para o teste
 * manual). Sistema e microfone seguem separados: dois codificadores, dois fluxos, dois controles no espectador.
 * Rodar: node --test poc/screenshare-ws/e2e/audio-mic.e2e.mjs   (≈ 40 s; precisa do Microsoft Edge)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { openPublisher, openViewer, sleep, startBrowser, stopBrowser, waitFor } from '../stress/browser.mjs';

const room = `mic-${Date.now().toString(36)}`;
let server;
const pages = {};
const stream = () => [...(server.rooms.get(room)?.streams.values() ?? [])].find((s) => s.name === 'T1');
const pub = () => pages.T1.eval(`(() => { const s = window.__poc.session; const m = s?.mic; return { status: document.getElementById('mic-status').textContent, state: document.getElementById('mic-status').dataset.state,
  button: document.getElementById('mic').textContent, mute: document.getElementById('mic-mute').textContent, config: m?.sender.config ?? null, senderState: m?.sender.state ?? null, lost: m?.lost ?? null,
  track: m?.track.readyState ?? null, settings: m ? m.track.getSettings() : null, packets: m?.sender.stats.packets ?? 0, bytes: m?.sender.stats.bytes ?? 0, systemState: s?.audio?.state ?? null }; })()`);
const viewer = () => pages.V1.eval(`(() => { const t = [...window.__poc.tiles.values()][0]; const s = t && window.__poc.player.stats(t.id);
  return { sources: s?.sources ?? null, buttons: [...document.querySelectorAll('.tile .act-source')].map((b) => b.textContent), states: [...document.querySelectorAll('.tile .source-state')].map((x) => x.textContent) }; })()`);
const serverMic = () => ({ state: stream()?.audio.sources.mic?.state ?? null, in: stream()?.audio.stats.mic?.in ?? 0, config: stream()?.audio.sources.mic ?? null });

before(async () => {
  server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  pages.V1 = await openViewer(base, room, 'V1');
  pages.T1 = await openPublisher(base, room, await pages.V1.eval('window.__poc.publishKey'), 'T1', '720p30', 'fake=1&fakeaudio=1');
  await waitFor(async () => stream()?.audio.sources.system?.state === 'live', { timeoutMs: 15_000, label: 'áudio do sistema ao vivo' });
});
after(async () => {
  for (const p of Object.values(pages)) await p.close().catch(() => undefined);
  await stopBrowser();
  await server.shutdown();
});

describe('D5 — microfone', () => {
  test('desligado por padrão, com aviso de voz duplicada; ligar pede a permissão em outro clique', async () => {
    const p = await pub();
    assert.equal(p.config, null);
    assert.match(p.status, /desligado.*Discord já leva a sua voz/);
    assert.equal(serverMic().state, null, 'servidor não anuncia microfone');
    await pages.T1.eval(`document.getElementById('mic').click()`);
    await waitFor(async () => (await pub()).senderState === 'live' && serverMic().state === 'live', { timeoutMs: 8000, label: 'microfone ao vivo' });
    const q = await pub();
    console.log(`    [mic] ${q.status}; configuração ${JSON.stringify(q.config)}; tratamentos ${JSON.stringify({ ec: q.settings.echoCancellation, ns: q.settings.noiseSuppression, agc: q.settings.autoGainControl })}`);
    assert.deepEqual(q.config, { codec: 'opus', sampleRate: 48000, channels: 1, frameMs: 20, bitrate: 32000 });
    assert.equal(q.button, 'Desligar microfone');
    assert.deepEqual(serverMic().config, { codec: 'opus', sampleRate: 48000, channels: 1, frameMs: 20, bitrate: 32000, state: 'live' });
  });

  test('o espectador recebe as DUAS fontes separadas, com controle e nível próprios; mutar só o microfone não afeta o sistema', async () => {
    await waitFor(async () => (await viewer()).sources?.mic?.level > 0.001, { timeoutMs: 8000, label: 'microfone tocando no espectador' });
    const v = await viewer();
    assert.deepEqual(v.buttons, ['Sistema', 'Microfone']);
    await pages.V1.eval(`document.querySelectorAll('.tile .act-source')[1].click()`);
    await sleep(500);
    const m = await viewer();
    console.log(`    [espectador] níveis sistema ${v.sources.system.level.toFixed(3)} / microfone ${v.sources.mic.level.toFixed(3)} → microfone mudo no espectador: sistema ${m.sources.system.level.toFixed(3)} / microfone ${m.sources.mic.level.toFixed(4)}`);
    assert.ok(m.sources.mic.level < 0.0005, 'microfone mudo no espectador');
    assert.ok(m.sources.system.level > 0.05, 'o sistema continua');
    assert.match(m.buttons[1], /mudo/);
    await pages.V1.eval(`document.querySelectorAll('.tile .act-source')[1].click()`);
  });

  test('banda do microfone: ~32 kbps (sem DTX: ver MIC_SEND), bem abaixo do áudio do sistema', async () => {
    const a = await pub();
    await sleep(3000);
    const b = await pub();
    const kbps = ((b.bytes - a.bytes) * 8) / 3 / 1000;
    console.log(`    [banda] microfone ${kbps.toFixed(1)} kbps, ${((b.packets - a.packets) / 3).toFixed(1)} pacotes/s`);
    assert.ok(kbps >= 25 && kbps <= 45, `${kbps} kbps`);
  });

  test('mudo no transmissor: para de enviar, estado "mudo" chega ao espectador; desmutar volta na hora', async () => {
    await pages.T1.eval(`document.getElementById('mic-mute').click()`);
    await waitFor(async () => serverMic().state === 'muted', { timeoutMs: 3000, label: 'mudo no servidor' });
    const in0 = serverMic().in;
    await sleep(1500);
    const in1 = serverMic().in;
    const v = await viewer();
    const p = await pub();
    console.log(`    [mudo] pacotes do microfone no servidor em 1,5 s: ${in1 - in0}; transmissor "${p.status}"; espectador "${v.states[1]}"`);
    assert.ok(in1 - in0 <= 2, 'nada enviado com mudo');
    assert.equal(p.mute, 'Ativar microfone');
    assert.match(v.states[1], /mudo no transmissor/);
    assert.equal(p.track, 'live', 'a trilha continua aberta');
    const t0 = Date.now();
    await pages.T1.eval(`document.getElementById('mic-mute').click()`);
    await waitFor(async () => serverMic().state === 'live' && serverMic().in > in1 + 5, { timeoutMs: 3000, intervalMs: 50, label: 'desmutado' });
    console.log(`    [mudo] desmutado e enviando de novo em ${Date.now() - t0} ms`);
  });

  test('microfone desconectado: só ele some, com aviso "indisponível"; o áudio do sistema continua', async () => {
    await pages.T1.eval(`window.__poc.session.mic.track.dispatchEvent(new Event('ended'))`);
    await waitFor(async () => serverMic().state === 'unavailable', { timeoutMs: 3000, label: 'indisponível no servidor' });
    const p = await pub();
    const v = await viewer();
    console.log(`    [desconectado] "${p.status}"; espectador "${v.states[1]}"; sistema ${p.systemState}`);
    assert.match(p.status, /desconectado/);
    assert.equal(p.systemState, 'live');
    assert.equal(stream().audio.sources.system.state, 'live');
    assert.match(v.states[1], /indisponível/);
  });

  test('ligar de novo e depois desligar: a trilha fecha e o estado vira "encerrado"', async () => {
    await pages.T1.eval(`document.getElementById('mic').click()`);
    await waitFor(async () => serverMic().state === 'live', { timeoutMs: 8000, label: 'microfone de volta' });
    await pages.T1.eval(`(() => { window.__micTrack = window.__poc.session.mic.track; document.getElementById('mic').click(); })()`);
    await waitFor(async () => serverMic().state === 'ended', { timeoutMs: 3000, label: 'microfone encerrado' });
    assert.equal(await pages.T1.eval('window.__micTrack.readyState'), 'ended');
    assert.match((await pub()).status, /desligado/);
  });

  test('encerrar a transmissão fecha também o microfone', async () => {
    await pages.T1.eval(`document.getElementById('mic').click()`);
    await waitFor(async () => serverMic().state === 'live', { timeoutMs: 8000, label: 'microfone ligado' });
    await pages.T1.eval(`(() => { window.__micTrack = window.__poc.session.mic.track; document.getElementById('stop').click(); })()`);
    await waitFor(async () => !stream(), { timeoutMs: 5000, label: 'transmissão encerrada' });
    assert.equal(await pages.T1.eval('window.__micTrack.readyState'), 'ended');
  });
});
