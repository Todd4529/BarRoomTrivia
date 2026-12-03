Add-Type -AssemblyName System.Drawing

$assetsDir = "e:\Coding\BarRoomTrivia\amazon_store_assets"
if (-not (Test-Path $assetsDir)) {
    New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null
}

$logoPath = "e:\Coding\BarRoomTrivia\assets\images\app_logo.png"
$logoImg = [System.Drawing.Image]::FromFile($logoPath)

function New-RoundedRectPath {
    param([float]$x, [float]$y, [float]$w, [float]$h, [float]$r)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Fill-RoundedRect {
    param($g, $brush, [float]$x, [float]$y, [float]$w, [float]$h, [float]$r)
    $p = New-RoundedRectPath $x $y $w $h $r
    $g.FillPath($brush, $p)
    $p.Dispose()
}

function Draw-RoundedRect {
    param($g, $pen, [float]$x, [float]$y, [float]$w, [float]$h, [float]$r)
    $p = New-RoundedRectPath $x $y $w $h $r
    $g.DrawPath($pen, $p)
    $p.Dispose()
}

function Draw-SoftGlow {
    param($g, [int]$cx, [int]$cy, [int]$radius, [int]$r, [int]$gr, [int]$b, [int]$maxAlpha)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddEllipse($cx - $radius, $cy - $radius, $radius * 2, $radius * 2)
    $pgb = New-Object System.Drawing.Drawing2D.PathGradientBrush($path)
    $pgb.CenterColor = [System.Drawing.Color]::FromArgb($maxAlpha, $r, $gr, $b)
    $pgb.SurroundColors = @([System.Drawing.Color]::FromArgb(0, $r, $gr, $b))
    $g.FillEllipse($pgb, $cx - $radius, $cy - $radius, $radius * 2, $radius * 2)
    $pgb.Dispose()
    $path.Dispose()
}

function Draw-DarkGradientBg {
    param($g, [int]$w, [int]$h)
    $p1 = New-Object System.Drawing.Point(0, 0)
    $p2 = New-Object System.Drawing.Point($w, $h)
    $c1 = [System.Drawing.Color]::FromArgb(255, 9, 12, 22)
    $c2 = [System.Drawing.Color]::FromArgb(255, 18, 24, 42)
    $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush($p1, $p2, $c1, $c2)
    $g.FillRectangle($bg, 0, 0, $w, $h)
    $bg.Dispose()
}

function Draw-RoundedLogo {
    param($g, $img, [float]$x, [float]$y, [float]$size, [float]$radius)
    $state = $g.Save()
    $clip = New-RoundedRectPath $x $y $size $size $radius
    $g.SetClip($clip)
    $g.DrawImage($img, $x, $y, $size, $size)
    $g.Restore($state)
    $clip.Dispose()
}

function Draw-FakeQr {
    param($g, [float]$x, [float]$y, [float]$size)
    $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $black = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 12, 14, 20))
    Fill-RoundedRect $g $white $x $y $size $size 10
    $pad = [int]($size * 0.1)
    $inner = $size - ($pad * 2)
    $cells = 11
    $cell = $inner / $cells
    $ox = $x + $pad
    $oy = $y + $pad
    $corners = @(@(0,0), @(8,0), @(0,8))
    foreach ($c in $corners) {
        $g.FillRectangle($black, $ox + $c[0]*$cell, $oy + $c[1]*$cell, $cell*3, $cell*3)
        $g.FillRectangle($white, $ox + ($c[0]+0.5)*$cell, $oy + ($c[1]+0.5)*$cell, $cell*2, $cell*2)
        $g.FillRectangle($black, $ox + ($c[0]+1)*$cell, $oy + ($c[1]+1)*$cell, $cell, $cell)
    }
    $pattern = @(
        @(4,0),@(6,0),@(4,2),@(5,2),@(6,1),@(4,4),@(5,4),@(7,4),@(9,4),@(10,4),
        @(1,4),@(2,5),@(4,5),@(6,5),@(8,5),@(10,5),@(0,6),@(2,6),@(5,6),@(7,6),@(9,6),
        @(4,7),@(6,7),@(8,7),@(10,7),@(4,8),@(5,8),@(7,8),@(9,8),@(5,9),@(6,9),@(8,9),@(10,9),
        @(4,10),@(7,10),@(8,10),@(10,10)
    )
    foreach ($pt in $pattern) {
        $g.FillRectangle($black, $ox + $pt[0]*$cell, $oy + $pt[1]*$cell, $cell*0.92, $cell*0.92)
    }
    $white.Dispose()
    $black.Dispose()
}

