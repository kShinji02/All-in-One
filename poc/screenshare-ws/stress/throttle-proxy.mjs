/**
 * Proxy TCP local (127.0.0.1) com limite de banda por sentido, para simular conexões lentas,
 * participantes que param de ler e quedas abruptas de UM participante.
 * Só repassa para o servidor local da PoC; não fala com mais ninguém.
 *
 * Os limites são aplicados com um "balde de fichas": quando o sentido está limitado, o proxy
 * para de ler da origem (pressão TCP real), em vez de acumular dados sem limite.
 */
import net from "node:net";

const TICK_MS = 10;
const MAX_PENDING = 256 * 1024; // acima disso, para de ler da origem (backpressure TCP)

/**
 * Um sentido do túnel: lê de `src`, escreve em `dst`, respeitando o perfil de `cfg()`:
 * rate (bytes/s), delayMs (atraso fixo de um sentido) e jitterMs (atraso extra aleatório 0..jitter).
 * A ORDEM dos bytes é preservada (como no TCP): o jitter atrasa, mas nunca reordena.
 */
function pump(src, dst, cfg, paused) {
  const queue = []; // { chunk, at }
  let pending = 0;
  let budget = 0;
  let last = performance.now();
  let lastAt = 0;
  const maxPending = () => {
    const { rate, delayMs, jitterMs } = cfg();
    // Sem limite de banda, a fila do atraso precisa caber banda × atraso; com limite, é o "buffer do roteador".
    return rate === Infinity && (delayMs || jitterMs) ? 8 * 1024 * 1024 : MAX_PENDING;
  };
  src.on("data", (chunk) => {
    const { rate, delayMs = 0, jitterMs = 0 } = cfg();
    if (rate === Infinity && !delayMs && !jitterMs && queue.length === 0 && !paused()) {
      if (!dst.write(chunk)) src.pause(), dst.once("drain", () => src.resume());
      return;
    }
    lastAt = Math.max(lastAt, performance.now() + delayMs + Math.random() * jitterMs);
    queue.push({ chunk, at: lastAt });
    pending += chunk.length;
    if (pending > maxPending()) src.pause();
  });
  const timer = setInterval(() => {
    const at = performance.now();
    const { rate } = cfg();
    budget = rate === Infinity ? Infinity : Math.min(budget + (rate * (at - last)) / 1000, Math.max(rate / 10, 16 * 1024));
    last = at;
    if (paused()) return;
    while (queue.length && budget > 0 && queue[0].at <= at) {
      const item = queue[0];
      let chunk = item.chunk;
      if (chunk.length > budget) {
        const part = chunk.subarray(0, Math.floor(budget));
        item.chunk = chunk.subarray(part.length);
        chunk = part;
      } else queue.shift();
      if (chunk.length === 0) break;
      budget -= chunk.length;
      pending -= chunk.length;
      dst.write(chunk);
    }
    if (pending <= maxPending() / 2 && src.isPaused() && !paused()) src.resume();
  }, TICK_MS);
  timer.unref();
  const stop = () => clearInterval(timer);
  src.on("close", stop);
  dst.on("close", stop);
}

/**
 * @param {{ targetPort: number, upBps?: number, downBps?: number }} options
 *   up = cliente → servidor; down = servidor → cliente. Infinity = sem limite.
 */
export function createThrottleProxy({ targetPort, upBps = Infinity, downBps = Infinity, delayMs = 0, jitterMs = 0 }) {
  // delayMs/jitterMs valem para CADA sentido (o RTT extra é o dobro do atraso).
  const state = { upBps, downBps, delayMs, jitterMs, stalled: false, refuse: false };
  const pairs = new Set();
  const server = net.createServer((client) => {
    if (state.refuse) return client.destroy(); // "rede fora do ar": recusa novas conexões
    const upstream = net.connect(targetPort, "127.0.0.1");
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    const pair = { client, upstream };
    pairs.add(pair);
    const close = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", close).on("close", close);
    upstream.on("error", close).on("close", close);
    pump(client, upstream, () => ({ rate: state.upBps, delayMs: state.delayMs, jitterMs: state.jitterMs }), () => false);
    pump(upstream, client, () => ({ rate: state.downBps, delayMs: state.delayMs, jitterMs: state.jitterMs }), () => state.stalled);
  });
  return {
    listen: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port))),
    set(next) {
      Object.assign(state, next);
    },
    /** Queda abrupta: derruba as conexões abertas sem fechamento do WebSocket (como uma rede que cai). */
    cutAll() {
      for (const { client, upstream } of pairs) {
        client.destroy();
        upstream.destroy();
      }
    },
    close: () =>
      new Promise((resolve) => {
        for (const { client, upstream } of pairs) client.destroy(), upstream.destroy();
        server.close(() => resolve());
      }),
  };
}
