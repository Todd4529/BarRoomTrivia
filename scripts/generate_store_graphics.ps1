Add-Type -AssemblyName System.Drawing

$amazonDir = "e:\Coding\BarRoomTrivia\amazon_store_assets"
$googlePlayDir = "e:\Coding\BarRoomTrivia\assets\google_play_store"

foreach ($d in @($amazonDir, $googlePlayDir)) {
    if (-not (Test-Path $d)) {
        New-Item -ItemType Directory -Force -Path $d | Out-Null
    }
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

function Draw-DarkSlateBg {
    param($g, [int]$w, [int]$h)
    $p1 = New-Object System.Drawing.Point(0, 0)
    $p2 = New-Object System.Drawing.Point($w, $h)
    # AppTheme.darkBackground (#0F172A) -> AppTheme.cardSurface (#1E293B)
    $c1 = [System.Drawing.Color]::FromArgb(255, 15, 23, 42)
    $c2 = [System.Drawing.Color]::FromArgb(255, 30, 41, 59)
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

function Save-ResizedIcon {
    param($img, [int]$size, [string]$outPath)
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($img, 0, 0, $size, $size)
    $g.Dispose()
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Host "Saved $outPath"
}

function Draw-TvBanner {
    param($img, [string]$outPath)
    $cCyan   = [System.Drawing.Color]::FromArgb(255, 56, 189, 248)  # #38BDF8
    $cYellow = [System.Drawing.Color]::FromArgb(255, 245, 158, 11)  # #F59E0B
    $cGreen  = [System.Drawing.Color]::FromArgb(255, 16, 185, 129)  # #10B981
    $cWhite  = [System.Drawing.Color]::White
    $cMuted  = [System.Drawing.Color]::FromArgb(255, 148, 163, 184) # #94A3B8

    $bCyan   = New-Object System.Drawing.SolidBrush($cCyan)
    $bYellow = New-Object System.Drawing.SolidBrush($cYellow)
    $bWhite  = New-Object System.Drawing.SolidBrush($cWhite)
    $bMuted  = New-Object System.Drawing.SolidBrush($cMuted)

    $bmp = New-Object System.Drawing.Bitmap(1280, 720, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

    Draw-DarkSlateBg $g 1280 720
    Draw-SoftGlow $g 295 360 360 56 189 248 52
    Draw-SoftGlow $g 980 220 340 245 158 11 36
    Draw-SoftGlow $g 880 610 320 244 63 94 28

    $pFrame = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(100, 56, 189, 248), 3)
    Draw-RoundedRect $g $pFrame 28 28 1224 664 32
    $pFrame.Dispose()

    $pLogoGlow = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(190, 56, 189, 248), 5)
    Draw-RoundedLogo $g $img 105 170 380 56
    Draw-RoundedRect $g $pLogoGlow 105 170 380 380 56
    $pLogoGlow.Dispose()

    $bPillBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(40, 56, 189, 248))
    $pPill = New-Object System.Drawing.Pen($cCyan, 2)
    Fill-RoundedRect $g $bPillBg 540 165 370 46 23
    Draw-RoundedRect $g $pPill 540 165 370 46 23
    $fPill = New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)
    $g.DrawString('LIVE MULTIPLAYER TV GAME', $fPill, $bCyan, 566, 175)
    $bPillBg.Dispose(); $pPill.Dispose(); $fPill.Dispose()

    $fTitle = New-Object System.Drawing.Font('Segoe UI', 74, [System.Drawing.FontStyle]::Bold)
    $fSubTitle = New-Object System.Drawing.Font('Segoe UI', 84, [System.Drawing.FontStyle]::Bold)
    $fTag = New-Object System.Drawing.Font('Segoe UI', 19, [System.Drawing.FontStyle]::Bold)
    $g.DrawString('BAR ROOMS', $fTitle, $bWhite, 530, 225)
    $g.DrawString('TRIVIA', $fSubTitle, $bYellow, 530, 325)
    $g.DrawString('Scan QR on Your Phone  •  Play Together on the Big Screen', $fTag, $bMuted, 538, 468)
    $fTitle.Dispose(); $fSubTitle.Dispose(); $fTag.Dispose()

    $chips = @(
        @{ Text='20 GENRES'; Color=$cCyan; X=538; W=155 },
        @{ Text='NO PHONE APP'; Color=$cGreen; X=708; W=190 },
        @{ Text='LIVE LEADERBOARD'; Color=$cYellow; X=913; W=235 }
    )
    $fChip = New-Object System.Drawing.Font('Segoe UI', 13, [System.Drawing.FontStyle]::Bold)
    foreach ($ch in $chips) {
        $cb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(32, $ch.Color.R, $ch.Color.G, $ch.Color.B))
        $cp = New-Object System.Drawing.Pen($ch.Color, 2)
        $ct = New-Object System.Drawing.SolidBrush($ch.Color)
        Fill-RoundedRect $g $cb $ch.X 522 $ch.W 44 12
        Draw-RoundedRect $g $cp $ch.X 522 $ch.W 44 12
        $g.DrawString($ch.Text, $fChip, $ct, ($ch.X + 18), 533)
        $cb.Dispose(); $cp.Dispose(); $ct.Dispose()
    }
    $fChip.Dispose()

    $g.Dispose()
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $bCyan.Dispose(); $bYellow.Dispose(); $bWhite.Dispose(); $bMuted.Dispose()
    Write-Host "Saved $outPath"
}

