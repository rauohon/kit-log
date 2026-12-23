param([string]$Img, [string]$OutDir, [int]$Cols = 2, [int]$Rows = 2, [double]$Overlap = 0.15, [double]$Scale = 2)
# Cut a page into overlapping tiles; prints "file x y w h" per tile (pixels in the full image).
Add-Type -AssemblyName System.Drawing
$bmp = [System.Drawing.Bitmap]::FromFile($Img)
$W = $bmp.Width; $H = $bmp.Height
$tw = [int]($W / ($Cols - ($Cols - 1) * $Overlap)); $th = [int]($H / ($Rows - ($Rows - 1) * $Overlap))
$base = [System.IO.Path]::GetFileNameWithoutExtension($Img)
New-Item -ItemType Directory -Force $OutDir | Out-Null
for ($r = 0; $r -lt $Rows; $r++) {
  for ($c = 0; $c -lt $Cols; $c++) {
    $x = [int][math]::Min($W - $tw, $c * $tw * (1 - $Overlap)); $y = [int][math]::Min($H - $th, $r * $th * (1 - $Overlap))
    # upscaled so small numbers cover more of the model's image patches
    $t = New-Object System.Drawing.Bitmap ([int]($tw * $Scale)), ([int]($th * $Scale))
    $g = [System.Drawing.Graphics]::FromImage($t); $g.InterpolationMode = 'HighQualityBicubic'
    $g.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $t.Width, $t.Height), (New-Object System.Drawing.Rectangle $x, $y, $tw, $th), 'Pixel'); $g.Dispose()
    $f = Join-Path $OutDir ("{0}_r{1}c{2}.png" -f $base, $r, $c)
    $t.Save($f, [System.Drawing.Imaging.ImageFormat]::Png); $t.Dispose()
    "{0} {1} {2} {3} {4}" -f $f, $x, $y, $tw, $th
  }
}
$bmp.Dispose()
