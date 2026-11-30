/**
 * Phase D · D6 — sonda da QUEDA BRUSCA DA SUBIDA (2,5 Mbps livres → 1,5 Mbps), com áudio tocando no espectador.
 * Mesmo cenário do 1º teste de `e2e/audio-congestion.e2e.mjs`, com mais medidas, para a comparação A/B da D6 (c):
 *   POC_PACED=0 node poc/screenshare-ws/stress/probe-uplink-drop.mjs   (sem fragmentação cadenciada)
 *   POC_PACED=1 node poc/screenshare-ws/stress/probe-uplink-drop.mjs   (com)
 * Mede: cortes (esvaziamentos) e pacotes atrasados na transição (4 s) e no minuto seguinte; D; FPS enviado e
 * decodificado; latência p95 do vídeo; fila de subida e em trânsito (máx.); quadros pulados no transmissor; pedaços.
 * Fonte sintética (fake=1&fakeaudio=1), tudo local; ≈ 90 s.
 */
import { once } from 'node:events';
import { createWsPocServer, LIMITS } from '../server.mjs';
import { openPage, openPublisher, sleep, startBrowser, stopBrowser, waitFor } from './browser.mjs';
import { createThrottleProxy } from './throttle-proxy.mjs';
import { lateBreakdown } from './diag-late.mjs';

const paced = process.env.POC_PACED !== '0';
const room = `upd-${Date.now().toString(36)}`;
const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null, limits: { ...LIMITS, pacedFragments: paced } });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const proxy = createThrottleProxy({ targetPort: server.address().port });
await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
const V1 = await openPage(`${base}/?instance_id=${room}`, 'V1');
await waitFor(() => V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1' });
const T1 = await openPublisher(`http://127.0.0.1:${await proxy.listen()}`, room, await V1.eval('window.__poc.publishKey'), 'T1', '720p30', 'fake=1&fakeaudio=1');
const view = () => V1.eval(`(() => { const t = [...window.__poc.tiles.values()][0]; const s = window.__poc.player.stats(t.id); return { underruns: s.underruns, late: s.late, D: s.delayMs, playing: window.__poc.player.isPlaying(t.id), decoded: t.stats.decoded ?? 0, lat: (t.stats.latSink ?? []).slice() }; })()`);
const pub = () => T1.eval(`(() => { const s = window.__poc.session; return { sent: s.stats.sent, skippedNet: s.stats.skippedNet, inflight: s.net.sent - s.net.acked, queued: s.vqBytes ?? 0, fragments: s.stats.fragments ?? 0, rtt: s.clock.rtt, rung: s.cc.rung.id }; })()`);
await waitFor(async () => (await view()).playing, { timeoutMs: 20_000, label: 'tocando' });
await V1.eval('window.__poc.diag.enable()');
await sleep(6000);

const samples = [];
let sampling = true;
(async () => {
  while (sampling) {
    const st = [...(server.rooms.get(room)?.streams.values() ?? [])][0];
    const p = await pub().catch(() => null);
    if (p && st?.net) samples.push({ at: Date.now(), queueMs: st.net.queueMs ?? 0, inflightKb: p.inflight / 1024, queuedKb: p.queued / 1024, rtt: p.rtt });
    await sleep(250);
  }
})();
const a = await view();
const pa = await pub();
proxy.set({ upBps: 1.5e6 / 8 });
await sleep(4000);
const b = await view();
const pb = await pub();
const minuteSince = await V1.eval('performance.now()');
await sleep(60_000);
const c = await view();
const pc = await pub();
sampling = false;
proxy.set({ upBps: Infinity });
const st = [...server.rooms.get(room).streams.values()][0].stats;
const max = (k, from, to) => Math.max(0, ...samples.filter((x) => x.at >= from && x.at <= to).map((x) => x[k] ?? 0));
const tB = Date.now() - 60_000;
const sorted = c.lat.slice(b.lat.length).sort((x, y) => x - y);
const p95 = sorted.length ? sorted[Math.floor(0.95 * (sorted.length - 1))] : null;
const out = {
  paced,
  transition: { underruns: b.underruns - a.underruns, late: b.late - a.late },
  minute: { underruns: c.underruns - b.underruns, late: c.late - b.late },
  D: [a.D, b.D, c.D].map(Math.round),
  sentFps: (pc.sent - pb.sent) / 60,
  decodedFps: (c.decoded - b.decoded) / 60,
  latencyP95Ms: p95 === null ? null : Math.round(p95),
  skippedNet: pc.skippedNet - pb.skippedNet,
  uplinkQueueMsMax: Math.round(max('queueMs', tB, Date.now())),
  inflightKbMax: Math.round(max('inflightKb', tB, Date.now())),
  pacedQueueKbMax: Math.round(max('queuedKb', tB, Date.now())),
  rttMsMax: Math.round(max('rtt', tB, Date.now())),
  rung: pc.rung,
  fragments: pc.fragments - pa.fragments,
  serverFramesFromFragments: st.fragmentedIn ?? 0,
  fragmentsDiscarded: st.fragmentsDiscarded ?? 0,
  lateMinute: await lateBreakdown(V1, minuteSince),
};
console.log(`[queda-subida] ${JSON.stringify(out)}`);
for (const p of [V1, T1]) await p.close().catch(() => undefined);
await stopBrowser();
await proxy.close();
await server.shutdown();
process.exit(0);
