/**
 * Painel de monitoramento (página independente da Activity; só por acesso local ao servidor da PoC).
 * Recebe um snapshot por segundo por Server-Sent Events e mostra, por transmissão, as métricas com a ORIGEM
 * de cada uma: S = medida pelo servidor · T = medida pelo navegador do transmissor · E = medida pelo navegador
 * do espectador · ~ = estimada. Valor ausente aparece como "—" (nunca é preenchido).
 */
import { evaluateAlerts } from './painel-alerts.js';

const $ = (id) => document.getElementById(id);
const HISTORY_MS = 60_000;
let history = [];
let source = null;
let lastRenderAt = 0;

const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (value, digits = 0, unit = '') => (value === null || value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(digits).replace('.', ',')}${unit}`);
const tag = (src) => `<span class="src src-${src === '~' ? 'est' : src}" title="${{ S: 'medida pelo servidor', T: 'medida pelo transmissor', E: 'medida pelo espectador', '~': 'estimada' }[src]}">${src}</span>`;
const STATE = { stable: 'Estável', adapting: 'Adaptando qualidade', limited: 'Conexão limitada', off: 'sem controle', excellent: 'Excelente' };

/* ------------------------------------------------------------------ *
 * Gráfico de linhas em SVG (60 s), sem dependências
 * ------------------------------------------------------------------ */
const COLORS = ['#7c9cff', '#3ddc97', '#f5b84b', '#ff6b9a', '#4fd1e8', '#c792ea', '#ff8a5b', '#a3e635'];
function chart(title, unit, lines, { min = 0, max = null } = {}) {
  const W = 320;
  const H = 110;
  const pad = { l: 34, r: 6, t: 6, b: 16 };
  const now = history.at(-1)?.t ?? Date.now();
  const t0 = now - HISTORY_MS;
  const values = lines.flatMap((l) => l.points.map((p) => p.v)).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const top = max ?? Math.max(1, ...values) * 1.15;
  const x = (t) => pad.l + ((t - t0) / HISTORY_MS) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (Math.min(v, top) - min) / (top - min)) * (H - pad.t - pad.b);
  const paths = lines
    .map((line, i) => {
      let d = '';
      let pen = false;
      for (const p of line.points) {
        if (p.t < t0 || typeof p.v !== 'number' || !Number.isFinite(p.v)) {
          pen = false; // lacuna = sem dado (não liga os pontos através dela)
          continue;
        }
        d += `${pen ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)} `;
        pen = true;
      }
      return d ? `<path d="${d}" fill="none" stroke="${line.color ?? COLORS[i % COLORS.length]}" stroke-width="1.6" stroke-linejoin="round"/>` : '';
    })
    .join('');
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (top - min) * f;
    return `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${pad.l - 4}" y="${y(v) + 3}" class="axis" text-anchor="end">${fmt(v, v < 10 && v > 0 ? 1 : 0)}</text>`;
  });
  const legend = lines.map((l, i) => `<span><i style="background:${l.color ?? COLORS[i % COLORS.length]}"></i>${esc(l.label)}</span>`).join('');
  return `<figure class="chart"><figcaption>${esc(title)} <span class="muted">(${esc(unit)}, 60 s)</span></figcaption>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${grid.join('')}<text x="${pad.l}" y="${H - 3}" class="axis">−60 s</text><text x="${W - pad.r}" y="${H - 3}" class="axis" text-anchor="end">agora</text>${paths}</svg>
    <div class="legend">${legend}</div></figure>`;
}

function pointsFor(roomLabel, streamId, pick) {
  return history.map((snap) => {
    const stream = snap.rooms.find((r) => r.label === roomLabel)?.streams.find((s) => s.id === streamId);
    return { t: snap.t, v: stream ? pick(stream) : null };
  });
}

/* ------------------------------------------------------------------ *
 * Renderização
 * ------------------------------------------------------------------ */