# Palette
$cCyan = [System.Drawing.Color]::FromArgb(255, 0, 229, 255)
$cYellow = [System.Drawing.Color]::FromArgb(255, 255, 214, 0)
$cPink = [System.Drawing.Color]::FromArgb(255, 255, 46, 122)
$cGreen = [System.Drawing.Color]::FromArgb(255, 0, 230, 118)
$cBlue = [System.Drawing.Color]::FromArgb(255, 41, 121, 255)
$cPurple = [System.Drawing.Color]::FromArgb(255, 156, 100, 255)
$cWhite = [System.Drawing.Color]::White
$cMuted = [System.Drawing.Color]::FromArgb(255, 168, 182, 206)
$cCard = [System.Drawing.Color]::FromArgb(235, 20, 26, 44)
$cCardElev = [System.Drawing.Color]::FromArgb(245, 26, 34, 56)

$bCyan = New-Object System.Drawing.SolidBrush($cCyan)
$bYellow = New-Object System.Drawing.SolidBrush($cYellow)
$bPink = New-Object System.Drawing.SolidBrush($cPink)
$bGreen = New-Object System.Drawing.SolidBrush($cGreen)
$bWhite = New-Object System.Drawing.SolidBrush($cWhite)
$bMuted = New-Object System.Drawing.SolidBrush($cMuted)
$bBlack = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 10, 12, 18))
$bCard = New-Object System.Drawing.SolidBrush($cCard)
$bCardElev = New-Object System.Drawing.SolidBrush($cCardElev)
$bBorderSubtle = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(80, 255, 255, 255), 2)
$pCyan = New-Object System.Drawing.Pen($cCyan, 3)
$pYellow = New-Object System.Drawing.Pen($cYellow, 3)
$pGreen = New-Object System.Drawing.Pen($cGreen, 3)

# =============================================================
# 1. FIRE TV APP ICON (1280 x 720 PNG) - REQUIRED BY AMAZON
# =============================================================
$bmp = New-Object System.Drawing.Bitmap(1280, 720)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

Draw-DarkGradientBg $g 1280 720
Draw-SoftGlow $g 290 360 360 0 229 255 55
Draw-SoftGlow $g 980 220 340 255 214 0 38
Draw-SoftGlow $g 880 620 320 255 46 122 30

$pFrame = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(100, 0, 229, 255), 3)
Draw-RoundedRect $g $pFrame 28 28 1224 664 32
$pFrame.Dispose()

$pLogoGlow = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(190, 0, 229, 255), 5)
Draw-RoundedLogo $g $logoImg 105 170 380 56
Draw-RoundedRect $g $pLogoGlow 105 170 380 380 56
$pLogoGlow.Dispose()

$bPillBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(40, 0, 229, 255))
$pPill = New-Object System.Drawing.Pen($cCyan, 2)
Fill-RoundedRect $g $bPillBg 540 165 370 46 23
Draw-RoundedRect $g $pPill 540 165 370 46 23
$g.DrawString('LIVE MULTIPLAYER TV GAME', (New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)), $bCyan, 566, 175)
$bPillBg.Dispose(); $pPill.Dispose()

