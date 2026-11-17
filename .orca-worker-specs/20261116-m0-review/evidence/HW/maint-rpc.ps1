param(
    [ValidateSet('Status', 'Configure', 'RequestCheck', 'Reboot', 'SelfTest')]
    [string]$Mode = 'Status',
    [string]$PortName = 'COM3',
    [string]$GatewayId = 'revc-c3-cf60',
    [string]$WifiSsid = 'yuga',
    [string]$WifiPassword,
    [string]$BaseUrl = 'https://192.168.137.22:8433',
    [string]$TokenFile,
    [string]$CaFile,
    [int]$Revision = 1
)

$ErrorActionPreference = 'Stop'

if ($Mode -eq 'Configure') {
    if ([string]::IsNullOrWhiteSpace($WifiPassword)) {
        throw 'WifiPassword is required for Configure'
    }
    if (!(Test-Path -LiteralPath $TokenFile) -or !(Test-Path -LiteralPath $CaFile)) {
        throw 'TokenFile and CaFile are required for Configure'
    }
}

function Get-Crc32 {
    param([byte[]]$Data)
    $hex = ($Data | ForEach-Object { $_.ToString('x2') }) -join ''
    $decimal = & node -e "const zlib=require('node:zlib'); process.stdout.write(String(zlib.crc32(Buffer.from(process.argv[1], 'hex'))))" $hex
    if ($LASTEXITCODE -ne 0 -or $decimal -notmatch '^[0-9]+$') {
        throw 'failed to calculate CRC32'
    }
    return [uint32]::Parse($decimal)
}

function Convert-ToJsonCompact {
    param($Value)
    return ($Value | ConvertTo-Json -Compress -Depth 12)
}

if ($Mode -eq 'SelfTest') {
    $payloadBytes = [Text.Encoding]::UTF8.GetBytes('{"op":"hello"}')
    $crcInput = New-Object 'byte[]' (6 + $payloadBytes.Length)
    $crcInput[0] = 1
    $crcInput[2] = [byte]$payloadBytes.Length
    [Array]::Copy($payloadBytes, 0, $crcInput, 6, $payloadBytes.Length)
    $crc = Get-Crc32 -Data $crcInput
    $frame = [byte[]](0x5A,0x48) + $crcInput + [BitConverter]::GetBytes([uint32]$crc)
    $hex = ($frame | ForEach-Object { $_.ToString('X2') }) -join ''
    Write-Output "HELLO_FRAME=$hex"
    exit 0
}

function Write-RequestFrame {
    param(
        [System.IO.Ports.SerialPort]$Serial,
        [string]$Payload
    )
    $payloadBytes = [Text.Encoding]::UTF8.GetBytes($Payload)
    if ($payloadBytes.Length -gt 4096) {
        throw "RPC payload too large: $($payloadBytes.Length)"
    }
    $crcInput = New-Object 'byte[]' (6 + $payloadBytes.Length)
    $crcInput[0] = 1
    $crcInput[1] = 0
    $length = [uint32]$payloadBytes.Length
    $crcInput[2] = [byte]($length -band 0xFF)
    $crcInput[3] = [byte](($length -shr 8) -band 0xFF)
    $crcInput[4] = [byte](($length -shr 16) -band 0xFF)
    $crcInput[5] = [byte](($length -shr 24) -band 0xFF)
    if ($payloadBytes.Length -gt 0) {
        [Array]::Copy($payloadBytes, 0, $crcInput, 6, $payloadBytes.Length)
    }
    $crc = Get-Crc32 -Data $crcInput
    $frame = New-Object 'byte[]' (8 + $payloadBytes.Length + 4)
    $frame[0] = 0x5A
    $frame[1] = 0x48
    [Array]::Copy($crcInput, 0, $frame, 2, $crcInput.Length)
    $crcOffset = 8 + $payloadBytes.Length
    $frame[$crcOffset] = [byte]($crc -band 0xFF)
    $frame[$crcOffset + 1] = [byte](($crc -shr 8) -band 0xFF)
    $frame[$crcOffset + 2] = [byte](($crc -shr 16) -band 0xFF)
    $frame[$crcOffset + 3] = [byte](($crc -shr 24) -band 0xFF)
    for ($offset = 0; $offset -lt $frame.Length; $offset += 128) {
        $count = [Math]::Min(128, $frame.Length - $offset)
        $Serial.Write($frame, $offset, $count)
        $Serial.BaseStream.Flush()
        Start-Sleep -Milliseconds 5
    }
    $Serial.BaseStream.Flush()
}

