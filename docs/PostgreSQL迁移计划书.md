# ESP-IDF-RevC-OTA PostgreSQL 迁移计划书

[English version](postgresql-migration-plan.en.md)

| 项目 | 内容 |
| --- | --- |
| 版本 | v1.2 · 2026-11-24 |
| 状态 | 本机开发库已切换，备份恢复演练完成，生产切换待验收 |
| 目标 | 将 `monitor-server` 的 SQLite 持久化迁移到 PostgreSQL，迁入现有记录并验证 OTA 和遥测行为 |
| 切换方式 | 单写入端，先用快照演练，再按实测时长安排维护窗口 |

## 本机实施记录

2026 年 11 月 24 日，本机 `monitor-server` 已切到 Windows 回环地址上的 PostgreSQL。最终 SQLite v2 快照和制品备份均已保存。源库 7 张业务表均为 0 行，导入时逐表核对行数和 SHA-256。独立的 PostgreSQL 演练库通过模拟发布、激活、镜像下载、回执去重和遥测入库验证。Ubuntu PostgreSQL 数据库主机的连接验证和真实设备验收待完成。

同日在隔离 PostgreSQL 18.7 实例完成备份恢复演练：SQLite 七表快照导入空库并接受新审计写入后，用 `pg_dump` 和 `pg_restore` 恢复到另一个空库，复核七表行数与审计序列，按第 5 节授权给运行角色，并以 `postgres_url_file` 生产配置启动成功。跨主机 TLS 和生产切换待真实环境验收。

在仓库根目录执行 `npm ci` 后，使用数据库所有者的私有连接文件将 SQLite 快照导入新建的测试空库。

```powershell
$revcSnapshot = (Resolve-Path -LiteralPath 'C:\revc-backup\ota-final.sqlite3' -ErrorAction Stop).Path
$revcOwnerUrl = (Resolve-Path -LiteralPath 'C:\revc-private\postgres-owner.url' -ErrorAction Stop).Path
node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs "$revcSnapshot" "$revcOwnerUrl"
if ($LASTEXITCODE -ne 0) { throw 'SQLite to PostgreSQL import failed' }
```

导入成功并按第 5.3 节授权后，再启动本机开发服务。

```powershell
$revcAppUrl = (Resolve-Path -LiteralPath 'C:\revc-private\postgres-app.url' -ErrorAction Stop).Path
$env:REVC_OTA_POSTGRES_URL_FILE = $revcAppUrl
try {
    npm run dev:ota
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL development server failed' }
} finally {
    Remove-Item Env:REVC_OTA_POSTGRES_URL_FILE
}
```

本机已有控制台配套的 OTA 启动命令为 `node --import tsx .dev/start-local-ota-web.mjs`。启动器读取已保存的存储后端设置，按需启动本机 PostgreSQL。原 SQLite 快照、制品备份、PostgreSQL 备份和校验报告均保存在 `.dev/local-web-runtime/postgres-migration/`。

在 PostgreSQL 接收新写入之前，回退时先停止 OTA 后端，再恢复 SQLite 启动配置。接收新写入后按第 5 节保全数据，并使用 PostgreSQL 备份恢复。

## 一分钟读懂迁移计划

SQLite 是现有服务本机的数据库文件。PostgreSQL 是计划引入的数据库服务。迁移沿用原有的网页和设备操作。运维人员先用备份演练，按演练结果确定维护窗口，再停写、搬数据、核对和切换。真实上线前要确认旧固件仍可下载、OTA 状态一致、实时和历史数据正常，并演练从 PostgreSQL 备份恢复服务。只有确认 PostgreSQL 尚未接收新写入时，才可恢复旧 SQLite 快照。

## 1. 迁移范围

`apps/monitor-server` 支持 SQLite 和 PostgreSQL 存储。SQLite 后端使用 `better-sqlite3`。部署模板的 `db_path` 为 `/var/lib/revc-ota/ota.sqlite3`，实施前在实际服务配置中确认生效路径和 schema 版本。仓库 schema v2 定义以下 7 张表。 [数据库实现](../apps/monitor-server/src/db.ts) · [部署模板](../config-templates/monitor-server.json)