$g.DrawString('BAR ROOMS', (New-Object System.Drawing.Font('Segoe UI', 74, [System.Drawing.FontStyle]::Bold)), $bWhite, 530, 225)
$g.DrawString('TRIVIA', (New-Object System.Drawing.Font('Segoe UI', 84, [System.Drawing.FontStyle]::Bold)), $bYellow, 530, 325)
$g.DrawString('Scan QR on Your Phone  •  Play Together on the Big Screen', (New-Object System.Drawing.Font('Segoe UI', 19, [System.Drawing.FontStyle]::Bold)), $bMuted, 538, 468)

$chips = @(
    @{ Text='20+ GENRES'; Color=$cCyan; X=538; W=165 },
    @{ Text='NO PHONE APP'; Color=$cGreen; X=718; W=190 },
    @{ Text='LIVE LEADERBOARD'; Color=$cYellow; X=923; W=235 }
)
foreach ($ch in $chips) {
    $cb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(30, $ch.Color.R, $ch.Color.G, $ch.Color.B))
    $cp = New-Object System.Drawing.Pen($ch.Color, 2)
    $ct = New-Object System.Drawing.SolidBrush($ch.Color)
    Fill-RoundedRect $g $cb $ch.X 522 $ch.W 44 12
    Draw-RoundedRect $g $cp $ch.X 522 $ch.W 44 12
    $g.DrawString($ch.Text, (New-Object System.Drawing.Font('Segoe UI', 13, [System.Drawing.FontStyle]::Bold)), $ct, ($ch.X + 18), 533)
    $cb.Dispose(); $cp.Dispose(); $ct.Dispose()
}

$g.Dispose()
$bmp.Save("$assetsDir\fire_tv_app_icon_1280x720.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved fire_tv_app_icon_1280x720.png"

# =============================================================
# 2. FIRE TV BACKGROUND IMAGE (1920 x 1080 PNG) - CLEAN CATALOG BACKDROP
# =============================================================
$bmp = New-Object System.Drawing.Bitmap(1920, 1080)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

Draw-DarkGradientBg $g 1920 1080
Draw-SoftGlow $g 1480 340 520 0 229 255 48
Draw-SoftGlow $g 1520 760 440 255 214 0 34
Draw-SoftGlow $g 420 880 460 156 100 255 28

$pGrid = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(18, 0, 229, 255), 2)
for ($rx = 1100; $rx -le 1880; $rx += 110) {
    $g.DrawLine($pGrid, $rx, 0, $rx - 180, 1080)
}
$pGrid.Dispose()

$pSubtleHalo = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(85, 0, 229, 255), 4)
Draw-RoundedLogo $g $logoImg 1360 320 380 64
Draw-RoundedRect $g $pSubtleHalo 1360 320 380 380 64
$pSubtleHalo.Dispose()

$g.Dispose()
$bmp.Save("$assetsDir\fire_tv_background_1920x1080.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved fire_tv_background_1920x1080.png"

# =============================================================
# 3. FEATURED CONTENT LOGO (640 x 260 TRANSPARENT PNG)
# =============================================================
$bmp = New-Object System.Drawing.Bitmap(640, 260)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

Draw-RoundedLogo $g $logoImg 20 35 190 36
Draw-RoundedRect $g $pCyan 20 35 190 190 36

$bShadow = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(190, 0, 0, 0))
$fTop = New-Object System.Drawing.Font('Segoe UI', 44, [System.Drawing.FontStyle]::Bold)
$fBot = New-Object System.Drawing.Font('Segoe UI', 56, [System.Drawing.FontStyle]::Bold)
$g.DrawString('BAR ROOMS', $fTop, $bShadow, 232, 46)
$g.DrawString('BAR ROOMS', $fTop, $bWhite, 228, 42)
$g.DrawString('TRIVIA', $fBot, $bShadow, 232, 118)
$g.DrawString('TRIVIA', $fBot, $bCyan, 228, 114)
$bShadow.Dispose(); $fTop.Dispose(); $fBot.Dispose()

