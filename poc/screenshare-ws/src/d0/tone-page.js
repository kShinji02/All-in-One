/* Página /diagnostico/tom?f=1300: tom contínuo para o teste de isolamento do áudio de janela (C7). */
import { playTone } from './tones.js';

const freq = Math.min(4000, Math.max(100, Number(new URLSearchParams(location.search).get('f')) || 1300));
const button = document.getElementById('play');
document.getElementById('freq').textContent = `(${freq} Hz)`;
let stop = null;
button.addEventListener('click', async () => {
  if (stop) {
    stop();
    stop = null;
    button.textContent = 'Tocar';
    return;
  }
  stop = await playTone({ freq, gain: 0.08 });
  button.textContent = 'Parar';
});
