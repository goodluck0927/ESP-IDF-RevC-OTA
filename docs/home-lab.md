# RevC 居家工作手册

在家用多台 Ubuntu VM 继续 RevC。建议先跑通独立测试环境，再做 MQTT 入库、断线恢复和前端监控。起点是 GitCode 上的 M1 提交 `dda5467`，当时 M0 已完成实机验收，M1 已完成主机回归和本地 MQTT 联调。项目进度及实机记录见 [项目总结与验收](project-status.md)。

## 三台 VM 的分工

| VM | 职责 | 居家测试地址 |
| --- | --- | --- |
| VM-A | 前端状态页和健康代理 | `http://frontend.revc.test:8080` |
| VM-B | Node.js 后端、HTTPS、SQLite 和 OTA 测试服务 | `https://backend.revc.test:8433` |
| VM-C | Mosquitto MQTT 5 Broker 和合成网关。网关通过 Node.js 脚本模拟 | `mqtts://broker.revc.test:8883` |

让三台 VM 加入同一个宿主机专用虚拟网络。下载安装依赖时可额外接 NAT 网卡。将实际实验网卡 IP 与对应的 `.test` 主机名填入三台 VM 的 `/etc/hosts`，用 `getent hosts` 核对解析。页面可在 VM-A 内访问，也可从宿主机访问 VM-A 的实验网卡 IP。确认 8080、8433、8883 只在实验网卡上监听。每台 VM 的实验文件统一放在 `~/revc-lab`，使用独立 SQLite、测试证书和测试设备身份。

## 1. 先建立软件基线

在 VM-B 用 Linux 本地文件系统克隆项目。选择满足仓库 `engines` 的 Node.js 版本，最低为 `22.20.0`。准备 Git、Python 3、OpenSSL、curl、SQLite CLI。若 `npm ci` 需要编译 SQLite 原生模块，再安装 C/C++ 编译工具链，并用同一个 Node 版本安装和运行。GitCode 权限沿用你自己的账号。

```bash
mkdir -p "$HOME/revc-lab"
cd "$HOME/revc-lab"
git clone https://gitcode.com/goodluck0927/ESP-IDF-RevC-OTA.git source
cd source
git switch -c home-lab
node --version
npm ci
npm run typecheck
npm run build
env -u NODE_PATH npm test
npm run test:dist -w @revc/monitor-server
npm run ota:demo
node --test tools/modbus-simulator/*.test.mjs
```

`ota:demo` 自行启动回环测试服务，演练打包、上传、激活、同 ID 重试和查询。CAS 冲突分支预期退出码为 3，整套演练预期退出码为 0。记录 `git rev-parse --short HEAD`、Node 版本和各套件结果。后端常规测试使用干净的 `NODE_PATH`，因为其中有外部 MQTT 包缺失时的拒绝测试。

## 2. 启动三台 VM 的测试链路

### VM-C 生成实验 TLS 证书并启动 Broker

准备 OpenSSL、Mosquitto、Node.js 和 npm。在 VM-C 执行以下命令。证书有效期为 7 天，过期后重新生成并分发。两个 MQTT 客户端使用独立证书，由 Broker 将证书 CN 映射为 ACL 用户名。

```bash
umask 077
LAB="$HOME/revc-lab"
TLS="$LAB/tls"
mkdir -p "$TLS"
cd "$TLS"
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -sha256 \
  -subj '/CN=RevC Home Lab CA' -keyout ca.key -out ca.crt \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign'

issue_cert() {
  local name="$1" usage="$2" dns="${3:-}"
  openssl req -new -newkey rsa:2048 -nodes -sha256 \
    -subj "/CN=$name" -keyout "$name.key" -out "$name.csr" || return
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=%s\n' "$usage" > "$name.ext"
  if [ -n "$dns" ]; then printf 'subjectAltName=DNS:%s\n' "$dns" >> "$name.ext"; fi
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key \
    -CAcreateserial -days 7 -sha256 -extfile "$name.ext" -out "$name.crt"
}
issue_cert broker serverAuth broker.revc.test
issue_cert backend-https serverAuth backend.revc.test
issue_cert backend-mqtt clientAuth
issue_cert gateway-mqtt clientAuth

BROKER_IP=$(getent ahostsv4 broker.revc.test | awk 'NR==1 {print $1}')
cat > "$LAB/mosquitto.conf" <<EOF
listener 8883 $BROKER_IP
allow_anonymous false
cafile $TLS/ca.crt
certfile $TLS/broker.crt
keyfile $TLS/broker.key
require_certificate true
use_identity_as_username true
acl_file $LAB/mqtt.acl
persistence false
EOF
cat > "$LAB/mqtt.acl" <<'EOF'
user backend-mqtt
topic read revc-lab/v1/gateways/lab-gw/status
topic read revc-lab/v1/gateways/lab-gw/telemetry
topic write revc-lab/v1/gateways/lab-gw/commands
user gateway-mqtt
topic read revc-lab/v1/gateways/lab-gw/commands
topic write revc-lab/v1/gateways/lab-gw/status
topic write revc-lab/v1/gateways/lab-gw/telemetry
EOF
mosquitto -c "$LAB/mosquitto.conf" -v
```