| SQLite 表 | 迁移核对项 |
| --- | --- |
| `ota_releases` | 发布 ID、目标与版本唯一约束、manifest、大小、SHA-256 和制品路径 |
| `ota_active` | 每个芯片、板型、分区布局和制品类型组合的 active 指针及关联发布 |
| `ota_activations` | 激活 ID、请求哈希、处理结果及发布外键 |
| `ota_reports` | `(attempt_id, status)` 主键、报告内容和时间、终态与迟到进度 |
| `audits` | 原审计 ID、事件内容和时间，导入后校准 ID 序列 |
| `telemetry_messages` | `message_id`、采样哈希、源与 boot/seq 唯一约束、历史样本和时间索引 |
| `device_latest` | 逐设备核对当前样本、boot/seq、时间来源和质量字段 |

固件镜像由服务器的 `artifact_dir` 提供，切换时与数据库快照一起备份，按记录校验现有文件的 SHA-256、大小和下载权限。若制品目录随服务迁址，先验证路径映射和全部 active 制品。网页与控制后台分开部署时，浏览器继续通过现有代理访问服务，设备继续使用现有 HTTP 与 MQTT 契约。Web Console 的账号、规则、摄像头等存储按现有部署管理。 [部署说明书](部署说明书.md)

## 2. 后端改造

| 工作项 | 设计与验证要点 |
| --- | --- |
| 驱动和配置 | 使用 Node.js `pg` 连接池和参数化查询。迁移期允许按配置显式选择 SQLite 或 PostgreSQL，每个运行实例使用一个后端。通过后端受限配置注入连接信息，区分 schema 迁移角色与应用角色，跨主机连接校验 TLS。设置有界的连接池、连接与查询超时，提供数据库就绪状态，关停时先排空在途写入再释放连接。 |
| Schema 和类型 | 提交版本化 PostgreSQL DDL，保留主外键、唯一约束、必要索引和可空性。毫秒时间戳和长整数字段映射为 `BIGINT`。在驱动边界检查数值范围，按字段转换到现有 API 类型，禁止静默截断。首版继续用 `TEXT` 承载现有 JSON 文本，保留原始内容和现有哈希计算。布尔标记导入前校验 0/1，再按 schema 和 API 明确映射。 |
| 事务 | 将直接调用 SQLite 的代码改为异步存储方法。每个 PostgreSQL 事务使用同一连接执行 `BEGIN`、业务 SQL、`COMMIT` 或 `ROLLBACK`。事务级 advisory lock 串行化写事务，覆盖目标或采样键尚无记录时的首写。验收并发写入、事务回滚及请求端重试。 |
| OTA 发布、激活和报告 | 验证发布重试、同一版本争用、active 预期版本校验、activation ID 幂等、报告去重及终态。锁定或原子更新必须覆盖首次激活。用故障注入验证数据库与文件系统之间的补偿和核对，尤其是文件写入成功后提交结果未知的情况。 |
| MQTT 遥测 | 保留 QoS 1 手动 ACK。新样本的历史写入和最新状态更新在同一事务中执行，提交成功后才确认。数据库故障按可重投结果处理，保留同 ID 同内容、同 ID 异内容以及终态拒收的既有分类。验证补发或乱序样本无法错误覆盖最新状态，并测试在途处理、重连时的会话代际、网关 boot 权威状态变化和背压。 |

改造入口集中在 `db.ts`、`app.ts`、`start.ts`、`config.ts`、`releases.ts`、`activation.ts`、`device-api.ts`、`telemetry-store.ts` 和 MQTT 入库链路。 [后端源码](../apps/monitor-server/src/) · [MQTT 会话实现](../apps/monitor-server/src/gateway-mqtt-session.ts)

## 3. 数据迁移与校验

