# 存储与备份恢复手册

默认使用 SQLite；可通过 `storage: postgres` 选择 PostgreSQL。JSON 在线存储及 JSON 数据迁移已移除，不支持 v0.1.1 数据升级。JSON/YAML 配置和带校验和的 JSON 备份格式继续使用。

当前 SQLite schema/backup 为 v11，继续读取 backup v1–v10。已有 SQLite v1–v10 首次被 Server、inspect 或 export 打开时会事务升级；先用旧二进制导出并验证备份，另存停机目录、配置和凭据环境。失败不会留下部分 schema。回滚使用升级前备份和匹配二进制。Agent 接入字段与命名语义见 [接入设计](design/agent-onboarding.md)。

PostgreSQL 独立 SQL schema v3、授权模型 v11；模型升级需停止所有旧节点，详见 [PostgreSQL 操作](postgres-operations.md)。

## 选择后端

| 场景 | 配置 |
| --- | --- |
| 本地或单控制面部署 | 默认 SQLite，或显式 `storage: sqlite` |
| 外部数据库 | `storage: postgres`，配合私有环境中的 DSN |
| 多控制面 HA | PostgreSQL，加显式集群和内部 mTLS 配置 |

`TUNNEL_STORAGE` / `--storage` 覆盖配置，优先级 CLI > 环境变量 > 文件 > 默认值。SQLite 使用 `dataDir/state.db`；无需 SQLite CLI、Node.js 或独立数据库服务。首次启动需要 `TUNNEL_ADMIN_PASSWORD`，已有密码不会被它重置。

```bash
./tunnel server -c examples/server.json --check-config
./tunnel server -c examples/server.json
```

## 日常导出

停止 Server 并禁用自动重启后操作：

```bash
mkdir -p backups
./tunnel storage inspect -c server.json
./tunnel storage export -c server.json --output backups/current.backup.json
./tunnel storage validate --input backups/current.backup.json
```

备份仅包含授权状态，含密码/Agent 令牌散列、OIDC 身份和内部应用地址，不加密。输出权限 0600、拒绝覆盖；不要提交到版本库。配置、环境中的凭据、证书、审计和 monitor.db 另行备份，完整恢复使用 [配对运维归档](monitoring-operations.md)。

## 恢复到新目录

```bash
./tunnel storage validate --input backups/current.backup.json
./tunnel storage restore --input backups/current.backup.json --data-dir data-restored
./tunnel storage inspect --data-dir data-restored
```

将 Server 的 dataDir 指向恢复目录，检查配置后启动。恢复拒绝覆盖已有 state.db、PostgreSQL 目录绑定或 SQLite sidecar，不提供 force。无效备份在创建目标目录前拒绝。portable restore 清空未使用邀请，防止历史备份复活已消费 token；已登记 Agent、非秘密接入配置、用户、组和授权保留。

验收原管理员/成员密码、资源 ID/应用域名、授权隔离、Agent 原令牌自动重连和应用访问。SQLite 重启或恢复后需重新登录；PostgreSQL 正常重启保留未到期共享认证，portable restore 仍需重新登录。

## SQLite 与 PostgreSQL 转换

停机 SQLite 可迁移到新的空 PostgreSQL 数据库：

```bash
./tunnel storage migrate --data-dir data --from sqlite --to postgres --target-data-dir data-pg
```

DSN 由 `TUNNEL_POSTGRES_DSN` 提供。迁移保持源文件不变，不自动改 Server 配置，不覆盖目标。SQLite 源的 journal/WAL/SHM 必须先由原数据库完成恢复。反向转换先以 PostgreSQL 后端导出，再恢复到新的 SQLite 目录。数据库锁、凭据唯一约束与维护步骤见 [PostgreSQL 手册](postgres-operations.md)。

## 故障处理

| 错误 | 处理 |
| --- | --- |
| `data directory is in use` | 停止 Server/维护命令，不删除锁文件 |
| `storage must be sqlite or postgres` | 修正后端选项 |
| `unsupported SQLite application/schema` | 核对数据库及二进制版本，不覆盖数据 |
| `backup checksum mismatch` | 使用完整可信备份 |
| `unknown ... grant` / `invalid ...` | 检查引用与数据格式，保留源数据 |
| `SQLite sidecar ... exists` | 停机后由原数据库恢复，不直接删除 sidecar |
| `already exists` / `refusing to overwrite` | 使用新的输出文件或目标目录 |
| `publish ... without overwrite` | 核对权限、目标存在性及本地文件系统硬链接支持 |

SQLite 使用 DELETE journal、FULL synchronous 和单进程目录锁；不支持共享目录实现 HA，也不支持外部程序直接修改活动数据库。异常停机后优先用相同版本打开原库恢复。不要只复制仍在写入的数据库文件。