function Draw-Promo1024x500 {
    param($img, [string]$subtitleText, [string]$outPath)
    $cCyan   = [System.Drawing.Color]::FromArgb(255, 56, 189, 248)  # #38BDF8
    $cYellow = [System.Drawing.Color]::FromArgb(255, 245, 158, 11)  # #F59E0B
    $cGreen  = [System.Drawing.Color]::FromArgb(255, 16, 185, 129)  # #10B981
    $cPurple = [System.Drawing.Color]::FromArgb(255, 129, 140, 248) # #818CF8
    $cWhite  = [System.Drawing.Color]::White
    $cMuted  = [System.Drawing.Color]::FromArgb(255, 203, 213, 225) # #CBD5E1
    $cCard   = [System.Drawing.Color]::FromArgb(235, 30, 41, 59)

    $bCyan   = New-Object System.Drawing.SolidBrush($cCyan)
    $bWhite  = New-Object System.Drawing.SolidBrush($cWhite)
    $bMuted  = New-Object System.Drawing.SolidBrush($cMuted)
    $bCard   = New-Object System.Drawing.SolidBrush($cCard)

    $bmp = New-Object System.Drawing.Bitmap(1024, 500, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

    Draw-DarkSlateBg $g 1024 500
    Draw-SoftGlow $g 180 210 260 56 189 248 48
    Draw-SoftGlow $g 840 130 280 245 158 11 32
    Draw-SoftGlow $g 760 430 260 129 140 248 30

    $pFrame = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(90, 56, 189, 248), 2)
    Draw-RoundedRect $g $pFrame 16 16 992 468 24
    $pFrame.Dispose()

    $pLogo = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(180, 56, 189, 248), 4)
    Draw-RoundedLogo $g $img 60 88 210 34
    Draw-RoundedRect $g $pLogo 60 88 210 210 34
    $pLogo.Dispose()

    $fTitle = New-Object System.Drawing.Font('Segoe UI', 42, [System.Drawing.FontStyle]::Bold)
    $fSub   = New-Object System.Drawing.Font('Segoe UI', 21, [System.Drawing.FontStyle]::Bold)
    $fDesc  = New-Object System.Drawing.Font('Segoe UI', 16, [System.Drawing.FontStyle]::Regular)
    $g.DrawString('BAR ROOMS TRIVIA', $fTitle, $bWhite, 312, 92)
    $g.DrawString($subtitleText, $fSub, $bCyan, 314, 174)
    $g.DrawString('Instant Phone QR Join  •  20 Human-Crafted Genres', $fDesc, $bMuted, 316, 224)
    $fTitle.Dispose(); $fSub.Dispose(); $fDesc.Dispose()

    $pills = @(
        @{ Text='TV DISPLAY MODE';   Color=$cCyan;   X=60;  W=215 },
        @{ Text='INSTANT QR JOIN';   Color=$cYellow; X=290; W=215 },
        @{ Text='20 GENRES';         Color=$cGreen;  X=520; W=205 },
        @{ Text='LIVE LEADERBOARD';  Color=$cPurple; X=740; W=224 }
    )
    $fPill = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    foreach ($p in $pills) {
        $pp = New-Object System.Drawing.Pen($p.Color, 2)
        $pt = New-Object System.Drawing.SolidBrush($p.Color)
        Fill-RoundedRect $g $bCard $p.X 364 $p.W 64 14
        Draw-RoundedRect $g $pp $p.X 364 $p.W 64 14
        $rect = New-Object System.Drawing.RectangleF($p.X, 364, $p.W, 64)
        $g.DrawString($p.Text, $fPill, $pt, $rect, $sf)
        $pp.Dispose(); $pt.Dispose()
    }
    $sf.Dispose(); $fPill.Dispose()

    $g.Dispose()
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $bCyan.Dispose(); $bWhite.Dispose(); $bMuted.Dispose(); $bCard.Dispose()
    Write-Host "Saved $outPath"
}

