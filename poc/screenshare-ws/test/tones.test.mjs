import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYSIS_SAMPLES, DETECTION, classifyIsolation, createToneAccumulator, goertzel, toDbfs } from '../src/d0/tones.js';

/*
 * Detector de frequências do C7 (isolamento do áudio de janela). Precisa separar 660, 1000 e 1300 Hz com folga,
 * recusar ruído e silêncio (falsos positivos) e achar tons fracos mas reais (falsos negativos).
 */

const SR = 48000;
const FREQS = [660, 1000, 1300];

/** Ruído branco gaussiano (Box-Muller) de desvio `sigma`. Gerador com semente: os testes são reproduzíveis. */
function rng(seed = 7) {
  let x = seed;
  return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
}
function block(freqs, { n = ANALYSIS_SAMPLES, sigma = 0, offset = 0, rand = rng() } = {}) {
  const b = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    let v = 0;
    if (sigma) v += sigma * Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
    for (const [f, a, gate] of freqs) if (!gate || gate((offset + i) / SR)) v += a * Math.sin((2 * Math.PI * f * (offset + i)) / SR);
    b[i] = v;
  }
  return b;
}
/** `seconds` de sinal pelo acumulador real do C7. */
function analyze(freqs, { seconds = 6, sigma = 0 } = {}) {
  const acc = createToneAccumulator(FREQS, SR);
  const rand = rng(11);
  const blocks = Math.round((seconds * SR) / ANALYSIS_SAMPLES);
  for (let k = 0; k < blocks; k += 1) acc.add(block(freqs, { offset: k * ANALYSIS_SAMPLES, sigma, rand }));
  return acc.summary();
}
const beeps = (t) => t % 1 < 0.25; // como os bipes da página: 250 ms ligados a cada 1 s

describe('detector', () => {
  test('escala: seno de amplitude 1 ≈ 0 dBFS; 0,1 ≈ −20 dBFS', () => {
    assert.ok(Math.abs(toDbfs(goertzel(block([[1000, 1]]), SR, 1000))) < 0.5);
    assert.ok(Math.abs(toDbfs(goertzel(block([[1000, 0.1]]), SR, 1000)) + 20) < 0.5);
  });

  test('silêncio: nada presente, predominante nula', () => {
    const r = analyze([]);
    assert.equal(r.blocks, 60);
    for (const f of FREQS) assert.equal(r.tones[f].present, false);
    assert.equal(r.predominantHz, null);
  });

  test('só ruído (−40 dBFS RMS): nenhum falso positivo', () => {
    const r = analyze([], { sigma: 0.01 });
    for (const f of FREQS) assert.equal(r.tones[f].present, false, `${f}: S/R ${r.tones[f].snrDb} dB`);
  });

  test('bipes 660 Hz (25% do tempo) + ruído: 660 presente com S/R alta; 1000 e 1300 ausentes', () => {
    const r = analyze([[660, 0.12, beeps]], { sigma: 0.003 });
    assert.equal(r.tones[660].present, true);
    assert.ok(r.tones[660].snrDb > 25, `S/R ${r.tones[660].snrDb}`);
    assert.equal(r.tones[1000].present, false);
    assert.equal(r.tones[1300].present, false);
    assert.equal(r.predominantHz, 660);
  });

  test('mistura dos três tons: os três presentes, inclusive um fraco (−50 dBFS)', () => {
    const r = analyze([[660, 0.12, beeps], [1000, 0.08], [1300, 0.0032]], { sigma: 0.001 });
    for (const f of FREQS) assert.equal(r.tones[f].present, true, `${f}: ${JSON.stringify(r.tones[f])}`);
    assert.equal(r.predominantHz, 1000);
  });

  test('tom abaixo de −60 dBFS conta como ausente, mesmo sem ruído', () => {
    const r = analyze([[1300, 0.0005]]);
    assert.ok(r.tones[1300].levelDbfs < DETECTION.minLevelDbfs);
    assert.equal(r.tones[1300].present, false);
  });

  test('vizinho forte (1000 Hz alto) não "vaza" para 660 nem 1300', () => {
    const r = analyze([[1000, 0.5]]);
    assert.equal(r.tones[1000].present, true);
    assert.equal(r.tones[660].present, false);
    assert.equal(r.tones[1300].present, false);
  });
});

describe('veredito do C7', () => {
  const mix = (...on) => analyze([[660, 0.12, beeps], ...(on.includes(1000) ? [[1000, 0.08]] : []), ...(on.includes(1300) ? [[1300, 0.08]] : [])], { sigma: 0.002 });

  test('janela com só os bipes → ISOLADO', () => {
    const v = classifyIsolation({ surface: 'window', analysis: mix() });
    assert.deepEqual([v.valid, v.isolated, v.code], [true, true, 'isolated']);
  });
  test('janela + 1000 Hz → mesmo navegador', () => {
    const v = classifyIsolation({ surface: 'window', analysis: mix(1000) });
    assert.deepEqual([v.valid, v.isolated, v.code], [true, false, 'same_browser']);
  });
  test('janela + 1300 Hz (com ou sem 1000) → sistema', () => {
    assert.equal(classifyIsolation({ surface: 'window', analysis: mix(1300) }).code, 'system');
    assert.equal(classifyIsolation({ surface: 'window', analysis: mix(1000, 1300) }).code, 'system');
  });
  test('aba ("browser") ou tela ("monitor") → INVÁLIDO, mesmo com os tons certos (o erro da execução de 26/11)', () => {
    for (const surface of ['browser', 'monitor', null]) {
      const v = classifyIsolation({ surface, analysis: mix() });
      assert.deepEqual([v.valid, v.code], [false, 'wrong_surface']);
    }
  });
  test('silêncio → INVÁLIDO (não "os bipes não apareceram" como conclusão de isolamento)', () => {
    const v = classifyIsolation({ surface: 'window', analysis: analyze([]) });
    assert.deepEqual([v.valid, v.code], [false, 'silent']);
  });
  test('som presente, mas sem os bipes → INVÁLIDO (janela errada)', () => {
    const v = classifyIsolation({ surface: 'window', analysis: analyze([[1000, 0.1]], { sigma: 0.002 }) });
    assert.deepEqual([v.valid, v.code], [false, 'no_660']);
  });
  test('nenhuma amostra → INVÁLIDO (no_samples)', () => {
    assert.equal(classifyIsolation({ surface: 'window', analysis: analyze([], { seconds: 0 }) }).code, 'no_samples');
  });
  test('amostra curta (< 4 s) → INVÁLIDO', () => {
    const v = classifyIsolation({ surface: 'window', analysis: analyze([[660, 0.12]], { seconds: 2 }) });
    assert.deepEqual([v.valid, v.code], [false, 'too_short']);
  });
});
