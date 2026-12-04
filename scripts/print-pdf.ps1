# Prints a local HTML file to PDF with headless Microsoft Edge.
#   powershell -ExecutionPolicy Bypass -File scripts\print-pdf.ps1 <input.html> <output.pdf>
param([Parameter(Mandatory)][string]$In, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = "Stop"
$edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
if (-not (Test-Path $edge)) { $edge = "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe" }
$inPath = (Resolve-Path $In).Path
$outPath = [IO.Path]::GetFullPath($Out)
if (Test-Path $outPath) { Remove-Item $outPath }
$url = "file:///" + ($inPath -replace '\\', '/')
Start-Process $edge -ArgumentList @("--headless=new", "--disable-gpu", "--user-data-dir=$env:TEMP\edge-print-pdf", "--allow-file-access-from-files", "--no-pdf-header-footer", "--virtual-time-budget=10000", "--print-to-pdf=`"$outPath`"", "`"$url`"") -Wait
Write-Output ("Wrote {0} ({1:N0} bytes)" -f $outPath, (Get-Item $outPath).Length)
