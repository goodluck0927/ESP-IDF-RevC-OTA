# 网页主机轻量状态页

语言：**中文** | [English](./README.en.md)

本模块提供可选的轻量状态页和后端健康代理。它只返回静态页面、样式、脚本和 `GET /api/backend-health`，适合部署前检查或最小状态面板。

相关文档：[项目使用说明书](../../../docs/项目使用说明书.md) · [部署说明书](../../../docs/部署说明书.md) · [项目设计文档](../../../docs/项目设计文档.md)

## 与主监控网页的关系

- 主监控台使用 `apps/monitor-web/dist` 和 nginx，提供登录、设备管理、规则链和 OTA 页面。
- 本模块不是主监控台，不接受登录、设备命令、规则或 OTA 上传。
- 如只需前后端健康检查，可单独运行本模块；如需完整业务，应部署 `apps/monitor-web`。

## 文件

| 文件 | 用途 |
| --- | --- |
| `index.html` | 状态页结构 |
| `style.css` | 页面样式 |
| `status.js` | 每次只请求 `/api/backend-health` |
| `serve.py` | 标准库 HTTP 服务与 HTTPS 健康代理 |

## 运行

```sh
python3 deploy/hosts/frontend/serve.py \
  --listen 127.0.0.1 \
  --port 8080 \
  --backend-host ota.example.invalid \
  --backend-port 8433 \
  --ca /secure/path/ota-ca.crt
```

从仓库根目录执行。将 `ota.example.invalid` 替换成 OTA 服务证书覆盖的主机名，填写实际端口和 CA 文件路径。在网页主机访问 `http://127.0.0.1:8080/`。代理以 HTTPS 请求 OTA 服务的 `/healthz`，预期返回 `200` 且 `data.status` 为 `ok`，超时为 2 秒。

## 响应

| 路径 | 成功 | 失败 |
| --- | --- | --- |
| `/`、`/style.css`、`/status.js` | 200 静态资源 | 404 |
| `/api/backend-health` | 200 `{"status":"ok"}` | 503 `{"status":"unavailable"}` |

响应带 `no-store`、`nosniff` 和严格 CSP。服务不记录请求正文，不代理任意路径，不接受上传或命令。

## 部署建议

- 在网页主机上使用 systemd 或其他受控进程管理器运行 `serve.py`。
- 监听地址只开放到需要的网络接口，防火墙仅放行前端端口。
- CA 文件放在受限权限目录，不提交仓库。
- 用 `curl -i http://127.0.0.1:8080/api/backend-health` 核对代理响应。在隔离的状态页实例中使用不可达的测试端点验证 `503`。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../../LICENSE)。
