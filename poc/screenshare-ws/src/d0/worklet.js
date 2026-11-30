/* D0 — AudioWorklet de teste: gera um tom senoidal curto (só para verificar se o módulo carrega pelo proxy). */
class D0Tone extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.freq = options.processorOptions?.freq ?? 523.25;
    this.left = Math.round((options.processorOptions?.seconds ?? 1) * sampleRate);
    this.phase = 0;
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    for (let i = 0; i < out[0].length; i += 1) {
      const v = this.left > 0 ? 0.2 * Math.sin(this.phase) : 0;
      this.phase += (2 * Math.PI * this.freq) / sampleRate;
      this.left -= 1;
      for (const ch of out) ch[i] = v;
    }
    return this.left > -sampleRate; // mantém um pouco de silêncio e encerra
  }
}
registerProcessor('d0-tone', D0Tone);