1. **盘点。** 记录实际 SQLite schema、每表行数、数据文件大小、遥测写入峰值、active 目标和制品占用。核实 PostgreSQL 部署位置、受支持的版本、可用磁盘及维护窗口。使用隔离实例和合成数据先验证导入程序，正式演练使用经过授权和脱敏的代表性快照或受限环境内的备份。
2. **生成一致快照。** 使用 SQLite 在线备份接口取得一致副本，并做完整性与外键检查。将原始快照、配置、制品目录和上一个可用发布归档并限制访问。最终备份在所有写入停稳后生成。
3. **导入。** 由导入器确认目标为专用 UTF-8 空库，在同一事务内应用版本化 DDL、读取只读快照并分批插入。先迁入 `ota_releases`，再迁入引用它的表及其他数据。保留 `device_latest` 和历史 ID，校准审计序列。导入器逐表按主键顺序核对行数和内容 SHA-256，再提交事务。失败后按第 5.2 节处理。
4. **核对。** 留存七张表的行数和内容 SHA-256 核对结果。导入器跨库计算校验和时使用相同的主键排序、字段顺序、空值表示和类型规范。逐兼容目标比对 active，逐设备核对 latest 对应样本。检查所有 active 制品的可读性、大小和 SHA-256，验证待续传或重试的关键记录。
5. **演练恢复。** 记录导入、索引构建、校验、应用启动和 MQTT 积压消化所需时间。用含切换后模拟写入的 PostgreSQL 备份在独立环境演练恢复。用实测结果确定维护窗口、恢复时间目标和可接受的数据缺口。

## 4. 切换步骤

1. 确认回归测试、快照导入、恢复演练和预计停机时间通过验收。确认 MQTT 使用的客户端 ID、持久会话及离线队列容量，核实 Broker、网关和设备的缓存、重试与过期行为。
2. 暂停管理员发布和激活，进入维护窗口。停止 SQLite 的所有写入入口，排空已接收的写事务，停掉旧 OTA 服务及该服务的 MQTT 消费。按第 5.2 节逐项确认并留档，记录冻结时间和最后可核对的写入位置。
3. 生成最终 SQLite 快照及一致的制品备份，导入 PostgreSQL，再运行第 3 节校验。保留旧 SQLite 快照和旧服务版本供恢复。
4. 以 PostgreSQL 配置启动服务，先保持 MQTT 消费停用及 HTTP 写入口关闭。验证数据库就绪、现有鉴权、active 查询、manifest、制品读取和历史查询。读写开放按第 5.6 节执行，确保只有一个生产写入端，记录恢复写入的时间点。
5. 观察 OTA HTTP 错误、数据库连接与锁等待、MQTT ACK 延迟、入库积压和最新状态更新。核对维护窗口内的遥测和设备报告，记录可补发数据与实际缺口。使用隔离测试目标验证发布、激活和 applied 报告。真实设备验证按项目既有授权和兼容目标范围执行。

## 5. 验收与回退

| 检查项 | 验收标准 |
| --- | --- |
| 数据一致性 | 七张表的行数和内容校验通过，外键及唯一约束正常，所有 active 指针、制品哈希和逐设备最新状态一致。 |
| OTA | 预检、发布、激活、manifest/下载和设备报告分别通过。重复请求保持幂等，并发激活遵守预期版本检查，未授权请求被拒绝。 |
| MQTT | 正常、重复、冲突、补发和乱序样本行为符合既有契约。事务回滚或数据库断开时，新样本不会被错误确认。重连后验证历史完整性和最新状态排序。 |
| 性能与恢复 | 以同一负载对比原 SQLite 基线，检查 API P95、写入速率、ACK 延迟、积压和磁盘占用。以演练测得的阈值和窗口为放行依据，记录备份恢复耗时。 |

将现有 `monitor-server` 和 `ota-cli` 回归用例接入 PostgreSQL 测试环境，补测目标并发首次激活、提交失败和发布文件补偿，并保留导入及 PostgreSQL 备份恢复演练证据。已有用例包括 `activation.test.ts`、`releases.test.ts`、`telemetry-store.test.ts`、`telemetry-ingress.test.ts` 和 MQTT session/runtime 测试。 [服务测试目录](../apps/monitor-server/test/) · [OTA CLI 集成测试](../tools/ota-cli/test/integration.loopback.test.ts)

出现数据不一致、active 指向错误、确认早于提交或关键链路持续超过演练阈值时，暂停切换并按写入时间点处理。

### 5.1 Ubuntu 前置条件和角色

