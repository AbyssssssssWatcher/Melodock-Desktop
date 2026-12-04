# probe-window-frame.ps1 - compare GetWindowRect (shadow-inclusive) with DWMWA_EXTENDED_FRAME_BOUNDS.
# usage: powershell -ExecutionPolicy Bypass -File tools/probe-window-frame.ps1

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class FrameProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsZoomed(IntPtr hWnd);
}
"@

$DWMWA_EXTENDED_FRAME_BOUNDS = 9

$rows = @()
foreach ($p in (Get-Process electron | Where-Object { $_.MainWindowHandle -ne 0 })) {
    $h = $p.MainWindowHandle
    $r = New-Object FrameProbe+RECT
    [void][FrameProbe]::GetWindowRect($h, [ref]$r)
    $e = New-Object FrameProbe+RECT
    $hr = [FrameProbe]::DwmGetWindowAttribute($h, $DWMWA_EXTENDED_FRAME_BOUNDS, [ref]$e, [System.Runtime.InteropServices.Marshal]::SizeOf($e))
    $dpi = [FrameProbe]::GetDpiForWindow($h)
    $scale = $dpi / 96.0

    $rows += [pscustomobject]@{
        title        = $p.MainWindowTitle
        dpi          = $dpi
        scale        = $scale
        dwmResult    = $hr
        maximized    = [FrameProbe]::IsZoomed($h)
        windowRectPx = [pscustomobject]@{ x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top) }
        frameRectPx  = [pscustomobject]@{ x = $e.Left; y = $e.Top; w = ($e.Right - $e.Left); h = ($e.Bottom - $e.Top) }
        shadowPx     = [pscustomobject]@{
            left   = ($e.Left - $r.Left)
            top    = ($e.Top - $r.Top)
            right  = ($r.Right - $e.Right)
            bottom = ($r.Bottom - $e.Bottom)
        }
        windowRectDip = [pscustomobject]@{ w = [math]::Round(($r.Right - $r.Left) / $scale, 1); h = [math]::Round(($r.Bottom - $r.Top) / $scale, 1) }
        frameRectDip  = [pscustomobject]@{ w = [math]::Round(($e.Right - $e.Left) / $scale, 1); h = [math]::Round(($e.Bottom - $e.Top) / $scale, 1) }
    }
}

$rows | ConvertTo-Json -Depth 5