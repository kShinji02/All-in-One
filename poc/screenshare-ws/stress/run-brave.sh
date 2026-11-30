#!/usr/bin/env bash
# Os mesmos e2e no Brave (Chromium), pelo MESMO harness (POC_BROWSER), perfil temporário. Git Bash, na raiz.
# Uso: bash poc/screenshare-ws/stress/run-brave.sh <arquivo de saída>
set -u
cd "$(dirname "$0")/../../.."
export POC_SILENT="${POC_SILENT:-1}" # modo silencioso (padrão); ver stress/browser.mjs
OUT="${1:-poc/screenshare-ws/stress-results/brave.log}"
export POC_BROWSER="C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
echo "início $(date -Iseconds) · $POC_BROWSER" >> "$OUT"
for f in lifecycle painel audio-capture audio-playback audio-mic independent-viewer fragments real-capture; do
  echo "=== e2e $f" >> "$OUT"
  M=(); [ "$POC_SILENT" != 0 ] && M=(bash poc/screenshare-ws/stress/silent-check.sh "$OUT.medidor-$f.json")
  "${M[@]}" node --test "poc/screenshare-ws/e2e/$f.e2e.mjs" 2>&1 | grep -E "^ℹ (tests|pass|fail|todo)|^  ✖|\[medidor de som\]|\[claquete|\[pedaços\]|\[subida\]|\[painel\] claq|\[D3\]|\[real\]" | cut -c1-300 >> "$OUT"
done
echo "fim $(date -Iseconds)" >> "$OUT"