通过实验网内的 SSH/SCP 分发证书。VM-A 只需要 `ca.crt`。VM-B 需要 `ca.crt`、`backend-https.crt`、`backend-https.key`、`backend-mqtt.crt` 和 `backend-mqtt.key`。都放在各自的 `~/revc-lab/tls/`。CA 私钥和其他服务的私钥保留在 VM-C。到期、域名不匹配或 ACL 拒绝时，优先查证书 SAN、虚拟网 IP、证书 CN 和主题拼写。

### VM-B 启用 HTTPS 和 MQTT 入库

在 VM-B 仓库根目录执行。`mqtt@5.16.1` 是当前后端要求的运行时版本，安装到独立目录。

```bash
umask 077
LAB="$HOME/revc-lab"
BACKEND_IP=$(getent ahostsv4 backend.revc.test | awk 'NR==1 {print $1}')
mkdir -p "$LAB/artifacts" "$LAB/mqtt-deps"
npm install --prefix "$LAB/mqtt-deps" --no-save mqtt@5.16.1
openssl rand -hex 32 > "$LAB/service.token"
printf '%s\n' '{"registry":[]}' > "$LAB/devices.json"
cat > "$LAB/mqtt.json" <<EOF
{
  "broker_url": "mqtts://broker.revc.test:8883",
  "client_id": "revc-home-backend",
  "root": "revc-lab",
  "ca_file": "$LAB/tls/ca.crt",
  "client_cert_file": "$LAB/tls/backend-mqtt.crt",
  "client_key_file": "$LAB/tls/backend-mqtt.key",
  "gateways": [{"gateway_id":"lab-gw", "enrollments":[{
    "gateway_id":"lab-gw", "device_id":"lab-gw/modbus/3/9600/2",
    "profile_id":"tastek_th", "profile_version":"1.0.0",
    "accepted_interval_ms":200, "status":"accepted"
  }]}]
}
EOF
cat > "$LAB/server.json" <<EOF
{
  "db_path":"$LAB/revc-lab.sqlite3", "artifact_dir":"$LAB/artifacts",
  "service_token_file":"$LAB/service.token", "devices_file":"$LAB/devices.json",
  "listen_host":"$BACKEND_IP", "listen_port":8433,
  "public_url":"https://backend.revc.test:8433",
  "tls_cert_file":"$LAB/tls/backend-https.crt", "tls_key_file":"$LAB/tls/backend-https.key",
  "mqtt_config_file":"$LAB/mqtt.json"
}
EOF
NODE_PATH="$LAB/mqtt-deps/node_modules" npm run start:ota -- --config "$LAB/server.json"
```

### VM-A 启动前端并核对状态

在 VM-A 克隆同一提交，或复制 `deploy/vm/frontend/`。将终端切换到包含 `deploy/` 的目录，然后执行以下命令。

```bash
LAB="$HOME/revc-lab"
FRONTEND_IP=$(getent ahostsv4 frontend.revc.test | awk 'NR==1 {print $1}')
curl -fsS --cacert "$LAB/tls/ca.crt" https://backend.revc.test:8433/healthz
curl -sS --cacert "$LAB/tls/ca.crt" -o /dev/null -w '%{http_code}\n' \
  https://backend.revc.test:8433/device/v1/ota/manifest
python3 deploy/vm/frontend/serve.py --listen "$FRONTEND_IP" --port 8080 \
  --backend-host backend.revc.test --backend-port 8433 --ca "$LAB/tls/ca.crt"
```

第二个 `curl` 应返回 `401`。另开终端，执行 `curl -fsS http://frontend.revc.test:8080/ -o /dev/null` 和 `curl -fsS http://frontend.revc.test:8080/api/backend-health`。两者应返回 `200`，代理应显示 `{"status":"ok"}`。当前页面提供后端健康状态和计划采集点。

## 3. 用合成网关验收入库

在 VM-C 将以下脚本保存为 `~/revc-lab/synthetic-gateway.cjs`。脚本订阅 `commands`，发送上线状态并响应新的 `request_status`，然后用 QoS 1 投递合成数据。每次运行使用新的 boot ID，便于在 SQLite 中定位本次结果。

