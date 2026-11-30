/**
 * Worker do frontend (Cloudflare, plano Free).
 *
 * - Quase tudo é arquivo estático (build do Vite em ./dist), servido direto pela Cloudflare SEM passar por este
 *   código: só os caminhos de "run_worker_first" (/tela e /tela/*) chegam aqui.
 * - /tela/* é o compartilhamento de tela. O servidor de telas (poc/screenshare-ws) roda no computador de quem
 *   hospeda, exposto por um Cloudflare Quick Tunnel cujo endereço muda a cada reinício; o script de hospedagem
 *   (poc/screenshare-ws/hospedar.mjs) grava o endereço atual no KV "TELA" (chave "origem"). Este Worker só
 *   encaminha a requisição (inclusive o WebSocket) para lá, tirando o prefixo /tela.
 * - Custo: o plano Free da Cloudflare não cobra excedente; acima dos limites diários as requisições falham.
 *   Cada conexão WebSocket conta como UMA requisição (as mensagens passam direto, sem executar código).
 */

const PREFIX = '/tela';
const ORIGIN_KEY = 'origem';
/** Só aceita endereços de Quick Tunnel: o KV nunca vira um proxy aberto para qualquer site. */
const TUNNEL = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;

const OFFLINE_HTML = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Telas · desligado</title>
<style>body{margin:0;background:#05060a;color:#e6e8f0;font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{max-width:520px;padding:24px;text-align:center}a{color:#9aa1b5}</style></head>
<body><main><h1 style="font-size:18px">O servidor de telas está desligado</h1>
<p>O compartilhamento de tela roda no computador de quem hospeda o All-in-One. Peça para essa pessoa iniciar o servidor
e tente de novo em alguns segundos.</p><p><a id="back" href="/">← Voltar ao All-in-One</a></p></main>
<script>document.getElementById('back').href='/'+location.search</script></body></html>`;

function offline(status = 503) {
  return new Response(OFFLINE_HTML, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Endereço atual do servidor de telas (lido do KV com cache curto na borda). */
export async function tunnelOrigin(env) {
  const value = (await env.TELA?.get(ORIGIN_KEY, { cacheTtl: 30 })) ?? '';
  const origin = value.trim().replace(/\/+$/, '');
  return TUNNEL.test(origin) ? origin : null;
}

/** /tela/x?y → <origem>/x?y (o servidor de telas não conhece o prefixo). */
export function upstreamUrl(requestUrl, origin) {
  const url = new URL(requestUrl);
  const rest = url.pathname.slice(PREFIX.length) || '/';
  return `${origin}${rest}${url.search}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isTela = url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`);
    if (!isTela) return env.ASSETS.fetch(request);

    // /tela → /tela/ (as páginas usam caminhos relativos a partir da pasta).
    if (url.pathname === PREFIX) {
      return Response.redirect(`${url.origin}${PREFIX}/${url.search}`, 302);
    }

    const origin = await tunnelOrigin(env);
    if (!origin) return offline();

    try {
      // Repassa método, cabeçalhos (inclusive Origin e Upgrade: websocket) e corpo; a resposta, inclusive o
      // WebSocket, volta como veio.
      const response = await fetch(new Request(upstreamUrl(request.url, origin), request));
      // 530/502/1033 da Cloudflare = túnel parado: mostra a página explicando, em vez do erro cru.
      if (response.status >= 520 || response.status === 502) return offline(502);
      return response;
    } catch {
      return offline(502);
    }
  },
};
