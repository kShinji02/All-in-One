/**
 * Build da PoC (Fase B) com o esbuild que já vem no client/ (via Vite): nenhuma dependência nova.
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

const page = (title, body, script, prefix = '/') => `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}${GRID_STYLE}</style></head>
<body><main>${body}</main><script type="module" src="${prefix}assets/${script}"></script></body></html>`;


const GRID_STYLE = `
.top{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}.top .spacer{flex:1}
#grid{display:grid;gap:12px;grid-template-columns:1fr}
@media (min-width:720px){#grid[data-count="2"],#grid[data-count="3"],#grid[data-count="4"]{grid-template-columns:1fr 1fr}}
#grid[data-count="3"] .tile:first-child{grid-column:1/-1}
@media (max-width:719px){#grid[data-count="3"] .tile:first-child{grid-column:auto}}
.tile{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:10px;display:flex;flex-direction:column;gap:8px;min-width:0}
.tile-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.tile-head .spacer{flex:1}
.tile-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:14rem}
.tile-badge{font-size:11px;color:var(--accent);text-transform:uppercase;letter-spacing:.06em}
.live{width:9px;height:9px;border-radius:50%;background:var(--err);box-shadow:0 0 0 3px rgb(255 107 107/.2)}
.tile[data-subscribed="false"] .live{background:#5b6275;box-shadow:none}
.tile[data-state="reconnecting"] .live,.tile[data-stale="true"] .live{background:var(--warn);box-shadow:none}
.tile[data-state="reconnecting"] .placeholder,.tile[data-stale="true"] .placeholder{color:var(--warn)}
button.ghost{min-height:34px;padding:6px 10px;font-size:13px}
.screen{position:relative;background:#000;border-radius:10px;overflow:hidden;aspect-ratio:16/9}
.screen canvas{width:100%;height:100%;object-fit:contain;display:block}
.placeholder{position:absolute;inset:0;margin:0;display:grid;place-items:center;padding:12px;text-align:center;color:var(--muted);font-size:13px}
.tile.has-frame .placeholder{display:none}
.tile-stats{font-size:11px}
.tile-quality{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.tile-cc,#quality{font-size:11px;border-radius:999px;padding:2px 8px;border:1px solid var(--line);color:var(--muted)}
.tile-cc:empty{display:none}
.tile-cc[data-level=excellent]{color:var(--ok);border-color:rgb(61 220 151/.4)}
.tile-cc[data-level=limited],#quality[data-level=limited]{color:var(--warn);border-color:rgb(245 184 75/.4)}
.tile-cc[data-level=adapting],#quality[data-level=adapting]{color:var(--accent);border-color:rgb(124 92 255/.5)}
#audio-status[data-state=live],#mic-status[data-state=live]{color:var(--ok)}#audio-status[data-state=missing],#audio-status[data-state=unavailable],#mic-status[data-state=unavailable],#mic-status[data-state=muted]{color:var(--warn)}
.tile-auto{font-size:10px;text-transform:uppercase;letter-spacing:.06em;background:#14182a;border:1px solid #2a2f40;border-radius:6px;padding:1px 5px;color:var(--muted)}
.tile:fullscreen{border-radius:0;padding:8px;background:#000}.tile:fullscreen .screen{aspect-ratio:auto;flex:1}
.tile.expanded{position:fixed;inset:0;z-index:50;border-radius:0;background:#000;padding:8px}
.tile.expanded .screen{aspect-ratio:auto;flex:1}
body.has-expanded{overflow:hidden}
#empty{color:var(--muted);text-align:center;padding:24px}
.tile-avatar{width:20px;height:20px;border-radius:50%;object-fit:cover}
.tile-verified{font-size:11px;color:var(--muted)}.tile-verified[data-state=verified],#me[data-state=verified],#identity[data-state=verified]{color:var(--ok)}
.person{display:inline-flex;gap:4px;align-items:center;font-size:12px}.person img{width:18px;height:18px;border-radius:50%}
.tile-audio{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;font-size:12px}
.tile-audio .sources{display:inline-flex;flex-wrap:wrap;gap:6px 10px;align-items:center}
.tile-audio .source{display:inline-flex;gap:6px;align-items:center}.tile-audio meter{width:56px;height:8px}
.tile-audio .source[data-state=ended] .source-state,.tile-audio .source[data-state=unavailable] .source-state{color:var(--warn)}
.tile-audio input[type=range]{width:90px}.warn{color:var(--warn)}
.tile:fullscreen .tile-audio,.tile.expanded .tile-audio{color:var(--text)}
`;

const viewer = page(
  'All-in-One · PoC telas (espectador)',
  `<div class="card"><div class="top"><h1>PoC · Telas por WebSocket + WebCodecs</h1><span class="spacer"></span>
   <span class="muted" id="counts">0/4 transmissões</span><span class="muted" id="viewers"></span><a id="back" class="muted" hidden style="color:var(--muted)">← Voltar ao All-in-One</a></div>
   <p class="muted">Várias pessoas podem compartilhar ao mesmo tempo. Sem WebRTC; nada é gravado.</p>
   <p id="status" role="status">Carregando…</p>
   <p id="me" class="muted" data-state="off"></p>
   <div id="participants" class="row" hidden></div>
   <div class="row"><button id="share" class="primary" disabled>Compartilhar tela ou câmera (abre no navegador)</button></div>
   <pre id="link"></pre>
   <div id="link-help" class="row" hidden><span id="link-reason" class="muted warn" role="alert"></span><button id="copy-link" class="ghost">Copiar link</button></div>
   <div id="audio-bar" class="row" hidden><button id="audio-activate" class="primary" hidden>🔊 Ativar som das transmissões</button><button id="audio-master" class="ghost">Silenciar tudo</button>
   <label>Volume geral <input type="range" id="audio-master-volume" min="0" max="100" step="5" value="100"></label><span id="audio-state" class="muted"></span></div>
   <p id="echo-note" class="muted warn" hidden>Você está transmitindo o áudio do sistema: os áudios das outras transmissões começaram mudos para não gerar eco. Use fones ou compartilhe uma aba.</p></div>
   <section aria-label="Transmissões"><div id="grid" data-count="0"></div><p id="empty">Ninguém está compartilhando a tela agora.</p></section>
   <div class="card"><pre id="diagnostic">Diagnóstico em andamento…</pre><p class="muted" style="margin:8px 0 0"><a id="d0link" href="/diagnostico/activity" style="color:var(--muted)">Diagnóstico de áudio (Phase D · D0)</a> · <label class="muted"><input type="checkbox" id="claquete-toggle"> Medir claquete (teste de sincronia)</label></p></div>`,
  'viewer.js',
  '', // relativo: em / e em /tela/ (All-in-One oficial, pelo Worker da Cloudflare)
);

const share = page(
  'All-in-One · PoC tela (transmissor)',
  `<div class="card"><h1>Transmitir tela ou câmera</h1><p class="muted" id="room"></p>
   <div class="row"><label>Seu nome <input id="name" maxlength="32" value="Participante" style="background:#14182a;color:var(--text);border:1px solid #2a2f40;border-radius:10px;padding:10px;min-height:44px"></label>
   <label>Transmitir <select id="source"><option value="screen" selected>Tela, janela ou aba</option><option value="camera">Câmera</option></select></label>
   <label>Qualidade máxima <select id="preset"><option value="1080p30">1080p · 30 fps</option><option value="720p30" selected>720p · 30 fps</option><option value="720p24">720p · 24 fps</option><option value="480p24">480p · 24 fps</option><option value="480p15">480p · 15 fps</option></select></label>
   <label>Codec <select id="codec"><option value="vp8">VP8</option><option value="vp9">VP9</option></select></label></div>
   <div id="screen-audio"><div class="row" style="margin-top:8px"><label><input type="checkbox" id="audio"> Incluir o áudio (da aba, da janela ou do sistema, conforme o que você escolher)</label></div>
   <p class="muted">Para não mandar as vozes do Discord junto, compartilhe uma <strong>janela</strong> (o jogo ou o programa) ou uma <strong>aba</strong>. A <strong>tela inteira</strong> leva todo o som do computador.</p>
   <p id="voice-warning" class="warn" role="alert" hidden></p>
   <p id="audio-status" class="muted" data-state="off">Áudio: desligado.</p></div>
   <p id="camera-note" class="muted" hidden>A câmera vai sem som: a sua voz já passa pela chamada do Discord.</p>
   <!-- Microfone desativado no All-in-One (a voz fica com o Discord); o código continua só para os testes automáticos. -->
   <div id="mic-area" hidden><div class="row"><button id="mic" disabled>Ligar microfone</button><button id="mic-mute" disabled>Silenciar microfone</button><select id="mic-device" hidden aria-label="Microfone"></select></div>
   <p id="mic-status" class="muted" data-state="off">Microfone: desligado.</p></div>
   <div class="row" style="margin-top:8px"><button id="start" class="primary">Compartilhar tela</button><button id="stop" disabled>Encerrar</button><button id="also" class="ghost">Ligar também a câmera (nova aba)</button></div>
   <p id="status" role="status">Pronto. A captura só começa quando você clicar.</p>
   <p id="identity" class="muted" data-state="none"></p>
   <p class="muted">A qualidade se ajusta sozinha à sua conexão e ao seu computador (nunca acima da máxima escolhida).</p>
   <p><span id="quality" data-level="stable">—</span></p></div>
   <div class="card"><video id="preview" autoplay playsinline muted></video><pre id="stats">—</pre></div>`,
  'publisher.js',
  '',
);

const PAINEL_STYLE = `
main.wide{max-width:1500px}
.top .spacer{flex:1}
#alerts{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.alert{border-radius:10px;padding:8px 10px;border:1px solid var(--line);font-size:14px}
.alert-critical{border-color:rgb(255 107 107/.6);background:rgb(255 107 107/.08)}
.alert-warning{border-color:rgb(245 184 75/.5);background:rgb(245 184 75/.06)}
.alert-info{border-color:rgb(124 156 255/.45);background:rgb(124 156 255/.06)}
.stream{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px;display:grid;gap:10px}
.stream header{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline}.stream h3{margin:0;font-size:16px}
.stream .dot{width:9px;height:9px;border-radius:50%;background:var(--err);align-self:center}
.stream[data-state=reconnecting] .dot{background:var(--warn)}
.state-reconnecting,.bad{color:var(--err)}.state-live{color:var(--ok)}
.warn-chip{font-size:12px;color:var(--warn);border:1px solid rgb(245 184 75/.4);border-radius:999px;padding:1px 8px}
.cols{display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
@media (min-width:1100px){.cols{grid-template-columns:minmax(0,430px) minmax(0,1fr)}}
table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}
.kv th{text-align:left;color:var(--muted);font-weight:500;padding:3px 8px 3px 0;vertical-align:top;width:46%}.kv td{padding:3px 0}
.viewers{overflow-x:auto;display:block}.viewers th{text-align:left;color:var(--muted);font-weight:500;padding:4px 8px;border-bottom:1px solid var(--line);white-space:nowrap}
.viewers td{padding:4px 8px;border-bottom:1px solid var(--line);white-space:nowrap}
.charts{display:grid;gap:10px;grid-template-columns:repeat(auto-fill,minmax(280px,1fr))}
.chart{margin:0;background:#080a10;border:1px solid var(--line);border-radius:10px;padding:8px}
.chart figcaption{font-size:12px;margin-bottom:4px}.chart svg{width:100%;height:auto;display:block}
.chart .grid{stroke:#1b1f2c;stroke-width:1}.chart .axis{fill:#6b7288;font-size:9px;font-family:ui-monospace,monospace}
.legend{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:11px;color:var(--muted);margin-top:4px}.legend i{display:inline-block;width:10px;height:3px;border-radius:2px;margin-right:4px;vertical-align:middle}
.src{display:inline-block;font-size:10px;line-height:14px;min-width:14px;text-align:center;border-radius:4px;margin-left:4px;color:#05060a;font-weight:700;vertical-align:middle}
.src-S{background:#7c9cff}.src-T{background:#3ddc97}.src-E{background:#f5b84b}.src-est{background:#9aa1b5}
.lvl{border-radius:999px;padding:1px 7px;border:1px solid var(--line);font-size:11px}.lvl-excellent{color:var(--ok)}.lvl-limited{color:var(--warn)}.lvl-adapting{color:var(--accent)}
`;

const painel = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PoC · Painel de monitoramento</title><style>${STYLE}${PAINEL_STYLE}</style></head>
<body><main class="wide">
<div class="card"><div class="top"><h1>Painel de monitoramento · PoC de telas</h1><span class="spacer"></span><span class="muted" id="rooms">—</span></div>
<p class="muted" id="server">Aguardando o servidor…</p>
<p class="muted"><span id="conn">Conectando…</span> · <label><input type="checkbox" id="pause"> pausar a tela</label></p>
<p class="muted">Origem de cada métrica: <span class="src src-S">S</span> medida pelo servidor · <span class="src src-T">T</span> medida pelo navegador do transmissor · <span class="src src-E">E</span> medida pelo navegador do espectador · <span class="src src-est">~</span> estimada. Os navegadores informam a cada 2 s; "—" = não disponível (nunca preenchido). Latência = da entrada no codificador à saída do decodificador, com relógios sincronizados por ping (erro de até ±RTT/2 entre máquinas diferentes).</p></div>
<div class="card"><h2 style="font-size:15px;margin:0 0 8px">Alertas</h2><ul id="alerts"><li class="muted">—</li></ul></div>
<section id="streams" style="display:grid;gap:12px"></section>
</main><script type="module" src="/assets/painel.js"></script></body></html>`;

/* Phase D · D0: páginas de DIAGNÓSTICO (teste manual guiado). Não fazem parte da transmissão. */
const D0_STYLE = `
.step{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px;display:grid;gap:6px}
.step h2{font-size:15px;margin:0}.verdict{font-size:14px;color:var(--muted)}.verdict[data-ok=true]{color:var(--ok)}.verdict[data-ok=false]{color:var(--err)}
.ask{font-size:14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}.ask button{min-height:34px;padding:4px 12px}
ol{margin:0;padding-left:20px;color:var(--muted);font-size:14px}
`;
const d0Page = (title, intro, steps, script) => `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}${D0_STYLE}</style></head>
<body><main><div class="card"><h1>${title}</h1>${intro}</div>
${steps.map(([id, step, name, how]) => `<section class="step" data-step="${step}"><h2>${step} · ${name}</h2><ol>${how.map((h) => `<li>${h}</li>`).join('')}</ol><div class="row">${id ? `<button id="${id}" class="primary">Executar ${step}</button>` : ''}</div><p class="verdict">—</p><div class="ask"></div></section>`).join('')}
<div class="card"><div class="row"><button id="submit" class="primary">Enviar resultados</button><span id="submit-status" class="muted"></span></div>
<p class="muted">Só metadados e as suas respostas (nenhum áudio é gravado ou enviado). Se o envio falhar, copie o texto abaixo.</p><pre id="results"></pre></div>
</main><script type="module" src="/assets/${script}"></script></body></html>`;

