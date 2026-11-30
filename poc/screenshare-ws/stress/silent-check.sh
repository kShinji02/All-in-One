#!/usr/bin/env bash
# Modo silencioso (POC_SILENT): roda comandos de teste com o medidor de som do Windows ligado e confere que NENHUMA
# sessão de áudio do navegador dos testes passou do limiar (pico > 0,001 ≈ −60 dBFS) SEM estar muda no mixer (o medidor
# da sessão lê o sinal antes do mudo; sinal em sessão muda não chega às caixas e é contado à parte). Sem isso, "silencioso" seria
# só uma afirmação do código. Uso (Git Bash, na raiz do repositório ou em qualquer lugar):
#   bash poc/screenshare-ws/stress/silent-check.sh <saída.json> <comando> [args...]
#   ex.: bash poc/screenshare-ws/stress/silent-check.sh medidor.json node --test poc/screenshare-ws/e2e/real-capture.e2e.mjs
# Sai com código 3 se algum processo do navegador dos testes tocou som; o código do comando, caso contrário.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$1"; shift
STOP="$(mktemp -u)"
powershell -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "$HERE/audio-meter.ps1")" -StopFile "$(cygpath -w "$STOP")" -Out "$(cygpath -w "$OUT")" > /dev/null &
METER=$!
sleep 3
"$@"; CODE=$?
touch "$STOP"; wait $METER; rm -f "$STOP"
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^﻿/, ""));
const mine = d.sessions.filter((s) => s.pocHarness);
const loud = mine.filter((s) => s.audibleSamples > 0);
console.log(`[medidor de som] ${d.samples} leituras de 50 ms; sessões do navegador dos testes: ${mine.length}; com som: ${loud.length}` + (loud.length ? " → " + loud.map((s) => `pid ${s.pid} pico ${s.peakMax} (${s.audibleSamples} leituras)`).join(", ") : " (pico máximo " + Math.max(0, ...mine.map((s) => s.peakMax)) + "; leituras com sinal em sessão muda no mixer: " + mine.reduce((a, s) => a + (s.signalWhileMutedSamples ?? 0), 0) + ")"));
process.exit(loud.length ? 3 : 0);
' "$OUT" || exit 3
exit $CODE
