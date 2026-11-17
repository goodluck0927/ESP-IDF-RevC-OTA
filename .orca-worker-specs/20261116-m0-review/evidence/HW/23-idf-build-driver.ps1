$ErrorActionPreference='Continue'
Remove-Item Env:MSYSTEM -ErrorAction SilentlyContinue
$env:PYTHONUTF8='1'
$env:PROCESSOR_ARCHITECTURE='AMD64'
chcp 65001 | Out-Null
. 'C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1'
Remove-Item Env:MSYSTEM -ErrorAction SilentlyContinue
Set-Location 'F:\ESP-IDF-RevC-OTA'
Write-Output "IDF_PATH=$env:IDF_PATH"
& 'C:\Espressif\tools\python\v6.1\venv\Scripts\python.exe' 'C:\Espressif\v6.1\esp-idf\tools\idf.py' -B firmware\c3\build -C firmware\c3 build
Write-Output "IDF_BUILD_EXIT=$LASTEXITCODE"
exit $LASTEXITCODE
