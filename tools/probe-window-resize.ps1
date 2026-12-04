# probe-window-resize.ps1 - resize the electron main window by Win32 SetWindowPos, then read it back.
# usage: powershell -ExecutionPolicy Bypass -File tools/probe-window-resize.ps1 [-dw -40] [-dh 0]

param(
    [int]$dw = -40,
    [int]$dh = 0
)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class DpiAware2 {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}

public static class Win32Resize {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);
}
"@

[void][DpiAware2]::SetProcessDpiAwarenessContext([IntPtr]-4)

$proc = Get-Process electron | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) {
    Write-Output "NO_WINDOW"
    exit 1
}

$h = $proc.MainWindowHandle
$r = New-Object Win32Resize+RECT
[void][Win32Resize]::GetWindowRect($h, [ref]$r)
$scale = [Win32Resize]::GetDpiForWindow($h) / 96.0

$before = [pscustomobject]@{ x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top) }

# SWP_NOMOVE (0x0002) | SWP_NOZORDER (0x0004) | SWP_NOACTIVATE (0x0010)
$flags = 0x0002 -bor 0x0004 -bor 0x0010
$ok = [Win32Resize]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, ($before.w + $dw), ($before.h + $dh), $flags)

Start-Sleep -Milliseconds 700

$r2 = New-Object Win32Resize+RECT
[void][Win32Resize]::GetWindowRect($h, [ref]$r2)
$after = [pscustomobject]@{ x = $r2.Left; y = $r2.Top; w = ($r2.Right - $r2.Left); h = ($r2.Bottom - $r2.Top) }

[pscustomobject]@{
    applied  = $ok
    scale    = $scale
    beforePx = $before
    afterPx  = $after
    beforeDip = [pscustomobject]@{ x = [math]::Round($before.x / $scale, 1); y = [math]::Round($before.y / $scale, 1); w = [math]::Round($before.w / $scale, 1); h = [math]::Round($before.h / $scale, 1) }
    afterDip  = [pscustomobject]@{ x = [math]::Round($after.x / $scale, 1); y = [math]::Round($after.y / $scale, 1); w = [math]::Round($after.w / $scale, 1); h = [math]::Round($after.h / $scale, 1) }
} | ConvertTo-Json -Depth 5