/**
 * Phase D · D4 — claquete REAL (teste manual): esta página pisca a tela inteira de branco e toca um bipe de 1 kHz no
 * mesmo instante, a cada 2 s. Compartilhe ESTA aba (com o áudio) como uma transmissão normal; o espectador com a
 * medição de claquete ligada mede a diferença entre o quadro branco e o bipe que ele toca, e manda ao painel.
 * O bipe é agendado no relógio do áudio (não para em segundo plano); o clarão, no requestAnimationFrame.
 */
const PERIOD_MS = 2000;
const $ = (id) => document.getElementById(id);
let ctx = null;
let running = false;

async function start() {
  if (running) return;
  running = true;
  ctx = new AudioContext();
  await ctx.resume();
  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  osc.frequency.value = 1000;
  env.gain.value = 0;
  osc.connect(env).connect(ctx.destination);
  osc.start();
  // Fronteiras de 2 s no relógio da página; o bipe é agendado no relógio do áudio pela relação medida agora,
  // descontando o atraso de saída que o navegador informa (o que vai para a captura da aba é o que sai).
  const out = ctx.outputLatency || ctx.baseLatency || 0;
  const perfNow = performance.now();
  const ctxNow = ctx.currentTime;
  const first = Math.ceil((perfNow + 300) / PERIOD_MS) * PERIOD_MS;
  for (let i = 0; i < 1800; i += 1) {
    const at = ctxNow + (first + i * PERIOD_MS - perfNow) / 1000 - out;
    env.gain.setValueAtTime(0.5, at);
    env.gain.setValueAtTime(0, at + 0.06);
  }
  let lastSlot = -1;
  const flash = $('flash');
  (function loop() {
    const now = performance.now();
    const slot = Math.floor(now / PERIOD_MS);
    const white = now - slot * PERIOD_MS < 80 && now >= first;
    flash.style.background = white ? '#fff' : '#05060a';
    if (white && slot !== lastSlot) lastSlot = slot;
    requestAnimationFrame(loop);
  })();
  $('play').textContent = 'Claquete tocando (deixe esta aba à vista)';
  $('play').disabled = true;
}

$('play').addEventListener('click', start);
