import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTimebase } from '../src/audio/timebase.js';
import { PUBLISHER_METRICS, sanitizeMetrics } from '../monitor.mjs';

/* Phase D · D2 — base de tempo por trilha (pura) e métricas de áudio do transmissor para o painel. */

describe('base de tempo por trilha', () => {
  test('antes de observar, não converte (não inventa um horário)', () => {
    const tb = createTimebase();
    assert.equal(tb.offsetMs, null);
    assert.equal(tb.toPerfMs(1_000_000), null);
  });

  test('relógio da página (|offset| < 1 s, como o áudio capturado na D0): o timestamp JÁ é o instante de captura', () => {
    const tb = createTimebase();
    for (let i = 0; i < 100; i += 1) tb.observe(5_000_000 + i * 10_000, 5000 + i * 10 + 7 + (i % 7) * 4);
    assert.equal(tb.pageClock, true);
    assert.equal(tb.toPerfMs(5_000_000), 5000, 'não soma o atraso de entrega (7 ms)');
  });

  test('offset = menor (chegada − timestamp): o atraso variável de entrega não entra na conversão', () => {
    const tb = createTimebase({ pageClockToleranceMs: 0 }); // força o envelope (outro relógio)
    for (let i = 0; i < 100; i += 1) tb.observe(5_000_000 + i * 10_000, 5000 + i * 10 + 7 + (i % 7) * 4); // 7 ms fixos + 0–24 ms de variação
    assert.equal(tb.offsetMs, 7);
    assert.equal(tb.toPerfMs(5_000_000), 5007);
    assert.ok(tb.deliveryJitterMs >= 0 && tb.deliveryJitterMs <= 24);
  });

  test('funciona com relógios de origens bem diferentes (vídeo no relógio do sistema, como medido na D0)', () => {
    const tb = createTimebase();
    const origin = 182_918_077_000; // ~2,1 dias, em ms
    for (let i = 0; i < 50; i += 1) tb.observe((origin + i * 33) * 1000, 1000 + i * 33 + 3);
    assert.equal(tb.pageClock, false);
    assert.equal(Math.round(tb.offsetMs), Math.round(1003 - origin));
    assert.equal(Math.round(tb.toPerfMs((origin + 330) * 1000)), 1333);
  });

  test('a janela móvel acompanha deriva lenta entre os relógios (o mínimo antigo expira)', () => {
    const tb = createTimebase({ windowMs: 10_000, pageClockToleranceMs: 0 });
    for (let i = 0; i < 3000; i += 1) {
      const at = i * 10;
      tb.observe(at * 1000, at + 5 + at * 0.0001); // +1 ms a cada 10 s
    }
    // Último instante (29.990 ms): a diferença real é ~8 ms; o mínimo da janela (últimos 10 s) é ~7 ms, nunca os 5 ms do início.
    assert.ok(tb.offsetMs > 6.9 && tb.offsetMs < 8.1, `offset ${tb.offsetMs}`);
  });

  test('entradas inválidas são ignoradas', () => {
    const tb = createTimebase();
    tb.observe(NaN, 10);
    tb.observe(10, Infinity);
    assert.equal(tb.samples, 0);
  });
});

describe('métricas de áudio do transmissor (painel)', () => {
  test('só números e estados conhecidos; nada de amostras ou texto livre', () => {
    const out = sanitizeMetrics(PUBLISHER_METRICS, { audioState: 'live', audioPacketsPerSec: 50, audioSentKbps: 98.4, audioDropped: 0, audioLevel: 0.18, audioSampleRate: 48000, audioChannels: 2, audioProcessingOff: true, audioJitterMs: 2, audioSamples: [0.1, 0.2], audioDevice: 'Realtek', audioLevelBad: 9 });
    assert.deepEqual(out, { audioState: 'live', audioPacketsPerSec: 50, audioSentKbps: 98.4, audioDropped: 0, audioLevel: 0.2, audioSampleRate: 48000, audioChannels: 2, audioProcessingOff: true, audioJitterMs: 2 });
    assert.equal(sanitizeMetrics(PUBLISHER_METRICS, { audioState: 'gravando' }).audioState, undefined);
  });
});
