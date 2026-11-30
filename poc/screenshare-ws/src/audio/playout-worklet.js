/**
 * Phase D · D3/D4 — AudioWorklet de reprodução (módulo próprio no MESMO domínio: a CSP do proxy do Discord exige).
 *
 * Um buffer circular POR FONTE (transmissão × sistema/microfone), indexado pelo quadro absoluto do AudioContext:
 * cada pacote decodificado é escrito na posição do tempo dele (calculada no espectador a partir do `captureMs` + D).
 * O mixer soma as fontes alinhadas, com ganho por fonte e geral. Lacunas viram silêncio com rampa de 5 ms (sem
 * estalo). Nada é gravado: as amostras só passam por aqui a caminho da saída.
 */
const RING = 1 << 17; // 131.072 quadros ≈ 2,7 s a 48 kHz
const RAMP = 240; // 5 ms a 48 kHz
const REPORT_FRAMES = 9600; // relatório a cada ~200 ms

class Source {
  constructor() {
    this.l = new Float32Array(RING);
    this.r = new Float32Array(RING);
    this.stamp = new Float64Array(RING).fill(-1); // quadro absoluto guardado em cada posição (-1 = vazio)
    this.gain = 1; // alvo (volume × mudo da fonte × da transmissão)
    this.g = 1; // ganho aplicado (suavizado, sem estalo ao mudar o volume)
    this.env = 0; // rampa de presença (0 = lacuna, 1 = dados)
    this.lastValid = -Infinity;
    this.inGap = false;
    this.started = false;
    this.underruns = 0;
    this.gapFrames = 0;
    this.played = 0;
    this.late = 0;
    this.overflow = 0;
    this.writtenUntil = -1;
    this.sum = 0;
    this.count = 0;
  }
}

class Playout extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sources = new Map();
    this.master = 1;
    this.m = 1;
    this.sinceReport = 0;
    this.port.onmessage = (event) => this.onMessage(event.data);
  }

  source(key) {
    let s = this.sources.get(key);
    if (!s) {
      s = new Source();
      this.sources.set(key, s);
    }
    return s;
  }

  onMessage(msg) {
    if (msg.t === 'write') this.write(msg);
    else if (msg.t === 'gain') this.source(msg.key).gain = msg.gain;
    else if (msg.t === 'master') this.master = msg.gain;
    else if (msg.t === 'remove') this.sources.delete(msg.key);
    else if (msg.t === 'clear') {
      const s = this.sources.get(msg.key);
      if (s) {
        s.stamp.fill(-1);
        s.writtenUntil = -1;
        s.started = false;
        s.inGap = false;
      }
    }
  }

  write({ key, start, planes }) {
    const s = this.source(key);
    const now = currentFrame;
    const l = planes[0];
    const r = planes[1] ?? planes[0];
    for (let i = 0; i < l.length; i += 1) {
      const f = start + i;
      if (f < now) {
        s.late += 1; // chegou depois da hora: não toca
        continue;
      }
      if (f >= now + RING - 128) {
        s.overflow += 1; // longe demais no futuro (não cabe no buffer)
        continue;
      }
      const p = f % RING;
      s.l[p] = l[i];
      s.r[p] = r[i];
      s.stamp[p] = f;
    }
    s.writtenUntil = Math.max(s.writtenUntil, start + l.length);
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] ?? out[0];
    const n = L.length;
    L.fill(0);
    if (R !== L) R.fill(0);
    const step = 1 / RAMP;
    for (const s of this.sources.values()) {
      for (let i = 0; i < n; i += 1) {
        const f = currentFrame + i;
        const p = f % RING;
        const valid = s.stamp[p] === f;
        // Rampa de saída antecipada: se daqui a 5 ms não houver dados, já começa a descer (lacuna sem estalo).
        const ahead = s.stamp[(f + RAMP) % RING] === f + RAMP;
        const want = valid && ahead ? 1 : valid ? Math.max(0, s.env - step) : 0;
        s.env = want > s.env ? Math.min(want, s.env + step) : want;
        s.g += (s.gain - s.g) * 0.002;
        if (valid) {
          if (s.inGap && s.started) s.underruns += 1; // faltou dado e depois voltou: um esvaziamento
          s.inGap = false;
          s.started = true;
          s.lastValid = f;
          const k = s.env * s.g;
          const a = s.l[p] * k;
          const b = s.r[p] * k;
          L[i] += a;
          if (R !== L) R[i] += b;
          s.sum += a * a;
          s.count += 1;
          s.played += 1;
          s.stamp[p] = -1; // consumido: nunca toca duas vezes
        } else if (s.started) {
          s.inGap = true;
          s.gapFrames += 1;
          s.count += 1;
        }
      }
    }
    this.m += (this.master - this.m) * 0.01;
    for (let i = 0; i < n; i += 1) {
      L[i] *= this.m;
      if (R !== L) R[i] *= this.m;
    }
    this.sinceReport += n;
    if (this.sinceReport >= REPORT_FRAMES) {
      this.sinceReport = 0;
      const keys = {};
      for (const [key, s] of this.sources) {
        keys[key] = { underruns: s.underruns, gapFrames: s.gapFrames, played: s.played, late: s.late, overflow: s.overflow, aheadFrames: Math.max(0, s.writtenUntil - currentFrame), level: s.count ? Math.sqrt(s.sum / s.count) : 0 };
        s.sum = 0;
        s.count = 0;
      }
      this.port.postMessage({ t: 'stats', frame: currentFrame, keys });
    }
    return true;
  }
}

registerProcessor('poc-playout', Playout);
