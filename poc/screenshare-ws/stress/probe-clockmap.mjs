/**
 * Diagnóstico (D4): o mapa de relógio do áudio (getOutputTimestamp) × a conta alternativa (currentTime − latências),
 * a cada 200 ms por 20 s, com a claquete sintética; e os pares quadro branco × bipe. Uso: node stress/probe-clockmap.mjs
 */
import { once } from 'node:events';
import { createWsPocServer } from '../server.mjs';
import { openPage, openPublisher, sleep, startBrowser, stopBrowser, waitFor } from './browser.mjs';

const room = `clk-${Date.now().toString(36)}`;
const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
await startBrowser(undefined, { extraFlags: ['--autoplay-policy=no-user-gesture-required'] });
const V1 = await openPage(`${base}/?instance_id=${room}&claquete=1`, 'V1');
await waitFor(() => V1.eval('Boolean(window.__poc.publishKey)'), { label: 'V1' });
await openPublisher(base, room, await V1.eval('window.__poc.publishKey'), 'T1', '720p30', 'fake=1&fakeaudio=1&claquete=1');
await waitFor(() => V1.eval('(() => { const t = [...window.__poc.tiles.values()][0]; return t && window.__poc.player.isPlaying(t.id); })()'), { timeoutMs: 20_000, label: 'tocando' });
const rows = [];
for (let i = 0; i < 100; i += 1) {
  rows.push(await V1.eval(`(() => { const p = window.__poc.player, ctx = p.context, ts = ctx.getOutputTimestamp(); const c = window.__poc;
    return { map: p.clockOffsetMs, ts: ts.contextTime * 1000 - (performance.now() - (performance.now() - ts.performanceTime)) , ctxPerfGap: performance.now() - ts.performanceTime, base: ctx.baseLatency * 1000, out: ctx.outputLatency * 1000, cur: ctx.currentTime * 1000, tsCtx: ts.contextTime * 1000 }; })()`));
  await sleep(200);
}
const r = await V1.eval(`(() => { const t = [...window.__poc.tiles.values()][0]; const p = window.__poc.player; const fl = (t.flashes ?? []).slice(), bp = p.beeps(t.id).slice(); const pairs = []; for (const f of fl) { let best = null; for (const b of bp) if (Math.abs(f - b) < 500 && (best === null || Math.abs(f - b) < Math.abs(f - best))) best = b; if (best !== null) pairs.push(Math.round(f - best)); } return { pairs, flashes: fl.length, beeps: bp.length }; })()`);
const mapVals = rows.map((x) => x.map);
console.log(JSON.stringify({ mapOffsetFirstLast: [mapVals[0], mapVals.at(-1)], mapOffsetRange: [Math.min(...mapVals), Math.max(...mapVals)], curMinusTsCtx: rows.slice(0, 5).map((x) => Math.round(x.cur - x.tsCtx)), perfGap: rows.slice(0, 5).map((x) => Math.round(x.ctxPerfGap)), base: rows[0].base, out: rows[0].out, ...r }));
await stopBrowser();
await server.shutdown();
process.exit(0);
