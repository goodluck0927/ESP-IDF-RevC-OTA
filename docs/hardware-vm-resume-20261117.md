# 实机验收与 M1 恢复交接（2026-11-18）

本文用于在另一台电脑、另一台 VM 上恢复 ESP32-C3 实机验收与后续 M1 工作。Git 只保存代码、测试、脚本和证据；**运行时数据库、发布产物、服务 Token、设备 Token、TLS 私钥不进入 Git**。迁移动者必须通过安全渠道转移这些文件，或在 新 VM 上重置后重新配置设备。

## 1. 当前状态（M0 已收口）

- 工作目录：`F:\ESP-IDF-RevC-OTA`
- 目标串口：仅允许操作 `COM3`（ESP32-C3 / USB Serial JTAG）。`COM4` 曾识别为 ESP8266/CH340，禁止读写。
- 设备状态（2026-11-18 M0 最终收口后）：`fw=0.1.14`、`ota_stage=confirmed`、`cfg_rev=6`、维护密钥 `dc354721`，Wi-Fi/SNTP 正常。
- 服务端活动版本：`rel-hw-final-20261118-001` / `0.1.14`。
- Windows 标准代理已在 M0 收口提交前安全停止；VM 服务进程原 PID `5433`。后续恢复时按第 4.1 节重新启动代理，并先完成 HTTPS 健康检查。
- 源码版本配置已恢复为 `0.1.2`：`firmware/c3/CMakeLists.txt`、`firmware/c3/sdkconfig`、`firmware/c3/sdkconfig.defaults`。
- 0.1.12 应用镜像已保留：`.orca-worker-specs/20261116-m0-review/evidence/HW/228-ota-o07-final-0.1.12.bin`，SHA256 `9ee824a46f2b4fd245658bcde1b425dcf5a8537f9e839eff13f04730903cff69`。

### 实机项进度

| 项 | 状态 | 说明 |
| --- | --- | --- |
| O01 | PASS | COM3、芯片/Flash、分区、USB RPC、NVS、安全 GPIO 软件路径已验证。 |
| O02 | PASS | USB 认证、Wi-Fi、时间、HTTPS、设备 Token、服务 API 已验证。 |
| O03 | PASS | A/B 下载、写备用槽、重启、本地确认、`applied` 上报闭环通过。 |
| O04 | PASS | 坏版本自检失败自动回滚，`rolled_back` 补报与配置保留通过。 |
| O05 | PASS | 坏 SHA-256 与错误设备 Token 拒绝，活动槽/配置不受损，blocklist 生效。 |
| O06 | PASS | 激活响应丢失同 ID 收敛、下载连接真实切断、恢复后完成升级与补报。 |
| O07 | PASS | `0.1.13` 完整镜像下载后关闭代理，本地确认成功；恢复代理后同一 attempt 迟到 `applied` 补报（`261–271`）。 |
| O08 | PASS | 全片关键区备份、NVS 擦除/恢复、活动槽与 otadata 擦除/ROM 回退/串口恢复完成，且无重复安装 attempt（`272–288`）。 |

O07 最终证据为 `261–271`；早期 `229–248` 保留两次失败尝试。O08 备份文件与 SHA256 见 `273–274`，恢复链路见 `275–288`。M0 最终正式配置镜像 `0.1.14` 构建、OTA、确认与补报证据见 `289–309`；O01–O08 与 M0 最终收口均 PASS。

M1 已允许启动。后续开发可先用 Modbus 模拟器，但实机完成 A03/A22 仍需 5 台 RS485 传感器；M1 执行拆解见 `docs/m1-workplan.md`。

## 2. 新电脑/新 VM 的两种恢复方式

### 方案 A：延续旧服务状态（推荐）

若还能安全访问旧 VM，将以下目录从旧 VM 复制到新 VM 同一路径：

```text
/home/<user>/revc-ota-runtime/
  data/ota.sqlite3
  artifacts/
  server.json
  service.token
  devices.json
  tls/server.crt
  tls/server.key
  tls/ca.crt        # 若存在
```

这些文件包含凭据和历史状态，必须走安全通道，不得压缩后提交 Git、不得写入证据。若新电脑 Windows 主机 IP 仍是设备配置的 `192.168.137.22`，可直接沿用设备配置；否则必须通过串口重新配置 `ota.base_url`。

### 方案 B：重置新 VM 运行时

