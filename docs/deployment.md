# 部署与运维

在仓库根目录运行下列命令。首次部署用 Docker Compose 启动一个服务实例和 PostgreSQL 17。已有数据请先看[备份与恢复](#备份与恢复)和[升级](#升级)。

## 首次部署

1. 准备 HTTPS 域名和 GitHub OAuth App。以 `https://linker.example.com` 为例，首页用该地址，回调填 `https://linker.example.com/api/v1/auth/github/callback`。反向代理转发至宿主机 `127.0.0.1:3000`，保留 Host、Origin 和 WebSocket 升级，关闭 SSE 缓冲，允许 8 MiB 请求体。
2. 从[配置模板](../.env.example)创建本机配置。分别生成两个随机值，依次填入 `SESSION_SECRET` 和 `POSTGRES_PASSWORD`。单独保管密钥，常规升级保留原值。现有飞书配置也依赖会话密钥解密。

   ```sh
   test -e .env || (umask 077 && cp .env.example .env)
   chmod 600 .env
   openssl rand -hex 32
   openssl rand -hex 32
   ```

3. 编辑 `.env`，填写 `PUBLIC_ORIGIN`（只含协议、主机和可选端口，无末尾斜线）、`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET` 和上面的密钥。**仅首次空库**设 `SAFE_RECOVERY_MODE=false`。先让代码写入、GPU 和飞书保持关闭。需要管理全站开关时，将 `SERVICE_ADMIN_GITHUB_IDS` 设为 GitHub 数字账号 ID 的字符串数组，例如 `'["123456"]'`。默认无人具有此权限。
4. 启动服务，等数据库和迁移就绪后检查状态。改过 `PORT` 时，同步修改代理和下方检查地址。

   ```sh
   mkdir -p data/evidence data/mirrors data/jobs data/sources data/scripts data/remotes
   docker compose config --quiet
   docker compose up --build -d
   docker compose ps
   curl -fsS http://127.0.0.1:3000/health/ready
   ```

返回 `{"status":"ready"}` 后，用浏览器登录并创建项目。按[接入说明](usage.md#连接一台电脑)配对一台设备，授权该项目，派发一条只读任务，核对交付与验收。只需从客户端查阅项目时可按 [MCP 指南](mcp.md)连接。

Compose 用命名卷 `pgdata` 保存数据库，宿主机 `data/` 下的子目录分别挂载到容器内 `/srv/data/`。服务以 UID/GID 1000 运行，需能写入 `evidence`、`mirrors` 和 `jobs`，并能读取 `sources` 和 `scripts` 两个只读挂载。更改服务环境后，先确认本地作业已结束，再运行 `docker compose up -d --force-recreate server`。使用覆盖文件的部署应始终沿用同一组 Compose 文件和项目名。

## 原生运行

准备 Node.js 24.5+、npm、Git 和独立的 PostgreSQL 17 数据库，使用拥有该库建表权限的服务账号。在 `.env` 填写实际 `DATABASE_URL`，设置 `HOST=127.0.0.1` 和 `PORT=3000`，确认 `EVIDENCE_DIR`、`GIT_MIRROR_DIR`、`JOBS_DIR` 可写。Compose 自行构造数据库连接，忽略模板里的 `DATABASE_URL`。本机调试可用 `PUBLIC_ORIGIN=http://localhost:3000`，OAuth 回调须同步修改。

```sh
npm ci
npm run build
npm start
```

预览依赖见 [Dockerfile](../Dockerfile)。PDF 使用 Poppler，音视频和 SVG 使用 FFmpeg 和 librsvg。Office 转换还需 Python 3、LibreOffice、字体、可写临时目录及 Linux 隔离支持。使用非 root 账号，保留 [Office 转换程序](../apps/server/src/office_worker.py)。

## 项目文件与附件

从项目地址 `#/p/<项目 UUID>` 取得标识。以下示例均须替换为实际 UUID，每个 JSON 配置写成一行。Compose 下把已提交的 Git 仓库放入宿主机 `data/sources/code`，把获准共享的文件放入 `data/sources/reports`。原生运行请换成本机绝对路径。

```dotenv
FILE_SOURCES_JSON='{"00000000-0000-4000-8000-000000000001":{"git":{"code":"/srv/data/sources/code"},"server":{"reports":"/srv/data/sources/reports"},"github":["example-org/example-repo"]}}'
```

重载后，由项目负责人或管理员在「文件工作区 → 文件源与权限」选择仓库和目录，单独决定是否允许下载。更换来源时也更换别名。设备目录由设备所有者另行共享，下载原件需项目和该目录双方许可。

| 配置 | 作用 |
| --- | --- |
| `LINKER_ATTACHMENT_UPLOADS` | 上传新附件 |
| `LINKER_ATTACHMENT_INPUTS` | 将附件交给模型 |
| `LINKER_ATTACHMENT_OUTPUTS` | 允许模型回传文件 |

这三项分别接受 `off`、逗号分隔的项目 UUID 或 `*`。模板显式设为 `off`，删除变量会向所有项目开放，Compose 中留空也会开放。关闭后仍可按原权限读取或撤回已有材料。

GitHub 登录和仓库管理使用独立凭据。需要管理仓库时，在服务端配置 `GITHUB_PROJECT_ACCESS_JSON`，以 GitHub 数字账号 ID 字符串为键。每项提供该账号的 `token`，用 `projects` 列出项目 UUID，`repositories` 将数字仓库 ID 字符串映射到 `owner/repo`。按需启用 `owned_projects` 和 `create`，两者默认关闭。详见[授权配置](../apps/server/src/github.ts)。

## 受控操作

读取文件和执行操作各有独立授权。下面只登记目标和资源上限，按需保留各项。部署开关、项目策略和任务审批均须满足，代码写入和 GPU 分别审批。

```dotenv
OPERATION_POLICIES_JSON='{"00000000-0000-4000-8000-000000000001":{"repositories":{"example-org/example-repo":"github","internal":"/srv/data/remotes/code.git"},"scripts":{"evaluate":{"path":"/srv/data/scripts/evaluate.sh","executor":"slurm","queues":["batch"],"gpu_types":["A100"],"max_gpus":2,"max_minutes":90}}}}'
```

- **代码写入**设 `ENABLE_CODE_WRITE=true`，在项目中启用写入策略。本地目标使用服务账号可写、HEAD 已有提交的裸仓库。GitHub 目标需要独立的 `GITHUB_WRITE_TOKEN`。若目标与当前绑定仓库不同，另用 `GITHUB_WRITE_REPOSITORIES_JSON` 将 `owner/repo` 映射到数字仓库 ID 字符串。推送响应不明时先核对远端分支和 PR。
- **GPU** 设 `ENABLE_GPU_EXEC=true`。可执行脚本由管理员维护，按顺序接收 `code_ref`、`config_hash`、`queue`、`gpu_type`、`gpu_count`、`max_minutes`。脚本应校验版本和配置后调用固定程序。
- **飞书**设 `ENABLE_FEISHU_WEBHOOK=true`，由项目管理员在「飞书群机器人」配置地址、签名和事件，再测试通知。额外的内部中继地址通过 `FEISHU_ALLOWED_ENDPOINTS_JSON` 逐项列出完整 URL。

Slurm 需要匹配集群的客户端、提交账号、MUNGE 和计算节点可见的同路径共享目录 `/srv/data/jobs`。可用 `SLURM_BIN_DIR` 指定命令目录。下面的设置适用于当前终端，备份时也要沿用。

```sh
export COMPOSE_FILE=docker-compose.yml:docker-compose.slurm.yml
export JOBS_DIR=/srv/data/jobs
docker compose config --quiet
docker compose up --build -d
```

在专用 GPU 主机上可将 `executor` 改为 `local`。容器运行还需 NVIDIA 容器运行时和具备训练依赖的镜像，改用 `COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml`，作业目录对应宿主机 `./data/jobs`。

## 备份与恢复

备份主机需要 `rsync` 和 `sha256sum` 或 `shasum`，验证与恢复命令需要 Node.js 24+。默认通过 Compose 的 `postgres` 服务执行数据库命令。原生部署要安装 PostgreSQL 17 客户端，在每个相关终端导出 `BACKUP_MODE=native`、`PGHOST`、`PGPORT`、`PGUSER`、`PGDATABASE`，用权限为 0600 的 `.pgpass` 提供密码。验证和恢复账号须能创建数据库。

### 1. 在源环境生成备份

把示例路径换成独立存储的绝对路径。脚本从当前环境读取变量，使用非默认路径时先导出宿主机实际的 `EVIDENCE_DIR` 和 `JOBS_DIR`。定期执行并保存输出的完整批次路径。

```sh
sh scripts/backup.sh /mnt/backup/linker
```

批次包含数据库、证据原件及作业回执。单独保存外部仓库、共享文件、作业日志、脚本和受控配置。保留期 `BACKUP_RETENTION_DAYS` 默认 30 天，脚本不自动删除。保留原库或停写副本，用于导出备份之后的撤权和删除记录。

### 2. 在隔离环境验证

只处理可信备份。使用独立的 PostgreSQL 实例和全新的存储，隔离生产设备、写入端和调度器。使用 Compose 时，准备独立仓库副本和独立 `.env`，设 `SAFE_RECOVERY_MODE=true`，关闭全部外部操作。设置全新的 `COMPOSE_PROJECT_NAME`，执行 `docker compose up -d --wait postgres`，保持应用服务停止。

```sh
BATCH=/mnt/backup/linker/替换为实际批次名
sh scripts/verify.sh --backup "$BATCH"
```

工具核对校验表，恢复到临时库并比对原件、交付与回执，结束后删除临时库。确认 `state` 为 `restore_verified`，检查 `external` 和 `review`。遇到 `incomplete` 或 `verification_failed`，先按 `issues` 或 `reason` 处理。

### 3. 在源环境导出最新变更

**切回源库连接**，停止应用及后台写入，保持 PostgreSQL 可用。把 `BATCH` 设为同一批次在源端的绝对路径，在批次目录之外使用新文件名。日常也可定期导出，每次使用独立文件。

```sh
sh scripts/verify.sh --changes "$BATCH" /mnt/backup/changes.json
```

确认 `changes_captured` 和 `captured_at`，将清单与匹配批次安全转交隔离环境。清单用于落实删除、撤回和权限收缩，不能补回备份后的新内容。清单缺失或未覆盖停写时点时，保持副本离线，先核对缺口。

### 4. 在隔离环境恢复并核对

回到第 2 步的隔离环境，确认 `BATCH` 和数据库连接。输出目录必须尚不存在，父目录需可写。

```sh
sh scripts/verify.sh --restore "$BATCH" /mnt/backup/changes.json /srv/recovery/linker
```

1. 确认 `isolated_restore`。工具保留一个新库，在输出目录生成 `restore.json`、`recovery.env`、`evidence/` 和 `jobs/`。现有服务不会自动切换。
2. 按 `restore.json` 的 `database` 指向新库，按 `recovery.env` 单独配置隔离服务，补齐新的会话密钥、登录参数和管理员 ID。原生部署将证据及作业目录改为输出目录下的绝对路径。Compose 默认固定连接 `linker` 库，需显式覆盖服务的数据库连接和卷挂载，再核对运行账号权限。
3. 保持恢复模式，检查 `policy.ownership_review` 和 `policy.pending_stops`。逐项核实负责人、成员权限、已撤回材料、设备进程、Git 分支和集群作业。负责人缺失时先核实并修复归属。旧网页会话、设备与 MCP 凭据及未使用的审批已撤销。
4. 确认旧服务已停写、只有一个实例接管后，将部署环境的 `SAFE_RECOVERY_MODE` 改为 `false` 并重启。恢复工具也在数据库开启了恢复模式，服务管理员还须在「服务管理」取消「安全恢复模式」，预览影响并确认。按需重新配对设备、签发 MCP 令牌和授权文件源，逐项恢复写入、GPU 与通知。代码写入和飞书还需检查网页中的暂停开关。

## 升级

1. 暂停新任务和通知，核对未结束的设备执行、本地作业、外部提交及回执。保留旧版本和配置，完成备份与隔离验证。
2. 在旧库副本先用 `SAFE_RECOVERY_MODE=true` 试启动。服务按[注册顺序](../apps/server/src/db.ts)在迁移锁内执行 SQL。核对 `SELECT * FROM workspace_gaps;`、项目权限和交付原件。
3. 停止旧服务，保留原项目名、卷及各设备状态目录。换用新源码执行 `docker compose up --build -d`，原生部署重新安装依赖并构建。核对就绪状态后逐台更新 Connector，同一 Agent 只启动一份。用只读任务复查结果和回传。
4. 回退时停用新服务并封存新增记录，使用匹配的旧版和隔离副本，先核对升级以来的撤权记录。避免让旧程序直接写入迁移后的库。

## 排障

| 现象 | 优先检查 |
| --- | --- |
| 服务不可用 | `docker compose logs --tail=100 server postgres`。用 `/health/live` 判断进程是否响应，`/health/ready` 返回 503 时检查数据库连接。 |
| GitHub 登录回跳失败 | 浏览器地址、`PUBLIC_ORIGIN` 和 OAuth 回调的协议、域名与端口须一致。检查反向代理和服务端访问 GitHub 的网络。 |
| 设备离线或页面不刷新 | 检查 `/api/v1/connector` 的 WebSocket 升级和 SSE 缓冲。用原设备、原配置重连，核对心跳、接单开关和项目授权。 |
| 能登录但无法派发 | 同时核对部署环境与「服务管理」的恢复开关，再检查项目权限和设备状态。 |
| Office 预览不可用 | 检查转换依赖、临时目录权限，以及宿主机的 Landlock 或 Bubblewrap 与用户命名空间支持。 |
| 停工未确认 | 保留原作业号及回执。本地核对进程组与 `JOBS_DIR` 下的退出记录，Slurm 用原提交账号检查 `squeue`、`sacct` 和主作业终态。核实前避免重复提交。 |

追查单个项目时，将 `PROJECT_ID` 设为项目 UUID，将 `AUDIT_FILE` 设为仓库外受控目录中的新文件路径，保存[审计导出](../scripts/export-audit.sql)。

```sh
(
  umask 077
  set -Cu
  docker compose exec -T postgres psql -X -qAt -U linker -d linker \
    -v ON_ERROR_STOP=1 -v project_id="$PROJECT_ID" < scripts/export-audit.sql > "$AUDIT_FILE"
)
```
