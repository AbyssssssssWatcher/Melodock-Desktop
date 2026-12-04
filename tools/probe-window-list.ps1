# probe-window-list.ps1 - enumerate top-level windows of electron processes with window/client rects (DPI aware).
# usage: powershell -ExecutionPolicy Bypass -File tools/probe-window-list.ps1 [-TargetPid 1234]

param(
    [int]$TargetPid = 0
)

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Text;
using System.Runtime.InteropServices;

public static class DpiAware {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}

public static class Win32Enum {
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumProc proc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);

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

    public static List<IntPtr> Collect(uint targetPid) {
        List<IntPtr> list = new List<IntPtr>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (targetPid == 0 || pid == targetPid) list.Add(hWnd);
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@

# PER_MONITOR_AWARE_V2 = -4：否则 Win32 返回的是「逻辑像素」，与 getBounds 的 DIP 会混淆
[void][DpiAware]::SetProcessDpiAwarenessContext([IntPtr]-4)

$pids = @()
if ($TargetPid -ne 0) {
    $pids = @($TargetPid)
} else {
    $pids = (Get-Process electron | Select-Object -ExpandProperty Id)
}

$rows = @()
foreach ($p in $pids) {
    foreach ($h in [Win32Enum]::Collect([uint32]$p)) {
        $sb = New-Object System.Text.StringBuilder 512
        [void][Win32Enum]::GetWindowText($h, $sb, 512)
        $title = $sb.ToString()
        $cb = New-Object System.Text.StringBuilder 512
        [void][Win32Enum]::GetClassName($h, $cb, 512)
        $cls = $cb.ToString()

        $r = New-Object Win32Enum+RECT
        [void][Win32Enum]::GetWindowRect($h, [ref]$r)
        $cr = New-Object Win32Enum+RECT
        [void][Win32Enum]::GetClientRect($h, [ref]$cr)
        $origin = New-Object Win32Enum+POINT
        $origin.X = 0
        $origin.Y = 0
        [void][Win32Enum]::ClientToScreen($h, [ref]$origin)

        $dpi = [Win32Enum]::GetDpiForWindow($h)
        if ($dpi -eq 0) { $dpi = 96 }
        $scale = $dpi / 96.0
        $style = [Win32Enum]::GetWindowLong($h, -16)

        $rows += [pscustomobject]@{
            pid          = $p
            hwnd         = ("0x{0:X}" -f $h.ToInt64())
            class        = $cls
            title        = $title
            visible      = [Win32Enum]::IsWindowVisible($h)
            dpi          = $dpi
            styleHex     = [string]::Format("0x{0:X8}", $style)
            winDip       = [pscustomobject]@{ x = [math]::Round($r.Left / $scale, 1); y = [math]::Round($r.Top / $scale, 1); w = [math]::Round(($r.Right - $r.Left) / $scale, 1); h = [math]::Round(($r.Bottom - $r.Top) / $scale, 1) }
            clientDip    = [pscustomobject]@{ x = [math]::Round($origin.X / $scale, 1); y = [math]::Round($origin.Y / $scale, 1); w = [math]::Round($cr.Right / $scale, 1); h = [math]::Round($cr.Bottom / $scale, 1) }
            borderDip    = [pscustomobject]@{
                left   = [math]::Round(($origin.X - $r.Left) / $scale, 1)
                top    = [math]::Round(($origin.Y - $r.Top) / $scale, 1)
                right  = [math]::Round(($r.Right - ($origin.X + $cr.Right)) / $scale, 1)
                bottom = [math]::Round(($r.Bottom - ($origin.Y + $cr.Bottom)) / $scale, 1)
            }
        }
    }
}

$rows | Where-Object { $_.winDip.w -gt 100 -and $_.winDip.h -gt 100 } | ConvertTo-Json -Depth 6