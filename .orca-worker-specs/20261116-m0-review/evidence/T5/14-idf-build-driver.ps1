# T5 step3e driver: reproduce T2-R2 IDF build on the same workspace snapshot.
# EIM profile (stock export.ps1 fails on this EIM install); MSYSTEM must be removed.
$ErrorActionPreference = 'Continue'
. 'C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1'
Remove-Item Env:MSYSTEM -ErrorAction SilentlyContinue
Set-Location 'F:\ESP-IDF-RevC-OTA'
Write-Output "IDF_PATH=$env:IDF_PATH"
Write-Output "idf.py: $(Get-Command idf.py -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)"
idf.py -B firmware\c3\build -C firmware\c3 build
Write-Output "IDF_BUILD_EXIT=$LASTEXITCODE"