function Read-ResponseFrame {
    param(
        [System.IO.Ports.SerialPort]$Serial,
        [int]$TimeoutMs = 5000
    )
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    $state = 0
    $header = $null
    $headerIndex = 0
    $payloadLength = 0
    $payload = $null
    $payloadIndex = 0

    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $value = $Serial.ReadByte()
        } catch [TimeoutException] {
            continue
        }
        if ($value -lt 0) {
            continue
        }
        $byte = [byte]$value
        switch ($state) {
            0 {
                if ($byte -eq 0x5A) { $state = 1 }
            }
            1 {
                if ($byte -eq 0x48) {
                    $state = 2
                    $header = New-Object 'byte[]' 6
                    $headerIndex = 0
                } else {
                    $state = 0
                }
            }
            2 {
                $header[$headerIndex++] = $byte
                if ($headerIndex -eq $header.Length) {
                    if ($header[0] -ne 1 -or (($header[1] -band [byte]0xF8) -ne 0)) {
                        $state = 0
                    } else {
                        $payloadLength = [int]$header[2] -bor ([int]$header[3] -shl 8) -bor ([int]$header[4] -shl 16) -bor ([int]$header[5] -shl 24)
                        if ($payloadLength -lt 0 -or $payloadLength -gt 4096) {
                            $state = 0
                        } else {
                            $payload = New-Object 'byte[]' $payloadLength
                            $payloadIndex = 0
                            $state = 3
                        }
                    }
                }
            }
            3 {
                $payload[$payloadIndex++] = $byte
                while ($payloadIndex -lt $payloadLength -and [DateTime]::UtcNow -lt $deadline) {
                    $remaining = $payloadLength - $payloadIndex
                    $read = $Serial.Read($payload, $payloadIndex, $remaining)
                    if ($read -gt 0) {
                        $payloadIndex += $read
                    }
                }
                if ($payloadIndex -eq $payloadLength) {
                    $crcBytes = New-Object 'byte[]' 4
                    $crcIndex = 0
                    $state = 4
                } else {
                    throw 'timed out reading RPC payload'
                }
            }
            4 {
                $crcBytes[$crcIndex++] = $byte
                while ($crcIndex -lt 4 -and [DateTime]::UtcNow -lt $deadline) {
                    $read = $Serial.Read($crcBytes, $crcIndex, 4 - $crcIndex)
                    if ($read -gt 0) {
                        $crcIndex += $read
                    }
                }
                if ($crcIndex -eq 4) {
                    $flags = $header[1]
                    if (($flags -band 1) -ne 0) {
                        $body = [Text.Encoding]::UTF8.GetString($payload)
                        return [pscustomobject]@{
                            Flags = $flags
                            PayloadLength = $payloadLength
                            BytesRead = $payload.Length
                            Body = $body
                            Json = ($body | ConvertFrom-Json)
                        }
                    }
                    $state = 0
                }
            }
        }
    }
    throw "timed out waiting for RPC response"
}

function Invoke-Rpc {
    param(
        [System.IO.Ports.SerialPort]$Serial,
        [string]$Payload,
        [int]$TimeoutMs = 5000
    )
    Write-RequestFrame -Serial $Serial -Payload $Payload
    return Read-ResponseFrame -Serial $Serial -TimeoutMs $TimeoutMs
}

