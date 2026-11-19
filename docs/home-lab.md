# RevC 无硬件居家续作手册

本手册是居家续作的唯一入口，适用于只有 Windows/Linux PC 和虚拟机、没有 ESP32-C3、RS485 传感器或其他开发硬件的场景。目标是继续做基线测试、三 VM 软件实验、MQTT 入库、看板、固件主机测试、OTA 文档与发布准备，并保留清晰的实机交接路径。

三 VM 方案来自当前组件能力与已有实验步骤的整理，**尚未作为完整三 VM 家庭环境端到端演练过**。每次复跑都必须记录自己的提交号、环境、命令、退出码、预期与实际结果；不得把本手册描述本身当作已复现证据。

## 1. 当前事实与居家实验必须分账

| 环境 | 事实与边界 | 证据口径 |
| --- | --- | --- |
| 当前 2 VM 实验室 | VM-A 承担 MQTT 5 Broker，VM-B 承担 HTTPS 后端、SQLite、OTA 服务和 MQTT 运行时。`0.1.32` 已通过实机 OTA 并上报 `applied`。300 秒 MQTT 窗口覆盖五端点，USB 维护页提供丢样分项计数。A05/A22 为部分验收。最新事实以 [项目总结与验收](project-status.md) 和 [双 VM 部署与恢复](deployment.md) 为准。 | `real hardware` 或 `live lab`，不得被居家复跑顶替。 |
| 居家三 VM 实验室 | VM-A 前端、VM-B 后端、VM-C Broker 与合成网关。所有设备行为由脚本生成，不复用当前实验室的主机名、主题、身份或凭据。 | `software` 或 `synthetic`，只证明软件行为。 |

无硬件阶段能做和不能做的事必须分开：

| 能做 | 不能做 |
| --- | --- |
| 后端、契约、CLI 的构建、类型检查和测试 | A01 真实 RS485 帧记录与坏帧验证 |
| 本地 TLS Broker、用户名/密码认证和精确 ACL | A02 真机总线身份与串路核对 |
| 合成 MQTT 网关、boot 挑战、QoS1 遥测与补发 | A03 真实五端点型号、单位、倍率确认 |
| SQLite 入库和 `device_latest` 只读查询 | A05 正式 Broker + 真实 C3 的持续验收 |
| 固件便携代码的 MSVC/clang 主机测试 | A07 设备端时间信任与执行行为验收 |
| OTA 打包、回环发布/激活与发布前检查 | 设备 `applied` 补报和断电回滚验收 |
| 看板、观测指标、文档和交接清单 | A22 实测 500 ms 心跳与读取到入队时序 |

## 2. VM 分工与网络

推荐使用三台 Ubuntu VM，并接入同一个宿主机专用虚拟网络。下载依赖时可临时接入 NAT，完成后移除。所有实验文件放在 `<lab-dir>`，例如 `$HOME/revc-lab`。

| 方案 | VM | 职责 | 监听 |
| --- | --- | --- | --- |
| 三 VM（推荐） | VM-A | 前端状态页与健康代理 | `http://<frontend-host>:8080` |
| | VM-B | Node.js 后端、HTTPS、SQLite、OTA 测试服务 | `https://<backend-host>:8433` |
| | VM-C | Mosquitto MQTT 5 Broker 与合成网关 | `mqtts://<broker-host>:8883` |
| 两 VM（最低） | VM-A | 前端状态页 | `http://<frontend-host>:8080` |
| | VM-B | 后端、Broker 和合成网关同机部署，但保留独立主机名与实验网卡 IP | `8433`、`8883` |

把实际实验网卡 IP 和 `<frontend-host>`、`<backend-host>`、`<broker-host>` 写入每台 VM 的 `/etc/hosts`，用 `getent hosts <主机名>` 核对解析。确认 8080、8433、8883 只在实验网卡监听。只有一台 VM 时，可先完成基线、主机测试和 OTA 回环，不做三服务隔离实验。

## 3. 建立软件基线

在 VM-B 用本地文件系统克隆仓库。准备 Git、Python 3、OpenSSL、curl、SQLite CLI、Mosquitto、Node.js `>=22.20.0`；如 `npm ci` 需要编译 SQLite 原生模块，再准备 C/C++ 工具链，并保证安装和运行使用同一 Node 版本。

