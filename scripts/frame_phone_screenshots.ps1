Add-Type -AssemblyName System.Drawing

$gpDir = "e:\Coding\BarRoomTrivia\assets\google_play_store"
$phoneFiles = @(
    "phone_screenshot_1.png",
    "phone_screenshot_2.png",
    "phone_screenshot_3.png"
)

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

foreach ($file in $phoneFiles) {
    $fullPath = Join-Path $gpDir $file
    if (-not (Test-Path $fullPath)) {
        Write-Warning "Missing $fullPath"
        continue
    }

    # Read source image into memory so we can overwrite the same file cleanly
    $srcBytes = [System.IO.File]::ReadAllBytes($fullPath)
    $ms = New-Object System.IO.MemoryStream(,$srcBytes)
    $srcImg = [System.Drawing.Image]::FromStream($ms)

    $w = 1080
    $h = 1920
    $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

    # Background: Dark slate gradient + subtle radial glows
    $p1 = New-Object System.Drawing.Point(0, 0)
    $p2 = New-Object System.Drawing.Point($w, $h)
    $c1 = [System.Drawing.Color]::FromArgb(255, 15, 23, 42)
    $c2 = [System.Drawing.Color]::FromArgb(255, 30, 41, 59)
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($p1, $p2, $c1, $c2)
    $g.FillRectangle($bgBrush, 0, 0, $w, $h)
    $bgBrush.Dispose()

    Draw-SoftGlow $g 200 280 420 56 189 248 42
    Draw-SoftGlow $g 880 1640 420 245 158 11 32

    # Phone outer geometry: 904 x 1616 centered at (88, 152)
    $phoneX = 88
    $phoneY = 152
    $phoneW = 904
    $phoneH = 1616
    $outerR = 68

    # Soft multi-layer drop shadow
    for ($s = 4; $s -ge 1; $s--) {
        $alpha = [int](32 / $s)
        $pad = $s * 7
        $shBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb($alpha, 0, 0, 0))
        Fill-RoundedRect $g $shBrush ($phoneX - $pad + 4) ($phoneY - $pad + 14) ($phoneW + $pad * 2) ($phoneH + $pad * 2) ($outerR + $pad)
        $shBrush.Dispose()
    }

    # Hardware side buttons
    $btnBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 71, 85, 105))
    # Left volume buttons
    Fill-RoundedRect $g $btnBrush ($phoneX - 6) ($phoneY + 250) 8 76 3
    Fill-RoundedRect $g $btnBrush ($phoneX - 6) ($phoneY + 350) 8 110 3
    Fill-RoundedRect $g $btnBrush ($phoneX - 6) ($phoneY + 480) 8 110 3
    # Right power button
    Fill-RoundedRect $g $btnBrush ($phoneX + $phoneW - 2) ($phoneY + 380) 8 140 3
    $btnBrush.Dispose()

    # Phone bezel body
    $bezelBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 11, 17, 32))
    Fill-RoundedRect $g $bezelBrush $phoneX $phoneY $phoneW $phoneH $outerR
    $bezelBrush.Dispose()

    # Outer metallic rim highlight
    $rimPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 100, 116, 139), 4)
    Draw-RoundedRect $g $rimPen $phoneX $phoneY $phoneW $phoneH $outerR
    $rimPen.Dispose()

    # Inner screen geometry: 864 x 1536 (exact 9:16 ratio)
    $scrX = $phoneX + 20
    $scrY = $phoneY + 44
    $scrW = 864
    $scrH = 1536
    $scrR = 44

    # Draw real gameplay screenshot clipped inside rounded screen
    $state = $g.Save()
    $clipPath = New-RoundedRectPath $scrX $scrY $scrW $scrH $scrR
    $g.SetClip($clipPath)
    $g.DrawImage($srcImg, $scrX, $scrY, $scrW, $scrH)
    $g.Restore($state)
    $clipPath.Dispose()

    # Subtle glossy inner screen border
    $scrRimPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(40, 255, 255, 255), 2)
    Draw-RoundedRect $g $scrRimPen $scrX $scrY $scrW $scrH $scrR
    $scrRimPen.Dispose()

    # Top bezel speaker/camera pill
    $pillW = 120
    $pillH = 16
    $pillX = $phoneX + ($phoneW - $pillW) / 2
    $pillY = $phoneY + 15
    $pillBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 30, 41, 59))
    Fill-RoundedRect $g $pillBrush $pillX $pillY $pillW $pillH 8
    $pillBrush.Dispose()
    $camBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 56, 189, 248))
    $g.FillEllipse($camBrush, ($pillX + $pillW - 22), ($pillY + 4), 8, 8)
    $camBrush.Dispose()

    # Bottom bezel home indicator pill
    $homeW = 240
    $homeH = 7
    $homeX = $phoneX + ($phoneW - $homeW) / 2
    $homeY = $phoneY + $phoneH - 21
    $homeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(140, 148, 163, 184))
    Fill-RoundedRect $g $homeBrush $homeX $homeY $homeW $homeH 4
    $homeBrush.Dispose()

    $g.Dispose()
    $srcImg.Dispose()
    $ms.Dispose()

    $bmp.Save($fullPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Host "Framed $fullPath ($w x $h)"
}
