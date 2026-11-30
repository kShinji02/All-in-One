/**
 * Espectador da PoC: roda DENTRO da Discord Activity (iframe). Responde à oferta WebRTC do
 * transmissor e exibe o vídeo. Também faz um diagnóstico automático (WebRTC disponível?
 * candidatos ICE obtidos? captura permitida no iframe?) e envia o resultado ao servidor da PoC.
 */
import { DiscordSDK, DiscordSDKMock } from '@discord/embedded-app-sdk';
import { api, formatStats, pollMessages, postMessage, report, summarizeStats } from './common.js';

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const inDiscord = query.has('frame_id') && query.has('instance_id');
// Teste automatizado (?mock=1, só FORA do Discord): simulador oficial do SDK, registrando os comandos.
const mockSdk = !inDiscord && query.has('mock');
const room = (query.get('instance_id') ?? 'local').replace(/[^A-Za-z0-9-]/g, '').slice(0, 120) || 'local';
const started = performance.now();

let config = { iceServers: [], publicUrl: null, discordClientId: null };
let sdk = null;
let peer = '';
let publishKey = '';
let pc = null;
let previous = null;

function setStatus(text, tone = '') {
  $('status').textContent = text;
  $('status').dataset.tone = tone;
}

/** Diagnóstico: o iframe consegue criar conexões WebRTC e obter candidatos (UDP via STUN)? */
async function diagnose() {
  const result = {
    role: 'viewer',
    event: 'diagnostic',
    inDiscord,
    hasRTCPeerConnection: typeof RTCPeerConnection === 'function',
    hasGetDisplayMedia: Boolean(navigator.mediaDevices?.getDisplayMedia),
    displayCaptureAllowed: document.featurePolicy?.allowsFeature?.('display-capture') ?? null,
    candidateTypes: [],
    userAgent: navigator.userAgent,
  };
  if (result.hasRTCPeerConnection) {
    try {
      const probe = new RTCPeerConnection({ iceServers: config.iceServers });
      probe.createDataChannel('probe');
      const types = new Set();
      probe.onicecandidate = (event) => {
        if (event.candidate?.type) types.add(`${event.candidate.type}/${event.candidate.protocol}`);
      };
      await probe.setLocalDescription(await probe.createOffer());
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        probe.onicegatheringstatechange = () => probe.iceGatheringState === 'complete' && (clearTimeout(timer), resolve());
      });
      probe.close();
      result.candidateTypes = [...types];
    } catch (error) {
      result.error = error?.name ?? 'erro';
    }
  }
  $('diagnostic').textContent = [
    `Dentro do Discord: ${inDiscord ? 'sim' : 'não'}`,
    `WebRTC disponível: ${result.hasRTCPeerConnection ? 'sim' : 'NÃO'}`,
    `Candidatos ICE: ${result.candidateTypes.join(', ') || 'nenhum'}`,
    `Captura permitida neste iframe: ${result.displayCaptureAllowed === null ? 'desconhecido' : result.displayCaptureAllowed ? 'sim' : 'não'}`,
  ].join('\n');
  report(result);
  return result;
}

async function initDiscord() {
  if (mockSdk && config.discordClientId) {
    const mock = new DiscordSDKMock(config.discordClientId, null, null, null);
    window.__pocOpened = [];
    mock._updateCommandMocks({ openExternalLink: async ({ url }) => (window.__pocOpened.push(url), { opened: true }) });
    await mock.ready();
    sdk = mock;
    report({ role: 'viewer', event: 'sdk_ready', sdkReady: true, inDiscord: false });
    return;
  }
  if (!inDiscord || !config.discordClientId) return;
  try {
    sdk = new DiscordSDK(config.discordClientId);
    await Promise.race([sdk.ready(), new Promise((_, reject) => setTimeout(() => reject(new Error('ready_timeout')), 10_000))]);
    report({ role: 'viewer', event: 'sdk_ready', sdkReady: true });
  } catch (error) {
    sdk = null;
    report({ role: 'viewer', event: 'sdk_failed', sdkReady: false, error: error?.message ?? 'erro' });
  }
}