若无法迁移旧运行时，可在新 VM 生成新 CA/证书、服务 Token 和设备注册表，再通过 `maint-rpc.ps1 -Mode Configure` 将新的设备 Token、CA、Base URL 写入设备。该方式会失去旧 SQLite 里的 release/report 历史，但不影响继续验收。

## 3. 新 VM 部署流程

以下命令假设 VM 用户为 `<user>`，仓库路径为 `/home/<user>/ESP-IDF-RevC-OTA`，运行时路径为 `/home/<user>/revc-ota-runtime`。按实际 IP 和路径替换占位符。

### 3.1 安装依赖并跑软件基线

```sh
git clone https://gitcode.com/goodluck0927/ESP-IDF-RevC-OTA.git
cd ESP-IDF-RevC-OTA
npm ci
npm run typecheck
npm test
```

Node 版本必须 ≥ 22.20。旧 VM 实测使用 Node 22.23.5。

### 3.2 准备运行时文件

```sh
mkdir -p ~/revc-ota-runtime/data \
  ~/revc-ota-runtime/artifacts \
  ~/revc-ota-runtime/tls
```

从 `config-templates/monitor-server.json` 和 `config-templates/devices.json` 复制出运行时版本，删除 `_comment`，替换所有占位符。生产配置要点：

- `db_path`：`/home/<user>/revc-ota-runtime/data/ota.sqlite3`
- `artifact_dir`：`/home/<user>/revc-ota-runtime/artifacts`
- `listen_host`：`0.0.0.0`（供 Windows TCP 代理访问）
- `listen_port`：`8433`
- `public_url`：`https://<WINDOWS_HOST_IP>:8433`
- `service_token_file` / `devices_file` / TLS cert/key：均使用 VM 绝对路径
- `allow_loopback_reverse_proxy`：当前跨 VM 转发场景保持模板默认 `false`；代理只是 TCP 转发，不修改 HTTP

生成自签证书时，证书 SAN 必须包含设备实际连接的 Windows 主机 IP（例如 `IP:192.168.137.22`），可同时包含 VM IP：

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -subj "/CN=192.168.137.22" \
  -addext "subjectAltName=IP:192.168.137.22,IP:<VM_IP>" \
  -keyout ~/revc-ota-runtime/tls/server.key \
  -out ~/revc-ota-runtime/tls/server.crt
```

该 `server.crt` 同时可作为设备 CA 配置；若使用独立 CA 签发服务器证书，则写入设备的 CA 必须是签发 CA，而不是服务器叶子证书。

### 3.3 启动服务

```sh
cd /home/<user>/ESP-IDF-RevC-OTA
node --import tsx apps/monitor-server/src/start.ts \
  --config /home/<user>/revc-ota-runtime/server.json
```

可先在前台启动确认配置无误，再用 `nohup`、systemd 或会话守护进程保活。旧 VM 无 `curl` 时，可用 Python HTTPS 客户端访问 `/healthz`。

### 3.4 查询 SQLite

旧 VM 无 `sqlite3` CLI，用 Python 标准库：

```sh
python3 - <<'PY'
import sqlite3
path = '/home/<user>/revc-ota-runtime/data/ota.sqlite3'
connection = sqlite3.connect(path)
for row in connection.execute(
    "select attempt_id,status,release_id,version,received_at_ms "
    "from ota_reports order by rowid desc limit 20"
):
    print(','.join('' if value is None else str(value) for value in row))
PY
```

## 4. Windows 主机侧准备

### 4.1 TCP 代理

Windows 主机的 `8433` 负责转发到 VM 的 `8433`，设备始终访问 Windows 主机 IP。编辑 `.orca-worker-specs/20261116-m0-review/evidence/HW/vm-tcp-proxy.mjs`：

```js
const upstreamHost = '<VM_IP>';
```

启动：

```powershell
$node = (Get-Command node.exe).Source
$proxy = Resolve-Path '.orca-worker-specs/20261116-m0-review/evidence/HW/vm-tcp-proxy.mjs'
Start-Process -FilePath $node -ArgumentList @($proxy.Path) `
  -WorkingDirectory (Get-Location).Path -WindowStyle Hidden
```

验证：

```powershell
Get-NetTCPConnection -LocalPort 8433 -State Listen
```

结束代理前必须核对 PID 的命令行，确认是 `vm-tcp-proxy*.mjs`，不能按端口盲杀其他进程。

### 4.2 CLI 环境

发布/激活命令使用：

- `NODE_EXTRA_CA_CERTS=<CA 文件绝对路径>`
- `--base-url https://<WINDOWS_HOST_IP>:8433`
- `--token-file <service.token 绝对路径>`

