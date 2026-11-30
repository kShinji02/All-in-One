#!/usr/bin/env bash
# Parte final da regressão (retomada depois de uma interrupção): unitários, os dois e2e corrigidos depois da 1ª
# passada, estresse + resiliência, cenários de rede, sessão longa e a sonda do espectador oculto.
set -u
cd "$(dirname "$0")/../../.."
LOG="${1:-poc/screenshare-ws/stress-results/regressao-final.log}"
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
run "e2e audio-capture" node --test poc/screenshare-ws/e2e/audio-capture.e2e.mjs
run "estresse A + resiliência" node poc/screenshare-ws/stress/run-stress.mjs --scenarios=A --duration=60
run "rede" node poc/screenshare-ws/stress/run-network.mjs --only=N1,N4,N5,N11,N1A,N3A,N4A,N5A,N10A
run "sessão longa (15 min)" node poc/screenshare-ws/stress/probe-long-session.mjs 15
run "espectador oculto (120 s)" node poc/screenshare-ws/stress/probe-viewer-idle.mjs 120
say "fim $(date -Iseconds)"
