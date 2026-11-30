/**
 * Sonda das capacidades do WebCodecs neste navegador (Edge sem janela), medidas de verdade:
 * - VP8 com camadas temporais (scalabilityMode L1T2/L1T3) e o id da camada na saída;
 * - mudar o bitrate com configure() sem fechar o codificador: gera quadro-chave? o bitrate muda?
 * - quadro de entrada maior que a configuração: o codificador redimensiona sozinho?
 * Uso: node poc/screenshare-ws/stress/probe-codecs.mjs
 */
import { once } from "node:events";
import { createWsPocServer } from "../server.mjs";
import { openPage, startBrowser, stopBrowser } from "./browser.mjs";

const server = createWsPocServer({ log: () => undefined, publicUrl: null, discordClientId: null });
server.listen(0, "127.0.0.1");
await once(server, "listening");
await startBrowser();
try {
  const page = await openPage(`http://127.0.0.1:${server.address().port}/share?fake=1#room=x&key=x`, "probe");
  const result = await page.eval(
    `(async () => {
      const out = {};
      for (const mode of ['L1T1', 'L1T2', 'L1T3']) {
        const r = await VideoEncoder.isConfigSupported({ codec: 'vp8', width: 1280, height: 720, bitrate: 2500000, framerate: 30, latencyMode: 'realtime', scalabilityMode: mode }).catch((e) => ({ supported: false, error: String(e) }));
        out['vp8 ' + mode] = r.supported;
      }
      const canvas = new OffscreenCanvas(1920, 1080);
      const ctx = canvas.getContext('2d');
      const run = async ({ mode, frames, reconfigureAt, newBitrate, width = 1280, height = 720, startBitrate = 2500000 }) => {
        const chunks = [];
        const enc = new VideoEncoder({ output: (c, meta) => chunks.push({ i: chunks.length, type: c.type, bytes: c.byteLength, tl: meta?.svc?.temporalLayerId ?? null, w: meta?.decoderConfig?.codedWidth ?? null }), error: (e) => chunks.push({ error: String(e) }) });
        const cfg = { codec: 'vp8', width, height, bitrate: startBitrate, framerate: 30, latencyMode: 'realtime', bitrateMode: 'variable', ...(mode ? { scalabilityMode: mode } : {}) };
        enc.configure(cfg);
        for (let n = 0; n < frames; n += 1) {
          if (n === reconfigureAt) enc.configure({ ...cfg, bitrate: newBitrate });
          ctx.fillStyle = 'hsl(' + ((n * 7) % 360) + ' 60% 30%)'; ctx.fillRect(0, 0, 1920, 1080);
          for (let i = 0; i < 60; i += 1) { ctx.fillStyle = 'hsl(' + ((i * 37 + n * 5) % 360) + ' 70% 55%)'; ctx.fillRect((i * 97 + n * 11) % 1900, (i * 53 + n * 7) % 1060, 120, 70); }
          const f = new VideoFrame(canvas, { timestamp: n * 33333 });
          enc.encode(f, { keyFrame: n === 0 });
          f.close();
          await enc.flush();
        }
        enc.close();
        return chunks;
      };
      const svc = await run({ mode: 'L1T3', frames: 12 });
      out.l1t3Pattern = svc.map((c) => (c.type === 'key' ? 'K' : 'd') + c.tl).join(' ');
      const re = await run({ frames: 90, reconfigureAt: 45, newBitrate: 600000 });
      const sum = (a) => a.reduce((s, c) => s + c.bytes, 0);
      out.reconfigure = {
        keyframesAfter: re.slice(45).filter((c) => c.type === 'key').map((c) => c.i),
        kbpsBefore: Math.round((sum(re.slice(15, 45)) * 8) / 1000),
        kbpsAfter: Math.round((sum(re.slice(60, 90)) * 8) / 1000),
        errors: re.filter((c) => c.error).map((c) => c.error),
      };
      const scaled = await run({ frames: 3, width: 854, height: 480 });
      out.scaleFrom1080To480 = { ok: !scaled.some((c) => c.error), decoderConfigWidth: scaled[0]?.w, errors: scaled.filter((c) => c.error).map((c) => c.error) };
      // Decodificar só parte das camadas (o que o servidor fará por espectador): funciona sem erro?
      {
        const enc = [];
        const e = new VideoEncoder({ output: (c, meta) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); enc.push({ type: c.type, ts: c.timestamp, tl: meta?.svc?.temporalLayerId ?? 0, d }); }, error: () => undefined });
        e.configure({ codec: 'vp8', width: 1280, height: 720, bitrate: 2500000, framerate: 30, latencyMode: 'realtime', scalabilityMode: 'L1T3' });
        for (let n = 0; n < 60; n += 1) {
          ctx.fillStyle = 'hsl(' + ((n * 7) % 360) + ' 60% 30%)'; ctx.fillRect(0, 0, 1920, 1080);
          for (let i = 0; i < 60; i += 1) { ctx.fillStyle = 'hsl(' + ((i * 37 + n * 5) % 360) + ' 70% 55%)'; ctx.fillRect((i * 97 + n * 11) % 1900, (i * 53 + n * 7) % 1060, 120, 70); }
          const f = new VideoFrame(canvas, { timestamp: n * 33333 }); e.encode(f, { keyFrame: n === 0 }); f.close();
        }
        await e.flush(); e.close();
        out.layerBytes = [0, 1, 2].map((tl) => Math.round(enc.filter((c) => c.tl === tl).reduce((s, c) => s + c.d.length, 0) / 1024) + ' KB');
        for (const maxTl of [2, 1, 0]) {
          let outputs = 0; const errors = [];
          const dec = new VideoDecoder({ output: (f) => { outputs += 1; f.close(); }, error: (er) => errors.push(String(er)) });
          dec.configure({ codec: 'vp8', codedWidth: 1280, codedHeight: 720 });
          for (const c of enc) if (c.tl <= maxTl) dec.decode(new EncodedVideoChunk({ type: c.type, timestamp: c.ts, data: c.d }));
          await dec.flush().catch((er) => errors.push(String(er)));
          out['decode tl<=' + maxTl] = { sent: enc.filter((c) => c.tl <= maxTl).length, outputs, errors };
        }
      }
      return out;
    })()`,
    true,
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await stopBrowser();
  await server.shutdown();
}
