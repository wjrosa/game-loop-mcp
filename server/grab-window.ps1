# Photograph one process's main window with PrintWindow (PW_RENDERFULLCONTENT), so windows on top
# of it do not matter and it is never brought forward. Physical pixels (DPI-aware). Crops to the
# client area. A black result (some Direct3D/OpenGL windows) is an error, not a silent screen copy:
# give the game's listener a "shot" command instead.
param(
  [Parameter(Mandatory)][int]$ProcessId,
  [Parameter(Mandatory)][string]$Out,
  [int]$MaxWidth = 0
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class GameLoopGrab {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref RECT p);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
}
'@
[GameLoopGrab]::SetProcessDPIAware() | Out-Null
$p = Get-Process -Id $ProcessId
$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw "pid $ProcessId has no main window" }
$w = New-Object GameLoopGrab+RECT; [GameLoopGrab]::GetWindowRect($h, [ref]$w) | Out-Null
$c = New-Object GameLoopGrab+RECT; [GameLoopGrab]::GetClientRect($h, [ref]$c) | Out-Null
$o = New-Object GameLoopGrab+RECT; [GameLoopGrab]::ClientToScreen($h, [ref]$o) | Out-Null
if ($c.R -le 0 -or $c.B -le 0) { throw "pid $ProcessId's window has no client area (minimised?)" }
$bmp = New-Object System.Drawing.Bitmap ($w.R - $w.L), ($w.B - $w.T)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$dc = $g.GetHdc(); [GameLoopGrab]::PrintWindow($h, $dc, 2) | Out-Null; $g.ReleaseHdc($dc); $g.Dispose()
$client = $bmp.Clone((New-Object System.Drawing.Rectangle ($o.L - $w.L), ($o.T - $w.T), $c.R, $c.B), $bmp.PixelFormat)
$bmp.Dispose()

$black = $true
for ($i = 1; $i -le 9 -and $black; $i++) { for ($j = 1; $j -le 9; $j++) {
    $px = $client.GetPixel([int]($client.Width * $i / 10), [int]($client.Height * $j / 10))
    if ($px.R + $px.G + $px.B -gt 30) { $black = $false; break } } }
if ($black) { $client.Dispose(); throw "PrintWindow of pid $ProcessId came back black: add a 'shot' command to the game's listener" }

if ($MaxWidth -gt 0 -and $client.Width -gt $MaxWidth) {
  $hgt = [int]($client.Height * $MaxWidth / $client.Width)
  $small = New-Object System.Drawing.Bitmap $MaxWidth, $hgt
  $g = [System.Drawing.Graphics]::FromImage($small)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($client, 0, 0, $MaxWidth, $hgt); $g.Dispose(); $client.Dispose(); $client = $small
}
$client.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
"saved $Out ($($client.Width)x$($client.Height)) from pid $ProcessId"
$client.Dispose()