$g.Dispose()
$bmp.Save("$assetsDir\featured_content_logo.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved featured_content_logo.png"

# =============================================================
# 4. FIRE TV SCREENSHOT 1 (1920 x 1080) - LIVE TRIVIA STAGE
# =============================================================
$bmp = New-Object System.Drawing.Bitmap(1920, 1080)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

Draw-DarkGradientBg $g 1920 1080
Draw-SoftGlow $g 450 200 420 0 229 255 32
Draw-SoftGlow $g 1550 850 380 156 100 255 28

Draw-RoundedLogo $g $logoImg 710 28 54 12
$g.DrawString('BAR ROOMS TRIVIA', (New-Object System.Drawing.Font('Segoe UI', 30, [System.Drawing.FontStyle]::Bold)), $bWhite, 780, 30)

Fill-RoundedRect $g $bCard 48 110 1200 920 28
Draw-RoundedRect $g $bBorderSubtle 48 110 1200 920 28

$bCatBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(45, 156, 100, 255))
$pCat = New-Object System.Drawing.Pen($cPurple, 2)
Fill-RoundedRect $g $bCatBg 88 150 340 48 24
Draw-RoundedRect $g $pCat 88 150 340 48 24
$bPurple = New-Object System.Drawing.SolidBrush($cPurple)
$g.DrawString('SCIENCE & TECHNOLOGY', (New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)), $bPurple, 118, 161)
$bCatBg.Dispose(); $pCat.Dispose(); $bPurple.Dispose()

$bDiffBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(35, 0, 229, 255))
$pDiff = New-Object System.Drawing.Pen($cCyan, 2)
Fill-RoundedRect $g $bDiffBg 446 150 180 48 24
Draw-RoundedRect $g $pDiff 446 150 180 48 24
$g.DrawString('STANDARD', (New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)), $bCyan, 476, 161)
$bDiffBg.Dispose(); $pDiff.Dispose()

$pRingBg = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(50, 255, 255, 255), 10)
$pRingFg = New-Object System.Drawing.Pen($cCyan, 10)
$g.DrawEllipse($pRingBg, 1070, 140, 130, 130)
$g.DrawArc($pRingFg, 1070, 140, 130, 130, -90, 295)
$g.DrawString('16', (New-Object System.Drawing.Font('Segoe UI', 38, [System.Drawing.FontStyle]::Bold)), $bWhite, 1102, 168)
$g.DrawString('SEC', (New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold)), $bCyan, 1118, 228)
$pRingBg.Dispose(); $pRingFg.Dispose()

$g.DrawString('ROUND 2  •  QUESTION 4 / 10', (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $bYellow, 88, 250)
$qRect = New-Object System.Drawing.RectangleF(88, 305, 1100, 220)
$g.DrawString('What chemical element has the atomic symbol "Au" on the periodic table?', (New-Object System.Drawing.Font('Segoe UI', 40, [System.Drawing.FontStyle]::Bold)), $bWhite, $qRect)

$opts = @(
    @{ L='A'; T='Gold';     C=$cPink;   X=88;  Y=560; DarkText=$false },
    @{ L='B'; T='Silver';   C=$cBlue;   X=662; Y=560; DarkText=$false },
    @{ L='C'; T='Argon';    C=$cYellow; X=88;  Y=780; DarkText=$true  },
    @{ L='D'; T='Platinum'; C=$cGreen;  X=662; Y=780; DarkText=$false }
)
foreach ($o in $opts) {
    $ob = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(36, $o.C.R, $o.C.G, $o.C.B))
    $op = New-Object System.Drawing.Pen($o.C, 3)
    $badgeBr = New-Object System.Drawing.SolidBrush($o.C)
    Fill-RoundedRect $g $ob $o.X $o.Y 546 185 22
    Draw-RoundedRect $g $op $o.X $o.Y 546 185 22
    Fill-RoundedRect $g $badgeBr ($o.X + 24) ($o.Y + 52) 78 78 18
    $lblBrush = if ($o.DarkText) { $bBlack } else { $bWhite }
    $g.DrawString($o.L, (New-Object System.Drawing.Font('Segoe UI', 32, [System.Drawing.FontStyle]::Bold)), $lblBrush, ($o.X + 46), ($o.Y + 62))
    $g.DrawString($o.T, (New-Object System.Drawing.Font('Segoe UI', 32, [System.Drawing.FontStyle]::Bold)), $bWhite, ($o.X + 124), ($o.Y + 64))
    $ob.Dispose(); $op.Dispose(); $badgeBr.Dispose()
}