const d0Captura = d0Page(
  'D0 · Captura de áudio (transmissor)',
  `<p class="muted">Rode no <b>Edge</b> (o navegador do transmissor). Cada teste abre o diálogo de compartilhamento, mede 4 s e ENCERRA a captura. Para ter som numa aba, abra <b>esta mesma página em outra aba</b> e clique lá em "Tocar bipes de teste".</p>
   <div class="row"><button id="tone">Tocar bipes de teste (660 Hz) nesta aba</button><button id="tone1000">Tocar tom contínuo de 1000 Hz nesta janela</button></div>`,
  [
    ['c0', 'C0', 'Ambiente', ['Automático ao abrir (APIs, restrições suportadas, codificadores).']],
    ['c1', 'C1', 'Aba com áudio', ['Na outra aba, deixe os bipes tocando.', 'Clique em Executar C1 e escolha a guia <b>Aba</b>: a aba dos bipes, com "Compartilhar áudio da guia" marcado.', 'Espere uns 6 s.']],
    ['c2', 'C2', 'Janela com áudio', ['Deixe algum som tocando numa janela (por exemplo, a aba dos bipes arrastada para uma janela separada).', 'Executar C2: guia <b>Janela</b>, escolha essa janela (marque o áudio se aparecer a opção).']],
    ['c3', 'C3', 'Tela inteira + áudio do sistema', ['Deixe um som tocando no computador.', 'Executar C3: guia <b>Tela inteira</b>, marque <b>"Compartilhar áudio do sistema"</b>.']],
    ['c4', 'C4', 'Fonte sem áudio', ['Executar C4: escolha qualquer fonte e <b>DESMARQUE</b> o áudio.']],
    ['c5', 'C5', 'Microfone', ['Executar C5: permita o microfone e <b>fale</b> por 3 s.', 'O teste deixa o microfone mudo sozinho por 1,5 s (para medir o mudo).']],
    [null, 'C6', 'Microfone desconectado (opcional)', ['Começa logo depois do C5: se puder, desconecte o microfone dentro de 30 s.']],
    ['c7', 'C7', 'Isolamento do áudio de JANELA (Phase D · D2)', [
      '<b>Janela A (bipes, 660 Hz):</b> abra esta página numa <b>janela separada</b> deste navegador (Ctrl+N) e clique lá em "Tocar bipes de teste".',
      '<b>Esta janela (1000 Hz):</b> clique aqui em "Tocar tom contínuo de 1000 Hz nesta janela".',
      '<b>Outro programa (1300 Hz):</b> em <b>outro navegador</b> (Brave, se este é o Edge; Edge, se este é o Brave), abra <code>/diagnostico/tom?f=1300</code> neste mesmo servidor e clique em "Tocar".',
      'Com os três sons tocando, clique em Executar C7, escolha a guia <b>Janela</b> (não "Aba", não "Tela inteira") e a <b>janela A (bipes)</b>, e marque o áudio se aparecer.',
      'O teste mede 6 s e diz quais sons entraram na captura (isolado, mesmo navegador ou sistema inteiro). Se a fonte não for uma janela, ou se não houver som, o resultado sai como INVÁLIDO: repita.',
    ]],
  ],
  'd0-capture.js',
);
const d0Activity = d0Page(
  'D0 · Áudio dentro da Activity',
  `<p class="muted">Abra <b>dentro do Discord</b> (link "Diagnóstico de áudio" no rodapé da Activity). Todo som aqui é gerado nesta página. <a id="back" href="/" style="color:var(--accent)">Voltar à Activity</a></p>`,
  [
    [null, 'A0', 'Ambiente', ['Automático ao abrir (APIs, políticas do iframe, decodificadores).']],
    [null, 'A1', 'Autoplay sem clique', ['Automático: tenta iniciar o áudio sem clique.']],
    ['a2', 'A2', 'Ativar áudio (com clique)', ['Clique em Executar A2: deve tocar um tom de 1 s.', 'Responda se ouviu.']],
    ['a3', 'A3', 'AudioWorklet pelo proxy', ['Executar A3: carrega o módulo de áudio pelo proxy do Discord e toca um tom.']],
    ['a4', 'A4', 'Decodificação Opus', ['Executar A4: codifica e decodifica Opus aqui e toca o resultado (tom agudo).']],
    ['a5', 'A5', 'Segundo plano', ['Executar A5: começam bipes por 40 s.', '<b>Saia</b> da Activity (troque de canal ou servidor, ou minimize o Discord) por uns 15 s e volte.', 'Responda se continuou ouvindo enquanto esteve fora.']],
  ],
  'd0-activity.js',
);

