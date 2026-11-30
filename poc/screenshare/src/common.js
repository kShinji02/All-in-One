/** Utilitários comuns da PoC: sinalização por HTTP (polling) e leitura de estatísticas WebRTC. */

export async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`/poc-api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) throw Object.assign(new Error(data.error ?? `HTTP ${response.status}`), { status: response.status });
  return data;
}

/** Relatório de diagnóstico para o servidor da PoC (sem IPs nem SDP; o servidor também filtra). */
export function report(data) {
  fetch('/poc-api/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).catch(() => undefined);
}

/** Busca as mensagens a cada `intervalMs` e entrega a `onMessage`. Devolve a função que para. */
export function pollMessages(room, peer, onMessage, { key = '', intervalMs = 400 } = {}) {
  let stopped = false;
  let timer = null;
  const loop = async () => {
    if (stopped) return;
    try {
      const { messages } = await api(`/rooms/${encodeURIComponent(room)}/messages?peer=${peer}${key ? `&key=${key}` : ''}`);
      for (const message of messages) await onMessage(message);
    } catch {
      // Falha passageira: tenta no próximo ciclo.
    }
    if (!stopped) timer = setTimeout(loop, intervalMs);
  };
  loop();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

export function postMessage(room, peer, message, key = '') {
  return api(`/rooms/${encodeURIComponent(room)}/messages?peer=${peer}${key ? `&key=${key}` : ''}`, { method: 'POST', body: message });
}

/** Estatísticas resumidas de uma conexão (entrada ou saída de vídeo), comparando com a leitura anterior. */
export async function summarizeStats(pc, direction, previous = null) {
  const stats = await pc.getStats();
  const byId = new Map();
  stats.forEach((s) => byId.set(s.id, s));
  let rtp = null;
  let pair = null;
  let remoteInbound = null;
  stats.forEach((s) => {
    if (s.type === (direction === 'in' ? 'inbound-rtp' : 'outbound-rtp') && s.kind === 'video') rtp = s;
    if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') pair = s;
    if (s.type === 'remote-inbound-rtp' && s.kind === 'video') remoteInbound = s;
  });
  if (!pair) {
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId) ?? pair;
    });
  }
  const local = pair ? byId.get(pair.localCandidateId) : null;
  const remote = pair ? byId.get(pair.remoteCandidateId) : null;
  const bytes = rtp ? (direction === 'in' ? rtp.bytesReceived : rtp.bytesSent) : 0;
  const at = rtp?.timestamp ?? performance.now();
  const bitrateKbps = previous && rtp ? ((bytes - previous.bytes) * 8) / Math.max(1, at - previous.at) : 0;
  const lost = rtp?.packetsLost ?? remoteInbound?.packetsLost ?? 0;
  const received = rtp?.packetsReceived ?? 0;
  const codec = rtp?.codecId ? byId.get(rtp.codecId)?.mimeType : undefined;
  return {
    snapshot: { bytes, at },
    width: rtp?.frameWidth ?? 0,
    height: rtp?.frameHeight ?? 0,
    fps: rtp?.framesPerSecond ?? 0,
    bitrateKbps,
    jitterMs: rtp?.jitter !== undefined ? rtp.jitter * 1000 : remoteInbound?.jitter !== undefined ? remoteInbound.jitter * 1000 : 0,
    packetsLost: lost,
    packetLossPct: direction === 'in' && received + lost > 0 ? (100 * lost) / (received + lost) : 0,
    rttMs: pair?.currentRoundTripTime !== undefined ? pair.currentRoundTripTime * 1000 : (remoteInbound?.roundTripTime ?? 0) * 1000,
    framesDecoded: rtp?.framesDecoded ?? 0,
    framesDropped: rtp?.framesDropped ?? 0,
    qualityLimitationReason: rtp?.qualityLimitationReason ?? '',
    codec: codec ?? '',
    localCandidateType: local?.candidateType ?? '',
    remoteCandidateType: remote?.candidateType ?? '',
    protocol: local?.protocol ?? '',
  };
}

export function formatStats(s) {
  return [
    `${s.width}×${s.height} @ ${s.fps.toFixed(0)} fps`,
    `${(s.bitrateKbps / 1000).toFixed(2)} Mbps`,
    `RTT ${s.rttMs.toFixed(0)} ms`,
    `jitter ${s.jitterMs.toFixed(1)} ms`,
    `perda ${s.packetsLost}${s.packetLossPct ? ` (${s.packetLossPct.toFixed(2)}%)` : ''}`,
    s.codec ? s.codec.replace('video/', '') : '',
    s.localCandidateType ? `rota ${s.localCandidateType}/${s.remoteCandidateType} ${s.protocol}` : '',
    s.qualityLimitationReason && s.qualityLimitationReason !== 'none' ? `limitado por ${s.qualityLimitationReason}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