- **数据库主机。** 启用 PostgreSQL TLS，为 OTA 服务主机和获准的导入、备份主机配置最小网络访问范围。`pg_hba.conf` 为对应来源、库和角色配置 `hostssl` 与 SCRAM 认证。为数据库签发包含实际连接主机名的证书并部署完整证书链。先从实际客户端主机验证解析、连通性、证书信任和主机名匹配。
- **OTA 服务主机。** 在完整发布目录 `/opt/revc-app/current` 用仓库要求的 Node.js 和 npm 执行 `npm ci`，保留 `tsx` 并确保 `better-sqlite3` 可在该主机加载。准备 `sqlite3`、PostgreSQL 客户端、GNU `tar` 和 `sha256sum`。`pg_dump` 版本不得早于源库主版本，`pg_restore` 使用与 `pg_dump` 相同的工具版本，恢复到同主版本或已演练的兼容版本。
- **独立身份。** `revc_owner` 拥有数据库，用于导入、备份、恢复和授权。`revc_runtime` 仅用于应用连接。两者均使用独立登录，运行角色无需超级用户权限、建库权限或所有者角色的成员资格。在数据库主机上用管理员执行下面的角色创建示例，按提示输入密码。角色已存在时核对属性和成员关系后复用。

```sh
sudo -u postgres psql -d postgres -X -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE revc_owner LOGIN;
CREATE ROLE revc_runtime LOGIN;
\password revc_owner
\password revc_runtime
SQL
```

在数据库主机上创建专用 UTF-8 空库。`revc_ota` 为导入库名。恢复时把 `revc_db` 改为 `revc_ota_recovery` 并重新执行这段建库命令。新建空库可以让导入器检查目标状态，也避免恢复时覆盖现有库。

```sh
set -eu
revc_db=revc_ota
sudo -u postgres psql -d postgres -X -v ON_ERROR_STOP=1 -v revc_db="$revc_db" <<'SQL'
CREATE DATABASE :"revc_db" OWNER revc_owner ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE :"revc_db" FROM PUBLIC;
SQL
sudo -u postgres psql -d "$revc_db" -X -v ON_ERROR_STOP=1 \
  -c 'REVOKE CREATE ON SCHEMA public FROM PUBLIC'
```

- **Node.js 连接文件。** 准备所有者文件 `/etc/revc-ota/private/postgres-owner.url` 和运行文件 `/etc/revc-ota/postgres-app.url`。每个文件只写一行 `postgresql://<user>:<encoded-password>@<db-host>:5432/<database>`，对凭据中的特殊字符做 URL 百分号编码。URL 不含查询参数或片段。所有者文件仅授权给导入操作账户，运行文件仅授权给相应维护者和 OTA 服务账户。可分别使用 `0600` 与 `root:revc-ota 0640`，父目录也须限制访问。凭据保存在私有文件中，命令和工单只写路径。
- **CA 与 libpq。** Node.js 对跨主机 PostgreSQL 连接启用证书验证，回环地址采用本地连接策略。跨主机 URL 使用证书匹配的 DNS 名。私有 CA 的 PEM 文件须对调用 Node.js 的账户可读，且由可信维护者控制。运行 `psql`、`pg_dump`、`pg_restore` 的账户另需私有 `~/.pg_service.conf` 和权限为 `0600` 的密码文件。分别准备 `revc-import-owner`、`revc-source-owner`、`revc-restore-owner`，设置 `host`、`port`、`dbname`、`user`、`sslmode=verify-full`、`sslrootcert` 和 `passfile`，三者分别指向导入目标准备库、冻结的 PostgreSQL 源库、新恢复库。密码文件为实际连接条目提供口令。先用相应身份执行 `psql --dbname='service=revc-import-owner' -X -c '\conninfo'` 核对目标和 TLS。本机 libpq 连通性、跨主机 Node.js 导入及运行角色启动分别验收。

### 5.2 停写前判断与 Ubuntu 导入