function renderStream(room, stream) {
  const p = stream.publisher;
  const sv = stream.server;
  const q = stream.quality;
  const cfg = stream.config;
  const viewerNames = stream.viewers.map((v) => v.viewer);
  const live = stream.state === 'live';
  const rows = [
    ['Estado', `<b class="state-${esc(stream.state)}">${live ? 'ao vivo' : 'reconectando'}</b>`, 'S'],
    ['Resolução · codec', cfg ? `${cfg.width}×${cfg.height} · ${esc(cfg.codec)}${cfg.svc ? ` · ${esc(cfg.svc)}` : ''}` : '—', 'T'],
    ['Qualidade adaptativa', q ? `${esc(q.rung)}${q.rung !== q.ceiling ? ` (máx. ${esc(q.ceiling)})` : ''} · alvo ${fmt((q.bitrate ?? NaN) / 1e6, 2, ' Mbps')} · ${STATE[q.state] ?? esc(q.state)}${q.reason ? ` (${esc(q.reason)})` : ''}` : '—', 'T'],
    ['FPS captura · codificação · envio', p ? `${fmt(p.captureFps)} · ${fmt(p.encodeFps)} · ${fmt(p.sentFps)}` : '—', 'T'],
    ['FPS recebido no servidor', fmt(sv.fpsIn), 'S'],
    ['Bitrate enviado (transmissor) · recebido (servidor)', `${fmt((p?.sentKbps ?? NaN) / 1000, 2)} · ${fmt(sv.mbpsIn, 2)} Mbps`, ['T', 'S']],
    ['Saída do servidor (todos os espectadores)', `${fmt(sv.mbpsOut, 2, ' Mbps')} · ${fmt(sv.framesOutPerSec)} quadros/s`, 'S'],
    ['Descartes no servidor', `${fmt(sv.droppedPerSec, 1)}/s (janela ${fmt(sv.windowDropsPerSec, 1)}/s) · camadas não enviadas ${fmt(sv.thinnedPerSec, 1)}/s`, 'S'],
    ['Quadros pulados no transmissor (rede · CPU) · total', p ? `${fmt(p.skippedNet)} · ${fmt(p.skippedCpu)} · ${fmt(p.dropped)}` : '—', 'T'],
    ['Fila de subida · em trânsito', `${fmt(sv.uplinkQueueMs, 0, ' ms')} · ${fmt(p?.inflightKb, 0, ' KB')}`, ['~', 'T']],
    ['Pedaços da subida (D6 c): enviados · remontados · descartados · fila cadenciada', `${fmt(p?.fragmentsSent)} · ${fmt(sv.fragmentedIn)} · ${sv.fragmentsDiscarded ? `<b class="bad">${fmt(sv.fragmentsDiscarded)}</b>` : '0'} · ${fmt(p?.pacedQueueKb, 0, ' KB')}`, ['T', 'S']],
    ['RTT do transmissor · quedas e retomadas', `${fmt(p?.rttMs, 0, ' ms')} · ${sv.reconnections} queda(s), ${sv.resumes} retomada(s)`, ['T', 'S']],
    ...audioRows(stream),
  ];
  const viewerRows = stream.viewers
    .map((v) => {
      const c = v.client;
      const cap = v.server.linkCap;
      return `<tr><td><b>${esc(v.viewer)}</b></td>
        <td>${c ? `${fmt(c.receivedFps)} · ${fmt(c.decodedFps)} · ${fmt(c.paintedFps)}` : '—'}</td>
        <td>${fmt((c?.kbps ?? NaN) / 1000, 2)}</td>
        <td>${fmt(c?.latencyMs)} · <b>${fmt(c?.latencyP95Ms)}</b></td>
        <td>${c ? `${fmt(c.dropped)} (${fmt(c.obsolete)} obsoletos)` : '—'} · S ${fmt(v.server.dropped)}</td>
        <td>${cap === null ? '—' : ['7,5', '15', '30'][Math.min(cap, v.server.decodeCap ?? 2)] + ' fps'}${v.server.background ? ' · <span class="lvl">segundo plano</span>' : ''}${v.server.linkStalled ? ' · <b class="bad">travada</b>' : ` · fila ${fmt(v.server.linkQueueMs, 0, ' ms')}`} · ${fmt(v.server.deliveredKbps / 1000, 2, ' Mbps')}</td>
        <td>${c?.level ? `<span class="lvl lvl-${esc(c.level)}">${STATE[c.level]}</span>` : '—'}${c?.stale ? ' · <b class="bad">sem sinal</b>' : ''}</td>
        <td>${fmt(v.rttMs, 0, ' ms')} · ${v.reconnects ?? '—'}${v.server.paced ? `<br><span class="muted">pedaços ${fmt(v.server.fragmentsSent)} → ${fmt(v.fragments?.frames)} quadros${v.fragments?.discarded ? ` · <b class="bad">${fmt(v.fragments.discarded)} descartados</b>` : ''} · fila ${fmt(v.server.pacedQueueKB, 0, ' KB')}</span>` : ''}</td>
        <td>${audioCell(v)}</td></tr>`;
    })
    .join('');
  const fpsLines = [
    { label: 'captura (T)', points: pointsFor(room.label, stream.id, (s) => s.publisher?.captureFps) },
    { label: 'codificação (T)', points: pointsFor(room.label, stream.id, (s) => s.publisher?.encodeFps) },
    { label: 'chegada no servidor (S)', points: pointsFor(room.label, stream.id, (s) => s.server.fpsIn) },
    ...viewerNames.map((name) => ({ label: `decodificado ${name} (E)`, points: pointsFor(room.label, stream.id, (s) => s.viewers.find((v) => v.viewer === name)?.client?.decodedFps) })),
  ];
  const mbpsLines = [
    { label: 'enviado (T)', points: pointsFor(room.label, stream.id, (s) => (s.publisher?.sentKbps ?? NaN) / 1000) },
    { label: 'entrada servidor (S)', points: pointsFor(room.label, stream.id, (s) => s.server.mbpsIn) },
    { label: 'alvo (T)', points: pointsFor(room.label, stream.id, (s) => (s.quality?.bitrate ?? NaN) / 1e6) },
    ...viewerNames.map((name) => ({ label: `recebido ${name} (E)`, points: pointsFor(room.label, stream.id, (s) => (s.viewers.find((v) => v.viewer === name)?.client?.kbps ?? NaN) / 1000) })),
  ];
  const latLines = viewerNames.map((name) => ({ label: `p95 ${name} (E)`, points: pointsFor(room.label, stream.id, (s) => s.viewers.find((v) => v.viewer === name)?.client?.latencyP95Ms) }));
  const hasAudio = Boolean(sv.audio && Object.keys(sv.audio).length);
  const audioLines = hasAudio
    ? [
        { label: 'sistema enviado (T)', points: pointsFor(room.label, stream.id, (s) => s.publisher?.audioSentKbps) },
        { label: 'sistema no servidor (S)', points: pointsFor(room.label, stream.id, (s) => s.server.audio?.system?.kbpsIn) },
        { label: 'microfone enviado (T)', points: pointsFor(room.label, stream.id, (s) => s.publisher?.micSentKbps) },
        { label: 'microfone no servidor (S)', points: pointsFor(room.label, stream.id, (s) => s.server.audio?.mic?.kbpsIn) },
      ]
    : [];
  const syncLines = hasAudio ? viewerNames.map((name) => ({ label: `A/V p50 ${name} (E)`, points: pointsFor(room.label, stream.id, (s) => s.viewers.find((v) => v.viewer === name)?.client?.avSyncMs) })) : [];
  const dropLines = [
    { label: 'descartes servidor/s (S)', points: pointsFor(room.label, stream.id, (s) => s.server.droppedPerSec) },
    { label: 'camadas não enviadas/s (S)', points: pointsFor(room.label, stream.id, (s) => s.server.thinnedPerSec) },
  ];
  return `<article class="stream" data-state="${esc(stream.state)}">
    <header><span class="dot"></span><h3>${esc(stream.name)}</h3><span class="muted">#${stream.id} · sala ${esc(room.label)} · ${stream.server.subscribers} espectador(es)</span>${!p ? '<span class="warn-chip">sem relatório recente do transmissor</span>' : ''}</header>
    <div class="cols"><table class="kv">${rows.map(([k, v, s]) => `<tr><th>${esc(k)}</th><td>${v} ${[s].flat().map(tag).join('')}</td></tr>`).join('')}</table>
      <div class="charts">${chart('FPS', 'quadros/s', fpsLines, { max: 35 })}${chart('Bitrate', 'Mbps', mbpsLines)}${latLines.length ? chart('Latência p95', 'ms', latLines) : ''}${chart('Descartes', 'quadros/s', dropLines)}${hasAudio ? chart('Áudio', 'kbps', audioLines) : ''}${syncLines.length ? chart('Sincronia A/V (vídeo − áudio)', 'ms', syncLines, { min: -100, max: 100 }) : ''}</div></div>
    ${stream.viewers.length ? `<table class="viewers"><thead><tr><th>Espectador</th><th>FPS receb. · decod. · pintado ${tag('E')}</th><th>Mbps ${tag('E')}</th><th>Latência média · p95 (ms) ${tag('E')}</th><th>Descartes ${tag('E')}</th><th>Conexão no servidor ${tag('S')}${tag('~')}</th><th>Estado ${tag('E')}</th><th>RTT · reconexões</th><th>Áudio: D · buffer · esvaz. · A/V p50 / |p95| ${tag('E')}</th></tr></thead><tbody>${viewerRows}</tbody></table>` : '<p class="muted">Ninguém assistindo.</p>'}
  </article>`;
}

