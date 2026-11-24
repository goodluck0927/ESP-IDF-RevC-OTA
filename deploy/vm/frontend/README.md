# 虚拟机轻量前端状态页

语言：**中文** | [English](./README.en.md)

本模块提供可选的 VM 轻量状态页和后端健康代理。它只返回静态页面、样式、脚本和 `GET /api/backend-health`，适合部署前检查或最小状态面板。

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
python3 deploy/vm/frontend/serve.py \
  --listen <frontend-bind-address> \
  --port 8080 \
  --backend-host <backend-host> \
  --backend-port 8433 \
  --ca /secure/path/ca.crt
```

所有参数均为占位符。服务只向指定后端的 HTTPS `/healthz` 发起请求，使用显式 CA 验证 TLS，超时为 2 秒。

## 响应

| 路径 | 成功 | 失败 |
| --- | --- | --- |
| `/`、`/style.css`、`/status.js` | 200 静态资源 | 404 |
| `/api/backend-health` | 200 `{"status":"ok"}` | 503 `{"status":"unavailable"}` |

响应带 `no-store`、`nosniff` 和严格 CSP。服务不记录请求正文，不代理任意路径，不接受上传或命令。

## 部署建议

- 在 VM 上使用 systemd 或其他受控进程管理器运行 `serve.py`。
- 监听地址只开放到需要的网络接口，防火墙仅放行前端端口。
- CA 文件放在受限权限目录，不提交仓库。
- 验证后端停止时返回 503、后端恢复时返回 200，并检查页面资源均返回 200。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../../LICENSE)。
