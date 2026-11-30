/**
 * Diagnóstico: D do espectador ao longo do tempo (a cada 100 ms), com os atrasos e os cortes, num espectador a 3 Mbps
 * com quadros-chave pedidos a cada 2,5 s (o cenário de `e2e/fragments.e2e.mjs`). Uso: node stress/probe-d-trace.mjs
 */
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { openPage, openPublisher, sleep, startBrowser, stopBrowser, waitFor } from './browser.mjs';
import { createThrottleProxy } from './throttle-proxy.mjs';

const room = `dtr-${Date.now().toString(36)}`;
const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const proxy = createThrottleProxy({ targetPort: server.address().port, downBps: 3e6 / 8 });
await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
const V1 = await openPage(`http://127.0.0.1:${await proxy.listen()}/?instance_id=${room}`, 'V1');
await waitFor(() => V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1' });
await openPublisher(`http://127.0.0.1:${server.address().port}`, room, await V1.eval('window.__poc.publishKey'), 'T1', '720p30', 'fake=1&fakeaudio=1');
await waitFor(() => V1.eval('(() => { const t = [...window.__poc.tiles.values()][0]; return t && window.__poc.player.isPlaying(t.id); })()'), { timeoutMs: 20_000, label: 'tocando' });
await V1.eval(`(() => { window.__poc.diag.enable(); const t = [...window.__poc.tiles.values()][0]; const p = window.__poc.player; window.__trace = []; window.__tr = setInterval(() => { const s = p.stats(t.id); window.__trace.push({ at: Math.round(performance.now()), D: Math.round(p.delayMs(t.id)), late: s.late, under: s.underruns }); }, 100); })()`);
for (let i = 0; i < 8; i += 1) {
  await V1.eval(`window.__poc.ws.send(JSON.stringify({ type: 'keyframe', stream: [...window.__poc.tiles.values()][0].id }))`);
  await sleep(2500);
}
const tr = await V1.eval('window.__trace');
const lateLog = await V1.eval('(() => { const t = [...window.__poc.tiles.values()][0]; return window.__poc.player.lateLog(t.id).map((x) => ({ at: Math.round(x.at), need: x.needMs, D: x.D })); })()');
const changes = tr.filter((x, i) => i === 0 || x.D !== tr[i - 1].D || x.late !== tr[i - 1].late || x.under !== tr[i - 1].under);
console.log(JSON.stringify({ changes, lateLog }));
await stopBrowser();
await proxy.close();
await server.shutdown();
process.exit(0);