/* ------------------------------------------------------------------ *
 * Phase D · D7 — áudio (por fonte) e reprodução (por espectador)
 * ------------------------------------------------------------------ */
const SOURCE_NAME = { system: 'Áudio do sistema', mic: 'Microfone' };
const AUDIO_STATE = { live: 'ativo', muted: 'mudo', ended: 'encerrado', unavailable: 'indisponível', missing: 'a fonte não trouxe áudio', starting: 'iniciando' };
function audioRows(stream) {
  const p = stream.publisher ?? {};
  const out = [];
  if (p.browser || p.surface) out.push(['Navegador · fonte capturada', `${esc(p.browser ?? '—')} · ${esc(p.surface ?? '—')}`, 'T']);
  const sources = stream.server.audio ?? {};
  if (!Object.keys(sources).length && p.audioState === 'missing') out.push(['Áudio do sistema', AUDIO_STATE.missing, 'T']);
  for (const [name, a] of Object.entries(sources)) {
    const c = a.config;
    const t = name === 'mic' ? { state: p.micState, pps: p.micPacketsPerSec, kbps: p.micSentKbps, dropped: p.micDropped } : { state: p.audioState, pps: p.audioPacketsPerSec, kbps: p.audioSentKbps, dropped: p.audioDropped };
    const d = a.dropped ?? {};
    const causes = name === 'system' && p.audioDropped ? ` (idade ${fmt(p.audioDroppedAge)}, sem conexão ${fmt(p.audioDroppedOffline)}, fila ${fmt(p.audioDroppedBuffered)}, codificador ${fmt(p.audioBlocksDropped)})` : '';
    out.push([
      SOURCE_NAME[name] ?? name,
      `<b>${esc(AUDIO_STATE[a.state] ?? a.state ?? '—')}</b> · ${c ? `${esc(c.codec)} ${fmt(c.sampleRate / 1000, 0)} kHz · ${c.channels === 2 ? 'estéreo' : 'mono'} · alvo ${fmt(c.bitrate / 1000, 0, ' kbps')}` : '—'}${name === 'system' && p.audioProcessingOff !== undefined ? ` · tratamentos de voz ${p.audioProcessingOff ? 'desligados' : '<b class="bad">LIGADOS</b>'}` : ''}`,
      ['T', 'S'],
    ]);
    out.push([
      `${SOURCE_NAME[name] ?? name}: enviado · servidor (entrada → saída)`,
      `${fmt(t.pps, 0)} pac/s ${fmt(t.kbps, 0, ' kbps')} · ${fmt(a.packetsInPerSec, 0)} → ${fmt(a.packetsOutPerSec, 0)} pac/s (${fmt(a.kbpsIn, 0)} → ${fmt(a.kbpsOut, 0, ' kbps')})`,
      ['T', 'S'],
    ]);
    out.push([`${SOURCE_NAME[name] ?? name}: descartes`, `transmissor ${fmt(t.dropped)}${causes} · servidor idade ${fmt(d.age)}, janela ${fmt(d.window)}, taxa ${fmt(d.rate)}, inválidos ${fmt(d.invalid)}`, ['T', 'S']]);
  }
  return out;
}

