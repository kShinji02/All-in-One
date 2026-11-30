import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { SILENT, SILENT_PAGE_SCRIPT } from '../stress/browser.mjs';

/* Modo silencioso dos testes automatizados (POC_SILENT). A prova física (nenhum som nas caixas) é do medidor do
 * Windows, stress/silent-check.sh; aqui fica a lógica: padrão ligado, o que o script das páginas muda e que nenhum
 * script abre navegador por fora do harness central. */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plain = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

/** Roda o script das páginas num "navegador" de mentira e devolve o que ele repassou às APIs originais. */
function runPageScript(pathname) {
  const calls = { gdm: [], ctx: [], links: [] };
  class FakeAudioNode {
    constructor(context, name) {
      this.context = context;
      this.name = name;
    }
    connect(dest) {
      calls.links.push([this.name, dest.name]);
      return dest;
    }
  }
  class FakeGainNode extends FakeAudioNode {
    constructor(context, { gain }) {
      super(context, `gain${gain}`);
    }
  }
  class FakeAudioContext {
    constructor(opts) {
      calls.ctx.push(plain(opts));
      this.destination = new FakeAudioNode(this, 'destination');
    }
  }
  const sandbox = {
    location: { pathname },
    navigator: { mediaDevices: { getDisplayMedia: (o) => (calls.gdm.push(plain(o)), Promise.resolve('stream')) } },
    AudioContext: FakeAudioContext,
    AudioNode: FakeAudioNode,
    GainNode: FakeGainNode,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(SILENT_PAGE_SCRIPT, sandbox);
  return { sandbox, calls };
}

describe('modo silencioso (POC_SILENT)', () => {
  test('ligado por padrão; POC_SILENT=0 desliga', () => {
    if (process.env.POC_SILENT === undefined) assert.equal(SILENT, true);
    const read = (env) => execFileSync(process.execPath, ['-e', "import('./stress/browser.mjs').then((m) => process.stdout.write(String(m.SILENT)))"], { cwd: ROOT, env: { ...process.env, POC_SILENT: env } }).toString();
    assert.equal(read('0'), 'false');
    assert.equal(read('1'), 'true');
  });

  test('espectador/transmissor: captura com suppressLocalAudioPlayback; AudioContext no dispositivo real com ganho zero no fim', () => {
    const { sandbox, calls } = runPageScript('/');
    assert.equal(sandbox.__pocSilent, true);
    sandbox.navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, suppressLocalAudioPlayback: false } });
    sandbox.navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    assert.deepEqual(calls.gdm[0], { video: true, audio: { echoCancellation: false, suppressLocalAudioPlayback: true } });
    assert.deepEqual(calls.gdm[1], { video: true, audio: false }, 'sem áudio pedido, nada muda');
    const ctx = new sandbox.AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    assert.deepEqual(calls.ctx[0], { sampleRate: 48000, latencyHint: 'interactive' }, 'opções intactas, mesmo dispositivo');
    const player = new sandbox.AudioNode(ctx, 'worklet');
    assert.equal(player.connect(ctx.destination), ctx.destination, 'connect devolve o destino pedido (encadeamento)');
    new sandbox.AudioNode(ctx, 'analisador').connect(player);
    assert.deepEqual(calls.links, [['gain0', 'destination'], ['worklet', 'gain0'], ['analisador', 'worklet']], 'só o que ia às caixas passa pelo ganho 0');
  });

  test('página-fonte da claquete: a saída fica normal (o som precisa chegar à captura, que o silencia)', () => {
    const { sandbox, calls } = runPageScript('/diagnostico/claquete');
    assert.equal(sandbox.__pocSilent, true);
    const ctx = new sandbox.AudioContext();
    new sandbox.AudioNode(ctx, 'bipe').connect(ctx.destination);
    assert.deepEqual(calls.links, [['bipe', 'destination']]);
  });

  test('nenhum script de teste abre navegador por fora de stress/browser.mjs; só a captura real dispensa --mute-audio', () => {
    const files = ['e2e', 'stress'].flatMap((d) => readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.mjs')).map((f) => path.join(d, f)));
    const unmuted = [];
    for (const f of files) {
      const src = readFileSync(path.join(ROOT, f), 'utf8');
      if (f !== path.join('stress', 'browser.mjs')) assert.doesNotMatch(src, /spawn\([^)]*(EDGE|edge|brave|chrome)/i, `${f} abre navegador por conta própria`);
      if (/muteAudio:\s*false/.test(src)) unmuted.push(path.basename(f));
    }
    assert.deepEqual(unmuted.sort(), ['independent-viewer.e2e.mjs', 'real-capture.e2e.mjs']);
  });
});