```javascript
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { connectAsync } = require('mqtt');

const gateway = 'lab-gw';
const boot = randomBytes(8).toString('hex');
const topic = kind => `revc-lab/v1/gateways/${gateway}/${kind}`;
const tls = name => readFileSync(join(__dirname, 'tls', name));
const envelope = seq => ({
  schema_version: 1, message_id: `${gateway}:${boot}:${seq}`, source_id: gateway,
  boot_id: boot, seq, timestamp_ms: null, uptime_ms: seq * 200, clock_synced: false,
});
const status = seq => ({
  ...envelope(seq), online: true, wifi_rssi: null, free_heap: 50000,
  firmware_version: '0.1.15', profile_version: '1.0.0', read_failures: 0,
  cache_depth: 0, dropped_samples: 0, reset_reason: 'POWERON',
  queue_depth: 0, queue_oldest_age_ms: 0, devices: [],
});
const sample = (seq, replayed = false) => ({
  ...envelope(seq), device_id: `${gateway}/modbus/3/9600/2`,
  bus: { port: 3, connector: 'J11', baudrate: 9600, address: 2 },
  profile_id: 'tastek_th', profile_version: '1.0.0', sample_interval_ms: 200,
  actual_interval_ms: 200, schedule_lag_ms: 0, registers: [556, 234],
  values: { temperature: 23.4, humidity: 55.6 },
  quality: { temperature: 'good', humidity: 'good' }, replayed,
});

async function main() {
  const client = await connectAsync('mqtts://broker.revc.test:8883', {
    protocolVersion: 5, clientId: `revc-home-${boot}`, connectTimeout: 5000,
    reconnectPeriod: 0, ca: tls('ca.crt'), cert: tls('gateway-mqtt.crt'),
    key: tls('gateway-mqtt.key'),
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
        } catch (err) { reject(err); }
      });
    });
    const [commandId] = await Promise.all([challenge, send('status', status(1))]);
    await send('status', { ...status(2), reply_to: commandId });
    for (let i = 0; i < 3; i++) await send('telemetry', sample(3));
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

```bash
LAB="$HOME/revc-lab"
npm install --prefix "$LAB/mqtt-deps" --no-save mqtt@5.16.1
NODE_PATH="$LAB/mqtt-deps/node_modules" node "$LAB/synthetic-gateway.cjs"
```

在 VM-B 等待后端处理，使用脚本输出的 boot ID 替换下面的 `BOOT_ID`。用只读模式核对结果。历史应为三行 `3|0`、`4|1`、`5|0`，其中 3 的三次发送只产生一行，4 是补发。`device_latest` 应返回 `5`。网关侧收到的 PUBACK 表示 Broker 已接收，SQLite 查询才是本项的入库证据。

```bash
sqlite3 -readonly "$HOME/revc-lab/revc-lab.sqlite3" \
  "SELECT seq,replayed FROM telemetry_messages WHERE boot_id='BOOT_ID' ORDER BY seq;"
sqlite3 -readonly "$HOME/revc-lab/revc-lab.sqlite3" \
  "SELECT seq FROM device_latest WHERE boot_id='BOOT_ID';"
```

## 居家任务清单

| 优先级 | 工作 | 可交付结果 |
| --- | --- | --- |
| P0 | 跑基线和三 VM 联调 | 记录提交号、测试结果、三个服务的检查结果、合成 boot ID 及两条 SQLite 查询结果。 |
| P1 | 补 A05 异常场景 | 用现有 `telemetry-store`、`telemetry-ingress`、`gateway-mqtt-runtime` 测试确认哈希冲突、retained、无权威 boot、乱序和失败重试。停启实验 Broker 后重复脚本，记录 HTTPS 连续可用及新 boot 能否恢复入库。 |
| P1 | 做第一版实时看板 | 基于 `device_latest` 实现只读查询和展示。用合成数据验证单位、最后更新时间、陈旧状态、缺测和历史补发行为。 |
| P2 | 推进 A07 和 A22 的软件部分 | 用测试时钟覆盖开启类命令在过期、旧 boot、旧配置及无可信时间时拒绝。用主机测试复验慢端点、队列满载、实时优先和断线补发。 |

将居家证据标记为 `software` 或 `synthetic`。每个场景记下提交号、命令、退出码、预期与实际结果，保留失败和复测记录。实机阶段接续 `0.1.15` 经授权的 OTA 安装与回归、五只传感器的接线和档案确认、真实 Broker 与 C3 联调、500 ms 心跳与读取到入队 ≤20 ms 测量，以及执行器安全验收。对应入口见 [固件构建与测试](firmware.md) 和 [双 VM 部署与恢复](deployment.md)。
