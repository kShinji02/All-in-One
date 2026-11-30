/** Resume o registro de `stress/ab-d6c.sh` por cenário e braço (sem × com D6 c). Uso: node stress/ab-summary.mjs <log> */
import { readFileSync } from 'node:fs';
const L = readFileSync(process.argv[2], 'utf8').split('\n');
let mode = null, sc = null;
const rows = [];
for (const l of L) {
  let m;
  if ((m = l.match(/POC_PACED=(\d)/))) mode = m[1];
  if ((m = l.match(/== (N\dA)/))) sc = m[1];
  if (l.includes('atrasos V1')) rows.push({ mode, sc, kind: 'diag', ...JSON.parse(l.slice(l.indexOf('{'))) });
  if (/^\[.*\] +V1\//.test(l)) {
    const f = [...l.matchAll(/V1\/(T\d) ([\d.]+)fps p95 ([\d.]+)ms.*?esvaz\. (\d+), atras\. (\d+), D ([\d.]+)–([\d.]+) ms, A\/V p50 [-\d.]+ \|p95\| ([\d.]+) ms/g)];
    rows.push({ mode, sc, kind: 'flows', cuts: f.map((x) => +x[4]), late: f.map((x) => +x[5]), fps: f.map((x) => +x[2]), p95: f.map((x) => +x[3]), Dmax: f.map((x) => +x[7]), av: f.map((x) => +x[8]) });
  }
  if ((m = l.match(/transmissores: (.*)/)) && sc) rows.push({ mode, sc, kind: 'pubs', text: m[1] });
  if (l.includes('[queda-subida]')) rows.push({ mode, sc: 'UP', kind: 'up', ...JSON.parse(l.slice(l.indexOf('{'))) });
}
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '—');
for (const s of ['N3A', 'N4A'])
  for (const md of ['0', '1']) {
    const f = rows.filter((r) => r.kind === 'flows' && r.sc === s && r.mode === md);
    const d = rows.filter((r) => r.kind === 'diag' && r.sc === s && r.mode === md);
    console.log(`${s} ${md === '1' ? 'COM' : 'SEM'} (${f.length} rodadas): cortes/transmissão por rodada ${JSON.stringify(f.map((r) => r.cuts))} média ${f1(avg(f.flatMap((r) => r.cuts)))} · atrasados ${JSON.stringify(f.map((r) => r.late))} · FPS decod. méd. ${f1(avg(f.flatMap((r) => r.fps)))} · p95 do vídeo méd. ${f1(avg(f.flatMap((r) => r.p95)))} ms · D máx. méd. ${f1(avg(f.flatMap((r) => r.Dmax)))} ms · A/V |p95| méd. ${f1(avg(f.flatMap((r) => r.av)))} ms · chegada do áudio p50/p95/máx ${JSON.stringify(d.map((r) => [r.arrivalLagP50, r.arrivalLagP95, r.arrivalLagMax]))} · decodificador p95 ${JSON.stringify(d.map((r) => r.decodeP95))}`);
  }
for (const md of ['0', '1']) {
  const u = rows.filter((r) => r.kind === 'up' && r.mode === md);
  console.log(`QUEDA DA SUBIDA ${md === '1' ? 'COM' : 'SEM'} (${u.length}): cortes na transição ${JSON.stringify(u.map((r) => r.transition.underruns))} (méd. ${f1(avg(u.map((r) => r.transition.underruns)))}) · no minuto seguinte ${JSON.stringify(u.map((r) => r.minute.underruns))} (méd. ${f1(avg(u.map((r) => r.minute.underruns)))}) · FPS ${JSON.stringify(u.map((r) => +r.decodedFps.toFixed(1)))} · p95 ${JSON.stringify(u.map((r) => r.latencyP95Ms))} ms · fila da subida máx. ${JSON.stringify(u.map((r) => r.uplinkQueueMsMax))} ms · em trânsito máx. ${JSON.stringify(u.map((r) => r.inflightKbMax))} KB · fila cadenciada máx. ${JSON.stringify(u.map((r) => r.pacedQueueKbMax))} KB · RTT máx. ${JSON.stringify(u.map((r) => r.rttMsMax))} ms · D ${JSON.stringify(u.map((r) => r.D))} · pulados ${JSON.stringify(u.map((r) => r.skippedNet))} · pedaços ${JSON.stringify(u.map((r) => r.fragments))} (descartados ${JSON.stringify(u.map((r) => r.fragmentsDiscarded))})`);
}
