param([string]$Img, [string]$Spec, [double]$Scale = 4)
# Spec: lines "outfile x y w h" (full-image pixels). Writes upscaled crops.
Add-Type -AssemblyName System.Drawing
$bmp = [System.Drawing.Bitmap]::FromFile($Img)
foreach ($line in Get-Content $Spec) {
  if (-not $line.Trim()) { continue }
  $p = $line.Trim() -split ' '
  $x = [int]$p[1]; $y = [int]$p[2]; $w = [int]$p[3]; $h = [int]$p[4]
  $x = [math]::Max(0, [math]::Min($bmp.Width - $w, $x)); $y = [math]::Max(0, [math]::Min($bmp.Height - $h, $y))
  $t = New-Object System.Drawing.Bitmap ([int]($w * $Scale)), ([int]($h * $Scale))
  $g = [System.Drawing.Graphics]::FromImage($t); $g.InterpolationMode = 'HighQualityBicubic'
  $g.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $t.Width, $t.Height), (New-Object System.Drawing.Rectangle $x, $y, $w, $h), 'Pixel'); $g.Dispose()
  $t.Save($p[0], [System.Drawing.Imaging.ImageFormat]::Png); $t.Dispose()
}
$bmp.Dispose()