# 1. App Icons
Save-ResizedIcon $logoImg 512 "$amazonDir\app_icon_512x512.png"
Save-ResizedIcon $logoImg 114 "$amazonDir\app_icon_114x114.png"
Save-ResizedIcon $logoImg 512 "$googlePlayDir\app_icon_512x512.png"

# 2. TV Banners (1280x720)
Draw-TvBanner $logoImg "$amazonDir\fire_tv_app_icon_1280x720.png"
Draw-TvBanner $logoImg "$googlePlayDir\tv_banner_1280x720.png"

# 3. Promotional / Feature Graphics (1024x500)
Draw-Promo1024x500 $logoImg "Live Multiplayer Trivia for Fire TV & Tablets" "$amazonDir\promotional_image_1024x500.png"
Draw-Promo1024x500 $logoImg "Live Multiplayer Trivia for Fire TV & Tablets" "$amazonDir\feature_graphic_1024x500.png"
Draw-Promo1024x500 $logoImg "Live Multiplayer Trivia for Android TV & Tablets" "$googlePlayDir\feature_graphic_1024x500.png"

# 4. Fire TV Background Image (1920x1080)
$bmp = New-Object System.Drawing.Bitmap(1920, 1080, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
Draw-DarkSlateBg $g 1920 1080
Draw-SoftGlow $g 1480 340 520 56 189 248 48
Draw-SoftGlow $g 1520 760 440 245 158 11 34
Draw-SoftGlow $g 420 880 460 129 140 248 28
$pGrid = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(18, 56, 189, 248), 2)
for ($rx = 1100; $rx -le 1880; $rx += 110) {
    $g.DrawLine($pGrid, $rx, 0, $rx - 180, 1080)
}
$pGrid.Dispose()
$pSubtleHalo = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(110, 56, 189, 248), 4)
Draw-RoundedLogo $g $logoImg 1360 320 380 64
Draw-RoundedRect $g $pSubtleHalo 1360 320 380 380 64
$pSubtleHalo.Dispose()
$g.Dispose()
$bmp.Save("$amazonDir\fire_tv_background_1920x1080.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved $amazonDir\fire_tv_background_1920x1080.png"

# 5. Featured Content Logo (640x260 Transparent PNG)
$bmp = New-Object System.Drawing.Bitmap(640, 260, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)
$cCyan = [System.Drawing.Color]::FromArgb(255, 56, 189, 248)
$pCyan = New-Object System.Drawing.Pen($cCyan, 3)
$bCyan = New-Object System.Drawing.SolidBrush($cCyan)
$bWhite = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$bShadow = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(190, 0, 0, 0))
Draw-RoundedLogo $g $logoImg 20 35 190 36
Draw-RoundedRect $g $pCyan 20 35 190 190 36
$fTop = New-Object System.Drawing.Font('Segoe UI', 44, [System.Drawing.FontStyle]::Bold)
$fBot = New-Object System.Drawing.Font('Segoe UI', 56, [System.Drawing.FontStyle]::Bold)
$g.DrawString('BAR ROOMS', $fTop, $bShadow, 232, 46)
$g.DrawString('BAR ROOMS', $fTop, $bWhite, 228, 42)
$g.DrawString('TRIVIA', $fBot, $bShadow, 232, 118)
$g.DrawString('TRIVIA', $fBot, $bCyan, 228, 114)
$fTop.Dispose(); $fBot.Dispose(); $pCyan.Dispose(); $bCyan.Dispose(); $bWhite.Dispose(); $bShadow.Dispose()
$g.Dispose()
$bmp.Save("$amazonDir\featured_content_logo.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved $amazonDir\featured_content_logo.png"

# 6. Featured Content Background (1920x1080) - Rich Dark Slate Spotlight Backdrop
$bmp = New-Object System.Drawing.Bitmap(1920, 1080, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
Draw-DarkSlateBg $g 1920 1080
Draw-SoftGlow $g 450 260 560 56 189 248 45
Draw-SoftGlow $g 1450 380 540 245 158 11 38
Draw-SoftGlow $g 1100 840 500 129 140 248 34
$pGrid2 = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(16, 56, 189, 248), 2)
for ($rx = 180; $rx -le 1920; $rx += 160) {
    $g.DrawLine($pGrid2, $rx, 0, $rx - 260, 1080)
}
$pGrid2.Dispose()
$g.Dispose()
$bmp.Save("$amazonDir\featured_content_background.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Saved $amazonDir\featured_content_background.png"

$logoImg.Dispose()
Write-Host "ALL PROMOTIONAL & STORE GRAPHICS GENERATED SUCCESSFULLY!"
