#!/usr/bin/env bash
# Regressão completa da PoC (Phase B–D), em sequência (uma suíte por vez: os navegadores não disputam CPU).
# Uso (Git Bash, na raiz do repositório): bash poc/screenshare-ws/stress/run-all.sh [arquivo-de-log]
set -u
cd "$(dirname "$0")/../../.."
LOG="${1:-poc/screenshare-ws/stress-results/regressao-$(date +%Y%m%dT%H%M%S).log}"
mkdir -p "$(dirname "$LOG")"
# Modo silencioso (POC_SILENT=1, padrão): nenhum navegador dos testes toca nas caixas (ver stress/browser.mjs). Cada
# passo roda sob o medidor de som do Windows (stress/silent-check.sh) e o log diz "[medidor de som] ... com som: N".
# POC_SILENT=0 bash ... : comportamento antigo (a captura real de aba toca nas caixas), sem medidor.
export POC_SILENT="${POC_SILENT:-1}"
SC="poc/screenshare-ws/stress/silent-check.sh"; STEP=0
say() { echo "$@" | tee -a "$LOG"; }
run() { say "=== $1"; shift; STEP=$((STEP + 1)); [ "$POC_SILENT" != 0 ] && set -- bash "$SC" "$LOG.medidor-$STEP.json" "$@"; "$@" 2>&1 | tee -a "$LOG.full" | grep -E "^ℹ (tests|pass|fail|todo)|^✖|^  ✖|\[[^]]+\]|RESUMO|\[ok\]|\[FALHOU\]|fps p95|transmissores:|recuperação" | cut -c1-700 | tee -a "$LOG"; }
say "início $(date -Iseconds) · POC_SILENT=$POC_SILENT"
node poc/screenshare-ws/build.mjs | tee -a "$LOG"
run "unitários" node --test poc/screenshare-ws/test/
for f in lifecycle painel background audio-capture c7-detector audio-playback audio-autoplay audio-mic audio-background audio-congestion real-capture independent-viewer fragments identity; do
  run "e2e $f" node --test "poc/screenshare-ws/e2e/$f.e2e.mjs"
done
run "PoC A" node --test poc/screenshare/test/
run "estresse A + resiliência" node poc/screenshare-ws/stress/run-stress.mjs --scenarios=A --duration=60
run "rede" node poc/screenshare-ws/stress/run-network.mjs --only=N1,N4,N5,N11,N1A,N3A,N4A,N5A,N10A
run "sessão longa (15 min)" node poc/screenshare-ws/stress/probe-long-session.mjs 15
run "espectador oculto (120 s)" node poc/screenshare-ws/stress/probe-viewer-idle.mjs 120
run "D6 queda da subida (com D6 c)" node poc/screenshare-ws/stress/probe-uplink-drop.mjs
say "fim $(date -Iseconds)"
