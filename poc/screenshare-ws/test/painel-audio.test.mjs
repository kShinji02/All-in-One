import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAlerts } from '../src/painel-alerts.js';

/* Phase D · D7 — alertas de áudio do painel (plano, 10): esvaziamento, dessincronia > 80 ms por 5 s, fonte
   indisponível, espectador sem suporte, regra anti-eco. Puros: só avaliam o que os clientes informaram. */

function snap(t, { audio = { system: { state: 'live' } }, client = {} } = {}) {
  return {
    t,
    rooms: [{ label: 'sala', viewers: 1, streams: [{ id: 1, name: 'Ana', state: 'live', quality: { fps: 30 }, server: { lastFrameAgoMs: 50, reconnections: 0, uplinkQueueMs: 10, audio }, publisher: { sentFps: 30, skippedNet: 0, skippedCpu: 0 },
      viewers: [{ viewer: 'E1', server: { linkCap: 2, decodeCap: 2, linkQueueMs: 20, linkStalled: false, audio: { subscribed: true } }, client: { decodedFps: 30, audioPlayer: 'running', audioUnderruns: 0, avSyncMs: 5, ...client }, reconnects: 0 }] }] }],
  };
}
const kinds = (h) => evaluateAlerts(h).map((a) => `${a.level}:${a.kind}`).sort();
const series = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('áudio normal: nenhum alerta', () => {
  assert.deepEqual(kinds(series(12, (i) => snap(i * 1000))), []);
});

test('esvaziamento: o contador do espectador subiu nos últimos 10 s', () => {
  const h = series(12, (i) => snap(i * 1000, { client: { audioUnderruns: i < 10 ? 0 : 3 } }));
  assert.deepEqual(kinds(h), ['warning:audio_esvaziando']);
  const old = series(30, (i) => snap(i * 1000, { client: { audioUnderruns: i < 5 ? 0 : 3 } }));
  assert.deepEqual(kinds(old), [], 'cortes antigos (fora da janela) não alertam');
});

test('dessincronia: só se |A/V| > 80 ms em TODOS os snapshots dos últimos 5 s (com sinal nos dois sentidos)', () => {
  assert.deepEqual(kinds(series(8, (i) => snap(i * 1000, { client: { avSyncMs: -120 } }))), ['warning:dessincronia']);
  assert.deepEqual(kinds(series(8, (i) => snap(i * 1000, { client: { avSyncMs: 120 } }))), ['warning:dessincronia']);
  assert.deepEqual(kinds(series(8, (i) => snap(i * 1000, { client: { avSyncMs: i === 6 ? 10 : 120 } }))), [], 'um instante dentro da meta: não sustentado');
  assert.deepEqual(kinds(series(8, (i) => snap(i * 1000, { client: { avSyncMs: undefined } }))), [], 'sem medida: não avalia');
});

test('fonte indisponível, espectador sem suporte, regra anti-eco (informação)', () => {
  assert.deepEqual(kinds([snap(1000, { audio: { system: { state: 'live' }, mic: { state: 'unavailable' } } })]), ['warning:audio_indisponivel']);
  assert.deepEqual(kinds([snap(1000, { client: { audioPlayer: 'unsupported' } })]), ['warning:audio_sem_suporte']);
  assert.deepEqual(kinds([snap(1000, { client: { echoGuard: true } })]), ['info:anti_eco']);
});