function audioCell(v) {
  const c = v.client;
  if (!v.server.audio?.subscribed) return '<span class="muted">não pediu</span>';
  if (!c || c.audioPlayer === undefined) return '—';
  if (c.audioPlayer === 'unsupported') return '<b class="bad">sem suporte</b>';
  if (c.audioPlayer !== 'running') return `<span class="lvl">${c.audioPlayer === 'suspended' ? 'aguardando "Ativar áudio"' : esc(c.audioPlayer)}</span>`;
  return `${fmt(c.audioDelayMs, 0, ' ms')} · ${fmt(c.audioBufferMs, 0, ' ms')} · ${fmt(c.audioUnderruns)} · ${fmt(c.avSyncMs, 0)} / ${fmt(c.avSyncAbsP95Ms, 0, ' ms')}${c.audioPlaying ? '' : ' · <span class="muted">sem som agora</span>'}${c.echoGuard ? ' · <span class="lvl">mudo anti-eco</span>' : ''}`;
}

function render() {
  const snap = history.at(-1);
  lastRenderAt = Date.now();
  if (!snap) return;
  $('server').textContent = `Servidor: CPU ${fmt(snap.server.cpuPct, 1, '%')} de um núcleo · RAM ${fmt(snap.server.rssMB, 0, ' MB')} · painéis abertos ${snap.server.monitors} · atualizado ${new Date(snap.t).toLocaleTimeString('pt-BR')}`;
  const alerts = evaluateAlerts(history);
  $('alerts').innerHTML = alerts.length
    ? alerts.map((a) => `<li class="alert alert-${a.level}"><b>${{ critical: 'Crítico', warning: 'Atenção', info: 'Informação' }[a.level]}</b> · ${esc(a.text)} <span class="muted">(${esc(a.source)})</span></li>`).join('')
    : '<li class="muted">Nenhum alerta.</li>';
  const streams = snap.rooms.flatMap((room) => room.streams.map((stream) => renderStream(room, stream)));
  $('streams').innerHTML = streams.length ? streams.join('') : '<p class="muted">Nenhuma transmissão ativa no servidor da PoC.</p>';
  $('rooms').textContent = `${snap.rooms.length} sala(s) · ${snap.rooms.reduce((n, r) => n + r.streams.length, 0)} transmissão(ões) · ${snap.rooms.reduce((n, r) => n + r.viewers, 0)} espectador(es)`;
}

function connect() {
  source = new EventSource('/poc-api/painel/eventos');
  source.addEventListener('history', (event) => {
    history = JSON.parse(event.data);
    render();
  });
  source.onmessage = (event) => {
    history.push(JSON.parse(event.data));
    const cutoff = history.at(-1).t - HISTORY_MS - 1000;
    while (history.length && history[0].t < cutoff) history.shift();
    if (!$('pause').checked) render();
  };
  source.onopen = () => ($('conn').textContent = 'Conectado (1 atualização por segundo)');
  source.onerror = () => ($('conn').textContent = 'Sem conexão com o servidor da PoC — tentando de novo…');
}

$('pause').addEventListener('change', () => !$('pause').checked && render());
window.__painel = { get history() { return history; }, evaluate: () => evaluateAlerts(history), get lastRenderAt() { return lastRenderAt; } };
connect();
