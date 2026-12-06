# 五端点 Modbus RTU 模拟器（M1-W2）

语言：**中文** | [English](./README.en.md)

零依赖 Node ES 模块。按[项目设计文档](../../docs/项目设计文档.md)第 4.3 节和第 5 节，
在主机侧模拟 RevC 网关 J9/J11 上的五个 Modbus RTU 端点：输入一个 RTU 请求帧和显式的
端口与波特率，返回模拟应答字节与**确定性的虚拟时间延迟元数据**。不做任何串口 I/O、
网络、硬件访问、真实等待或寄存器写入。

相关文档：[项目设计文档](../../docs/项目设计文档.md) · [文档索引](../../docs/README.md)。当前版本保持 2026-11-27 发布基线不变；本模块验证仅代表合成帧级回归，不替代实机 RS485 验收。

## 五端点目录（默认，全部 9600 8N1）

| id | 端口 | 波特率 | 地址 | 驱动 | 寄存器窗口 | 合成原始值（含义） | 首字节延迟 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| light-1 | J9 | 9600 | 1 | mt_light | FC03 0x000A×1字；FC42 0x0044/0x0045 | 300（量程 0x31：驱动侧×10=3000 lx）；修正 1200 | 5 ms |
| light-2 | J9 | 9600 | 3 | mt_light | 同上 | 3600（量程 0x30：=3600 lx）；修正 650 | 9 ms |
| air-th | J11 | 9600 | 2 | tastek_th | FC03 0x0000×2字 | 湿度 610（61.0 %RH）、温度 257（25.7 ℃） | 4 ms |
| co2-1 | J11 | 9600 | 1 | co2_u16_candidate | FC03 0x0000×1字 | 775 ppm | 16 ms |
| soil-th | J11 | 9600 | 4 | mt40_soil_candidate | FC03 0x0002×2字 | 水分 450（45.0 %）、温度 −123（−12.3 ℃，int16 负温夹具） | 22 ms |

- 两个光照端点参数互相独立：量程一个 0x30、一个 0x31，修正 1200 与 650（均在 500–1500 内）。
- 模拟器**只返回原始字**，绝不自动乘量程倍率，也绝不把修正值乘进读数；换算属于驱动（C 编解码器）职责。
- 帧格式：线上零基寄存器地址、大端字、CRC 低字节在前（init 0xFFFF，poly 0xA001）；8N1 每字符 10 bit。