$serial = New-Object System.IO.Ports.SerialPort $PortName, 115200, 'None', 8, 'One'
$serial.ReadBufferSize = 65536
$serial.ReadTimeout = 250
$serial.WriteTimeout = 5000
$serial.Open()
$closed = $false
try {
    Start-Sleep -Milliseconds 1500
    try { $serial.DiscardInBuffer() } catch {}

    $hello = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'hello' })
    Write-Output ("HELLO=" + $hello.Body)

    $keyPath = Join-Path $env:USERPROFILE '.revc-ota-maint.key'
    $keyBytes = [IO.File]::ReadAllBytes($keyPath)
    $message = [Text.Encoding]::ASCII.GetBytes($hello.Json.nonce + ':' + $hello.Json.boot_id)
    $hmac = [Security.Cryptography.HMACSHA256]::new($keyBytes)
    try { $digest = $hmac.ComputeHash($message) } finally { $hmac.Dispose() }
    $authPayload = Convert-ToJsonCompact @{ op = 'auth'; p = @{ hmac = ([BitConverter]::ToString($digest) -replace '-', '') } }
    $auth = Invoke-Rpc -Serial $serial -Payload $authPayload
    Write-Output ("AUTH=" + $auth.Body)
    if ($auth.Json.ok -ne 1) { throw 'maintenance authentication failed' }

    if ($Mode -eq 'Configure') {
        $deviceToken = ([IO.File]::ReadAllText($TokenFile)).Trim()
        $caPem = ([IO.File]::ReadAllText($CaFile)).Trim()
        $config = [ordered]@{
            schema_version = 1
            revision = $Revision
            gateway_id = $GatewayId
            board_id = 'revc-v1'
            partition_layout = 'legacy-c3-4m-v1'
            chip_binding = 'esp32c3'
            wifi = @{ ssid = $WifiSsid; password = $WifiPassword }
            ntp = @{ server = 'ntp.aliyun.com'; port = 123; interval_ms = 3600000 }
            ota = @{
                base_url = $BaseUrl
                device_token = $deviceToken
                trust_ca_pem = $caPem
                check_interval_ms = 60000
            }
        }
        $configJson = Convert-ToJsonCompact $config
        $stagePayload = Convert-ToJsonCompact @{ op = 'config.stage'; p = @{ blob = $configJson } }
        $stage = Invoke-Rpc -Serial $serial -Payload $stagePayload -TimeoutMs 8000
        Write-Output ("CONFIG_STAGE=" + $stage.Body)
        if ($stage.Json.ok -ne 1) { throw 'config.stage failed' }

        $commit = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'config.commit' })
        Write-Output ("CONFIG_COMMIT=" + $commit.Body)
        if ($commit.Json.ok -ne 1) { throw 'config.commit failed' }
    } elseif ($Mode -eq 'RequestCheck') {
        $check = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'ota.check' })
        Write-Output ("OTA_CHECK=" + $check.Body)
    }

    $timeMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $time = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'time.set'; p = @{ epoch_ms = $timeMs } })
    Write-Output ("TIME_SET=" + $time.Body)

    if ($Mode -eq 'Configure' -or $Mode -eq 'Reboot') {
        $reboot = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'reboot' })
        Write-Output ("REBOOT=" + $reboot.Body)
    } else {
        $status = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'status.get' })
        Write-Output ("STATUS=" + $status.Body)
        $configured = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'config.get' })
        Write-Output ("CONFIG=" + $configured.Body)
        $otaStatus = Invoke-Rpc -Serial $serial -Payload (Convert-ToJsonCompact @{ op = 'ota.status' })
        Write-Output ("OTA_STATUS=" + $otaStatus.Body)
    }
} finally {
    if ($serial.IsOpen) {
        $serial.Close()
    }
    $serial.Dispose()
}
