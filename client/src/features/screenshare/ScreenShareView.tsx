import { useEffect, useState } from 'react';
import { ExternalLink, Info, MonitorUp } from 'lucide-react';
import { GlassPanel } from '@/components/ui/GlassPanel';
import { StatusPill } from '@/components/ui/StatusPill';
import { fetchJson } from '@/lib/http';
import { useDiscord } from '@/discord/useDiscord';

/** Caminho das telas: o Worker da Cloudflare encaminha /tela/* para o servidor de telas de quem hospeda. */
export const TELAS_PATH = '/tela/';

type ServerState = 'checking' | 'online' | 'offline';

/** O servidor de telas está ligado? (configuração pública do servidor, sem dados de ninguém) */
export async function checkScreenServer(timeoutMs = 8_000): Promise<boolean> {
  try {
    const response = await fetchJson(`${TELAS_PATH}poc-api/config`, { cache: 'no-store' }, { timeoutMs });
    return response.ok && response.isJson && typeof response.body.maxStreams === 'number';
  } catch {
    return false;
  }
}

/**
 * Abre as telas NESTA mesma moldura, mantendo os parâmetros do Discord (frame_id, instance_id…). O nome do Discord
 * vai no FRAGMENTO (#nome=…, não sai em requisições) para já vir preenchido em quem transmite.
 */
export function openScreens(location: Pick<Location, 'search' | 'assign'> = window.location, displayName?: string | null) {
  const name = displayName?.trim().slice(0, 32);
  location.assign(`${TELAS_PATH}${location.search}${name ? `#nome=${encodeURIComponent(name)}` : ''}`);
}

/**
 * Compartilhamento de tela do All-in-One (sem WebRTC, que o Discord bloqueia nas Activities): quem transmite usa
 * uma aba do navegador (captura com WebCodecs) e quem assiste vê dentro da Activity, por WebSocket. O servidor de
 * telas roda no computador de quem hospeda (docs/TELAS.md); este painel mostra se ele está ligado e abre as telas.
 */
export function ScreenShareView() {
  const [server, setServer] = useState<ServerState>('checking');
  const { state } = useDiscord();
  const user = state.status === 'ready' ? state.session.user : null;
  const displayName = user ? (user.globalName ?? user.username) : null;

  useEffect(() => {
    let active = true;
    checkScreenServer().then((online) => {
      if (active) setServer(online ? 'online' : 'offline');
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <GlassPanel
      as="section"
      aria-labelledby="screenshare-heading"
      className="flex flex-col p-5 motion-safe:animate-fade-up sm:p-6"
      style={{ animationDelay: '90ms' }}
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 id="screenshare-heading" className="flex items-center gap-2 font-display text-sm font-semibold tracking-wide text-white uppercase">
          <MonitorUp className="size-4 text-neon-400" aria-hidden="true" />
          Tela e câmera
        </h2>
        {server === 'online' ? (
          <StatusPill tone="ok">Ligado</StatusPill>
        ) : server === 'offline' ? (
          <StatusPill tone="neutral">Desligado</StatusPill>
        ) : (
          <StatusPill tone="neutral">Verificando…</StatusPill>
        )}
      </div>

      <p className="text-sm leading-relaxed text-graphite-300">
        Até 4 pessoas podem transmitir a tela (com áudio) ou a câmera ao mesmo tempo. Quem assiste vê tudo aqui dentro
        da Activity; quem transmite escolhe a tela ou liga a câmera numa aba do navegador, que abre sozinha.
      </p>

      <button
        type="button"
        onClick={() => openScreens(window.location, displayName)}
        disabled={server !== 'online'}
        className="mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-neon-600/80 px-4 text-sm font-semibold text-white transition hover:bg-neon-500/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neon-300 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <ExternalLink className="size-4" aria-hidden="true" />
        Abrir telas
      </button>

      <p className="mt-4 flex gap-2 text-[11px] leading-relaxed text-graphite-400">
        <Info className="mt-px size-3.5 shrink-0" aria-hidden="true" />
        {server === 'offline'
          ? 'O servidor de telas roda no computador de quem hospeda o All-in-One. Peça para ligar e reabra a Activity.'
          : 'Nada é gravado. O chat fica nesta tela; volte por "← Voltar ao All-in-One".'}
      </p>
    </GlassPanel>
  );
}
