# 状态存储、SQLite 与迁移设计

本文记录当前开发分支的存储行为。第二批首次引入 Repository/SQLite，后续版本增加组织、Agent、增量写入和定向查询。历史批次说明不代表当前 schema 版本。

## 1. 决策

默认使用 SQLite，可显式设置 `storage: postgres`。JSON 在线存储后端已移除，不提供旧 JSON 数据迁移或 v0.1.1 数据升级兼容。JSON 配置、日志、数据库 payload 与可移植备份格式继续保留。SQLite 用于单机部署中的事务、约束与版本管理，控制面仍是一个进程。会话、短期票据和 Agent 隧道归属仍在内存中，健康历史另存 monitor.db，因此不声称支持 HA。

驱动固定为 `modernc.org/sqlite v1.60.1`，保持 `CGO_ENABLED=0`；进程锁固定使用 `github.com/gofrs/flock v0.12.1`。驱动和锁的跨平台编译加入现有 Linux/macOS/Windows × amd64/arm64 六平台 CI。

参考：[SQLite 驱动文档](https://pkg.go.dev/modernc.org/sqlite@v1.60.1)、[flock](https://github.com/gofrs/flock/tree/v0.12.1)。选择单机数据库与后续选择共享数据库是两项不同决策。

## 2. Repository 边界

`internal/state` 拥有用户、站点、应用和授权模型，暴露：

```go
type Repository interface {
    Snapshot() State
    Update(func(*State) error) error
    Close() error
}
```

控制面保留薄适配器和原有查找方法；鉴权、隧道和 HTTP handler 不依赖 SQLite SQL。后续身份提供方也应通过该接口持久化，不直接修改数据库文件。

读模型保存在内存中，Snapshot 返回深拷贝。Update 在互斥锁内复制当前状态、执行回调、验证完整状态、提交持久化，最后替换缓存。回调拒绝、校验失败或持久化失败时，缓存保持原值。提交后再次复制，避免回调保留的切片引用修改已提交状态。

SQLite 当前仅写变化实体和授权关系，提交成功后发布缓存；Update 的完整复制/语义校验成本仍与总量相关。资源点查和当前用户鉴权使用可选定向查询，SQL 失败不回退旧快照；管理列表等仍有快照/扫描成本。详见 [增量写入](incremental-sqlite.md)、[资源查询](resource-queries.md)和[用户投影](user-queries.md)。

## 3. 进程与文件生命周期

Server 和所有读取活动数据目录的离线命令，都持有该目录的独占文件锁。锁覆盖读入、整个运行周期或维护操作。第二个 Server、迁移、导出或检查命令立即报 `data directory is in use`，不等待、不删除锁文件。

锁由操作系统管理，进程退出后释放；`.tunnel.lock` 文件保留，防止删除后两个进程分别锁住不同 inode。它是遵守协议的进程之间的保护，不阻止用户用其他程序手改文件，也不能保护仍运行的旧版 Server。使用本地磁盘，不支持多主机共享目录或把锁当分布式锁。

打开已有数据失败时绝不重新初始化管理员。启动在审计文件或其他后续步骤失败时也会关闭存储并释放锁。关闭存储是幂等操作，先关闭数据库再释放目录锁。

## 4. SQLite schema v12

数据库为 `state.db`，设置固定 `application_id = 0x54554e4c`（TUNL）与 `user_version = 11`。打开已有数据库时验证标识、版本、quick_check、外键与业务模型。未知版本、错误文件、缺表或损坏数据均拒绝启动，不自动降级或覆盖。

| 表 | 内容与关键约束 |
| --- | --- |
| `users` | ID 主键、用户名唯一、可选密码散列、admin/viewer 角色、disabled、OIDC Issuer/Subject 唯一索引 |
| `sites` | ID 主键、名称、SHA-256 令牌散列、创建时间 |
| `services` | ID 主键、所属站点外键、名称和 HTTP/HTTPS 源地址 |
| `user_sites` | 用户/站点外键，授权组合唯一 |
| `user_services` | 用户/应用外键，授权组合唯一 |
| `groups` / `invites` | 组与邀请 JSON payload、ID 和 position；业务层校验引用 |
| `organizations` / `roles` | 组织归属与角色能力 payload |
| `agents` | 独立 Agent、凭据状态、远程策略 payload |

主表和授权表记录 position，保证迁移/恢复后保持列表顺序。业务层另外检查 ID、名称、角色、非空密码的 bcrypt 格式、身份格式/唯一性、令牌散列、至少一个启用的本地密码管理员、目标 URL 和所有引用；空授权列表标准化为空数组，重复授权去重。

数据库使用单连接、外键开启、5 秒 busy timeout、FULL synchronous 和 DELETE journal。快照和定向 SQL 查询均与当前进程的 Update/Close 排序，不支持外部写入或多进程共享。事务失败会完整回滚，包括此前已删除/重写的记录。不要用外部程序改变 journal 模式或直接编辑表。

第三批新增受测试的 v1 → v2 升级：独占目录锁内以单事务添加字段和身份索引、加载业务模型并校验，全部成功后提交版本；失败回滚。Server、inspect/export 的打开动作均可能升级，升级前先用旧程序备份停机目录。未知/零版本不自动初始化。详见 [OIDC 设计](oidc.md)。

## 5. 创建与原子发布

首次初始化和备份恢复，先在同一目录生成权限 0600 的临时文件。完整写入、校验、提交、关闭 SQLite 并同步文件后，用硬链接原子发布最终文件名；目标已存在时拒绝，不覆盖、不提供 force 参数。临时文件随后清理。

这一选择避免“检查目标不存在，然后 rename 覆盖了并发创建的文件”的窗口。要求本地文件系统支持同目录硬链接；不支持时命令失败并保留原数据，不采用不安全的覆盖回退。进程异常退出可能留下临时文件，应停机确认后处理，不能当作成功迁移。

新建目录默认 0700，新状态和备份文件默认 0600；已有目录权限由部署者负责。

数据库缺失但存在 journal/WAL/SHM 残留时拒绝初始化或恢复，交由操作者先确认恢复状态。

## 6. 迁移

`storage migrate --from sqlite --to postgres` 将停机 SQLite 数据导入新的 PostgreSQL 数据库与独立运行目录。源数据库仅在临时副本上读取、升级与重建派生索引，保持源文件字节不变。迁移保留 ID、授权、凭据散列与未使用邀请；目标已初始化时拒绝覆盖。详见 [PostgreSQL 操作](../postgres-operations.md)。反向转换使用可移植备份导出和恢复。

## 7. 可移植备份

导出格式固定为：`format=tunnel-state`、`version=11`（继续读取 v1–v10）、UTC 导出时间、规范 JSON 状态的 SHA-256，以及完整 State。无论来源后端为何，都可恢复成 SQLite 或 PostgreSQL。

校验和用于发现意外修改，不是签名或来源认证。备份含密码/Agent 令牌散列和内部服务地址，不加密；操作者应按敏感数据保存。审计日志、配置文件、环境变量中的明文凭据、TLS/CA 和内存会话不包含在此文件中。

读取与输出 JSON 快照上限 64 MiB。恢复先完成格式、版本、校验和及引用校验，再创建目标目录；失败输入不会触及目的目录。只允许恢复到没有状态文件/SQLite sidecar 的新目录，不覆盖现有部署。

`inspect`、`export`、`migrate`、`restore` 都需要停止 Server；`validate --input` 只验证独立备份，不打开活动数据目录。

## 8. 验证与后续

SQLite 存储合约覆盖快照隔离、回调失败、校验失败、提交失败、并发更新、关闭重开、权限和凭据保留。真实 SQL trigger 注入事务中途失败，验证磁盘和内存均回滚。子进程验证目录锁；备份覆盖 SQLite 恢复及损坏、未知版本、校验和、悬空授权和 sidecar 拒绝。PostgreSQL 专项覆盖 SQLite→PostgreSQL 迁移及两后端交叉恢复。

控制面真实隧道、浏览器和原生 Keycloak 默认使用 SQLite；PostgreSQL 15/18 在独立工作流运行数据库、控制面与浏览器回归。六个平台执行无 CGO 编译。不再执行旧 JSON 部署或 v0.1.1 数据升级验收。

第五批新增 groups/invites 的 JSON payload 表（SQL 约束 JSON/ID/顺序，业务层验证引用），并将 v1/v2 升级事务扩展到 v3。恢复备份清空 pending 邀请，见 [用户组设计](groups-invitations.md)。

组织批次新增归属列与 organizations/roles payload 表，域校验约束组织引用，详见 [组织与角色](organizations-roles.md)。

资源批次 schema v5 增加 custom_domain，允许经过验证的路径目标；v1–v4 事务升级，见 [资源设计](resources-targets.md)。

监控批次 schema v6 新增应用健康字段；监控历史 monitor.db 和审计不在授权快照内，使用配对运维归档，见 [监控设计](monitoring-history.md)。

当前版本演进：v7 Agent 实例、v8 远程策略、v9 会话连接模式、v10 有界角色委派；#16 增量写入、#21/#22 查询改造未提升 schema/backup v10。monitor schema v3 独立维护。

Agent 接入批次将 schema/backup 提升到 v11，在 Agent payload 中持久化主机名、自动命名状态及非秘密接入配置。SQLite v10 在同一事务中加载、验证模型并推进版本，无额外列。旧记录保留已有名称与凭据。详见 [Agent 接入设计](agent-onboarding.md)。

既有站点新增 Agent 的验证准入将 schema/backup 提升到 v12。v11 及以前记录默认维持原服务状态；新流程写入待验证状态与配置修订号，通过指定实例的全部应用检查后才进入业务路由。升级在同一 SQLite 事务内完成，回退须使用升级前备份。
