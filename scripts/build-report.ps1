# Builds reports/FINAL_PROJECT_REPORT.pdf from reports/report.html with headless Microsoft Edge.
# Step 1 renders the Mermaid diagrams and dumps the final DOM; step 2 prints the static result.
# Requires: npm install (for node_modules/mermaid) and Microsoft Edge. Run from the project root:
#   powershell -ExecutionPolicy Bypass -File scripts\build-report.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
if (-not (Test-Path $edge)) { $edge = "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe" }

# Serve the project folder on 127.0.0.1 so relative paths (../docs, ../node_modules) resolve.
$server = Start-Process node -ArgumentList @("`"$root\scripts\static-server.mjs`"", "`"$root`"", "8766") -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 2
try {
  $userData = Join-Path $env:TEMP "edge-report-build"
  $dom = Join-Path $env:TEMP "report-dom.html"
  Start-Process $edge -ArgumentList @("--headless=new","--disable-gpu","--user-data-dir=$userData","--virtual-time-budget=60000","--dump-dom","http://127.0.0.1:8766/reports/report.html") -RedirectStandardOutput $dom -Wait -NoNewWindow
  $html = Get-Content $dom -Raw -Encoding utf8
  if (-not $html -or $html -notmatch 'data-ready="1"') { throw "Mermaid diagrams did not finish rendering" }
  $html = [regex]::Replace($html, '<script[^>]*mermaid\.min\.js[^>]*></script>', '')
  $html = [regex]::Replace($html, '(?s)<script>\s*mermaid\.initialize.*?</script>', '')
  # Embed each rendered diagram as a standalone SVG image: inline SVGs can be mis-positioned by Chromium's print engine.
  $html = [regex]::Replace($html, '(?s)<svg id="diagram.*?</svg>', {
    param($m)
    $svg = $m.Value
    $vb = [regex]::Match($svg, 'viewBox="([-\d\.]+) ([-\d\.]+) ([\d\.]+) ([\d\.]+)"')
    $w = [math]::Ceiling([double]$vb.Groups[3].Value); $h = [math]::Ceiling([double]$vb.Groups[4].Value)
    $svg = [regex]::Replace($svg, '^<svg([^>]*?) width="100%"', "<svg`$1 width=`"$w`" height=`"$h`"")
    $svg = [regex]::Replace($svg, '^<svg([^>]*?) style="[^"]*"', '<svg$1')
    if ($svg -notmatch '^<svg[^>]*xmlns=') { $svg = $svg -replace '^<svg', '<svg xmlns="http://www.w3.org/2000/svg"' }
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($svg))
    "<img class=`"diagram`" alt=`"diagram`" style=`"width:${w}px`" src=`"data:image/svg+xml;base64,$b64`">"
  })
  if (-not $html.TrimStart().StartsWith("<!DOCTYPE")) { $html = "<!DOCTYPE html>`n" + $html }
  [IO.File]::WriteAllText((Join-Path $root "reports\report.rendered.html"), $html, (New-Object Text.UTF8Encoding $false))
  $pdf = Join-Path $root "reports\FINAL_PROJECT_REPORT.pdf"
  if (Test-Path $pdf) { Remove-Item $pdf }
  Start-Process $edge -ArgumentList @("--headless=new","--disable-gpu","--user-data-dir=$userData","--no-pdf-header-footer","--virtual-time-budget=10000","--print-to-pdf=`"$pdf`"","http://127.0.0.1:8766/reports/report.rendered.html") -Wait
  Write-Output ("Wrote {0} ({1:N0} bytes)" -f $pdf, (Get-Item $pdf).Length)
} finally {
  Stop-Process -Id $server.Id -ErrorAction SilentlyContinue
}