function shareUrl() {
  const base = config.publicUrl ?? location.origin;
  return `${base.replace(/\/$/, '')}/share#room=${encodeURIComponent(room)}&key=${publishKey}`;
}

async function openShare() {
  const url = shareUrl();
  if (sdk) {
    try {
      await sdk.commands.openExternalLink({ url });
      return;
    } catch (error) {
      report({ role: 'viewer', event: 'open_link_failed', error: error?.message ?? 'erro' });
    }
  }
  $('link').textContent = url; // fora do Discord (ou se o comando falhar): mostra o endereço
}

function resetConnection() {
  pc?.close();
  pc = null;
  previous = null;
}

async function onMessage(message) {
  if (message.type === 'offer') {
    resetConnection();
    pc = new RTCPeerConnection({ iceServers: config.iceServers });
    pc.ontrack = (event) => {
      const video = $('video');
      if (video.srcObject !== event.streams[0]) video.srcObject = event.streams[0];
      video.play().catch(() => undefined);
    };
    pc.onicecandidate = (event) => {
      if (event.candidate) postMessage(room, peer, { to: 'publisher', type: 'ice', data: event.candidate.toJSON() }).catch(() => undefined);
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      setStatus(
        state === 'connected' ? 'Assistindo ao vivo.' : state === 'connecting' ? 'Conectando à transmissão…' : state === 'failed' ? 'Falha na conexão WebRTC (rede bloqueada?).' : `Conexão: ${state}`,
        state === 'connected' ? 'live' : state === 'failed' ? 'error' : '',
      );
      report({ role: 'viewer', event: 'connection', connectionState: state, inDiscord, elapsedMs: performance.now() - started });
    };
    await pc.setRemoteDescription(message.data);
    await pc.setLocalDescription(await pc.createAnswer());
    await postMessage(room, peer, { to: 'publisher', type: 'answer', data: pc.localDescription.toJSON() });
  } else if (message.type === 'ice' && pc && message.data) {
    await pc.addIceCandidate(message.data).catch(() => undefined);
  } else if (message.type === 'ended') {
    resetConnection();
    $('video').srcObject = null;
    setStatus('A transmissão foi encerrada pelo transmissor.');
    report({ role: 'viewer', event: 'ended' });
  }
}

setInterval(async () => {
  if (!pc || pc.connectionState !== 'connected') return;
  const s = await summarizeStats(pc, 'in', previous);
  previous = s.snapshot;
  $('stats').textContent = formatStats(s);
  report({ role: 'viewer', event: 'stats', inDiscord, ...s, snapshot: undefined });
}, 2000);

$('share').addEventListener('click', openShare);
$('unmute').addEventListener('click', () => {
  const video = $('video');
  video.muted = !video.muted;
  $('unmute').textContent = video.muted ? 'Ativar som' : 'Silenciar';
});
$('volume').addEventListener('input', (event) => ($('video').volume = Number(event.target.value)));
$('fullscreen').addEventListener('click', () => $('player').requestFullscreen?.().catch(() => undefined));
window.addEventListener('pagehide', () => peer && postMessage(room, peer, { to: 'publisher', type: 'leave' }).catch(() => undefined));
window.__poc = { get pc() { return pc; }, get publishKey() { return publishKey; }, room };

(async () => {
  config = await api('/config');
  await initDiscord();
  await diagnose();
  const joined = await api(`/rooms/${encodeURIComponent(room)}/join`, { method: 'POST' });
  peer = joined.peer;
  publishKey = joined.publishKey;
  $('share').disabled = false;
  setStatus('Aguardando alguém começar a transmitir…');
  pollMessages(room, peer, onMessage);
})().catch((error) => {
  setStatus(`Não foi possível iniciar a PoC: ${error?.message ?? error}`, 'error');
  report({ role: 'viewer', event: 'init_failed', error: error?.message ?? 'erro' });
});
