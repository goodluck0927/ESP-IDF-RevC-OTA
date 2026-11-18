$ErrorActionPreference = 'Continue'
$env:PYTHONUTF8 = '1'
$env:OS = 'Windows_NT'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
Remove-Item Env:\MSYSTEM -ErrorAction SilentlyContinue
chcp 65001 | Out-Null
. 'C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1'
Set-Location 'F:\ESP-IDF-RevC-OTA'
Write-Output "IDF_PATH=$env:IDF_PATH"
Write-Output "PYTHONUTF8=$env:PYTHONUTF8"
Write-Output "OS=$env:OS/ARCH=$env:PROCESSOR_ARCHITECTURE"
Write-Output "idf.py: $((Get-Command idf.py -ErrorAction SilentlyContinue).Source)"
idf.py -B firmware\c3\build -C firmware\c3 build
Write-Output "IDF_BUILD_EXIT=$LASTEXITCODE"
exit $LASTEXITCODE
