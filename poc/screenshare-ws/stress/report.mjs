/**
 * Gera report.md e scenarios.csv a partir de results.json (só dados medidos; o que não foi
 * medido aparece como "—", nunca como estimativa).
 *
 * Uso direto (regerar um relatório): node poc/screenshare-ws/stress/report.mjs <pasta-do-resultado>
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const fmt = (x, suffix = "") => (x === null || x === undefined || Number.isNaN(x) ? "—" : `${String(x).replace(".", ",")}${suffix}`);
const avg = (xs) => {
  const v = xs.filter((x) => typeof x === "number");
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
};
const min = (xs) => {
  const v = xs.filter((x) => typeof x === "number");
  return v.length ? Math.min(...v) : null;
};
const max = (xs) => {
  const v = xs.filter((x) => typeof x === "number");
  return v.length ? Math.max(...v) : null;
};
const sum = (xs) => xs.filter((x) => typeof x === "number").reduce((a, b) => a + b, 0);

/** Números agregados de um cenário (média entre transmissores/fluxos e o pior caso). */
export function aggregate(s) {
  const pubs = Array.isArray(s.publishers) ? s.publishers : [];
  const viewers = Array.isArray(s.viewers) ? s.viewers : [];
  const flows = viewers.flatMap((v) => v.streams.filter((x) => !x.error));
  return {
    id: s.id,
    config: `${Array.isArray(s.publishers) ? s.publishers.length : s.publishers}T × ${Array.isArray(s.viewers) ? s.viewers.length : s.viewers}E · ${s.preset}`,
    measuredS: s.measuredSeconds,
    aborted: s.aborted ? `${s.aborted.reason} (s ${s.aborted.atSecond})` : "",
    error: s.error ?? "",
    captureFps: avg(pubs.map((p) => p.captureFps)),
    encodeFps: avg(pubs.map((p) => p.encodeFps)),
    sentFps: avg(pubs.map((p) => p.sentFps)),
    minSentFps: min(pubs.map((p) => p.sentFps)),
    bitrateMbps: avg(pubs.map((p) => p.bitrateMbps)),
    pubDropped: sum(pubs.map((p) => p.dropped)),
    maxEncodeQueue: max(pubs.map((p) => p.maxEncodeQueue)),
    receivedFps: avg(flows.map((f) => f.receivedFps)),
    decodedFps: avg(flows.map((f) => f.decodedFps)),
    minDecodedFps: min(flows.map((f) => f.decodedFps)),
    worstWindowFps: min(flows.map((f) => f.worstWindowDecodedFps)),
    paintedFps: avg(flows.map((f) => f.paintedFps)),
    latMean: avg(flows.map((f) => f.latencyMeanMs)),
    latP95: max(flows.map((f) => f.latencyP95Ms)),
    latP99: max(flows.map((f) => f.latencyP99Ms)),
    latMax: max(flows.map((f) => f.latencyMaxMs)),
    viewerDropped: sum(flows.map((f) => f.droppedAtViewer)),
    maxDecodeQueue: max(flows.map((f) => f.maxDecodeQueue)),
    perViewerMbps: avg(viewers.map((v) => sum(v.streams.map((x) => x.mbps)))),
    serverDropped: s.server?.droppedByBackpressure ?? null,
    serverCpuAvg: s.server?.cpuAvgPct ?? null,
    serverCpuMax: s.server?.cpuMaxPct ?? null,
    serverRssMax: s.server?.rssMaxMB ?? null,
    serverInMbps: s.server?.inMbps ?? null,
    serverOutMbps: s.server?.outMbps ?? null,
    maxViewerQueueKB: s.server?.maxViewerQueueKB ?? null,
    loopP99: s.server?.eventLoopP99MaxMs ?? null,
    sysCpuAvg: s.machine?.systemCpuAvgPct ?? null,
    sysCpuMax: s.machine?.systemCpuMaxPct ?? null,
    browserCores: s.machine?.browserCpuAvgCores ?? null,
    edgeMemMB: s.machine?.edgeMemMaxMB ?? null,
    orchCpu: s.machine?.orchestratorCpuAvgPct ?? null,
    framesIn: s.server?.framesIn ?? null,
  };
}

