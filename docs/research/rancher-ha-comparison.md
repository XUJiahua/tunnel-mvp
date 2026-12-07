# Rancher 多控制面机制与本项目的比较

调研日期：2026-10-21。源码固定为 Rancher `v2.15.2`（`272e65580ca92b9dc51e0f0f0f9ae9d6d356e3b8`），其 Wrangler 依赖为 `v3.7.2`；部署说明取官方当前文档。本文区分源码确认与架构推论，未部署 Rancher 或执行故障实验。[Rancher tag](https://github.com/rancher/rancher/tree/v2.15.2)、[依赖版本](https://github.com/rancher/rancher/blob/v2.15.2/go.mod)

## 结论

Rancher 将不同问题交给不同机制：管理 Kubernetes 的 API/etcd 保存共享状态，多个 Rancher 副本接入负载均衡；全局控制器通过 Kubernetes Lease 选主，下游集群控制器按 peer 集合分配 owner；Agent 隧道另由 remotedialer peer 网络跨副本访问。全局控制器 leader、下游集群 controller owner 和持有 Agent WebSocket 的副本是不同概念，不能统称为一个“主节点”。[HA 部署](https://documentation.suse.com/en-us/cloudnative/rancher-manager/latest/en/installation-and-upgrade/best-practices/high-availability-installs.html)、[Wrangler context](https://github.com/rancher/rancher/blob/v2.15.2/pkg/wrangler/context.go)、[controller ownership](https://github.com/rancher/rancher/blob/v2.15.2/pkg/controllers/managementapi/usercontrollers/ownership.go)、[隧道 peer manager](https://github.com/rancher/rancher/blob/v2.15.2/pkg/tunnelserver/peermanager.go)

## 共享状态与部署

官方推荐在专用 Kubernetes 集群用 Helm 安装 Rancher；典型 HA 部署为三个节点和三个 Rancher 副本，前置 LB。在官方描述的典型部署中，Rancher server 数据由管理集群的 etcd 保存，etcd 需要多数派；准确边界是“共享管理 Kubernetes 的持久化”，不把 etcd 说成所有 Kubernetes 安装的唯一底层存储。这里说的是 Rancher 2.x 推荐的 Kubernetes HA 安装，不是早期 Rancher 1.x 的外部 SQL 架构。[官方 HA 安装说明](https://documentation.suse.com/en-us/cloudnative/rancher-manager/latest/en/installation-and-upgrade/best-practices/high-availability-installs.html)

源码通过 Kubernetes REST config 创建管理资源 controller/client，安装 CRD；用户、Token、集群等管理对象都是 Kubernetes 资源。Token API 的创建、更新和删除调用共享 Kubernetes client；新扩展 Token API 的底层为 `cattle-tokens` namespace 中的 Secrets，而不是每个 Pod 单独保存的会话表。[初始化](https://github.com/rancher/rancher/blob/v2.15.2/pkg/rancher/rancher.go)、[认证资源定义](https://github.com/rancher/rancher/blob/v2.15.2/pkg/apis/management.cattle.io/v3/authn_types.go)、[Token manager](https://github.com/rancher/rancher/blob/v2.15.2/pkg/auth/tokens/manager.go)、[扩展 Token store](https://github.com/rancher/rancher/blob/v2.15.2/pkg/ext/stores/tokens/tokens.go)

架构推论：Rancher 复用 Kubernetes 的持久化和协调能力，把这部分 HA 复杂度放到管理集群；管理集群的 API、etcd、网络及备份因此仍然是 HA 的前提。不能把多个 Rancher Pod 等同于整个系统已无单点。[依据：官方部署与 etcd 说明](https://documentation.suse.com/en-us/cloudnative/rancher-manager/latest/en/installation-and-upgrade/best-practices/high-availability-installs.html)

## 全局控制器选主

`pkg/wrangler/context.go` 创建 `leader.NewManager("", "cattle-controllers", k8s)`；`pkg/multiclustermanager/app.go` 把管理控制器注册放进 `OnLeaderOrDie`。Wrangler `v3.7.2` 使用 `coordination.k8s.io` Lease，空 namespace 默认为 `kube-system`；默认 LeaseDuration 45 秒、RenewDeadline 30 秒、RetryPeriod 2 秒，可通过环境变量覆盖。非正常失去领导权时进程 Fatal 退出，正常 context 取消则退出 0。这些是默认配置和代码行为，不是故障恢复 SLA。[Rancher context](https://github.com/rancher/rancher/blob/v2.15.2/pkg/wrangler/context.go)、[管理控制器启动](https://github.com/rancher/rancher/blob/v2.15.2/pkg/multiclustermanager/app.go)、[Wrangler leader manager](https://github.com/rancher/wrangler/blob/v3.7.2/pkg/leader/manager.go)、[Wrangler Lease 实现](https://github.com/rancher/wrangler/blob/v3.7.2/pkg/leader/leader.go)

源码同时区分全副本 handler/索引注册与 leader 回调；因此应解释为“API 多副本，部分全局后台任务选主”，不能解释为“只有一个 Rancher 副本能接收请求”。[Rancher Start/New](https://github.com/rancher/rancher/blob/v2.15.2/pkg/rancher/rancher.go)

## 下游集群 controller owner

`ownership.go` 根据 peer 集合和下游 Cluster UID 确定 owner。`v2.15.2` 中 `consistent-hashing-cluster-ownership` 默认 `false`，默认走 legacy CRC32 分桶；开启后走 rendezvous hashing，以减少 peer 变化时迁移的集群数量。不能把一致哈希写成该版本的默认行为。[ownership.go](https://github.com/rancher/rancher/blob/v2.15.2/pkg/controllers/managementapi/usercontrollers/ownership.go)、[feature 默认值及 newFeature 参数](https://github.com/rancher/rancher/blob/v2.15.2/pkg/features/feature.go)

peer 变动触发 ownership resync；另有 30 秒 fallback reconcile。`clustermanager.Manager` 在 owner 改变时重建相应 controller context；owner 注册完整 cluster controllers，其他副本注册 follower controllers。feature 翻转时会取消旧 controller context，准备重启，避免混用两种 owner 算法。[usercontroller.go](https://github.com/rancher/rancher/blob/v2.15.2/pkg/controllers/managementapi/usercontrollers/usercontroller.go)、[clustermanager.Manager](https://github.com/rancher/rancher/blob/v2.15.2/pkg/clustermanager/manager.go)

边界：这里确认的是控制器职责分配，不能仅凭 owner 计算推出它等同于本项目 Agent 路由的 generation fencing，或保证所有网络分区下绝不重叠执行。[依据：owner 算法](https://github.com/rancher/rancher/blob/v2.15.2/pkg/controllers/managementapi/usercontrollers/ownership.go)

## 隧道跨副本访问

`startPeerManager` 读取 ServiceAccount token，并确保可供 peer 使用的长期 ServiceAccount Secret；以所选 Pod IP 为 PeerID，watch 配置中的 Kubernetes Service Endpoints，对出现/消失的地址调用 `AddPeer` / `RemovePeer`，建立 `wss://<peer IP>/v3/connect` 连接。Pod 发现来自 Kubernetes，不靠手工维护每个副本地址。[peer manager](https://github.com/rancher/rancher/blob/v2.15.2/pkg/tunnelserver/peermanager.go)

Rancher `v2.15.2` 固定 remotedialer `v0.6.1`。其 session manager 优先寻找本地 Agent session，再找 peer 公布的 session；session 增删通过 AddClient/RemoveClient 消息传播。peer 收到针对某个 client 的拨号请求时，再调用自己的 Server Dialer。因此“请求到 A，Agent 在 B”可经 A→B→Agent 转发，数据库不保存 WebSocket 本身。[依赖版本](https://github.com/rancher/rancher/blob/v2.15.2/go.mod)、[session manager](https://github.com/rancher/remotedialer/blob/v0.6.1/session_manager.go)、[session 消息](https://github.com/rancher/remotedialer/blob/v0.6.1/session.go)、[peer 拨号](https://github.com/rancher/remotedialer/blob/v0.6.1/peer.go)

安全边界：该版本 peer 采用共享 PeerToken 验证身份；remotedialer 的 peer TLS client 配置含 `InsecureSkipVerify: true`。这是上游现状描述，不作为本项目实现建议，更不能称作本项目的节点 mTLS 等价方案；本项目应保留自己的证书验证与节点身份约束。[peer token 校验](https://github.com/rancher/remotedialer/blob/v0.6.1/server.go)、[peer TLS 配置](https://github.com/rancher/remotedialer/blob/v0.6.1/peer.go)

## 故障恢复与流量范围

Agent 在 `ClientConnect` 返回后等待 5 秒再重连；remotedialer Session Close 关闭该 session 中的连接。因此可以恢复后续连接，但不能据此声称原有 exec、watch、WebSocket 或 TCP 流无缝迁移；这里的 5 秒也不是整体恢复时间保证。[Agent 重连循环](https://github.com/rancher/rancher/blob/v2.15.2/cmd/agent/main.go)、[Session Close](https://github.com/rancher/remotedialer/blob/v0.6.1/session.go)

Rancher 的普通下游工作负载不以管理 Server 为业务流量必经路径。官方说明：即便 Rancher 被删除或不可恢复，下游工作负载仍可正常运行；管理访问则取决于集群类型及是否预先准备 ACE/kubeconfig 等入口。对比之下，本项目通过网关提供的业务访问持续依赖 Server 与 Agent，不能把 Rancher“管理面中断、业务继续”的故障影响直接类推过来。[官方 FAQ](https://ranchermanager.docs.rancher.com/v2.14/faq/rancher-is-no-longer-needed)、[本项目架构](../../README.md)

## 认证、退出与撤权边界

`NewAuthenticator` 使用 Token informer indexer 与 User lister；`Authenticate` 检查 Token 是否启用、认证提供方是否禁用、用户是否启用。legacy Token 查缓存，miss 后才通过 Kubernetes client 查询。扩展 Token 的底层 Secret store 也可使用缓存。这不是每个请求强一致直读 etcd 的实现。[请求认证](https://github.com/rancher/rancher/blob/v2.15.2/pkg/auth/requests/authenticate.go)、[扩展 Token Get/GetSecret](https://github.com/rancher/rancher/blob/v2.15.2/pkg/ext/stores/tokens/tokens.go)

退出 handler 清除浏览器 Cookie，执行提供方 logout，然后调用 `DeleteTokenByName` 删除共享会话 Token。可确认的机制是共享认证对象加 informer/cache 更新传播；不能由此推出所有节点上的既有 WebSocket、exec、watch 等连接都在固定时间内关闭。[logout handler](https://github.com/rancher/rancher/blob/v2.15.2/pkg/auth/logout/handler.go)、[Token 删除](https://github.com/rancher/rancher/blob/v2.15.2/pkg/auth/tokens/manager.go)、[认证缓存](https://github.com/rancher/rancher/blob/v2.15.2/pkg/auth/requests/authenticate.go)

未验证项：跨节点撤权的最大传播延迟、管理 API 不可用时已缓存授权的继续使用边界、全部长流的撤销语义、故障切换对已有请求的实际影响。尤其不能把 Rancher 的实现当成本项目“5 秒授权租约、正常调度时到期关闭”的等价证明，也不能将其描述为固定五秒墙钟撤权保证；该行为需要独立追踪和测试。[本项目共享认证边界](../design/shared-authentication.md)

## 对本项目的启示（架构判断）

可借鉴的是职责拆分：共享持久化、后台工作协调、Agent 隧道路由、认证传播分别设计与验收；选择 PostgreSQL 的本项目可以保留自己的共享存储，不必为复制 Rancher 的部署形态而引入 Kubernetes。Rancher 的代码说明了这些问题需要不同机制，不能只加 LB 或只共享数据库。[依据：context](https://github.com/rancher/rancher/blob/v2.15.2/pkg/wrangler/context.go)、[ownership](https://github.com/rancher/rancher/blob/v2.15.2/pkg/controllers/managementapi/usercontrollers/ownership.go)、[认证](https://github.com/rancher/rancher/blob/v2.15.2/pkg/auth/requests/authenticate.go)
