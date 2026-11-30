/**
 * Phase D — etapa D0 (DIAGNÓSTICO, não implementação): utilidades das páginas de teste manual.
 * Só registram METADADOS (capacidades, estados, números). Nenhuma amostra de áudio é guardada ou enviada.
 */
export const $ = (id) => document.getElementById(id);

/** Resultados desta execução; enviados ao servidor da PoC só quando o usuário clica em "Enviar resultados". */
export const results = { page: '', startedAt: new Date().toISOString(), userAgent: navigator.userAgent, steps: {} };

export function record(step, data) {
  results.steps[step] = { ...(results.steps[step] ?? {}), ...data, at: new Date().toISOString() };
  render();
}

export function render() {
  const out = $('results');
  if (out) out.textContent = JSON.stringify(results, null, 2);
  for (const [step, data] of Object.entries(results.steps)) {
    const el = document.querySelector(`[data-step="${step}"] .verdict`);
    if (el && data.verdict) {
      el.textContent = data.verdict;
      el.dataset.ok = String(data.ok);
    }
  }
}

/** Pergunta "você ouviu?" — a resposta humana é o resultado (o código não sabe se o som saiu da caixa). */
export function askHeard(step, label = 'Você ouviu o som?') {
  return new Promise((resolve) => {
    const box = document.querySelector(`[data-step="${step}"] .ask`);
    box.innerHTML = `<span>${label}</span> <button type="button" data-a="sim">Sim</button> <button type="button" data-a="não">Não</button>`;
    box.querySelectorAll('button').forEach((b) =>
      b.addEventListener('click', () => {
        box.textContent = `Resposta: ${b.dataset.a}`;
        resolve(b.dataset.a === 'sim');
      }),
    );
  });
}

/** Nível RMS (um número) de um AudioData — usado só para saber se há som; as amostras são descartadas. */
export function rmsOf(audioData) {
  try {
    const frames = audioData.numberOfFrames;
    const buf = new Float32Array(frames);
    audioData.copyTo(buf, { planeIndex: 0, format: 'f32-planar' });
    let sum = 0;
    for (let i = 0; i < frames; i += 1) sum += buf[i] * buf[i];
    return Math.sqrt(sum / frames);
  } catch {
    return null;
  }
}

export function stats(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, min: round(s[0]), p50: round(pick(0.5)), p95: round(pick(0.95)), max: round(s.at(-1)) };
}
export const round = (x, d = 1) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);

export async function submit() {
  const status = $('submit-status');
  status.textContent = 'Enviando…';
  try {
    const res = await fetch('/poc-api/d0/resultado', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(results) });
    const body = await res.json().catch(() => ({}));
    status.textContent = res.ok ? `Resultados registrados (${body.file ?? 'ok'}).` : `Falha ao registrar (${res.status}). Copie o texto abaixo e cole no chat.`;
  } catch (error) {
    status.textContent = `Falha ao registrar (${error?.message ?? error}). Copie o texto abaixo e cole no chat.`;
  }
}