/** Classifica um cenário: saudável, degradado ou falhou, com o motivo medido. */
export function verdict(a, target = 30) {
  const issues = [];
  if (a.error) issues.push(`erro: ${a.error}`);
  if (a.aborted) issues.push(`interrompido: ${a.aborted}`);
  if (a.minDecodedFps !== null && a.minDecodedFps < target * 0.9) issues.push(`FPS decodificado mínimo ${a.minDecodedFps}`);
  if (a.latP95 !== null && a.latP95 > 150) issues.push(`latência p95 ${a.latP95} ms`);
  const dropRate = a.framesIn ? (a.pubDropped + a.serverDropped + a.viewerDropped) / a.framesIn : 0;
  if (dropRate > 0.01) issues.push(`descartes ${Math.round(dropRate * 1000) / 10}%`);
  const status = a.error || a.aborted ? "falhou" : issues.length ? "degradado" : "saudável";
  return { status, issues };
}

/** Onde está o gargalo, pelos indícios medidos (em ordem de prioridade). */
export function bottleneck(a) {
  const hints = [];
  if (a.sysCpuAvg !== null && a.sysCpuAvg >= 85) hints.push(`CPU da máquina de teste (${a.sysCpuAvg}% em média): codificação + decodificação de todos os participantes numa só máquina`);
  if (a.maxEncodeQueue !== null && a.maxEncodeQueue > 2 && a.encodeFps !== null && a.captureFps !== null && a.encodeFps < a.captureFps * 0.9) hints.push("codificador do transmissor não acompanha a fonte");
  if (a.maxDecodeQueue !== null && a.maxDecodeQueue >= 4) hints.push(`fila do decodificador do espectador chegou a ${a.maxDecodeQueue}`);
  if (a.serverDropped > 0 || (a.maxViewerQueueKB !== null && a.maxViewerQueueKB > 1000)) hints.push(`fila de saída do servidor (máx. ${a.maxViewerQueueKB} KB; ${a.serverDropped} descartes)`);
  if (a.serverCpuMax !== null && a.serverCpuMax > 70) hints.push(`CPU do servidor (${a.serverCpuMax}% de um núcleo)`);
  if (a.loopP99 !== null && a.loopP99 > 50) hints.push(`atraso do event loop do servidor (p99 ${a.loopP99} ms)`);
  return hints;
}

const SCEN_COLS = [
  ["id", "Cenário"], ["config", "Configuração"], ["measuredS", "Medido (s)"], ["aborted", "Interrupção"], ["error", "Erro"],
  ["captureFps", "FPS captura (fonte)"], ["encodeFps", "FPS codificado"], ["sentFps", "FPS enviado"], ["minSentFps", "FPS enviado mín."], ["bitrateMbps", "Mbps por transmissão"],
  ["receivedFps", "FPS recebido"], ["decodedFps", "FPS decodificado"], ["minDecodedFps", "FPS decod. mín. (fluxo)"], ["worstWindowFps", "Pior janela 2 s"], ["paintedFps", "FPS pintado"],
  ["latMean", "Latência média (ms)"], ["latP95", "Latência p95 máx. (ms)"], ["latP99", "p99 máx. (ms)"], ["latMax", "Máx. (ms)"],
  ["pubDropped", "Descartes transmissor"], ["serverDropped", "Descartes servidor"], ["viewerDropped", "Descartes espectador"], ["maxEncodeQueue", "Fila encoder máx."], ["maxDecodeQueue", "Fila decoder máx."], ["maxViewerQueueKB", "Fila servidor máx. (KB)"],
  ["perViewerMbps", "Mbps por espectador"], ["serverInMbps", "Servidor entrada (Mbps)"], ["serverOutMbps", "Servidor saída (Mbps)"], ["serverCpuAvg", "CPU servidor méd. (% núcleo)"], ["serverCpuMax", "CPU servidor máx."], ["serverRssMax", "RAM servidor máx. (MB)"], ["loopP99", "Event loop p99 (ms)"],
  ["sysCpuAvg", "CPU máquina méd. (%)"], ["sysCpuMax", "CPU máquina máx. (%)"], ["browserCores", "Navegador (núcleos)"], ["edgeMemMB", "RAM navegador (MB)"], ["orchCpu", "Orquestrador (% núcleo)"],
];

