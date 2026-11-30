#!/usr/bin/env bash
# Todas as suítes unitárias e e2e da PoC, em sequência (a parte rápida da regressão; ~20 min). Git Bash, na raiz.
set -u
cd "$(dirname "$0")/../../.."
LOG="${1:-poc/screenshare-ws/stress-results/e2e-final.log}"
# Modo silencioso (POC_SILENT=1, padrão): nenhum navegador dos testes toca nas caixas (ver stress/browser.mjs). Cada
# passo roda sob o medidor de som do Windows (stress/silent-check.sh) e o log diz "[medidor de som] ... com som: N".
# POC_SILENT=0 bash ... : comportamento antigo (a captura real de aba toca nas caixas), sem medidor.
export POC_SILENT="${POC_SILENT:-1}"
SC="poc/screenshare-ws/stress/silent-check.sh"; STEP=0
say() { echo "$@" | tee -a "$LOG"; }
run() { say "=== $1"; shift; STEP=$((STEP + 1)); [ "$POC_SILENT" != 0 ] && set -- bash "$SC" "$LOG.medidor-$STEP.json" "$@"; "$@" 2>&1 | tee -a "$LOG.full" | grep -E "^ℹ (tests|pass|fail|todo)|^✖|^  ✖|\[[^]]+\]" | cut -c1-500 | tee -a "$LOG"; }
say "início $(date -Iseconds) · POC_SILENT=$POC_SILENT"
node poc/screenshare-ws/build.mjs | tee -a "$LOG"
run "unitários" node --test poc/screenshare-ws/test/
for f in lifecycle painel background audio-capture c7-detector audio-playback audio-autoplay audio-mic audio-background audio-congestion real-capture independent-viewer fragments identity; do
  run "e2e $f" node --test "poc/screenshare-ws/e2e/$f.e2e.mjs"
done
run "PoC A" node --test poc/screenshare/test/
say "fim $(date -Iseconds)"
