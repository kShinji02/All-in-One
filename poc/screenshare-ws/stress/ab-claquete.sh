#!/usr/bin/env bash
# D6 (c): A/B alternado da claquete pela captura REAL de aba (real-capture + independent-viewer). Git Bash, na raiz.
# Uso: bash poc/screenshare-ws/stress/ab-claquete.sh <repetições> <arquivo de saída>
set -u
cd "$(dirname "$0")/../../.."
export POC_SILENT="${POC_SILENT:-1}" # modo silencioso (padrão); ver stress/browser.mjs
N="${1:-3}"; OUT="${2:-poc/screenshare-ws/stress-results/ab-claquete.log}"
for i in $(seq 1 "$N"); do
  for mode in 0 1; do
    for t in real-capture independent-viewer; do
      echo "=== rodada $i · POC_PACED=$mode · $t · $(date -Iseconds)" >> "$OUT"
      POC_PACED=$mode node --test "poc/screenshare-ws/e2e/$t.e2e.mjs" 2>&1 | grep -E "^ℹ (pass|fail)|\[claquete real\]|\[painel\]|\[pedaços\]|^✖" | cut -c1-400 >> "$OUT"
    done
  done
done
echo "fim $(date -Iseconds)" >> "$OUT"