export function writeReport(results, outDir) {
  const aggs = results.scenarios.map(aggregate);
  // CSV (ponto e vírgula; números com ponto decimal, para planilhas e scripts)
  const csv = [SCEN_COLS.map(([, h]) => h).join(";"), ...aggs.map((a) => SCEN_COLS.map(([k]) => (a[k] === null || a[k] === undefined ? "" : String(a[k]).replace(/;/g, ","))).join(";"))].join("\n");
  writeFileSync(path.join(outDir, "scenarios.csv"), `${csv}\n`);
  const flowsCsv = ["cenario;espectador;transmissao;resolucao;fps_recebido;fps_decodificado;fps_pintado;pior_janela_fps;mbps;descartes_espectador;lat_media_ms;lat_p50_ms;lat_p95_ms;lat_p99_ms;lat_max_ms;amostras_latencia;fila_decoder_max"];
  for (const s of results.scenarios) for (const v of Array.isArray(s.viewers) ? s.viewers : []) for (const f of v.streams) flowsCsv.push([s.id, v.viewer, f.stream, f.resolution, f.receivedFps, f.decodedFps, f.paintedFps, f.worstWindowDecodedFps, f.mbps, f.droppedAtViewer, f.latencyMeanMs, f.latencyP50Ms, f.latencyP95Ms, f.latencyP99Ms, f.latencyMaxMs, f.latencySamples, f.maxDecodeQueue].map((x) => x ?? "").join(";"));
  writeFileSync(path.join(outDir, "flows.csv"), `${flowsCsv.join("\n")}\n`);

  const env = results.env;
  const lines = [];
  lines.push(`# Teste de estresse — PoC de várias telas (${env.startedAt?.slice(0, 19).replace("T", " ")} UTC)`, "");
  lines.push("## Ambiente", "");
  lines.push(`- Máquina: ${env.cpu} · ${env.logicalCores} núcleos lógicos · ${env.totalMemGB} GB · ${env.os} · Node ${env.node}`);
  lines.push(`- Navegador: ${env.browser ?? "—"} sem janela (headless); um contexto isolado por participante`);
  lines.push(`- Transporte: ${env.transport}.`);
  lines.push(`- Fonte de vídeo: sintética (OffscreenCanvas com movimento e texto) — nenhuma tela real capturada.`);
  lines.push(`- Codec: VP8 (VideoEncoder/VideoDecoder reais do navegador). Suporte informado: ${env.webcodecs ? Object.entries(env.webcodecs).map(([k, v]) => `${k}=${v ? "sim" : "não"}`).join(", ") : "—"}`);
  lines.push(`- Duração alvo por cenário: ${env.durationS} s medidos após ${env.warmupS} s de aquecimento; amostra a cada ${env.sampleMs / 1000} s.`);
  lines.push(`- Limites do servidor: ${env.limits ? `${env.limits.maxStreamsPerRoom} transmissões/sala, ${env.limits.maxViewersPerRoom} espectadores/sala, fila de ${Math.round(env.limits.viewerBufferedLimit / 1024)} KB por espectador` : "—"}`);
  lines.push("");
  lines.push("### O que cada métrica é", "");
  lines.push("- **FPS captura**: quadros entregues pela fonte sintética. **Codificado**: saídas do VideoEncoder. **Enviado**: quadros escritos no WebSocket.");
  lines.push("- **Recebido**: quadros que chegaram ao espectador. **Decodificado**: saídas do VideoDecoder (desenhadas no canvas). **Pintado**: quadros apresentados (no máximo um por `requestAnimationFrame`).");
  lines.push("- **Latência (medida)**: do momento em que o quadro entrou no codificador até sair do decodificador no espectador, nos relógios dos dois lados sincronizados por ping com o servidor (mesma máquina). Inclui codificação, transporte local e decodificação; **não** inclui captura de tela real, internet ou o proxy do Discord. Nenhuma latência deste relatório é estimada ou simulada.");
  lines.push("- **CPU do servidor**: % de UM núcleo do processo Node da PoC. **CPU da máquina**: todos os núcleos. **Navegador**: soma dos processos do Edge, em núcleos.");
  lines.push("- **Tráfego**: bytes de vídeo (com cabeçalho) contados pelo servidor; não inclui controle nem cabeçalhos TCP/WebSocket.");
  lines.push("");

  lines.push("## Cenários", "");
  lines.push("| Cenário | Config. | Medido | Situação | FPS enviado (mín.) | FPS decodificado méd. (mín. · pior 2 s) | FPS pintado | Latência média · p95 · máx. | Descartes T/S/E | Mbps por espectador | CPU máquina méd./máx. | Navegador | Servidor CPU méd./máx. · RAM |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const a of aggs) {
    const v = verdict(a);
    lines.push(
      `| ${a.id} | ${a.config} | ${fmt(a.measuredS, " s")} | ${v.status}${v.issues.length ? `: ${v.issues.join("; ")}` : ""} | ${fmt(a.sentFps)} (${fmt(a.minSentFps)}) | ${fmt(a.decodedFps)} (${fmt(a.minDecodedFps)} · ${fmt(a.worstWindowFps)}) | ${fmt(a.paintedFps)} | ${fmt(a.latMean)} · ${fmt(a.latP95)} · ${fmt(a.latMax)} ms | ${a.pubDropped}/${fmt(a.serverDropped)}/${a.viewerDropped} | ${fmt(a.perViewerMbps)} | ${fmt(a.sysCpuAvg)}% / ${fmt(a.sysCpuMax)}% | ${fmt(a.browserCores)} núcleos | ${fmt(a.serverCpuAvg)}% / ${fmt(a.serverCpuMax)}% · ${fmt(a.serverRssMax)} MB |`,
    );
  }
  lines.push("", "Descartes T/S/E = no transmissor (codificador ou envio congestionado) / no servidor (fila do espectador cheia) / no espectador (fila do decodificador ou espera de quadro-chave).", "");

  lines.push("### Detalhe por cenário", "");
  for (const s of results.scenarios) {
    const a = aggregate(s);
    lines.push(`#### ${s.id} — ${a.config}`, "");
    if (s.error) lines.push(`- **Erro:** ${s.error}`);
    if (s.aborted) lines.push(`- **Interrompido** no segundo ${s.aborted.atSecond}: ${s.aborted.reason}`);
    lines.push(`- Preparação (abrir páginas até todos decodificarem): ${fmt(s.setupMs, " ms")} · medido: ${fmt(s.measuredSeconds, " s")} (${s.samples} amostras)`);
    if (s.server) lines.push(`- Servidor: entrada ${fmt(s.server.inMbps)} Mbps, saída ${fmt(s.server.outMbps)} Mbps, ${s.server.framesIn} quadros recebidos, ${s.server.framesOut} enviados, fila máx. ${fmt(s.server.maxViewerQueueKB)} KB de ${fmt(s.server.queueLimitKB)} KB, event loop p99 ≤ ${fmt(s.server.eventLoopP99MaxMs)} ms`);
    if (s.machine) lines.push(`- Máquina: CPU ${fmt(s.machine.systemCpuAvgPct)}% méd. / ${fmt(s.machine.systemCpuMaxPct)}% máx.; navegador ${fmt(s.machine.browserCpuAvgCores)} núcleos (renderizadores ${fmt(s.machine.rendererCpuAvgCores)}, GPU ${fmt(s.machine.gpuProcessCpuAvgCores)}); RAM do navegador ≤ ${fmt(s.machine.edgeMemMaxMB)} MB; memória livre mín. ${fmt(s.machine.minFreeMemGB)} GB; orquestrador ${fmt(s.machine.orchestratorCpuAvgPct)}% de um núcleo`);
    const hints = bottleneck(a);
    if (hints.length) lines.push(`- Indícios de gargalo: ${hints.join("; ")}`);
    lines.push("", "| Transmissor | FPS captura | FPS codificado | FPS enviado | Mbps | Descartes | Quadros-chave | Fila encoder máx. | Buffer WS máx. (KB) |", "|---|---|---|---|---|---|---|---|---|");
    for (const p of Array.isArray(s.publishers) ? s.publishers : []) lines.push(`| ${p.name} | ${fmt(p.captureFps)} | ${fmt(p.encodeFps)} | ${fmt(p.sentFps)} | ${fmt(p.bitrateMbps)} | ${fmt(p.dropped)} | ${fmt(p.keyframes)} | ${fmt(p.maxEncodeQueue)} | ${fmt(p.maxWsBufferedKB)} |`);
    lines.push("", "| Espectador | Transmissão | Resolução | FPS recebido | FPS decodificado | FPS pintado | Pior janela | Mbps | Descartes | Latência média | p95 | p99 | Fila decoder máx. |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const v of Array.isArray(s.viewers) ? s.viewers : []) for (const f of v.streams) lines.push(f.error ? `| ${v.viewer} | ${f.stream} | — | ${f.error} ||||||||||` : `| ${v.viewer} | ${f.stream} | ${f.resolution} | ${fmt(f.receivedFps)} | ${fmt(f.decodedFps)} | ${fmt(f.paintedFps)} | ${fmt(f.worstWindowDecodedFps)} | ${fmt(f.mbps)} | ${f.droppedAtViewer} | ${fmt(f.latencyMeanMs)} | ${fmt(f.latencyP95Ms)} | ${fmt(f.latencyP99Ms)} | ${fmt(f.maxDecodeQueue)} |`);
    lines.push("");
  }

  lines.push("## Resiliência", "");
  if (!results.resilience?.length) lines.push("Não executada.", "");
  for (const r of results.resilience ?? []) {
    const { test, ok, ...rest } = r;
    lines.push(`### ${ok === true ? "✅" : ok === false ? "❌" : "ℹ️"} ${test}`, "", "```json", JSON.stringify(rest, null, 2), "```", "");
  }

  lines.push("## Primeiro gargalo (automático)", "");
  const first = aggs.find((a) => verdict(a).status !== "saudável");
  if (!first) lines.push("Nenhum cenário degradou pelos critérios (FPS mínimo ≥ 27, p95 ≤ 150 ms, descartes ≤ 1%, sem interrupção).");
  else lines.push(`Primeiro cenário fora dos critérios: **${first.id}** (${first.config}) — ${verdict(first).issues.join("; ")}. Indícios: ${bottleneck(first).join("; ") || "nenhum indício claro nas métricas coletadas"}.`);
  lines.push("", "Critérios: FPS decodificado mínimo por fluxo ≥ 27, latência p95 ≤ 150 ms, descartes ≤ 1% dos quadros recebidos pelo servidor, sem interrupção de segurança.", "");
  lines.push("A avaliação técnica (limites recomendados e otimizações) está em `ANALISE.md`, quando presente nesta pasta.", "");
  writeFileSync(path.join(outDir, "report.md"), `${lines.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = path.resolve(process.argv[2] ?? ".");
  writeReport(JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8")), dir);
  console.log(`relatório regerado em ${dir}`);
}
void fileURLToPath;