激活 ID 必须是小写带连字符 UUID。不要把 token、CA 私钥、Wi-Fi 密码写入命令证据。

### 4.3 串口设备配置与状态

只允许 `COM3`。状态检查：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File `
  .orca-worker-specs/20261116-m0-review/evidence/HW/maint-rpc.ps1 `
  -Mode Status -PortName COM3
```

若 Base URL、CA 或设备 Token 变更，使用 `-Mode Configure`，并传入新的 `-BaseUrl`、`-TokenFile`、`-CaFile`、`-Revision`；Wi-Fi 密码只作为运行时参数，不写入文档或证据。

## 5. O07 历史执行步骤（勿重复执行）

设备不会重复安装当前 `0.1.12`，下一轮需要构建更高版本（建议 `0.1.13`）。流程：

1. 临时把三个版本配置从 `0.1.2` 改为 `0.1.13`，用 ESP-IDF v6.1 构建应用镜像；构建完成后立即恢复 `0.1.2`。
2. 启动修正后的 `vm-tcp-proxy-o07-offline.mjs`，确认日志包含 `threshold=1000000` 且 `8433` listening。
3. pack/publish 新 release，`expected-active-version 0.1.12`；激活必须在专用代理已就绪后执行。
4. 用 `maint-rpc.ps1 -Mode Reboot` 或 `-Mode RequestCheck` 触发下载。
5. 观察代理日志：完整镜像连接的 `upstream_bytes` 应约为 1,037,910 或更高，客户端正常断开后记录 `full-image-finish`，10 秒后 `listener-closed`。
6. 离线期间用串口确认：`fw=<新版本>`、`ota_stage=confirmed`、`reports>0`；同时查询 VM DB，确认该新 release 尚无 `applied`。
7. 停专用代理，启动标准代理，等待或触发设备补报；VM DB 收到 `applied` 后 O07 才可记 PASS。

## 6. O08 历史执行步骤（勿重复执行）

O08 破坏性较高，开始前再次确认只操作 `COM3`，并先保存现场：

1. 备份 NVS：地址 `0x9000`，长度 `0x6000`，输出到证据目录；记录文件大小和 SHA256。
2. 备份当前 `otadata`（`0x10000` / `0x2000`）和当前活动 app 槽，便于失败回退。
3. 按验收要求执行一次可恢复的 ROM/串口恢复流程；烧写地址必须来自当前 `partitions.csv`，不得沿用其他板卡地址。
4. 恢复 NVS 备份后，用 `maint-rpc.ps1 -Mode Status` 验证 `cfg_rev=4`、维护密钥、网络/OTA 配置未丢失。
5. 只有备份恢复、配置恢复、ROM 恢复全部实测通过后，O08 才可记 PASS。

## 7. Windows ESP-IDF 构建

已验证的本机调用方式见 `.orca-worker-specs/20261116-m0-review/evidence/HW/23-idf-build-driver.ps1`：

- Espressif EIM PowerShell profile：`C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1`
- Python：`C:\Espressif\tools\python\v6.1\venv\Scripts\python.exe`
- IDF：`C:\Espressif\v6.1\esp-idf\tools\idf.py`
- 构建：`idf.py -B firmware\c3\build -C firmware\c3 build`

新电脑未安装该环境时，先安装 Espressif IDF v6.1，再重写脚本中的绝对路径。不要在未确认 chip/port 的情况下执行 flash/erase。

## 8. 恢复前的最小检查

```powershell
git status --short
git log -1 --oneline
rg -n '0\.1\.(2|13)' firmware/c3/CMakeLists.txt firmware/c3/sdkconfig firmware/c3/sdkconfig.defaults
Get-CimInstance Win32_SerialPort | Select-Object DeviceID,Name,PNPDeviceID
Get-NetTCPConnection -LocalPort 8433 -State Listen -ErrorAction SilentlyContinue
```

预期：版本配置均为 `0.1.2`；ESP32-C3 位于 `COM3`；是否监听 8433 取决于标准代理是否已启动。不要凭端口号猜测设备身份。

## 9. GitCode 交接

远端：

```text
https://gitcode.com/goodluck0927/ESP-IDF-RevC-OTA.git
```

新电脑克隆后先读：

1. `README.md`
2. `docs/m0-acceptance.md`
3. `.orca-worker-specs/20261116-m0-review/evidence/HW/report.md`
4. 本文

Git 中不包含旧 VM 的运行时状态和密钥。若未迁移这些文件，必须按方案 B 重建。
