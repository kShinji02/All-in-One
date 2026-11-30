#!/usr/bin/env bash
# D6 (c): comparação A/B ALTERNADA (sem × com fragmentação cadenciada), mesmas condições em cada braço:
#   N3A (espectador a 5 Mbps) e N4A (2 Mbps), 3 transmissores 720p30 com áudio, 1 espectador, 40 s medidos após 12 s;
#   queda brusca da subida (2,5 livres → 1,5 Mbps), 1 transmissor, 4 s de transição + 60 s.
# Git Bash, na raiz. Uso: bash poc/screenshare-ws/stress/ab-d6c.sh <rodadas> <arquivo de saída>
set -u
cd "$(dirname "$0")/../../.."
export POC_SILENT="${POC_SILENT:-1}" # modo silencioso (padrão); ver stress/browser.mjs
N="${1:-4}"; OUT="${2:-poc/screenshare-ws/stress-results/ab-d6c.log}"
for i in $(seq 1 "$N"); do
  for mode in 0 1; do
    echo "=== rodada $i · POC_PACED=$mode · $(date -Iseconds)" >> "$OUT"
    POC_PACED=$mode node poc/screenshare-ws/stress/run-network.mjs --only=N3A,N4A 2>&1 | grep -E "^\[.*\] +(==|V1|atrasos|transmissores)|relatório|rede-" >> "$OUT"
    POC_PACED=$mode node poc/screenshare-ws/stress/probe-uplink-drop.mjs 2>&1 | grep -E "\[queda-subida\]|Error" >> "$OUT"
  done
done
echo "fim $(date -Iseconds)" >> "$OUT"
