/**
 * Build da PoC com o esbuild que já vem no client/ (via Vite): nenhuma dependência nova.
 * Gera dist/ (ignorado pelo Git) com as páginas e os scripts empacotados.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const clientModules = path.resolve(root, '..', '..', 'client', 'node_modules');
const require = createRequire(path.join(clientModules, 'noop.js'));
const esbuild = require('esbuild');

const STYLE = `
:root{color-scheme:dark;--bg:#05060a;--panel:#0c0e15;--line:#1b1f2c;--text:#e6e8f0;--muted:#9aa1b5;--accent:#7c5cff;--ok:#3ddc97;--warn:#f5b84b;--err:#ff6b6b}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,sans-serif}
main{max-width:960px;margin:0 auto;padding:16px;display:grid;gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px}
h1{font-size:18px;margin:0}.muted{color:var(--muted);font-size:13px}pre{white-space:pre-wrap;margin:0;font:12px/1.5 ui-monospace,monospace;color:var(--muted)}
button,select{background:#14182a;color:var(--text);border:1px solid #2a2f40;border-radius:10px;padding:10px 14px;font:inherit;min-height:44px;cursor:pointer}
button:disabled{opacity:.5;cursor:not-allowed}button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
#status[data-tone=live]{color:var(--ok)}#status[data-tone=error]{color:var(--err)}
video{width:100%;max-height:70vh;background:#000;border-radius:12px;display:block}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}label{display:inline-flex;gap:6px;align-items:center}
`;

const page = (title, body, script) => `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head>
<body><main>${body}</main><script type="module" src="/assets/${script}"></script></body></html>`;

const viewer = page(
  'All-in-One · PoC tela (espectador)',
  `<div class="card"><h1>PoC · Compartilhamento de tela</h1><p class="muted">Prova de conceito isolada (Fase A). Nada aqui é gravado.</p>
   <p id="status" role="status">Carregando…</p>
   <div class="row"><button id="share" class="primary" disabled>Compartilhar tela (abre no navegador)</button></div>
   <pre id="link"></pre></div>
   <div class="card" id="player"><video id="video" autoplay playsinline muted></video>
   <div class="row" style="margin-top:8px"><button id="unmute">Ativar som</button>
   <label>Volume <input id="volume" type="range" min="0" max="1" step="0.05" value="1"></label>
   <button id="fullscreen">Tela cheia</button></div><pre id="stats">—</pre></div>
   <div class="card"><pre id="diagnostic">Diagnóstico em andamento…</pre></div>`,
  'viewer.js',
);

const share = page(
  'All-in-One · PoC tela (transmissor)',
  `<div class="card"><h1>Transmitir a tela</h1><p class="muted" id="room"></p>
   <div class="row"><label>Qualidade <select id="preset"><option value="720p30">720p · 30 fps</option><option value="1080p30" selected>1080p · 30 fps</option><option value="1080p60">1080p · 60 fps</option></select></label>
   <label>Conteúdo <select id="content"><option value="detail">Texto/apresentação</option><option value="motion">Vídeo/jogo</option></select></label>
   <label><input id="audio" type="checkbox"> Áudio (aba/sistema, se suportado)</label></div>
   <div class="row" style="margin-top:8px"><button id="start" class="primary">Compartilhar tela</button><button id="stop" disabled>Encerrar</button></div>
   <p id="status" role="status">Pronto. A captura só começa quando você clicar.</p><p class="muted" id="viewers">0 espectador(es)</p></div>
   <div class="card"><video id="preview" autoplay playsinline muted></video><pre id="stats">—</pre></div>`,
  'publisher.js',
);

await mkdir(path.join(root, 'dist'), { recursive: true });
await writeFile(path.join(root, 'dist', 'viewer.html'), viewer);
await writeFile(path.join(root, 'dist', 'share.html'), share);
await esbuild.build({
  entryPoints: { viewer: path.join(root, 'src', 'viewer.js'), publisher: path.join(root, 'src', 'publisher.js') },
  outdir: path.join(root, 'dist'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  nodePaths: [clientModules],
  logLevel: 'warning',
});
console.log('[poc] build pronto em dist/');
