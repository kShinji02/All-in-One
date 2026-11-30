#!/usr/bin/env bash
# Verificação dirigida da D6 (c) depois de uma mudança na cadência: claquete pela captura real (×3), N3A/N4A, queda da
# subida (×3). Git Bash, na raiz. Uso: bash poc/screenshare-ws/stress/check-d6c.sh <arquivo de saída>
set -u
cd "$(dirname "$0")/../../.."
export POC_SILENT="${POC_SILENT:-1}" # modo silencioso (padrão); ver stress/browser.mjs
OUT="${1:-poc/screenshare-ws/stress-results/check-d6c.log}"
for i in 1 2 3; do
  echo "=== real-capture $i $(date -Iseconds)" >> "$OUT"
  node --test poc/screenshare-ws/e2e/real-capture.e2e.mjs 2>&1 | grep -E "ℹ (pass|fail)|\[claquete real\]|\[real\]" | cut -c1-300 >> "$OUT"
done
echo "=== rede $(date -Iseconds)" >> "$OUT"
node poc/screenshare-ws/stress/run-network.mjs --only=N3A,N4A 2>&1 | grep -E "^\[.*\] +(==|V1|atrasos)" >> "$OUT"
for i in 1 2 3; do
  echo "=== queda $i $(date -Iseconds)" >> "$OUT"
  node poc/screenshare-ws/stress/probe-uplink-drop.mjs 2>&1 | grep -E "\[queda-subida\]|Error" | cut -c1-420 >> "$OUT"
done
echo "fim $(date -Iseconds)" >> "$OUT"
