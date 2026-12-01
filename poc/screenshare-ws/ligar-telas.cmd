@echo off
rem Liga as telas do All-in-One em SEGUNDO PLANO (sem janela): pode fechar o PowerShell ou este terminal.
rem Saida em poc\screenshare-ws\telas.log e telas-erros.log. Para desligar: desligar-telas.cmd
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'node' -ArgumentList 'poc/screenshare-ws/hospedar.mjs' -WorkingDirectory '%~dp0..\..' -WindowStyle Hidden -RedirectStandardOutput '%~dp0telas.log' -RedirectStandardError '%~dp0telas-erros.log'"
echo Telas ligando em segundo plano (leva uns 30 s). Acompanhe em poc\screenshare-ws\telas.log