const d0Tom = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Tom de teste</title><style>${STYLE}</style></head>
<body><main><div class="card"><h1>Tom de teste <span id="freq"></span></h1><p class="muted">Gera um tom contínuo neste navegador (diagnóstico de isolamento do áudio de janela). Nada é gravado.</p>
<div class="row"><button id="play" class="primary">Tocar</button></div></div></main><script type="module" src="/assets/d0-tom.js"></script></body></html>`;

const d0Claquete = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Claquete (sincronia A/V)</title><style>${STYLE}#flash{position:fixed;inset:0;z-index:-1;background:#05060a}</style></head>
<body><div id="flash"></div><main><div class="card"><h1>Claquete — sincronia de áudio e vídeo</h1>
<p class="muted">A cada 2 s esta página pisca de branco e toca um bipe no mesmo instante. Compartilhe ESTA aba, com o áudio, pela página de transmissão; no espectador, ligue "Medir claquete" (rodapé). A diferença medida aparece no painel.</p>
<div class="row"><button id="play" class="primary">Começar a claquete</button></div></div></main><script type="module" src="/assets/d0-claquete.js"></script></body></html>`;

await mkdir(path.join(root, 'dist'), { recursive: true });
await writeFile(path.join(root, 'dist', 'd0-claquete.html'), d0Claquete);
await writeFile(path.join(root, 'dist', 'd0-tom.html'), d0Tom);
await writeFile(path.join(root, 'dist', 'd0-captura.html'), d0Captura);
await writeFile(path.join(root, 'dist', 'd0-activity.html'), d0Activity);
await writeFile(path.join(root, 'dist', 'painel.html'), painel);
await writeFile(path.join(root, 'dist', 'viewer.html'), viewer);
await writeFile(path.join(root, 'dist', 'share.html'), share);
await esbuild.build({
  entryPoints: { viewer: path.join(root, 'src', 'viewer.js'), publisher: path.join(root, 'src', 'publisher.js'), painel: path.join(root, 'src', 'painel.js'), 'd0-capture': path.join(root, 'src', 'd0', 'capture.js'), 'd0-activity': path.join(root, 'src', 'd0', 'activity.js'), 'd0-worklet': path.join(root, 'src', 'd0', 'worklet.js'), 'd0-tom': path.join(root, 'src', 'd0', 'tone-page.js'), 'playout-worklet': path.join(root, 'src', 'audio', 'playout-worklet.js'), 'd0-claquete': path.join(root, 'src', 'd0', 'claquete-page.js') },
  outdir: path.join(root, 'dist'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  nodePaths: [clientModules],
  logLevel: 'warning',
});
console.log('[poc-ws] build pronto em dist/');
