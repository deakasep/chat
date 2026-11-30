# Kontrol layar, mouse, dan keyboard untuk AI (computer use).
# Argumen dikirim lewat environment variable AGENT_ARGS (JSON), supaya aman dari masalah tanda kutip.
$ErrorActionPreference = 'Stop'
$a = $env:AGENT_ARGS | ConvertFrom-Json

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AgentWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@
[AgentWin]::SetProcessDPIAware() | Out-Null

function Out-Json($obj) { $obj | ConvertTo-Json -Compress }

function Mouse-Flag($down, $up) {
  [AgentWin]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [AgentWin]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
}

$VK = @{
  'ctrl'=0x11; 'control'=0x11; 'shift'=0x10; 'alt'=0x12; 'win'=0x5B; 'windows'=0x5B; 'cmd'=0x5B;
  'enter'=0x0D; 'return'=0x0D; 'esc'=0x1B; 'escape'=0x1B; 'tab'=0x09; 'backspace'=0x08; 'space'=0x20;
  'delete'=0x2E; 'del'=0x2E; 'insert'=0x2D; 'home'=0x24; 'end'=0x23; 'pageup'=0x21; 'pagedown'=0x22;
  'up'=0x26; 'down'=0x28; 'left'=0x25; 'right'=0x27; 'printscreen'=0x2C; 'capslock'=0x14;
  'f1'=0x70; 'f2'=0x71; 'f3'=0x72; 'f4'=0x73; 'f5'=0x74; 'f6'=0x75; 'f7'=0x76; 'f8'=0x77;
  'f9'=0x78; 'f10'=0x79; 'f11'=0x7A; 'f12'=0x7B; 'menu'=0x5D;
  'volumeup'=0xAF; 'volumedown'=0xAE; 'volumemute'=0xAD
}
$EXTENDED = @(0x26,0x28,0x25,0x27,0x24,0x23,0x21,0x22,0x2D,0x2E,0x5B,0x5D)

function Get-VK($name) {
  $n = $name.Trim().ToLower()
  if ($VK.ContainsKey($n)) { return [byte]$VK[$n] }
  if ($n.Length -eq 1) {
    $c = [char]$n.ToUpper()
    if (($c -ge 'A' -and $c -le 'Z') -or ($c -ge '0' -and $c -le '9')) { return [byte][int]$c }
  }
  throw "Tombol tidak dikenal: $name"
}

function Press-Combo($combo) {
  $keys = @($combo -split '\+' | Where-Object { $_.Trim() -ne '' } | ForEach-Object { Get-VK $_ })
  foreach ($k in $keys) {
    $f = 0; if ($EXTENDED -contains $k) { $f = 1 }
    [AgentWin]::keybd_event($k, 0, $f, [UIntPtr]::Zero); Start-Sleep -Milliseconds 30
  }
  [array]::Reverse($keys)
  foreach ($k in $keys) {
    $f = 2; if ($EXTENDED -contains $k) { $f = 3 }
    [AgentWin]::keybd_event($k, 0, $f, [UIntPtr]::Zero); Start-Sleep -Milliseconds 30
  }
}

function Escape-SendKeys($text) {
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $text.ToCharArray()) {
    switch ($ch) {
      { '+^%~(){}[]'.Contains([string]$ch) } { [void]$sb.Append('{' + $ch + '}'); continue }
      "`n" { [void]$sb.Append('{ENTER}'); continue }
      "`r" { continue }
      "`t" { [void]$sb.Append('{TAB}'); continue }
      default { [void]$sb.Append($ch) }
    }
  }
  $sb.ToString()
}

switch ($a.action) {
  'screenshot' {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
    # gambar posisi kursor mouse (titik merah) supaya AI tahu kursor ada di mana
    $p = [System.Windows.Forms.Cursor]::Position
    $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::Red), 3
    $g.DrawEllipse($pen, $p.X - 8 - $b.X, $p.Y - 8 - $b.Y, 16, 16)
    $g.Dispose()
    $maxW = [double]$a.maxWidth
    $scale = [Math]::Min(1.0, $maxW / $b.Width)
    $nw = [int]([Math]::Round($b.Width * $scale)); $nh = [int]([Math]::Round($b.Height * $scale))
    $small = New-Object System.Drawing.Bitmap $bmp, $nw, $nh
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
    $ep = New-Object System.Drawing.Imaging.EncoderParameters 1
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]80)
    $small.Save($a.out, $codec, $ep)
    $small.Dispose(); $bmp.Dispose()
    Out-Json @{ ok = $true; screenW = $b.Width; screenH = $b.Height; imgW = $nw; imgH = $nh; scale = $scale; cursorX = $p.X; cursorY = $p.Y }
  }
  'move' { [AgentWin]::SetCursorPos([int]$a.x, [int]$a.y) | Out-Null; Out-Json @{ ok = $true } }
  'click' { [AgentWin]::SetCursorPos([int]$a.x, [int]$a.y) | Out-Null; Start-Sleep -Milliseconds 60; Mouse-Flag 0x02 0x04; Out-Json @{ ok = $true } }
  'double_click' {
    [AgentWin]::SetCursorPos([int]$a.x, [int]$a.y) | Out-Null; Start-Sleep -Milliseconds 60
    Mouse-Flag 0x02 0x04; Start-Sleep -Milliseconds 70; Mouse-Flag 0x02 0x04; Out-Json @{ ok = $true }
  }
  'right_click' { [AgentWin]::SetCursorPos([int]$a.x, [int]$a.y) | Out-Null; Start-Sleep -Milliseconds 60; Mouse-Flag 0x08 0x10; Out-Json @{ ok = $true } }
  'middle_click' { [AgentWin]::SetCursorPos([int]$a.x, [int]$a.y) | Out-Null; Start-Sleep -Milliseconds 60; Mouse-Flag 0x20 0x40; Out-Json @{ ok = $true } }
  'scroll' {
    if ($null -ne $a.x) { [AgentWin]::SetCursorPos([int]$a.x, [int]$a.y) | Out-Null; Start-Sleep -Milliseconds 60 }
    [AgentWin]::mouse_event(0x0800, 0, 0, [int]$a.amount * 120, [UIntPtr]::Zero); Out-Json @{ ok = $true }
  }
  'drag' {
    [AgentWin]::SetCursorPos([int]$a.x, [int]$a.y) | Out-Null; Start-Sleep -Milliseconds 80
    [AgentWin]::mouse_event(0x02, 0, 0, 0, [UIntPtr]::Zero)
    $steps = 20
    for ($i = 1; $i -le $steps; $i++) {
      $nx = [int]($a.x + ($a.x2 - $a.x) * $i / $steps); $ny = [int]($a.y + ($a.y2 - $a.y) * $i / $steps)
      [AgentWin]::SetCursorPos($nx, $ny) | Out-Null; Start-Sleep -Milliseconds 15
    }
    [AgentWin]::mouse_event(0x04, 0, 0, 0, [UIntPtr]::Zero); Out-Json @{ ok = $true }
  }
  'type' { [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeys ([string]$a.text))); Out-Json @{ ok = $true } }
  'keys' { Press-Combo ([string]$a.keys); Out-Json @{ ok = $true } }
  default { throw "Aksi tidak dikenal: $($a.action)" }
}
