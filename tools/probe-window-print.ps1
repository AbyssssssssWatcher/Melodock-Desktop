# probe-window-print.ps1 - PrintWindow(hwnd, PW_RENDERFULLCONTENT) 抓窗口自身像素（不抢焦点）。
# usage: powershell -ExecutionPolicy Bypass -File tools/probe-window-print.ps1 [-Out tools-out\w1-print.png]

param(
    [string]$Out = "tools-out\w1-print.png"
)

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class PrintProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);
}
"@

$proc = Get-Process electron | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) {
    Write-Output "NO_WINDOW"
    exit 1
}

$h = $proc.MainWindowHandle
$r = New-Object PrintProbe+RECT
[void][PrintProbe]::GetWindowRect($h, [ref]$r)
$w = $r.Right - $r.Left
$hgt = $r.Bottom - $r.Top

$bmp = New-Object System.Drawing.Bitmap $w, $hgt
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [PrintProbe]::PrintWindow($h, $hdc, 2)   # PW_RENDERFULLCONTENT
$g.ReleaseHdc($hdc)
$full = [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $Out))
$bmp.Save($full, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()

[pscustomobject]@{
    title    = $proc.MainWindowTitle
    printed  = $ok
    dpi      = [PrintProbe]::GetDpiForWindow($h)
    bitmapPx = [pscustomobject]@{ w = $w; h = $hgt }
    rectPx   = [pscustomobject]@{ x = $r.Left; y = $r.Top }
    out      = $full
} | ConvertTo-Json -Depth 4