- **允许进入维护窗口。** 确认代表性快照导入、恢复和应用启动已演练，实测时长满足维护窗口与恢复目标，并确认磁盘可容纳源快照、制品和新库。先验证网络、两种客户端的 TLS、角色和 CA 路径。逐项盘点网页代理、设备直连、维护脚本、后台服务和 MQTT 写入路径，落实封锁和积压补发方案。对执行中的 OTA，等候终态或记录对应设备、尝试 ID 与报告重试边界。任一关键前置条件未通过时，保持旧服务写入并延后切换。
- **确认已经冻结。** 记录 UTC 冻结时间、最后可验证的报告和遥测位置，以及待补发范围。关闭代理和设备直连的写入口，停用独立写入进程和 OTA MQTT 消费，排空已接受的写入后停止旧 `revc-ota.service`，确认无其它进程在更新数据库或制品。确认期间若发现新写入，继续停稳后重新获取快照与制品备份。

在 OTA 服务主机以获准读取 SQLite、制品和所有者连接文件的操作账户执行下列 Bash 示例。预先创建仅操作账户可写的 `/var/backups/revc-ota`。使用实际 `db_path` 和 `artifact_dir`，先按部署说明准备发布目录和依赖。SQLite CLI `.backup` 生成独立快照，避免遗漏 WAL 中已提交的记录。将停写时的服务配置和发布版本一并保存到受限备份，确认导入库和快照来自同一切换计划。

```sh
set -eu
umask 077
revc_source=/var/lib/revc-ota/ota.sqlite3
revc_artifacts=/var/lib/revc-ota/artifacts
revc_owner_url=/etc/revc-ota/private/postgres-owner.url
revc_snapshot_dir=$(mktemp -d /var/backups/revc-ota/sqlite.XXXXXXXX)
revc_snapshot="$revc_snapshot_dir/ota-final.sqlite3"
test -r "$revc_source"
test -r "$revc_owner_url"
sqlite3 -batch -bail -readonly "$revc_source" ".backup '$revc_snapshot'"
revc_integrity=$(sqlite3 -batch -bail -readonly "$revc_snapshot" 'PRAGMA integrity_check;')
revc_fk_errors=$(sqlite3 -batch -bail -readonly "$revc_snapshot" 'PRAGMA foreign_key_check;')
test "$revc_integrity" = ok
test -z "$revc_fk_errors"
tar -C "$(dirname "$revc_artifacts")" -czf "$revc_snapshot_dir/artifacts.tar.gz" "$(basename "$revc_artifacts")"
(cd "$revc_snapshot_dir" && sha256sum ota-final.sqlite3 artifacts.tar.gz > SHA256SUMS)
printf 'Snapshot and artifact backup: %s\n' "$revc_snapshot_dir"
cd /opt/revc-app/current
# Private CA only. Omit this export when the Node.js default trust store suffices.
export NODE_EXTRA_CA_CERTS=/etc/revc-ota/postgres-ca.pem
node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs \
  "$revc_snapshot" "$revc_owner_url" > "$revc_snapshot_dir/import-report.json"
cat "$revc_snapshot_dir/import-report.json"
```

成功时报告包含 schema 版本、七张表的行数和 SHA-256，以及 `nextAuditId`。检查退出状态和报告，记录 import、核对与制品备份的耗时。若结果不明，先核对目标状态。仅在新的专用空库中重试，保留冻结快照和故障证据。

### 5.3 授权与生产配置

导入或恢复成功并完成离线核对后，由目标数据库所有者授权。首次导入使用 `revc-import-owner`，恢复时将 `revc_target_service` 改为 `revc-restore-owner`。执行前核对服务名实际指向的库，如使用不同的运行角色名，同步替换 SQL。

```sh
set -eu
revc_target_service=revc-import-owner
psql --dbname="service=$revc_target_service" -X -v ON_ERROR_STOP=1 --single-transaction -f - <<'SQL'
SELECT current_database() AS revc_target_db \gset
GRANT CONNECT ON DATABASE :"revc_target_db" TO revc_runtime;
GRANT USAGE ON SCHEMA public TO revc_runtime;
GRANT SELECT ON public.revc_schema_version TO revc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ota_releases, public.ota_active,
  public.ota_activations, public.ota_reports, public.audits,
  public.telemetry_messages, public.device_latest TO revc_runtime;
GRANT USAGE, SELECT ON SEQUENCE public.audits_id_seq TO revc_runtime;
SQL
```

