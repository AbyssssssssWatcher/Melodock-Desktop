# probe-window-shot.ps1 - capture the screen area around the electron main window (physical px).
# usage: powershell -ExecutionPolicy Bypass -File tools/probe-window-shot.ps1 [-Out tools-out\w1-window-shot.png] [-Pad 40]

param(
    [string]$Out = "tools-out\w1-window-shot.png",
    [int]$Pad = 40
)

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class ShotProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);
}
"@

$proc = Get-Process electron | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object -Property @{ Expression = { $_.MainWindowTitle } } | Select-Object -First 1
if (-not $proc) {
    Write-Output "NO_WINDOW"
    exit 1
}

$r = New-Object ShotProbe+RECT
[void][ShotProbe]::GetWindowRect($proc.MainWindowHandle, [ref]$r)
$dpi = [ShotProbe]::GetDpiForWindow($proc.MainWindowHandle)

$x = $r.Left - $Pad
$y = $r.Top - $Pad
$w = ($r.Right - $r.Left) + 2 * $Pad
$h = ($r.Bottom - $r.Top) + 2 * $Pad

$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
$full = [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $Out))
$dir = [System.IO.Path]::GetDirectoryName($full)
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
$bmp.Save($full, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()

[pscustomobject]@{
    title   = $proc.MainWindowTitle
    dpi     = $dpi
    shot    = $full
    regionPx = [pscustomobject]@{ x = $x; y = $y; w = $w; h = $h }
    windowPx = [pscustomobject]@{ x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top) }
    padPx    = $Pad
} | ConvertTo-Json -Depth 4