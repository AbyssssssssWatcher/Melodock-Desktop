# probe-window-rect.ps1 - measure native window rect vs client rect (Win32 user32), in DIP.
# usage: powershell -ExecutionPolicy Bypass -File tools/probe-window-rect.ps1 -Title MeloDock

param(
    [string]$Title = ""
)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DpiAware {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
"@
[void][DpiAware]::SetProcessDpiAwarenessContext([IntPtr]-4)   # PER_MONITOR_AWARE_V2

Add-Type @"
using System;
using System.Runtime.InteropServices;

public static class Win32Rect {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int index);

    [DllImport("user32.dll")]
    public static extern bool IsZoomed(IntPtr hWnd);
}
"@

$procs = Get-Process | Where-Object {
    $_.MainWindowHandle -ne 0 -and (
        ($Title -ne "" -and $_.MainWindowTitle -like "*$Title*") -or
        ($Title -eq "" -and $_.ProcessName -eq "electron")
    )
}

if (-not $procs) {
    Write-Output "NO_WINDOW: no window titled like *$Title* and no electron window"
    exit 1
}

$results = @()
foreach ($p in $procs) {
    $h = $p.MainWindowHandle
    $winRect = New-Object Win32Rect+RECT
    $clientRect = New-Object Win32Rect+RECT
    [void][Win32Rect]::GetWindowRect($h, [ref]$winRect)
    [void][Win32Rect]::GetClientRect($h, [ref]$clientRect)

    $origin = New-Object Win32Rect+POINT
    $origin.X = 0
    $origin.Y = 0
    [void][Win32Rect]::ClientToScreen($h, [ref]$origin)

    $dpi = [Win32Rect]::GetDpiForWindow($h)
    if ($dpi -eq 0) { $dpi = 96 }
    $scale = $dpi / 96.0

    $GWL_STYLE = -16
    $style = [Win32Rect]::GetWindowLong($h, $GWL_STYLE)
    $styleHex = [string]::Format("0x{0:X8}", $style)

    $results += [pscustomobject]@{
        title         = $p.MainWindowTitle
        pid           = $p.Id
        dpi           = $dpi
        scale         = $scale
        maximized     = [Win32Rect]::IsZoomed($h)
        styleHex      = $styleHex
        hasThickFrame = (($style -band 0x00040000) -ne 0)
        hasCaption    = (($style -band 0x00C00000) -ne 0)
        winPx         = [pscustomobject]@{ x = $winRect.Left; y = $winRect.Top; w = ($winRect.Right - $winRect.Left); h = ($winRect.Bottom - $winRect.Top) }
        clientPx      = [pscustomobject]@{ x = $origin.X; y = $origin.Y; w = $clientRect.Right; h = $clientRect.Bottom }
        winDip        = [pscustomobject]@{ x = [math]::Round($winRect.Left / $scale, 2); y = [math]::Round($winRect.Top / $scale, 2); w = [math]::Round(($winRect.Right - $winRect.Left) / $scale, 2); h = [math]::Round(($winRect.Bottom - $winRect.Top) / $scale, 2) }
        clientDip     = [pscustomobject]@{ x = [math]::Round($origin.X / $scale, 2); y = [math]::Round($origin.Y / $scale, 2); w = [math]::Round($clientRect.Right / $scale, 2); h = [math]::Round($clientRect.Bottom / $scale, 2) }
        borderDip     = [pscustomobject]@{
            left   = [math]::Round(($origin.X - $winRect.Left) / $scale, 2)
            top    = [math]::Round(($origin.Y - $winRect.Top) / $scale, 2)
            right  = [math]::Round(($winRect.Right - ($origin.X + $clientRect.Right)) / $scale, 2)
            bottom = [math]::Round(($winRect.Bottom - ($origin.Y + $clientRect.Bottom)) / $scale, 2)
        }
    }
}

$results | ConvertTo-Json -Depth 6
