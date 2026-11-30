/**
 * Alertas do painel (puro: recebe o histórico de snapshots do servidor, devolve a lista de alertas).
 * Só usa métricas presentes; se um dado não existe (cliente sem relatório recente), o alerta que dependeria
 * dele simplesmente não é avaliado — nunca é presumido.
 */

export const ALERT_RULES = Object.freeze({
  signalLossMs: 2000, // nenhum quadro chegou ao servidor há mais que isto (transmissão "ao vivo")
  uplinkQueueMs: 150, // fila de subida estimada pelo servidor
  linkQueueMs: 400, // fila estimada para um espectador
  fpsDropRatio: 0.7, // FPS decodificado < 70% do esperado…
  sentFpsRatio: 0.8, // FPS enviado < 80% do degrau atual…
  fpsDropSeconds: 4, // …nos últimos N snapshots seguidos (os clientes informam a cada 2 s)
  recentSeconds: 60,
  // Phase D · D7 (plano, 10)
  avSyncMs: 80, // dessincronia |A/V| acima disto…
  avSyncSeconds: 5, // …por 5 s seguidos
  underrunWindowS: 10, // esvaziamentos de áudio nos últimos 10 s
});

const CAP_FPS = ['7,5', '15', '30'];

/** Último valor de cada transmissão/espectador ao longo do histórico. */
function series(history, pick) {
  return history.map((snap) => ({ t: snap.t, v: pick(snap) }));
}
function findStream(snap, roomLabel, id) {
  return snap.rooms.find((r) => r.label === roomLabel)?.streams.find((s) => s.id === id) ?? null;
}

/**
 * @param {Array} history snapshots em ordem (o último é o atual)
 * @returns {Array<{level:'critical'|'warning', kind:string, room:string, stream:string, viewer?:string, text:string, source:string}>}
 */