```bash
mkdir -p "<lab-dir>" && cd "<lab-dir>"
git clone <repository-remote> source
cd source
git switch -c home-no-hardware
git rev-parse --short HEAD
node --version
npm ci
npm run typecheck
npm run build
env -u NODE_PATH npm test
npm run test:dist -w @revc/monitor-server
npm run ota:demo
npm run ota:test
npm run ota:typecheck
node --test tools/modbus-simulator/*.test.mjs
```

`npm test` 必须在未设置 `NODE_PATH` 的新 shell 中运行。`ota:demo` 演练打包、发布、激活、同 ID 重试、CAS 冲突和查询；其中 CAS 冲突分支单独运行时预期退出码为 3，整套演示预期退出码为 0。把每条命令的退出码保存到本机证据目录。

## 4. 三 VM MQTT、后端与前端

以下只保留一条可复现实验路径：Broker TLS + 用户名/密码 + 精确 ACL。后端也支持证书认证，但居家手册不并行维护第二种路径；正式部署认证口径见 [双 VM 部署与恢复](deployment.md)。

### 4.1 VM-C 签发实验证书并启动 Broker

在 VM-C 设置本地变量。所有尖括号值由你自己替换，不得写入仓库：

```bash
umask 077
LAB="<lab-dir>"
TLS="$LAB/tls"
BROKER_HOST="<broker-host>"
BACKEND_HOST="<backend-host>"
ROOT_TOPIC="<root-topic>"
GATEWAY_ID="<gateway-id>"
BACKEND_MQTT_USERNAME="<backend-mqtt-username>"
GATEWAY_MQTT_USERNAME="<gateway-mqtt-username>"
mkdir -p "$TLS" && cd "$TLS"
```

签发 7 天实验 CA，以及 Broker 和后端 HTTPS 服务端证书：

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -sha256 \
  -subj '/CN=<lab-ca-name>' -keyout ca.key -out ca.crt \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign'