在 OTA 服务主机的 `/etc/revc-ota/server.json` 中，用 `"postgres_url_file": "/etc/revc-ota/postgres-app.url"` 替换 `db_path`。只配置一个后端。首次切换保留原 `artifact_dir`，确认 OTA 服务账户可读写。沿用生产 HTTPS、服务令牌和设备注册配置。若使用私有数据库 CA，在 `revc-ota.service` 的 systemd drop-in 设置以下环境变量。执行 `sudo systemctl daemon-reload` 后按第 5.6 节受控启动或重启，确保 Node.js 启动时读取 CA。

```ini
[Service]
Environment=NODE_EXTRA_CA_CERTS=/etc/revc-ota/postgres-ca.pem
```

### 5.4 回退决策

| 冻结后的 PostgreSQL 状态 | 处置 |
| --- | --- |
| 写闸门始终关闭，能确认只有导入记录 | 停止新服务，恢复旧发布、SQLite 配置和冻结快照及其配套制品。保留原件，用可写副本恢复，按第 5.6 节核对及放行。 |
| 已接受新发布、激活、回执、遥测或审计写入，或者无法确认 | 保持写入冻结。保全当前 PostgreSQL 数据与同一冻结点的制品，按第 5.5 节恢复到独立空库，再按第 5.6 节恢复流量。若需回退应用版本，使用支持已恢复 PostgreSQL schema 的版本。 |

一旦打开任一写入口或开启 MQTT 消费，就按可能已写入处理，直到有足够证据确认没有新增写入。生产恢复以 PostgreSQL 备份为依据。当前正向导入器没有 PostgreSQL 到 SQLite 的恢复流程。

### 5.5 PostgreSQL 备份与恢复

重新执行第 5.2 节的写入封锁和排空步骤，并保持唯一写入服务停用。下面由具备备份目录写权限、制品读取权限和所有者连接配置的操作账户在 OTA 服务主机运行。确认 `revc-source-owner` 指向刚冻结的源库。用实际 `artifact_dir` 替换示例路径，后续的制品目录名也以其 basename 为准。数据库归档和制品必须来自同一冻结点。将备份及相应服务配置、发布版本和冻结位置保存在受限存储中。

```sh
set -eu
umask 077
sudo systemctl stop revc-ota.service
revc_artifacts=/var/lib/revc-ota/artifacts
revc_backup=$(mktemp -d /var/backups/revc-ota/postgres.XXXXXXXX)
printf 'Backup directory: %s\n' "$revc_backup"
cat > "$revc_backup/reconcile.sql" <<'SQL'
SELECT 'schema_version', version FROM public.revc_schema_version WHERE singleton = 1;
SELECT 'ota_releases', count(*) FROM public.ota_releases;
SELECT 'ota_active', count(*) FROM public.ota_active;
SELECT 'ota_activations', count(*) FROM public.ota_activations;
SELECT 'ota_reports', count(*) FROM public.ota_reports;
SELECT 'audits', count(*) FROM public.audits;
SELECT 'telemetry_messages', count(*) FROM public.telemetry_messages;
SELECT 'device_latest', count(*) FROM public.device_latest;
SELECT 'audit_max_id', coalesce(max(id)::text, '(none)') FROM public.audits;
SELECT 'audit_sequence', last_value, is_called FROM public.audits_id_seq;
SQL
psql --dbname='service=revc-source-owner' -X -v ON_ERROR_STOP=1 -At \
  -f "$revc_backup/reconcile.sql" > "$revc_backup/source-check.txt"
pg_dump --dbname='service=revc-source-owner' --format=custom --no-acl \
  --file="$revc_backup/ota.pgcustom"
pg_restore --list "$revc_backup/ota.pgcustom" > "$revc_backup/ota.contents"
tar -C "$(dirname "$revc_artifacts")" -czf "$revc_backup/artifacts.tar.gz" "$(basename "$revc_artifacts")"
(cd "$revc_backup" && sha256sum ota.pgcustom ota.contents artifacts.tar.gz reconcile.sql source-check.txt > SHA256SUMS)
```

确认 `revc-restore-owner` 指向第 5.1 节新建的 `revc_ota_recovery` 空库，且数据库主版本兼容。将 `revc_backup` 改为实际备份目录，由有权限在 `/var/lib/revc-ota` 下创建新目录的操作账户执行。恢复到隔离的新制品目录并保留原库和原制品。