Fill-RoundedRect $g $bCard 1280 110 592 260 26
Draw-RoundedRect $g $pCyan 1280 110 592 260 26
$g.DrawString('SCAN TO PLAY', (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $bCyan, 1485, 128)
Draw-FakeQr $g 1330 175 168
$g.DrawString('ROOM CODE', (New-Object System.Drawing.Font('Segoe UI', 14, [System.Drawing.FontStyle]::Bold)), $bMuted, 1532, 200)
$g.DrawString('TRIV', (New-Object System.Drawing.Font('Segoe UI', 48, [System.Drawing.FontStyle]::Bold)), $bYellow, 1528, 224)
$g.DrawString('No App Download Required', (New-Object System.Drawing.Font('Segoe UI', 13, [System.Drawing.FontStyle]::Bold)), $bCyan, 1532, 308)

Fill-RoundedRect $g $bCard 1280 398 592 632 26
Draw-RoundedRect $g $bBorderSubtle 1280 398 592 632 26
$g.DrawString('LIVE LEADERBOARD', (New-Object System.Drawing.Font('Segoe UI', 20, [System.Drawing.FontStyle]::Bold)), $bYellow, 1320, 428)

$lbRows = @(
    @('#1', 'TRIVIA KINGS',   '140 PTS', $cYellow),
    @('#2', 'BAR CRAWLERS',   '120 PTS', [System.Drawing.Color]::Silver),
    @('#3', 'BEER GENIUSES',  '100 PTS', [System.Drawing.Color]::FromArgb(255, 205, 127, 50)),
    @('#4', 'HOP HEADS',      '90 PTS',  $cCyan),
    @('#5', 'PUB HEROES',     '80 PTS',  $cCyan),
    @('#6', 'QUIZ PRO QUO',   '70 PTS',  $cCyan),
    @('#7', 'LAST ORDERS',    '60 PTS',  $cCyan)
)
$ly = 490
foreach ($r in $lbRows) {
    Fill-RoundedRect $g $bCardElev 1312 $ly 528 62 14
    $rb = New-Object System.Drawing.SolidBrush($r[3])
    $g.DrawString($r[0], (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $rb, 1332, ($ly + 14))
    $g.DrawString($r[1], (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $bWhite, 1396, ($ly + 14))
    $g.DrawString($r[2], (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $rb, 1710, ($ly + 14))
    $rb.Dispose()
    $ly += 74
}

$g.Dispose()
$bmp.Save("$assetsDir\fire_tv_screenshot_1.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved fire_tv_screenshot_1.png"

# =============================================================
# 5. FIRE TV SCREENSHOT 2 (1920 x 1080) - ROUND WINNERS PODIUM
# =============================================================
$bmp = New-Object System.Drawing.Bitmap(1920, 1080)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

Draw-DarkGradientBg $g 1920 1080
Draw-SoftGlow $g 960 320 520 255 214 0 42
Draw-SoftGlow $g 340 820 400 0 229 255 32
Draw-SoftGlow $g 1600 820 400 255 46 122 28

Draw-RoundedLogo $g $logoImg 60 36 64 14
$g.DrawString('BAR ROOMS TRIVIA', (New-Object System.Drawing.Font('Segoe UI', 30, [System.Drawing.FontStyle]::Bold)), $bWhite, 142, 38)
$g.DrawString('ROUND 2 COMPLETED  •  TOP 3 LEADERS', (New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)), $bYellow, 144, 86)

$podiums = @(
    @{ Badge='1ST PLACE (+20 BONUS)'; Name='TRIVIA KINGS'; Score='140 PTS'; X=140; Y=175; W=520; H=230; C=$cYellow },
    @{ Badge='2ND PLACE'; Name='BAR CRAWLERS'; Score='120 PTS'; X=700; Y=200; W=520; H=205; C=[System.Drawing.Color]::Silver },
    @{ Badge='3RD PLACE'; Name='BEER GENIUSES'; Score='100 PTS'; X=1260; Y=220; W=520; H=185; C=[System.Drawing.Color]::FromArgb(255, 205, 127, 50) }
)
foreach ($p in $podiums) {
    $pb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(35, $p.C.R, $p.C.G, $p.C.B))
    $pp = New-Object System.Drawing.Pen($p.C, 3)
    $pt = New-Object System.Drawing.SolidBrush($p.C)
    Fill-RoundedRect $g $pb $p.X $p.Y $p.W $p.H 24
    Draw-RoundedRect $g $pp $p.X $p.Y $p.W $p.H 24
    $g.DrawString($p.Badge, (New-Object System.Drawing.Font('Segoe UI', 17, [System.Drawing.FontStyle]::Bold)), $pt, ($p.X + 28), ($p.Y + 24))
    $g.DrawString($p.Name, (New-Object System.Drawing.Font('Segoe UI', 30, [System.Drawing.FontStyle]::Bold)), $bWhite, ($p.X + 28), ($p.Y + 68))
    $g.DrawString($p.Score, (New-Object System.Drawing.Font('Segoe UI', 28, [System.Drawing.FontStyle]::Bold)), $bCyan, ($p.X + 28), ($p.Y + 124))
    $pb.Dispose(); $pp.Dispose(); $pt.Dispose()
}

Fill-RoundedRect $g $bCard 140 450 1640 460 26
Draw-RoundedRect $g $bBorderSubtle 140 450 1640 460 26
$g.DrawString('FULL TABLE STANDINGS', (New-Object System.Drawing.Font('Segoe UI', 22, [System.Drawing.FontStyle]::Bold)), $bWhite, 185, 482)

$rows2 = @(
    @('#4', 'PUB HEROES',      '90 PTS', '7 / 10 Correct'),
    @('#5', 'HOP HEADS',       '80 PTS', '6 / 10 Correct'),
    @('#6', 'THE SMART ALECS', '70 PTS', '6 / 10 Correct'),
    @('#7', 'QUIZ PRO QUO',    '60 PTS', '5 / 10 Correct'),
    @('#8', 'LAST ORDERS',     '50 PTS', '4 / 10 Correct')
)
$ry = 548
foreach ($row in $rows2) {
    Fill-RoundedRect $g $bCardElev 180 $ry 1560 58 14
    $g.DrawString($row[0], (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $bCyan, 210, ($ry + 13))
    $g.DrawString($row[1], (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $bWhite, 300, ($ry + 13))
    $g.DrawString($row[2], (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $bYellow, 1180, ($ry + 13))
    $g.DrawString($row[3], (New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Regular)), $bMuted, 1460, ($ry + 15))
    $ry += 68
}

Fill-RoundedRect $g $bCardElev 520 945 880 78 22
Draw-RoundedRect $g $pCyan 520 945 880 78 22
$g.DrawString('NEXT ROUND STARTING IN  01:45  —  SCAN QR TO JOIN!', (New-Object System.Drawing.Font('Segoe UI', 20, [System.Drawing.FontStyle]::Bold)), $bCyan, 588, 968)

$g.Dispose()
$bmp.Save("$assetsDir\fire_tv_screenshot_2.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved fire_tv_screenshot_2.png"

# =============================================================
# 6. FIRE TV SCREENSHOT 3 (1920 x 1080) - 20+ GENRES & FITTED QR BANNER
# =============================================================
$bmp = New-Object System.Drawing.Bitmap(1920, 1080)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

Draw-DarkGradientBg $g 1920 1080
Draw-SoftGlow $g 960 180 460 0 229 255 38
Draw-SoftGlow $g 1640 880 340 0 230 118 28

Draw-RoundedLogo $g $logoImg 60 36 64 14
$g.DrawString('BAR ROOMS TRIVIA', (New-Object System.Drawing.Font('Segoe UI', 30, [System.Drawing.FontStyle]::Bold)), $bWhite, 142, 38)
$g.DrawString('20+ AUTHENTIC HUMAN-VERIFIED TRIVIA GENRES  •  ZERO AI FILLER', (New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)), $bCyan, 144, 86)

$genres = @(
    'Homebrewing Beer', 'Beer, Wine & Spirits', 'Food & Culinary', 'Movies & Hollywood',
    'Pop Culture & Music', 'Rock & Roll Classics', '80s & 90s Nostalgia', 'Sitcoms & TV Dramas',
    'Video Games & Gaming', 'Comics & Superheroes', 'Science & Technology', 'Mind Benders & Riddles',
    'Classic Literature', 'Art & Architecture', 'Sports & Stadiums', 'World History',
    'World Geography', 'Automotive & Racing', 'Wildlife & Nature', 'Mythology & Folklore'
)
$accentCycle = @($cCyan, $cYellow, $cGreen, $cPink)
for ($i = 0; $i -lt $genres.Length; $i++) {
    $col = $i % 4
    $row = [Math]::Floor($i / 4)
    $x = 60 + ($col * 455)
    $y = 148 + ($row * 130)
    $ac = $accentCycle[$col]
    $gp = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(120, $ac.R, $ac.G, $ac.B), 2)
    Fill-RoundedRect $g $bCardElev $x $y 430 106 18
    Draw-RoundedRect $g $gp $x $y 430 106 18
    $g.DrawString($genres[$i], (New-Object System.Drawing.Font('Segoe UI', 21, [System.Drawing.FontStyle]::Bold)), $bWhite, ($x + 24), ($y + 34))
    $gp.Dispose()
}

Fill-RoundedRect $g $bCard 60 830 1800 180 24
Draw-RoundedRect $g $pCyan 60 830 1800 180 24
$g.DrawString('READY TO PLAY? SCAN THE QR CODE ON THE TV TO BUZZ IN NOW!', (New-Object System.Drawing.Font('Segoe UI', 24, [System.Drawing.FontStyle]::Bold)), $bCyan, 108, 868)
$g.DrawString('Open your phone camera & point at the QR code  •  Instant join  •  No app download needed', (New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)), $bYellow, 108, 916)
$g.DrawString('Compatible with Amazon Fire TV, Smart TVs, Projectors, Android Phones & iPhones', (New-Object System.Drawing.Font('Segoe UI', 15, [System.Drawing.FontStyle]::Regular)), $bMuted, 108, 958)

Fill-RoundedRect $g $bCardElev 1510 854 320 132 18
Draw-RoundedRect $g $pCyan 1510 854 320 132 18
Draw-FakeQr $g 1528 870 100
$g.DrawString('SCAN TO PLAY', (New-Object System.Drawing.Font('Segoe UI', 14, [System.Drawing.FontStyle]::Bold)), $bCyan, 1646, 876)
$g.DrawString('ROOM CODE', (New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)), $bMuted, 1646, 904)
$g.DrawString('TRIV', (New-Object System.Drawing.Font('Segoe UI', 28, [System.Drawing.FontStyle]::Bold)), $bYellow, 1644, 922)

$g.Dispose()
$bmp.Save("$assetsDir\fire_tv_screenshot_3.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved fire_tv_screenshot_3.png"

$logoImg.Dispose()
$bCyan.Dispose(); $bYellow.Dispose(); $bPink.Dispose(); $bGreen.Dispose()
$bWhite.Dispose(); $bMuted.Dispose(); $bBlack.Dispose(); $bCard.Dispose(); $bCardElev.Dispose()
$bBorderSubtle.Dispose(); $pCyan.Dispose(); $pYellow.Dispose(); $pGreen.Dispose()
Write-Host "ALL FIRE TV STORE ASSETS GENERATED SUCCESSFULLY!"