固件集成测试可复用合成帧和虚拟时序。现场还需分别检查实际接线、总线时序和读数换算。 [遥测与数据流](../../docs/architecture.md#遥测与数据存储)

## API

```js
import { createSimulator, fromHex, toHex } from './tools/modbus-simulator/index.mjs';

const sim = createSimulator();
const result = sim.respond({ port: 'J11', baudrate: 9600, request: fromHex('02 03 00 00 00 02 C4 38') });
if (result.status === 'ok') {
  console.log(toHex(result.response)); // '02 03 04 02 62 01 01 A9 05'
  console.log(result.delayMs, result.completeMs); // 4, 4 + 9*10*1000/9600
}
```

故障注入与调参：

```js
const sim = createSimulator({
  endpoints: {
    'co2-1':  { fault: 'silent' },                       // 不应答
    'light-1': { fault: 'bad-crc' },                     // 应答 CRC 低字节按 XOR 0xFF 破坏
    'air-th':  { fault: 'short' },                       // 应答截掉末 3 字节
    'soil-th': { fault: 'exception', exceptionCode: 4 }, // 合法异常帧 04（默认），code 1..127
    'light-2': { timing: 'slow' },                       // 180 ms（有界慢端点）
  },
});

const simLate = createSimulator({
  endpoints: {
    'co2-1': { timing: 'late' },                                    // 420 ms 首字节：整帧必超 300 ms 完整响应期限，标记 late
    'light-2': { timing: 250 },                                     // 自定义 ms，钳位 0..2000
    'air-th': { values: { humidityTenths: 3700 } },                 // 370.0 %RH 超保护范围夹具
    'soil-th': { values: { temperatureTenthsCelsius: -1050 } },     // -105.0 ℃ 超土壤保护范围夹具
  },
});
```

`respond({ port, baudrate, request })` 返回：

| 字段 | 含义 |
| --- | --- |
| `status` | `'ok'`（有应答字节）或 `'no-response'`（总线静默） |
| `reason` | `null`；静默原因：`request-too-short`/`bad-request-crc`/`no-endpoint`/`unsupported-frame-length`/`silent-fault` |
| `response` | `Uint8Array` 应答帧或 `null` |
| `delayMs` / `completeMs` | 确定性虚拟时间：首字节延迟 / 首字节+整帧传输（`bytes×10×1000/baud`），静默为 `null`，不做真实等待 |
| `slow` / `late` | `slow`：首字节 `delayMs ≥ 100 ms`；`late`：整帧 `completeMs > 300 ms`（设计 5.1 完整响应期限；首字节早于期限但整帧未完成的仍算 late，恰等于期限不算） |
| `boundedMaxMs` | 延迟上界 2000 ms（设计 5.1 可配上限） |
| `endpoint` | `{ id, driver }` 或 `null`（未命中端点） |
| `fault` / `timing` | 本次端点生效的配置 |
| `exception` | `{ functionCode, code }` 或 `null`（异常帧元数据） |
| `echo` | `{ port, baudrate, address }` 回显请求寻址 |
| `synthetic` | 恒为 `true`：合成数据标记，绝不代表实机确认 |

其他导出：`crc16(bytes)`、`appendCrc(payload)`、`verifyCrc(frame)`、`charTimeMs(baud)`、
`fromHex(str)`、`toHex(bytes)`、`DEFAULT_ENDPOINTS`（冻结目录）、常量
`DEFAULT_RESPONSE_TIMEOUT_MS=300`（完整响应期限）、`MAX_FIRST_BYTE_MS=2000`、
`SLOW_FIRST_BYTE_MS=180`、`LATE_FIRST_BYTE_MS=420`、`SLOW_MARK_MS=100`、`BITS_PER_CHAR=10`。

`values` 键（按驱动，配置时强校验、非法即抛错）：

- mt_light：`measurement`(0..65535，0xFFFF 即设计规定的无效标记)、`range`(仅 0x30/0x31)、`correction`(500..1500)
- tastek_th：`humidityTenths`、`temperatureTenthsCelsius`(int16 −32768..32767)
- co2_u16_candidate：`ppm`(0..65535)
- mt40_soil_candidate：`moistureTenths`、`temperatureTenthsCelsius`

## 行为规则（确定性）

1. 请求不足 4 字节 → `request-too-short`；CRC 错 → `bad-request-crc`：均为静默，不产生任何应答字节。
2. 按 `port + baudrate + 地址` 选设备；未命中（错误端口/波特率/地址、未知端口如 J7、小写 `j9`、广播地址 0）→ 静默 `no-endpoint`。设备选择先于长度校验。
3. 命中端点后请求长度必须恰为 8（FC03 与 FC42 请求的唯一合法长度），否则静默 `unsupported-frame-length`。
4. FC03 只接受设计冻结的精确窗口（起点+字数完全匹配）；其他 → 异常 02；count 0 或 >125 → 异常 03。
5. FC42 仅 mt_light 实现：reg ∈ {0x0044, 0x0045} 且 count=1 才回参数帧（`addr 42 regHi regLo valueHi valueLo crc`，无字节数域）；count≠1 → 异常 03；其他 reg → 异常 02；非 mt_light → 异常 01。
6. 写功能（FC05/FC06 等 8 字节帧）→ 异常 01，无数据域；更长的写帧（如 FC10）静默。模拟器无任何可变寄存器状态，重复读取永远同值。
7. `fault: 'exception'` 优先于协议分支；`bad-crc`/`short` 在成帧后确定性变形。
8. 迟到判定按整帧：`completeMs > 300 ms`（设计 5.1 完整响应期限）才置 `late`；`slow` 仍按首字节 `delayMs ≥ 100 ms`。
9. 同输入必同输出：无随机数、无时钟、无环境依赖。

## 总线帧向量与独立验证

- `vectors.json` 冻结全部期望帧：7 条请求向量逐字节取自设计文档 5.3 节（独立总线帧向量），
  应答帧为按设计 CRC 预计算后固定的完整字节序列——测试对照固定字节，而不是用同一实现往返自证。
- `crc.test.mjs` 另用 MSB 先行、反射多项式 0x8005 的第二套独立 CRC 算法交叉验证全部夹具帧
  与 500 组确定性扫掠样本，并含一条第三方公开向量（`01 04 02 FF FF B8 80`）。
- `simulator.test.mjs` 覆盖：五端点正常读、FC42 双光照参数独立且不乘倍率、地址 1 在 J9/J11
  的通道隔离、异常帧、坏 CRC/短帧/错长度/错端口/错波特率/写请求、silent/bad-crc/short/exception
  故障注入、慢/迟到延迟元数据、重复同值、负温与超范围夹具解码（含保护范围判断）、目录与配置校验。

## 限制与红线

- 本模拟器输出**全部为合成数据**（`synthetic: true`），只用于主机侧可重复测试，不得替代真实传感器
  验收或宣称硬件确认；candidate 驱动语义（CO₂、土壤）在实机确认前保持 candidate。
- 只在帧级工作：不解码物理量、不执行保护范围裁决（测试中的解码仅为夹具断证）；解码与保护范围归
  C 驱动/编解码器（W2-C）。帧级语义见上表"合成原始值"。
- 无需访问串口、网络、外部服务或硬件，无真实睡眠；延迟只是元数据，由调用方在虚拟时间轴上解释。
- 仅建模 J9/J11 @9600 8N1 的五个设计端点；无扫描、改址、寄存器写入能力。
- 零 npm 依赖，仅 Node 内置模块；不新增 package/lock 清单。

## 运行测试

```sh
node --test "tools/modbus-simulator/*.test.mjs"
```

从仓库根目录运行。项目使用 Node.js 22.20.0 或更高版本。本机用 v26.2.0 验证，22 个测试全部通过。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
