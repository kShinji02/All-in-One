// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error módulo .js do Worker, sem tipos
import worker, { tunnelOrigin, upstreamUrl } from '../../worker/index.js';

/*
 * Worker da Cloudflare: /tela/* vai para o servidor de telas (endereço do Quick Tunnel no KV); o resto são os
 * arquivos estáticos (ASSETS). Testado com fetch e bindings falsos, sem rede.
 */

const TUNNEL = 'https://abc-def-ghi.trycloudflare.com';
const env = (origin: string | null) => ({
  ASSETS: { fetch: vi.fn(async () => new Response('estatico')) },
  TELA: { get: vi.fn(async () => origin) },
});

describe('Worker /tela', () => {
  it('fora de /tela, serve os arquivos estáticos sem ler o KV', async () => {
    const e = env(TUNNEL);
    const res = await worker.fetch(new Request('https://x.workers.dev/assets/a.js'), e);
    expect(await res.text()).toBe('estatico');
    expect(e.TELA.get).not.toHaveBeenCalled();
  });

  it('/tela redireciona para /tela/ mantendo os parâmetros do Discord', async () => {
    const res = await worker.fetch(new Request('https://x.workers.dev/tela?frame_id=1&instance_id=i'), env(TUNNEL));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://x.workers.dev/tela/?frame_id=1&instance_id=i');
  });

  it('tira o prefixo /tela e mantém a busca', () => {
    expect(upstreamUrl('https://x/tela/', TUNNEL)).toBe(`${TUNNEL}/`);
    expect(upstreamUrl('https://x/tela/ws?room=r&role=viewer', TUNNEL)).toBe(`${TUNNEL}/ws?room=r&role=viewer`);
    expect(upstreamUrl('https://x/tela/assets/viewer.js', TUNNEL)).toBe(`${TUNNEL}/assets/viewer.js`);
  });

  it('só aceita endereço de Quick Tunnel no KV (nunca vira proxy aberto)', async () => {
    for (const bad of ['https://evil.com', 'http://abc.trycloudflare.com', 'https://a.trycloudflare.com.evil.com', '', null]) {
      expect(await tunnelOrigin(env(bad)), String(bad)).toBeNull();
    }
    expect(await tunnelOrigin(env(`${TUNNEL}/`))).toBe(TUNNEL);
  });

  it('sem servidor de telas: página explicando, com 503 e sem cache', async () => {
    const res = await worker.fetch(new Request('https://x.workers.dev/tela/'), env(null));
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toContain('servidor de telas está desligado');
  });

  it('encaminha método, cabeçalhos e corpo ao túnel; túnel parado vira a página explicativa', async () => {
    const calls: Request[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(input as Request);
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    try {
      const req = new Request('https://x.workers.dev/tela/poc-api/report', { method: 'POST', body: '{"a":1}', headers: { origin: 'https://1.discordsays.com', 'content-type': 'application/json' } });
      const res = await worker.fetch(req, env(TUNNEL));
      expect(await res.text()).toBe('ok');
      const sent = calls[0]!;
      expect(sent.url).toBe(`${TUNNEL}/poc-api/report`);
      expect(sent.method).toBe('POST');
      expect(sent.headers.get('origin')).toBe('https://1.discordsays.com');
      expect(await sent.text()).toBe('{"a":1}');

      globalThis.fetch = vi.fn(async () => new Response('erro 1033', { status: 530 })) as typeof fetch;
      const down = await worker.fetch(new Request('https://x.workers.dev/tela/'), env(TUNNEL));
      expect(down.status).toBe(502);
      expect(await down.text()).toContain('desligado');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