```sh
set -eu
umask 077
revc_backup=/var/backups/revc-ota/postgres.REPLACE_ME
(cd "$revc_backup" && sha256sum -c SHA256SUMS)
revc_restore_root=$(mktemp -d /var/lib/revc-ota/recovery.XXXXXXXX)
pg_restore --dbname='service=revc-restore-owner' --no-owner --no-acl \
  --exit-on-error --single-transaction "$revc_backup/ota.pgcustom"
psql --dbname='service=revc-restore-owner' -X -v ON_ERROR_STOP=1 -At \
  -f "$revc_backup/reconcile.sql" > "$revc_restore_root/restored-check.txt"
cmp "$revc_backup/source-check.txt" "$revc_restore_root/restored-check.txt"
tar --no-same-owner -xzf "$revc_backup/artifacts.tar.gz" -C "$revc_restore_root"
printf 'Recovered artifacts: %s/artifacts\n' "$revc_restore_root"
```

`cmp` 应无输出并返回 0，确认 schema 版本、七张表行数、最大审计 ID、序列的 `last_value` 及 `is_called` 一致。保持序列状态以支持下一条审计写入。再核对每个 active 目标与发布 ID、近期设备报告、逐设备 latest 和历史样本。按 manifest 检查 `artifact_dir/<release_id>/<filename>` 的实际大小及 SHA-256，并将恢复位置授予 OTA 服务账户所需的目录遍历及制品读写权限。通过后按第 5.3 节重新授权，并将应用连接文件和 `artifact_dir` 一并切换到恢复目标。若冻结源库无法访问，使用最后一组通过恢复演练且恢复点获认可的数据库与制品备份，记录恢复点、缺口及实际可重放的数据。

### 5.6 恢复后的读写闸门

1. **只读检查。** 保持网页代理和 OTA 直连链路的所有写方法封锁，包括发布、激活和 `POST /device/v1/ota/reports`。保持常规设备轮询封锁，避免在回执入口关闭时触发升级。保存完整的私有配置副本，从 unit 实际读取的 `server.json` 中暂时移除 `mqtt_config_file`，再用 `sudo systemctl start revc-ota.service` 启动唯一的实例。由获准的验收客户端验证 TLS、`GET /healthz` 返回 `200`、授权与拒绝行为、每个兼容目标的 active、manifest、实际下载哈希和既有报告、最新遥测及历史查询。按对应服务的现有入口检查遥测。读检查失败时保持写入冻结，按第 5.4 节处理。
2. **受控开写。** 记录 UTC 首次放行时间，确认只有一个实例可写。先仅放行隔离测试目标的 HTTP 写入，验证发布、激活、回执持久化与重试去重。恢复 `mqtt_config_file` 后执行 `sudo systemctl restart revc-ota.service` 重启同一实例，使用原批准的 MQTT 客户端 ID，验证新消息或授权补发在数据库提交后才被确认。检查最早积压和最新样本，记录无法补回的缺口。测试写入也计入回退决策。
3. **恢复正常流量。** 受控写入与应用指标均通过后，开放常规设备读取、报告和管理员写入口。在窗口内持续核对错误率、ACK 延迟、积压、active 和最新样本。任何关键异常立即重新封锁相关写入口，保全证据并按第 5.4 节恢复。

## 6. 里程碑与工期

| 里程碑 | 交付物 | 初步估算 |
| --- | --- | --- |
| 盘点与设计 | 数据量、性能基线、拓扑及切换窗口假设 | 0.5 天 |
| 后端和 Schema | PostgreSQL 适配、配置、版本化 DDL、核心事务测试 | 1.5–2.5 天 |
| 数据工具与恢复 | 正向导入、跨库校验、PostgreSQL 备份恢复及演练报告 | 1–2 天 |
| 上线与验收 | 切换记录、验收结果、备份恢复说明和观察记录 | 1–2 天 |

初步估算约 **4–7 个工作日**，以库大小、写入峰值、演练结果和设备测试安排调整。维护窗口按最终快照、导入、核对、恢复服务和回退预留时间另行测算。本机开发库已完成导入与切换。生产容量、真实 MQTT 链路、恢复耗时和切换窗口待验收。