issue_server_cert() {
  local name="$1" dns="$2"
  openssl req -new -newkey rsa:2048 -nodes -sha256 \
    -subj "/CN=$dns" -keyout "$name.key" -out "$name.csr" || return
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$dns" > "$name.ext"
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key \
    -CAcreateserial -days 7 -sha256 -extfile "$name.ext" -out "$name.crt"
}
issue_server_cert broker "$BROKER_HOST"
issue_server_cert backend-https "$BACKEND_HOST"
```

交互式建立两个 MQTT 用户。密码不落 shell 历史，不写入仓库：

```bash
mosquitto_passwd -c "$LAB/mosquitto.passwd" "$BACKEND_MQTT_USERNAME"
mosquitto_passwd "$LAB/mosquitto.passwd" "$GATEWAY_MQTT_USERNAME"
```

写入 Broker 配置和 ACL，并启动：

```bash
BROKER_IP=$(getent ahostsv4 "$BROKER_HOST" | awk 'NR==1 {print $1}')
cat > "$LAB/mosquitto.conf" <<EOF
listener 8883 $BROKER_IP
allow_anonymous false
password_file $LAB/mosquitto.passwd
cafile $TLS/ca.crt
certfile $TLS/broker.crt
keyfile $TLS/broker.key
persistence false
acl_file $LAB/mqtt.acl
EOF
cat > "$LAB/mqtt.acl" <<EOF
user $BACKEND_MQTT_USERNAME
topic read $ROOT_TOPIC/v1/gateways/$GATEWAY_ID/status
topic read $ROOT_TOPIC/v1/gateways/$GATEWAY_ID/telemetry
topic write $ROOT_TOPIC/v1/gateways/$GATEWAY_ID/commands
user $GATEWAY_MQTT_USERNAME
topic read $ROOT_TOPIC/v1/gateways/$GATEWAY_ID/commands
topic write $ROOT_TOPIC/v1/gateways/$GATEWAY_ID/status
topic write $ROOT_TOPIC/v1/gateways/$GATEWAY_ID/telemetry
EOF
mosquitto -c "$LAB/mosquitto.conf" -v
```

通过实验网内的 SSH/SCP 分发实验文件：VM-A 只需要 `ca.crt`；VM-B 需要 `ca.crt`、`backend-https.crt`、`backend-https.key`。CA 私钥、Broker 私钥和密码文件只留在 VM-C。证书到期、TLS 失败或 ACL 拒绝时，优先检查 SAN、实验网卡 IP、主机名解析、用户名和主题拼写。

### 4.2 VM-B 启动后端

在 VM-B 的仓库根目录执行。`mqtt@5.16.1` 是当前运行要求，安装到独立前缀，不修改仓库依赖：

```bash
umask 077
LAB="<lab-dir>"
BROKER_HOST="<broker-host>"
BACKEND_HOST="<backend-host>"
BACKEND_MQTT_USERNAME="<backend-mqtt-username>"
ROOT_TOPIC="<root-topic>"
GATEWAY_ID="<gateway-id>"
BACKEND_IP=$(getent ahostsv4 "$BACKEND_HOST" | awk 'NR==1 {print $1}')
mkdir -p "$LAB/artifacts" "$LAB/mqtt-deps" "$LAB/tls"
npm install --prefix "$LAB/mqtt-deps" --no-save mqtt@5.16.1
openssl rand -hex 32 > "$LAB/service.token"
printf '%s\n' '{"registry":[]}' > "$LAB/devices.json"
read -r -s BACKEND_MQTT_PASSWORD
printf '%s\n' "$BACKEND_MQTT_PASSWORD" > "$LAB/backend-mqtt.password"
unset BACKEND_MQTT_PASSWORD
```

登记一个只属于本实验的合成设备。`device_id` 中的端口、波特率和地址必须与合成网关脚本一致：

```bash
cat > "$LAB/mqtt.json" <<EOF
{
  "broker_url": "mqtts://$BROKER_HOST:8883",
  "client_id": "<backend-client-id>",
  "root": "$ROOT_TOPIC",
  "ca_file": "$LAB/tls/ca.crt",
  "username": "$BACKEND_MQTT_USERNAME",
  "password_file": "$LAB/backend-mqtt.password",
  "gateways": [{"gateway_id":"$GATEWAY_ID", "enrollments":[{
    "gateway_id":"$GATEWAY_ID",
    "device_id":"$GATEWAY_ID/modbus/<port>/<baud>/<address>",
    "profile_id":"<profile-id>", "profile_version":"<profile-version>",
    "accepted_interval_ms":200, "status":"accepted"
  }]}]
}
EOF
cat > "$LAB/server.json" <<EOF
{
  "db_path":"$LAB/home.sqlite3",
  "artifact_dir":"$LAB/artifacts",
  "service_token_file":"$LAB/service.token",
  "devices_file":"$LAB/devices.json",
  "listen_host":"$BACKEND_IP",
  "listen_port":8433,
  "public_url":"https://$BACKEND_HOST:8433",
  "tls_cert_file":"$LAB/tls/backend-https.crt",
  "tls_key_file":"$LAB/tls/backend-https.key",
  "mqtt_config_file":"$LAB/mqtt.json"
}
EOF
NODE_PATH="$LAB/mqtt-deps/node_modules" npm run start:ota -- --config "$LAB/server.json"
```

在另一终端核对：认证成功的 `/healthz` 返回 200；未认证的 manifest 请求返回 401。两者都是软件证据。

```bash
curl -fsS --cacert "$LAB/tls/ca.crt" "https://$BACKEND_HOST:8433/healthz"
curl -sS --cacert "$LAB/tls/ca.crt" -o /dev/null -w '%{http_code}\n' \
  "https://$BACKEND_HOST:8433/device/v1/ota/manifest"
```

### 4.3 VM-A 启动前端

克隆同一提交，或复制 `deploy/vm/frontend/`，在包含 `deploy/` 的目录执行：

```bash
LAB="<lab-dir>"
BACKEND_HOST="<backend-host>"
FRONTEND_HOST="<frontend-host>"
FRONTEND_IP=$(getent ahostsv4 "$FRONTEND_HOST" | awk 'NR==1 {print $1}')
curl -fsS --cacert "$LAB/tls/ca.crt" "https://$BACKEND_HOST:8433/healthz"
python3 deploy/vm/frontend/serve.py --listen "$FRONTEND_IP" --port 8080 \
  --backend-host "$BACKEND_HOST" --backend-port 8433 --ca "$LAB/tls/ca.crt"