export function evaluateAlerts(history) {
  const alerts = [];
  const current = history.at(-1);
  if (!current) return alerts;
  const R = ALERT_RULES;
  const push = (a) => alerts.push(a);

  for (const room of current.rooms) {
    for (const stream of room.streams) {
      const base = { room: room.label, stream: stream.name };
      const expectedFps = stream.quality?.fps ?? 30;
      const past = series(history, (snap) => findStream(snap, room.label, stream.id));

      // Perda de sinal: reconectando (o servidor viu a conexão cair) ou ao vivo sem quadros chegando.
      if (stream.state === 'reconnecting') push({ ...base, level: 'critical', kind: 'perda_sinal', text: `${stream.name}: conexão do transmissor caiu — aguardando a volta (janela de 5 s)`, source: 'servidor' });
      else if (stream.server.lastFrameAgoMs !== null && stream.server.lastFrameAgoMs > R.signalLossMs)
        push({ ...base, level: 'critical', kind: 'perda_sinal', text: `${stream.name}: nenhum quadro há ${(stream.server.lastFrameAgoMs / 1000).toFixed(1)} s`, source: 'servidor' });

      // Fonte de áudio indisponível (D7): o microfone foi desconectado, o codificador falhou… (estado vindo do transmissor).
      for (const [name, a] of Object.entries(stream.server.audio ?? {}))
        if (a.state === 'unavailable') push({ ...base, level: 'warning', kind: 'audio_indisponivel', text: `${stream.name}: ${name === 'mic' ? 'microfone' : 'áudio do sistema'} indisponível`, source: 'transmissor' });

      // Reconexões no último minuto (contador do servidor: quedas da conexão do transmissor).
      const first = past.find((p) => p.v)?.v;
      const drops = first ? stream.server.reconnections - first.server.reconnections : 0;
      if (drops > 0) push({ ...base, level: 'warning', kind: 'reconexao', text: `${stream.name}: transmissor reconectou ${drops}× no último minuto`, source: 'servidor' });

      // Congestionamento na subida.
      const pub = stream.publisher;
      const prevPub = past.slice(0, -1).reverse().find((p) => p.v?.publisher && current.t - p.t >= 4000)?.v?.publisher;
      const netSkips = pub && prevPub && pub.skippedNet !== undefined && prevPub.skippedNet !== undefined ? pub.skippedNet - prevPub.skippedNet : 0;
      if ((stream.server.uplinkQueueMs ?? 0) > R.uplinkQueueMs || netSkips > 0)
        push({ ...base, level: 'warning', kind: 'congestionamento', text: `${stream.name}: subida congestionada${stream.server.uplinkQueueMs !== null ? ` (fila ~${Math.round(stream.server.uplinkQueueMs)} ms)` : ''}${netSkips > 0 ? `, ${netSkips} quadros não codificados` : ''}`, source: netSkips > 0 ? 'transmissor' : 'servidor (estimado)' });
      const cpuSkips = pub && prevPub && pub.skippedCpu !== undefined && prevPub.skippedCpu !== undefined ? pub.skippedCpu - prevPub.skippedCpu : 0;
      if (cpuSkips > 0) push({ ...base, level: 'warning', kind: 'cpu', text: `${stream.name}: codificador não acompanha (CPU do transmissor), ${cpuSkips} quadros pulados`, source: 'transmissor' });

      // Queda de FPS no envio (sustentada).
      const lastN = past.slice(-R.fpsDropSeconds).map((p) => p.v?.publisher?.sentFps);
      if (lastN.length === R.fpsDropSeconds && lastN.every((v) => typeof v === 'number' && v < expectedFps * R.sentFpsRatio))
        push({ ...base, level: 'warning', kind: 'queda_fps', text: `${stream.name}: enviando ${lastN.at(-1).toFixed(0)} de ${expectedFps} fps`, source: 'transmissor' });

      for (const v of stream.viewers) {
        const vb = { ...base, viewer: v.viewer };
        // Segundo plano (informado pelo navegador): menos FPS é DE PROPÓSITO e a falta de pintura é normal.
        // Só uma fila real (finita, com ACKs chegando) ainda conta como congestionamento.
        if (v.server.background) {
          push({ ...vb, level: 'info', kind: 'segundo_plano', text: `${v.viewer}: página em segundo plano — recebendo 7,5 fps de propósito (não é congestionamento)`, source: 'espectador' });
          if ((v.server.linkQueueMs ?? 0) > R.linkQueueMs)
            push({ ...vb, level: 'warning', kind: 'congestionamento', text: `${v.viewer}: conexão congestionada mesmo em segundo plano (fila ~${Math.round(v.server.linkQueueMs)} ms)`, source: 'servidor (estimado)' });
          continue;
        }
        const cap = v.server.linkCap ?? 2;
        const decodeCap = v.server.decodeCap ?? 2;
        if (v.server.linkStalled) push({ ...vb, level: 'critical', kind: 'congestionamento', text: `${v.viewer} ← ${stream.name}: conexão do espectador travada (nada confirmado)`, source: 'servidor' });
        else if (cap < 2 || (v.server.linkQueueMs ?? 0) > R.linkQueueMs)
          push({ ...vb, level: 'warning', kind: 'congestionamento', text: `${v.viewer}: conexão limitada — recebendo ${CAP_FPS[Math.min(cap, decodeCap)]} fps${v.server.linkQueueMs !== null ? ` (fila ~${Math.round(v.server.linkQueueMs)} ms)` : ''}`, source: 'servidor (estimado)' });
        else if (decodeCap < 2) push({ ...vb, level: 'warning', kind: 'cpu', text: `${v.viewer} ← ${stream.name}: decodificador sobrecarregado — reduzido a ${CAP_FPS[decodeCap]} fps`, source: 'espectador' });

        // Queda de FPS decodificado, relativa ao que esse espectador deveria receber (teto de camadas).
        const expected = expectedFps / 2 ** (2 - Math.min(cap, decodeCap));
        const vals = past.slice(-R.fpsDropSeconds).map((p) => p.v?.viewers.find((x) => x.viewer === v.viewer)?.client?.decodedFps);
        if (vals.length === R.fpsDropSeconds && vals.every((x) => typeof x === 'number' && x < expected * R.fpsDropRatio))
          push({ ...vb, level: 'warning', kind: 'queda_fps', text: `${v.viewer} ← ${stream.name}: decodificando ${vals.at(-1).toFixed(0)} de ${expected.toFixed(expected % 1 ? 1 : 0)} fps esperados`, source: 'espectador' });

        // Áudio no espectador (D7). Só avalia o que o próprio espectador informou.
        if (v.client?.audioPlayer === 'unsupported') push({ ...vb, level: 'warning', kind: 'audio_sem_suporte', text: `${v.viewer}: este dispositivo não reproduz o áudio (o vídeo continua)`, source: 'espectador' });
        const underNow = v.client?.audioUnderruns;
        const underPast = past.slice(0, -1).reverse().find((p) => current.t - p.t >= R.underrunWindowS * 1000)?.v?.viewers.find((x) => x.viewer === v.viewer)?.client?.audioUnderruns;
        if (typeof underNow === 'number' && typeof underPast === 'number' && underNow > underPast)
          push({ ...vb, level: 'warning', kind: 'audio_esvaziando', text: `${v.viewer} ← ${stream.name}: áudio esvaziando (${underNow - underPast} cortes em ${R.underrunWindowS} s)`, source: 'espectador' });
        const syncs = history
          .filter((snap) => current.t - snap.t <= R.avSyncSeconds * 1000)
          .map((snap) => findStream(snap, room.label, stream.id)?.viewers.find((x) => x.viewer === v.viewer)?.client?.avSyncMs);
        if (syncs.length >= 3 && syncs.every((x) => typeof x === 'number' && Math.abs(x) > R.avSyncMs))
          push({ ...vb, level: 'warning', kind: 'dessincronia', text: `${v.viewer} ← ${stream.name}: áudio e vídeo dessincronizados (${Math.round(syncs.at(-1))} ms há ${R.avSyncSeconds} s)`, source: 'espectador' });
        if (v.client?.echoGuard) push({ ...vb, level: 'info', kind: 'anti_eco', text: `${v.viewer}: regra anti-eco ativa — o áudio de ${stream.name} começou mudo (o espectador transmite o áudio do sistema)`, source: 'espectador' });

        if (v.client?.stale) push({ ...vb, level: 'critical', kind: 'perda_sinal', text: `${v.viewer} ← ${stream.name}: sem quadros no espectador ("Sem sinal")`, source: 'espectador' });
        // Espectador que reconecta volta com uma conexão NOVA (rótulo novo no servidor): alerta se a conexão dele
        // surgiu dentro da janela e o próprio navegador informa reconexões, ou se o contador subiu na janela.
        const firstV = past.find((p) => p.v?.viewers.some((x) => x.viewer === v.viewer && x.reconnects !== null))?.v?.viewers.find((x) => x.viewer === v.viewer);
        const appearedRecently = history.length >= 2 && !history[0].rooms.some((r) => r.label === room.label && r.streams.some((s) => s.viewers.some((x) => x.viewer === v.viewer)));
        if (v.reconnects !== null && ((firstV && v.reconnects > firstV.reconnects) || (appearedRecently && v.reconnects > 0)))
          push({ ...vb, level: 'warning', kind: 'reconexao', text: `${v.viewer}: espectador reconectou (${v.reconnects}× nesta página)`, source: 'espectador' });
      }
    }
  }
  return alerts;
}
