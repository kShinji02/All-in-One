import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAYOUT, createClockMap, createDelayController, planWrite, stretch } from '../src/audio/sync.js';
import { VIEWER_STREAM_METRICS, sanitizeMetrics } from '../monitor.mjs';

/* Phase D · D3/D4 — lógica pura da reprodução: atraso D, posição de escrita, compressão de tempo, relógio. */

const SR = 48000;

describe('atraso de reprodução D (plano, 5.4)', () => {
  test('sem amostras, fica no inicial (PLAYOUT.initialMs); D fixo (D3) nunca muda', () => {
    const d = createDelayController();
    assert.equal(d.update(0), PLAYOUT.initialMs);
    const fixed = createDelayController({ adaptive: false });
    for (let t = 0; t < 10_000; t += 20) fixed.observeAudio(300, t);
    assert.equal(fixed.update(10_000), PLAYOUT.initialMs);
  });

  test('o 1º segundo é ignorado (1º quadro-chave, carga do worklet): uma rajada inicial não leva D ao teto', () => {
    const d = createDelayController();
    for (let t = 0; t < 900; t += 20) d.observeAudio(390, t); // rajada de pacotes velhos na partida
    for (let t = 1000; t < 3000; t += 20) d.observeAudio(50, t);
    assert.ok(d.update(3000) <= PLAYOUT.initialMs, 'não subiu por causa da partida');
  });

  test('sobe na hora para p95 + 20 ms; desce no máximo 10 ms a cada 2 s; respeita 60–400 ms', () => {
    const d = createDelayController();
    for (let t = 0; t < 1000; t += 20) d.observeAudio(10, t);
    for (let t = 1000; t < 3000; t += 20) d.observeAudio(200, t);
    assert.equal(d.update(3000), 220, 'subiu de uma vez');
    for (let t = 3000; t < 9000; t += 20) d.observeAudio(10, t);
    // Depois de 5 s só com 10 ms, o alvo é 60 (mínimo): a descida é de 10 ms por vez, a cada 2 s.
    const seen = [];
    for (let t = 9000; t <= 21_000; t += 500) {
      d.observeAudio(10, t);
      seen.push(d.update(t));
    }
    for (let i = 1; i < seen.length; i += 1) assert.ok(seen[i - 1] - seen[i] <= 10, `desceu ${seen[i - 1] - seen[i]} ms de uma vez`);
    assert.ok(seen.at(-1) < 220 && seen.at(-1) >= 60);
    for (let t = 21_000; t < 30_000; t += 20) d.observeAudio(5000, t);
    assert.equal(d.update(30_000), 400, 'teto de 400 ms');
  });

  test('o vídeo também entra: D = max(p95 do áudio, p95 do vídeo) + 20', () => {
    const d = createDelayController();
    for (let t = 1000; t < 3000; t += 20) {
      d.observeAudio(40, t);
      d.observeVideo(150, t);
    }
    assert.equal(d.update(3000), 170);
    assert.deepEqual(d.inputs(3000), { audioP95: 40, videoP95: 150 });
  });

  test('pacote atrasado: caso isolado soma só 10 ms; atrasos repetidos sobem D já ao maior visto + 20', () => {
    const d = createDelayController();
    for (let t = 1000; t < 3000; t += 20) d.observeAudio(40, t);
    const before = d.update(3000);
    assert.equal(d.onUnderrun(390, 3000), before + 10, 'um atraso isolado: só +10 ms (não vai aos 390)');
    for (let t = 3000; t < 3600; t += 20) d.onUnderrun(250, t);
    assert.ok(d.ms >= 250, `atrasos repetidos sobem D (${d.ms})`);
  });

  test('D6: depois de um atraso ISOLADO (fora da partida), D também não desce por 30 s; na partida, não segura', () => {
    const d = createDelayController();
    for (let t = 1000; t < 13_000; t += 20) d.observeAudio(40, t);
    d.update(13_000);
    const raised = d.onUnderrun(200, 13_000);
    for (let t = 13_000; t < 42_000; t += 20) d.observeAudio(40, t);
    assert.equal(d.update(42_000), raised, 'segura 30 s depois de um atraso isolado');
    for (let t = 42_000; t < 46_000; t += 20) d.observeAudio(40, t);
    d.update(44_000);
    assert.ok(d.update(46_100) < raised, 'depois volta a descer devagar');
    // partida: atraso isolado nos primeiros 10 s não segura D (desce normalmente depois de 2 s)
    const s = createDelayController();
    for (let t = 1000; t < 3000; t += 20) s.observeAudio(40, t);
    s.update(3000);
    const up = s.onUnderrun(200, 3000);
    for (let t = 3000; t < 5200; t += 20) s.observeAudio(40, t);
    assert.ok(s.update(5200) < up, 'na partida, D volta a descer');
  });

  test('depois de um surto de atrasos, D não desce por 30 s; o piso de segundo plano vale e sai', () => {
    const d = createDelayController();
    for (let t = 1000; t < 3000; t += 20) d.observeAudio(40, t);
    d.update(3000);
    for (let t = 3000; t < 3100; t += 20) d.onUnderrun(300, t);
    const high = d.ms;
    for (let t = 3100; t < 30_000; t += 20) d.observeAudio(40, t);
    assert.equal(d.update(30_000), high, 'segura por 30 s');
    for (let t = 30_000; t < 40_000; t += 20) d.observeAudio(40, t);
    assert.ok(d.update(40_000) < high, 'depois volta a descer');
    const b = createDelayController();
    for (let t = 0; t < 8000; t += 20) b.observeAudio(40, t);
    b.setFloor(200);
    assert.equal(b.update(5000), 200);
    b.setFloor(0);
    assert.equal(b.update(8000), 190, 'sem piso, desce devagar (10 ms por vez)');
  });

  test('reset (reconexão) volta ao inicial e recomeça o aquecimento', () => {
    const d = createDelayController();
    for (let t = 1000; t < 3000; t += 20) d.observeAudio(300, t);
    d.update(3000);
    d.reset();
    assert.equal(d.ms, PLAYOUT.initialMs);
    d.observeAudio(390, 3100);
    assert.equal(d.update(3200), PLAYOUT.initialMs);
  });
});

