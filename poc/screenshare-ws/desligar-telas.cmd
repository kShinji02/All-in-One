@echo off
rem Desliga as telas ligadas por ligar-telas.cmd: encerra servidor e tunel e apaga o endereco do KV.
cd /d "%~dp0..\.."
node poc/screenshare-ws/hospedar.mjs --desligar