```

`http://<frontend-host>:8080/` 与 `/api/backend-health` 应返回 200，代理体为 `{"status":"ok"}`。停掉后端时应返回 503；Broker 停掉时健康代理仍应返回 200。把这些 negative/isolation 结果一并记录。

## 5. 合成网关与 SQLite 证据

在 VM-C 将以下脚本保存为 `<lab-dir>/synthetic-gateway.cjs`。脚本从环境变量读取实验身份，不保存密码。每次运行生成新的 boot ID。

```javascript
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { connectAsync } = require('mqtt');

const config = {
  brokerHost: process.env.MQTT_BROKER_HOST,
  gateway: process.env.GATEWAY_ID,
  rootTopic: process.env.MQTT_ROOT_TOPIC,
  username: process.env.GATEWAY_MQTT_USERNAME,
  password: process.env.GATEWAY_MQTT_PASSWORD,
  port: Number(process.env.MODBUS_PORT ?? 3),
  baud: Number(process.env.MODBUS_BAUD ?? 9600),
  address: Number(process.env.MODBUS_ADDRESS ?? 2),
  profileId: process.env.PROFILE_ID,
  profileVersion: process.env.PROFILE_VERSION,
};
for (const [key, value] of Object.entries(config)) {
  assert.ok(value !== undefined && value !== '', `set ${key}`);
}

const { gateway, rootTopic, port, baud, address } = config;
const boot = randomBytes(8).toString('hex');
const topic = kind => `${rootTopic}/v1/gateways/${gateway}/${kind}`;
const caFile = readFileSync(join(__dirname, 'tls', 'ca.crt'));
const envelope = seq => ({
  schema_version: 1, message_id: `${gateway}:${boot}:${seq}`, source_id: gateway,
  boot_id: boot, seq, timestamp_ms: null, uptime_ms: seq * 200, clock_synced: false,
});
const status = seq => ({
  ...envelope(seq), online: true, wifi_rssi: null, free_heap: 50000,
  firmware_version: process.env.FIRMWARE_VERSION ?? 'synthetic',
  profile_version: config.profileVersion, read_failures: 0,
  cache_depth: 0, dropped_samples: 0, reset_reason: 'POWERON',
  queue_depth: 0, queue_oldest_age_ms: 0, devices: [],
});
const sample = (seq, replayed = false) => ({
  ...envelope(seq),
  device_id: `${gateway}/modbus/${port}/${baud}/${address}`,
  bus: { port, connector: 'J11', baudrate: baud, address },
  profile_id: config.profileId, profile_version: config.profileVersion,
  sample_interval_ms: 200, actual_interval_ms: 200, schedule_lag_ms: 0,
  registers: [556, 234],
  values: { temperature: 23.4, humidity: 55.6 },
  quality: { temperature: 'good', humidity: 'good' }, replayed,
});

async function main() {
  const client = await connectAsync(`mqtts://${config.brokerHost}:8883`, {
    protocolVersion: 5, clientId: `synthetic-${boot}`, connectTimeout: 5000,
    reconnectPeriod: 0, ca: caFile, username: config.username, password: config.password,
  });
  const send = (kind, body) => client.publishAsync(topic(kind), JSON.stringify(body), { qos: 1 });
  let timer;
  try {
    await client.subscribeAsync(topic('commands'), { qos: 1 });
    const challenge = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('request_status timed out')), 8000);
      client.once('message', (route, payload) => {
        try {
          assert.equal(route, topic('commands'));
          const command = JSON.parse(payload);
          assert.equal(command.command, 'request_status');
          assert.equal(command.target_id, gateway);
          resolve(command.command_id);
        } catch (error) { reject(error); }
      });
    });
    const [commandId] = await Promise.all([challenge, send('status', status(1))]);
    await send('status', { ...status(2), reply_to: commandId });
    for (let iteration = 0; iteration < 3; iteration += 1) await send('telemetry', sample(3));
    await send('telemetry', sample(5));
    await send('telemetry', sample(4, true));
    console.log(`synthetic boot_id=${boot}`);
  } finally {
    clearTimeout(timer);
    await client.endAsync(true);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
```

运行前用交互式读取密码，避免把密码放进命令行或 shell 历史：

```bash
LAB="<lab-dir>"
export MQTT_BROKER_HOST="<broker-host>"
export GATEWAY_ID="<gateway-id>"
export MQTT_ROOT_TOPIC="<root-topic>"
export GATEWAY_MQTT_USERNAME="<gateway-mqtt-username>"
export MODBUS_PORT="<port>"
export MODBUS_BAUD="<baud>"
export MODBUS_ADDRESS="<address>"
export PROFILE_ID="<profile-id>"
export PROFILE_VERSION="<profile-version>"
read -r -s GATEWAY_MQTT_PASSWORD
export GATEWAY_MQTT_PASSWORD
NODE_PATH="$LAB/mqtt-deps/node_modules" node "$LAB/synthetic-gateway.cjs"
unset GATEWAY_MQTT_PASSWORD
```

在 VM-B 用脚本输出的 boot ID 替换 `<boot-id>`，只读查询 SQLite：

```bash
LAB="<lab-dir>"
GATEWAY_ID="<gateway-id>"
DEVICE_ID="$GATEWAY_ID/modbus/<port>/<baud>/<address>"
sqlite3 -readonly "$LAB/home.sqlite3" \
  "SELECT seq,replayed FROM telemetry_messages WHERE boot_id='<boot-id>' ORDER BY seq;"
sqlite3 -readonly "$LAB/home.sqlite3" \
  "SELECT seq FROM device_latest WHERE device_id='$DEVICE_ID';"
```

预期 `telemetry_messages` 为三行 `3|0`、`4|1`、`5|0`：seq 3 三次投递只落一行，seq 4 是历史补发。预期 `device_latest` 为 5：同 boot 序号递增才提升，补发不提升。PUBACK 只证明 Broker 收到，SQLite 查询才是入库证据。

### 断线与恢复

1. 停掉 VM-C 的 `mosquitto`，期间反复请求 VM-A 健康代理和 VM-B `/healthz`；OTA/HTTPS 应保持可用。
2. Broker 停机时再运行合成脚本，预期连接失败、退出码非 0，记录为 negative 证据。
3. 重启 Broker 后用新 boot ID 再跑一次，确认新 boot 遥测能入库。以上全部标注 `synthetic`。

## 6. 无硬件工作队列

| 优先级 | 工作 | 可交付结果 | 证据 |
| --- | --- | --- | --- |
| P0 | 基线测试 | 提交号、Node 版本、typecheck/build/test/test:dist、OTA demo/test/typecheck、模拟器测试的命令与退出码。 | `software` |
| P0 | 三 VM 链路 | 前端、后端、Broker 健康检查；boot 挑战与回包；QoS1 去重、补发、latest 提升的 SQLite 输出。 | `synthetic` |
| P1 | A05 失败回归 | 复跑 monitor-server 与 contracts 套件，确认同消息 ID/哈希冲突、retained、无权威 boot、乱序、失败重试、`replayed` 粘性和 `device_latest` 不提升；再记录 Broker 断线恢复。 | `software` + `synthetic` |
| P1 | 看板与观测 | 基于 `device_latest` 和历史表实现只读展示，核对单位、最后更新时间、陈旧状态、缺测、补发和后端/Broker 故障态。 | `software` + `synthetic` |
| P1 | A07 软件检查 | 复跑命令与网关主机测试，覆盖过期、旧 boot、旧配置、无可信时间、retained 和 QoS1 时序；不得写成设备已执行。 | `software` |
| P1 | A22 主机性能场景 | 复跑采集、投递、队列、发送泵和管线主机测试；如新增场景，只建模 500 ms 心跳、慢端点、队列满载、实时优先、拥塞和断线补发。 | `software` |
| P2 | 文档与发布准备 | 复核链接、编码、安全边界、固件构建事实和 OTA 三阶段语义；完成回环发布/激活检查与 GitCode 发布前 diff 检查。 | `software` |

### A05 回归入口

```bash
env -u NODE_PATH npm test -w @revc/monitor-server
env -u NODE_PATH npm test -w @revc/contracts
```

重点关注 `telemetry-store`、`telemetry-ingress`、`gateway-boot-authority`、`gateway-mqtt-session`、`gateway-mqtt-runtime` 与共享契约测试。失败时保留复测记录，不要只记录最终通过结果。

### 固件主机测试入口

M0 便携核心与 CRC/帧向量：

```powershell
powershell -NoProfile -File firmware/c3/host_tests/run_host_tests.ps1
```

M1 各套件在 Visual Studio x64 Developer Command Prompt 中逐条执行，均应返回 0：

```bat
firmware\c3\host_tests\run_modbus_w2.cmd
firmware\c3\host_tests\run_w3.cmd
firmware\c3\host_tests\telemetry_json\run.cmd
firmware\c3\host_tests\telemetry_capture\run.cmd
firmware\c3\host_tests\telemetry_delivery\run.cmd
firmware\c3\host_tests\telemetry_pipeline\run.cmd
firmware\c3\host_tests\gateway_status_wire\run.cmd
firmware\c3\host_tests\gateway_send_pump\run.cmd
firmware\c3\host_tests\gateway_mqtt_runtime\run.cmd
```

这些入口只编译并运行便携 C17 代码，不产生实机证据。ESP-IDF 目标构建也只算构建验证；当前构建口径见 [固件构建与测试](firmware.md)。

## 7. 发布与文档准备

OTA 软件侧先做回环与 dry-run：

```bash
npm run ota:help
npm run ota:demo
npm run ota -- pack --dry-run --image <app.bin> --release-id <release-id> \
  --version <semver> --chip esp32c3 --board-id <board-id> \
  --partition-layout <layout>
```

分清三个阶段：`publish` 只是入库存储，`activate` 只移动 active 指针，设备真正升级以设备上报 `applied` 为准。居家没有设备，OTA 证据最多到 `activate` 后的 `status` 查询。完整 CLI 见 [OTA CLI](ota-cli.md)。

推送 GitCode 前完成：

```bash
npm run typecheck
npm run build
env -u NODE_PATH npm test
git diff --check
git status --short
```

再人工复核 diff：不得加入 token、密码、私钥、真实主题、原始数据库或 NVS 转储、设备备份、原始日志、本机 IP、`.dev` 或编排内部路径。公共文档只保留相对文档链接和示例占位符。本项目历史远端包含敏感形态证据，不能向旧远端追加提交；发布应从允许列表干净导出到新的私有 GitCode 仓库，导出树内重新初始化 Git、创建初始提交并复跑软件矩阵后再推送。

## 8. 证据记录

证据保存在 VM 内的 `<lab-dir>/evidence/<YYYYMMDD>-<slug>/`，默认不进仓库。需要共享时先整理为脱敏摘要，再由项目负责人决定归档位置；不要复制原始日志、数据库、证书、私钥、密码文件或设备备份。

模板：

```markdown
# <YYYY-MM-DD> <slug> 居家软件证据

- 分类：software | synthetic
- 提交：`git rev-parse --short HEAD` = <commit>；分支 <branch>
- 环境：VM 角色、OS、Node、编译器、Mosquitto、SQLite 版本
- 场景：目的与预期
- 命令与退出码：逐条记录，包含失败与复测
- 预期 vs 实际：逐项对照
- 产物：boot ID、只读 SQL 输出、脱敏摘要文件名
- 结论与遗留：通过项、失败项、未覆盖项
- 声明：本记录不构成 A01/A02/A03/A05/A07/A22 实机验收。
```

## 9. 实机交接

拿到 C3、RS485 传感器和正式环境后，按顺序接续：

1. 核对当前 2 VM 登录、主机密钥、服务版本、证书、ACL 和网关登记；不要把居家实验身份混入正式配置。
2. 按 [双 VM 部署与恢复](deployment.md) 完成 `npm ci → typecheck → build → test → test:dist`，备份并验证后再切换。
3. 经授权发布、激活新候选，并回归 O03/O04/O05：下载、断电回滚、坏镜像拒绝和设备 `applied` 补报。
4. 完成五只传感器铭牌、接线、供电、地址、量程和编码确认，覆盖 A01/A02/A03。
5. A05 用正式 Broker 与真实 C3 复测持续新鲜度、队列/缓存压力和 `device_latest`；单次快照不足以关闭。
6. A07 在设备端验证开启类命令对旧 boot、旧配置、过期与无可信时间拒绝。
7. A22 实测 500 ms 心跳、读取到入队 ≤20 ms、RS485 占用、慢端点隔离、拥塞与断线恢复。
8. 实机证据更新到 [项目总结与验收](project-status.md) 后，才能把对应待现场项改为通过。
