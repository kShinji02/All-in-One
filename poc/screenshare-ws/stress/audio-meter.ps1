# Medidor de saída de som do Windows (modo silencioso, POC_SILENT): lê, a cada 50 ms, o pico de CADA sessão de
# áudio do dispositivo de saída padrão (o mesmo medidor do Mixer de Volume) e, no fim, grava o pico máximo por
# processo. Só leitura: não altera volume, dispositivo nem sessão.
# Uso: powershell -NoProfile -ExecutionPolicy Bypass -File audio-meter.ps1 -Seconds 60 -Out medidor.json
#      (ou -StopFile caminho: mede até o arquivo existir)
param([int]$Seconds = 60, [string]$Out = "", [string]$StopFile = "")

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom {}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int NotImpl1(); [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface); }
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 { int NotImpl1(); int NotImpl2(); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e); }
[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int count); [PreserveSig] int GetSession(int i, out IAudioSessionControl2 s); }
[Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 {
  int a1(); int a2(); int a3(); int a4(); int a5(); int a6(); int a7(); int a8(); int a9();
  int GetSessionIdentifier(out IntPtr s); int GetSessionInstanceIdentifier(out IntPtr s);
  [PreserveSig] int GetProcessId(out uint pid);
}
[Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISimpleAudioVolume { int a1(); int a2(); int a3(); [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute); }
[Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioMeterInformation { [PreserveSig] int GetPeakValue(out float peak); }

public static class PocMeter {
  static IAudioSessionManager2 mgr;
  public static void Init() {
    var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
    IMMDevice dev; Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
    Guid iid = typeof(IAudioSessionManager2).GUID; object o;
    Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out o));
    mgr = (IAudioSessionManager2)o;
  }
  // pid -> pico nesta leitura (o medidor da sessão lê o sinal ANTES do mudo do mixer) e pid -> sessão muda
  public static Dictionary<uint, bool> Muted = new Dictionary<uint, bool>();
  public static Dictionary<uint, float> Sample() {
    var r = new Dictionary<uint, float>(); Muted.Clear();
    IAudioSessionEnumerator e; if (mgr.GetSessionEnumerator(out e) != 0) return r;
    int n; e.GetCount(out n);
    for (int i = 0; i < n; i++) {
      IAudioSessionControl2 s; if (e.GetSession(i, out s) != 0) continue;
      uint pid; s.GetProcessId(out pid);
      var m = s as IAudioMeterInformation; float p = 0; if (m != null) m.GetPeakValue(out p);
      var vol = s as ISimpleAudioVolume; bool mu = false; if (vol != null) vol.GetMute(out mu);
      bool pm; Muted[pid] = Muted.TryGetValue(pid, out pm) ? (pm && mu) : mu; // muda só se TODAS as sessões do pid estão mudas
      float prev; r[pid] = r.TryGetValue(pid, out prev) ? Math.Max(prev, p) : p;
    }
    return r;
  }
}
"@

[PocMeter]::Init()
$max = @{}; $loud = @{}; $mutedLoud = @{}; $info = @{}; $samples = 0
$deadline = (Get-Date).AddSeconds($Seconds)
while ($true) {
  if ($StopFile) { if (Test-Path $StopFile) { break } } elseif ((Get-Date) -gt $deadline) { break }
  $s = [PocMeter]::Sample(); $samples += 1
  foreach ($k in $s.Keys) {
    $v = $s[$k]
    if (-not $info.ContainsKey($k)) {
      # processo lido ao aparecer (o processo de áudio do navegador pode terminar antes do fim)
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$k" -ErrorAction SilentlyContinue
      $info[$k] = if ($p) { @{ name = $p.Name; cmd = [string]$p.CommandLine; parent = [int]$p.ParentProcessId } } else { @{ name = "?"; cmd = ""; parent = 0 } }
      # o processo de áudio do navegador não leva --user-data-dir: o processo-pai (o navegador do teste) leva
      $pp = if ($info[$k].parent) { Get-CimInstance Win32_Process -Filter "ProcessId=$($info[$k].parent)" -ErrorAction SilentlyContinue } else { $null }
      $info[$k].harness = ($info[$k].cmd -match "poc-stress-edge-") -or ($pp -and ([string]$pp.CommandLine -match "poc-stress-edge-"))
    }
    if (-not $max.ContainsKey($k) -or $v -gt $max[$k]) { $max[$k] = $v }
    # audível = sinal numa sessão NÃO muda (o que chega às caixas); sinal numa sessão muda é contado à parte
    if ($v -gt 0.001) { if ([PocMeter]::Muted[$k]) { $mutedLoud[$k] = 1 + [int]$mutedLoud[$k] } else { $loud[$k] = 1 + [int]$loud[$k] } }
  }
  Start-Sleep -Milliseconds 50
}
$rows = foreach ($k in $max.Keys) {
  $i = $info[$k]
  [pscustomobject]@{ pid = [int]$k; name = $i.name; peakMax = [math]::Round($max[$k], 4); audibleSamples = [int]$loud[$k]; signalWhileMutedSamples = [int]$mutedLoud[$k]; pocHarness = [bool]$i.harness; cmd = $i.cmd.Substring(0, [math]::Min(160, $i.cmd.Length)) }
}
$result = [pscustomobject]@{ samples = $samples; intervalMs = 50; threshold = 0.001; sessions = @($rows) }
$json = $result | ConvertTo-Json -Depth 4
if ($Out) { [IO.File]::WriteAllText($Out, $json) }
$json
