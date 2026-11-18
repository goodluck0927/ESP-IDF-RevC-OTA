# 双 VM 部署与恢复

| 机器 | 职责 | 入口 |
| --- | --- | --- |
| VM-A | 前端状态页。向 VM-B 转发单个健康检查。 | `/`、`/api/backend-health` |
| VM-B | 云端 HTTPS 后端，管理 OTA 发布、激活、设备 API 和 SQLite。可接入 MQTT 5 Broker 处理遥测。 | `/healthz`、设备及管理 API |

部署地址、凭据、真实 MQTT 主题和设备登记存放在本地运行配置。当前部署验证和待切换版本见 [项目总结](project-status.md)。

## VM-B 后端

1. 恢复部署账户登录并核对主机密钥。准备新的发布目录，以及与运行时 Node 版本匹配的原生 SQLite 模块。项目要求 Node `>=22.20.0`，见根 `package.json`。
2. 在发布目录运行 `npm ci`、`npm run typecheck`、`npm run build`、`npm test` 和 `npm run test:dist -w @revc/monitor-server`。在新 Linux 运行时执行回归和冒烟后再切换服务。
3. 使用受限权限的运行目录。`server.json` 必填 `db_path`、`artifact_dir`、`service_token_file`、`devices_file`、`listen_host`、`listen_port`、`public_url`。直接提供 HTTPS 时配对设置 `tls_cert_file` 和 `tls_key_file`，文件路径使用绝对路径。服务由 `npm run start:ota -- --config /etc/revc-ota/server.json` 启动。
4. MQTT 启用时，在运行目录之外的独立依赖前缀安装固定版本 `mqtt@5.16.1`，让服务环境的 `NODE_PATH` 指向该前缀的 `node_modules`。通过绝对路径 `mqtt_config_file` 接入配置。必填 `broker_url`（`mqtts`）、`client_id`、`root`、`ca_file`、`gateways`，认证使用 `username` 与 `password_file` 或 `client_cert_file` 与 `client_key_file` 中的一组。先核对 TLS 主机名、CA、精确主题 ACL、设备登记和允许采样档案。普通 OTA 服务可省略 `mqtt_config_file`。
5. 先用 一致的 SQLite 快照（通过备份 API 或停机备份）保存数据库，保留配置、固件产物目录与上一发布目录。切换 systemd 单元后核对新进程工作目录、HTTPS 健康接口 200、未认证的 `/device/v1/ota/manifest` 返回 401、VM-A 健康代理 200。后端上线后再启用新版固件心跳。

延续部署时复用原运行目录和设备登记。迁移到新 VM 时保存匹配的 SQLite、固件产物、设备登记和 TLS 材料，并核验稳定的 HTTPS 地址与设备信任链。全新运行时需要按原有维护流程重新登记，发布及激活通过 [OTA CLI](ota-cli.md) 完成。

回退时先恢复上一发布目录对应的单元和配置。检查旧后端对当前 SQLite schema 的兼容性，必要时使用对应快照恢复，并记录切换窗口内新增写入。备份与运行日志保存在受限位置。

## VM-A 状态页

运行 `deploy/vm/frontend/serve.py`。传入 VM-A 的监听地址和 VM-B 证书中的主机名。样例地址需按现场配置替换。

```sh
python3 deploy/vm/frontend/serve.py --listen 127.0.0.1 --port 8080 \
  --backend-host ota.example.com --backend-port 8433 --ca /etc/revc-ota/ca.pem
```

状态页显示后端健康状态，页面及 `/api/backend-health` 均应返回 200。后端健康请求失败时，健康代理返回 503。VM-A 需要能解析并访问与证书匹配的 VM-B 主机名。