describe('posição de escrita no buffer (planWrite)', () => {
  const base = { length: 960, renderFrame: 100_000, sampleRate: SR };

  test('1º pacote: direto na posição ideal; se já passou do render, vai para logo depois dele (atrasado)', () => {
    assert.deepEqual(planWrite({ ...base, nextFrame: null, targetFrame: 110_000 }), { start: 110_000, adjust: 0, reset: true, late: false });
    const late = planWrite({ ...base, nextFrame: null, targetFrame: 99_000 });
    assert.equal(late.late, true);
    assert.ok(late.start > base.renderFrame);
  });

  test('contínuo: erro ≤ 2 ms → sem correção; maior → no máximo 1 amostra a cada 200 (0,5%)', () => {
    assert.deepEqual(planWrite({ ...base, nextFrame: 110_000, targetFrame: 110_050 }), { start: 110_000, adjust: 0, reset: false, late: false });
    const ahead = planWrite({ ...base, nextFrame: 110_000 + 960, targetFrame: 110_000 }); // tocando 20 ms atrasado
    assert.deepEqual([ahead.start, ahead.adjust, ahead.reset], [110_960, 4, false]);
    const behind = planWrite({ ...base, nextFrame: 110_000, targetFrame: 110_960 });
    assert.equal(behind.adjust, -4, 'adiantado: repete amostras');
  });

  test('erro acima do teto (200 ms) ou continuidade já tocada → recomeça na posição ideal (nunca acumula atraso)', () => {
    const jump = planWrite({ ...base, nextFrame: 130_000, targetFrame: 110_000 });
    assert.deepEqual([jump.start, jump.reset], [110_000, true]);
    const gap = planWrite({ ...base, nextFrame: 99_000, targetFrame: 110_000 });
    assert.deepEqual([gap.start, gap.reset], [110_000, true]);
  });
});

describe('compressão/expansão de tempo (stretch)', () => {
  const ramp = (n) => Float32Array.from({ length: n }, (_, i) => i);

  test('tira e repete amostras espaçadas; tamanho certo; nunca a 1ª nem a última', () => {
    const [dropped] = stretch([ramp(960)], 4);
    assert.equal(dropped.length, 956);
    assert.equal(dropped[0], 0);
    assert.equal(dropped.at(-1), 959);
    const [dup] = stretch([ramp(960)], -4);
    assert.equal(dup.length, 964);
    assert.equal(dup[0], 0);
    assert.equal(dup.at(-1), 959);
    // As amostras continuam em ordem (sem saltos para trás): só pequenas variações locais.
    for (let i = 1; i < dup.length; i += 1) assert.ok(dup[i] >= dup[i - 1]);
  });

  test('os canais recebem a mesma correção; adjust 0 devolve o mesmo bloco', () => {
    const l = ramp(960);
    const r = ramp(960).map((x) => -x);
    const [a, b] = stretch([l, r], 3);
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i += 1) assert.equal(a[i], -b[i]);
    const same = [l];
    assert.equal(stretch(same, 0), same);
  });
});

describe('relógio do servidor ↔ quadro do AudioContext', () => {
  test('converte nos dois sentidos, suaviza a oscilação e salta numa mudança grande', () => {
    const map = createClockMap({ sampleRate: SR });
    assert.equal(map.ready, false);
    map.observe(10, 1_000_000); // contexto em 10 s quando o servidor marca 1.000.000 ms
    assert.equal(map.frameAt(1_000_000), 480_000);
    assert.equal(Math.round(map.serverAt(480_000 + 48_000)), 1_001_000);
    map.observe(10.003, 1_000_000); // oscilação de 3 ms: só 5% entra
    assert.ok(Math.abs(map.offsetMs - (10_000 - 1_000_000 + 0.15)) < 0.01);
    map.observe(12, 1_000_000); // contexto suspenso/retomado: salto de 2 s
    assert.equal(map.frameAt(1_000_000), 576_000);
  });
});

describe('métricas de reprodução do espectador (painel)', () => {
  test('diferença A/V com sinal; estados fechados; nada de texto livre', () => {
    const out = sanitizeMetrics(VIEWER_STREAM_METRICS, { audioPlayer: 'running', audioPlaying: true, audioDelayMs: 112.4, audioUnderruns: 0, avSyncMs: -18.6, avSyncAbsP95Ms: 22, audioPlayer2: 'x', audioSamples: [1, 2], echoGuard: true });
    assert.deepEqual(out, { audioPlayer: 'running', audioPlaying: true, audioDelayMs: 112.4, audioUnderruns: 0, avSyncMs: -18.6, avSyncAbsP95Ms: 22, echoGuard: true });
    assert.equal(sanitizeMetrics(VIEWER_STREAM_METRICS, { audioPlayer: 'tocando' }).audioPlayer, undefined);
    assert.equal(sanitizeMetrics(VIEWER_STREAM_METRICS, { avSyncMs: -99_999 }).avSyncMs, -10_000);
  });
});
