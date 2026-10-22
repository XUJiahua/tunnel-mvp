# Agent 实例与故障切换操作

1. 为已有站点增加实例时，在“Agent 实例”选择站点并登记；名称可留空，连接后自动使用主机名。保存仅本次显示的 instanceID、siteID 和 token，随后隐藏凭据。
2. 为每台 Agent 分别创建配置文件（不要共享 instanceID/token）：

```json
{
  "serverURL": "https://console.example.com",
  "siteID": "从控制台复制",
  "instanceID": "从控制台复制",
  "allow": [{"cidr":"10.10.0.0/16","ports":[3000]}]
}
```

3. 使用受保护的服务环境文件设置 `TUNNEL_AGENT_TOKEN`，启动 `tunnel agent --config agent.json`。也可用 `--instance-id` / `TUNNEL_INSTANCE_ID` 指定实例 ID。`--check-config` 不显示令牌；更换 instanceID、siteID 或 serverURL 需重启进程。ACL 的有效修改仍支持 `--watch-config`。
4. 确认所有实例在线、能访问相同应用。控制台展示的“连接”是活动 TCP 通道，包含池中的空闲连接，不是浏览器人数或请求数。版本是客户端自报值。通过 `GET /api/sites/{siteID}/agents` 可取得相同清单。
5. 完成迁移后点击“禁用站点令牌兼容连接”。旧 site token 将不能建立隧道，已连接的兼容实例会被关闭；登记实例不受影响。保留兼容模式时，旧 Agent 也参与新通道分配。

## 首次接入应用

在站点页点击“接入应用”，填写内网 HTTP / HTTPS 地址并选择部署方式。站点、Agent 和应用名称均无需预填；不填应用地址时可以先接入设备。IP 目标生成精确地址及端口规则，域名接入填写应用服务器的内网 IP 即可，自动生成精确地址及应用端口规则；多台服务器可用逗号分隔，最多 16 条，也可在高级场景填写 CIDR。未知 IP 时展开“不知道 IP 地址？”指引，在 Agent 所在机器执行 nslookup，填写对应应用名称的 Address，不是 DNS 服务器的地址。无目标接入同样需要明确允许访问的 IP 或网段；确认后一次创建所需资源。当前组织及管理权限由服务端校验。

下载配置（不含 token）及所选平台的同构建 Agent，在内网机器通过安全终端输入 `TUNNEL_AGENT_TOKEN` 并运行。支持 Linux、macOS、Windows 的 amd64 / arm64；Apple 芯片选 macOS arm64，Intel Mac 选 macOS amd64。macOS/Windows 使用手动运行，Windows 提供 PowerShell 命令。Docker 需要 Linux 程序，容器内 localhost 不代表宿主机。系统服务模板供安装前检查，不会由控制面远程执行。下载接口仅向有站点管理权限的登录用户提供同构建二进制及 SHA-256。

`make build`、Docker、预览与发布压缩包均包含 `agent-downloads/` 六平台目录。部署时将整个目录保留在控制面程序旁；独立目录可用 `agentDownloadDir`、`--agent-download-dir` 或 `TUNNEL_AGENT_DOWNLOAD_DIR` 指定。只复制控制面单文件时仍可下载当前平台；其他平台不可用。升级时同步部署整批下载目录，当前运行文件摘要与批次不匹配时不会提供外平台旧程序。下载目录保持只读，不存放凭据。

向导显示实际设备在线状态，并单独检测应用。ACL 拒绝时，在 Agent 机器替换配置，等待 `--watch-config` 重载或重启后重试；不自动扩大本地白名单。无法连接时查看 Agent 终端，控制台不会推断未到达服务端的故障。

关闭或刷新后从站点卡片“继续接入”。进度和非秘密配置保存在服务端；凭据仅留在本页面内存，刷新后无法取回，丢失时明确轮换该设备凭据。连接后按需修改设备、站点和应用显示名称；设备名留空或“恢复使用主机名”恢复自动命名。名称修改保留 ID、凭据及现有连接。主机名是客户端自报显示信息，不是可信主机证明。旧站点的人工名称保持不变。

`POST /api/sites/enroll` 使用请求 ID 原子创建站点、独立 Agent 及可选应用，重复请求只确认已有结果，不再返回原 token；`PUT /api/sites/{site}/agents/{instance}/enrollment` 修改接入目标与配置，保留身份。删除或移动应用会清理原接入记录的应用引用。更改 URL 会撤销旧应用流；修改显示名称不会撤销连接。

升级影响见 [存储手册](storage-operations.md)，设计与接口边界见 [Agent 接入](design/agent-onboarding.md)。

## 故障演练

在两个实例均在线时打开应用、上传文件并建立 WS/SSE；记录实例连接数，停止其中一个进程。确认该实例离线、其已有流断开，新访问继续通过另一个实例。重启原进程后应恢复在线。不要把正在上传的业务请求自动重放，是否重试由应用决定。

如果仅一个实例出现 ACL 拒绝或网络错误，临时禁用该实例，修复本地配置和网络再启用。当前策略按隧道在线选取，不按各上游应用健康选取，监控探测结果不能证明每一个实例都可达。

## 凭据事件与恢复

- 单台泄漏：禁用或轮换该实例，只影响其连接；轮换后以新 token 重启该 Agent。删除登记会永久拒绝旧 token。
- 全站点事件：在站点执行原有令牌轮换。全部实例断开并进入“必须轮换凭据”；逐实例轮换、更新秘密并重启，不能直接启用绕过轮换。兼容入口是否禁用保持原设置。
- 恢复授权状态备份会恢复历史凭据和禁用状态。事件恢复后逐实例复查并轮换；运维归档不包含授权凭据，不能替代状态备份。

`GET /api/agents` 返回当前操作员可管理的组织实例；PATCH `/api/sites/{site}/agents/{instance}` 更新名称/disabled，POST `.../{instance}/rotate` 返回一次性新 token，DELETE 删除。站点 PATCH 支持 `legacyDisabled`。审计记录登记/更新/轮换/删除/连接/断开和通道归属，均不含 token。

Prometheus `tunnel_site_agents{site_id}` 为在线实例数，`tunnel_site_online` 表示至少一个在线。对期望冗余站点将实例数低于 2 作为降级告警，不能仅监控 online。

控制面重启、网络出口故障或单个上游停机仍可能影响全部实例；本功能只解决 Agent 进程/所在主机冗余。
