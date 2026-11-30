import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CC, createIndicator, createRateController, LADDER, UI } from '../src/cc.js';

/*
 * Estabilidade dos indicadores (Excelente / Estável / Conexão limitada / Adaptando qualidade / "auto").
 * O rótulo não pode piscar com variações pequenas, mas uma piora crítica aparece na hora — e nada disso
 * pode atrasar as decisões reais do controle de bitrate.
 */

/** Ruído determinístico (reproduzível). */
function rng(seed = 42) {
  let x = seed;
  return () => ((x = (x * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
}
/** Roda o indicador a 1 medição por segundo; devolve os rótulos e as trocas. */
function run(ind, seconds, measure, start = 0) {
  const out = [];
  for (let i = 0; i < seconds; i += 1) {
    const t = start + i * 1000;
    out.push({ t, ...ind.update({ t, ...measure(i, t) }) });
  }
  return out;
}
const changes = (rows) => rows.filter((r, i) => i > 0 && r.key !== rows[i - 1].key).length;
const autoToggles = (rows) => rows.filter((r, i) => i > 0 && r.auto !== rows[i - 1].auto).length;

describe('indicador do espectador: estabilidade visual', () => {
  test('ruído de FPS (26–31) e de p95 (90–200 ms) em torno dos limites: no máximo 1 troca em 2 minutos', () => {
    const r = rng(7);
    const rows = run(createIndicator(), 120, () => ({ fps: 26 + r() * 5, targetFps: 30, p95: 90 + r() * 110, viewCap: 2, rung: '720p30', ceiling: '720p30', publisherState: 'stable' }));
    assert.ok(changes(rows) <= 1, `${changes(rows)} trocas: ${[...new Set(rows.map((x) => x.key))]}`);
    assert.equal(autoToggles(rows), 0);
  });

  test('bitrate exibido variando frações de Mbps não muda nada (o rótulo nem recebe o bitrate)', () => {
    const r = rng(3);
    const rows = run(createIndicator(), 90, () => ({ fps: 29.5 + r(), targetFps: 30, p95: 20 + r() * 10, viewCap: 2, rung: '720p30', ceiling: '720p30', publisherState: 'stable' }));
    assert.equal(changes(rows), 0);
    assert.equal(rows.at(-1).text, 'Excelente');
  });

  test('histerese de "Excelente": entra só acima de 93% e p95 < 120 ms (médias); sai só abaixo de 85% ou p95 > 180 ms', () => {
    const ind = createIndicator();
    run(ind, 20, () => ({ fps: 30, targetFps: 30, p95: 40 }));
    // Fica entre os limites de entrada e de saída: continua "Excelente".
    const mid = run(ind, 60, () => ({ fps: 26.5, targetFps: 30, p95: 150 }), 20_000);
    assert.ok(mid.every((x) => x.text === 'Excelente'));
    // Passa claramente do limite de saída por tempo suficiente: vira "Estável" (uma vez).
    const out = run(ind, 30, () => ({ fps: 22, targetFps: 30, p95: 230 }), 80_000);
    assert.equal(out.at(-1).text, 'Estável');
    assert.equal(changes(out), 1);
  });

  test('permanência mínima: melhorias esperam 5 s; trocas nunca mais rápidas que isso sem piora crítica', () => {
    const ind = createIndicator();
    run(ind, 10, () => ({ fps: 30, targetFps: 30, p95: 30 }));
    // Teto de camadas oscilando 2 ↔ 1 a cada 2 s (o caso do N3): o rótulo não acompanha cada troca.
    const rows = run(ind, 60, (i) => ({ fps: i % 4 < 2 ? 15 : 30, targetFps: i % 4 < 2 ? 15 : 30, p95: 60, viewCap: i % 4 < 2 ? 1 : 2 }), 10_000);
    const times = rows.filter((x) => x.changed).map((x) => x.t);
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] - times[i - 1] >= UI.minDwellMs || i === 0, `trocas a ${times[i] - times[i - 1]} ms`);
    assert.ok(rows.every((x) => x.auto), '"auto" aparece na 1ª queda e fica visível durante toda a oscilação');
    assert.ok(rows.filter((x) => x.changed).length <= 60 / (UI.minDwellMs / 1000), 'no máximo uma troca a cada 5 s');
  });

  test('piora crítica (FPS < 50% por 2 medições) troca na hora, mesmo dentro da permanência mínima', () => {
    const ind = createIndicator();
    run(ind, 10, () => ({ fps: 30, targetFps: 30, p95: 30 }));
    const rows = run(ind, 3, () => ({ fps: 5, targetFps: 30, p95: 1500 }), 10_000);
    assert.equal(rows[1].text, 'Estável', 'na 2ª medição ruim já saiu de "Excelente"');
  });

  test('queda real do teto de camadas aparece na hora ("Adaptando" e depois "limitada (sua)"), com "auto" imediato', () => {
    const ind = createIndicator();
    run(ind, 10, () => ({ fps: 30, targetFps: 30, p95: 30, viewCap: 2 }));
    const [first] = run(ind, 1, () => ({ fps: 15, targetFps: 15, p95: 60, viewCap: 1 }), 10_000);
    assert.equal(first.text, 'Adaptando qualidade');
    assert.equal(first.auto, true);
    const later = run(ind, 10, () => ({ fps: 15, targetFps: 15, p95: 60, viewCap: 1 }), 11_000);
    assert.equal(later.at(-1).text, 'Conexão limitada (sua)');
  });

  test('"auto" só some depois de 10 s seguidos sem adaptação', () => {
    const ind = createIndicator();
    run(ind, 5, () => ({ fps: 15, targetFps: 15, p95: 50, viewCap: 1 }));
    const rows = run(ind, 15, () => ({ fps: 30, targetFps: 30, p95: 30, viewCap: 2 }), 5000);
    const hiddenAt = rows.find((x) => !x.auto)?.t;
    assert.ok(hiddenAt - 5000 >= UI.autoHideMs, `sumiu ${hiddenAt - 5000} ms depois`);
  });
});

describe('estado declarado pelo transmissor: histerese sem atrasar o controle', () => {
  const step = (cc, sig, from, to) => {
    const states = [];
    for (let t = from; t <= to; t += 500) states.push(cc.update(sig(t), t).state);
    return states;
  };
  const flips = (xs) => xs.filter((x, i) => i > 0 && x !== xs[i - 1]).length;

  test('bitrate convergindo perto de 60% do máximo (caso do N5): o estado não pisca', () => {
    const cc = createRateController({ now: 0 });
    // Fila alternando entre "congestionado" e "livre" com vazão perto de 1,5 Mbps: o alvo fica rondando o limite.
    const states = step(cc, (t) => (Math.floor(t / 1500) % 2 ? { queueMs: 200, throughputBps: 1_650_000 } : { queueMs: 0 }), 500, 120_000);
    assert.ok(flips(states.slice(20)) <= 2, `${flips(states.slice(20))} trocas: ${[...new Set(states)]}`);
  });

  test('pequenas reduções (−15%) não acendem "Adaptando"; queda acumulada ≥ 25% acende', () => {
    const cc = createRateController({ now: 0 });
    assert.equal(cc.update({ queueMs: 200 }, 500).state, 'stable', '2,5 → 2,125 Mbps (−15%)');
    assert.equal(cc.update({ queueMs: 200 }, 1000).state, 'adapting', '→ 1,81 Mbps (−28% acumulado)');
  });

  test('troca de degrau sempre acende "Adaptando"', () => {
    const cc = createRateController({ now: 0 });
    let state;
    for (let t = 500; t <= 6000; t += 500) state = cc.update({ netGated: true, throughputBps: 900_000 }, t);
    assert.equal(cc.rung.id, '720p24');
    assert.equal(cc.state(6000), 'adapting');
    void state;
  });

  test('a histerese é só de apresentação: as decisões de bitrate e degrau são idênticas às do controle', () => {
    // Mesma sequência medida antes da mudança (ver cc.test.mjs): reduções imediatas, degrau após 3 s no mínimo.
    const cc = createRateController({ now: 0 });
    cc.update({ queueMs: 300, throughputBps: 1_800_000 }, 500);
    assert.equal(cc.target, Math.round(1_800_000 * 0.9), 'redução no primeiro passo congestionado');
    for (let t = 1000; t <= 5500; t += 500) cc.update({ netGated: true, throughputBps: 900_000 }, t);
    assert.equal(cc.rung.id, '720p24');
    assert.ok(cc.target <= LADDER[2].max);
    assert.equal(CC.decrease, 0.85);
  });
});
