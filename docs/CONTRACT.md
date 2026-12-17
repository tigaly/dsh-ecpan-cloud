# @tigaly/dsh-ecpan-cloud 契约（v0.2.0）

本文件是本包的**权威契约**，与 `README.md` 冲突时以本文为准。所有条目都能在源码或测试里找到对应证据。

---

## 1. 连接所有权

| 项目 | 结论 | 证据 |
|---|---|---|
| 注入 | `inject: ['ecpanClient']` | `src/index.mjs` |
| 使用的方法 | `list()` `get(botId)` `status()` `subscribe()` | `src/cloud/connection.mjs` |
| 禁止的方法 | `connect` `start` `stop` `close` `onMessage` `addBinding` | 同上 + `scripts/check.mjs` 对产物做字符串断言 |
| 云 transport | 本插件发布 `ctx.ecpanCloudTransport`，lazy 持有 cloud-only `CdpTargetPool` | `src/cloud/transport-provider.mjs` |
| 缺失时 | 插件照常加载，能力全部 `ecpan-cloud-unavailable` | `test/plugin.test.mjs` |
| 单实例 | 二次 load 复用已发布的 `ctx.ecpanCloud`，不建第二套 Store/pool | `test/plugin.test.mjs` |

`ctx.ecpanClient.get()` 在未连接时返回 `null` 而**不会**开连接（官方 connector 契约）。本包的「不新建 IM 连接」指不新建 `EcpanChannel`、不接管消息 binding/生命周期；vendored 云底座自己的 pool 只对 `im/portal/wps` 目标做只读求值，并在 close 时释放。

**「缺失」的两种情形要说清**：真实 Cordis 里 `inject: ['ecpanClient']` 会在该服务不存在时让插件保持 `pending`（这是 brief 要求的注入语义，不是降级）；本包实测的降级路径覆盖的是 **服务存在但不完整**（缺 `list`/`get`/`status`）、**运行期被移除**、以及**直接 `apply` 时没有 client** 三种。三者都返回 `ecpan-cloud-unavailable` 并记录一次 warn。

### 1.1 身份双证

`provider.identity.accountId` 是权威身份；若 `channel.readIdentity()` 存在，则在**重建 handle**时再读一次，两者不一致 → `ACCOUNT_MISMATCH`（reason `identity-double-check`）。读取失败 → `ecpan-cloud-unavailable`（reason `identity-check-failed`），不降级为「用前者凑合」。

### 1.2 连接新鲜度

`connectionKey = satoriId | accountId | (channel ? 'channel' : 'no-channel')`，并额外比较 channel 对象身份（connector 为每个 raw channel 生成一个受限代理，重连即换对象）。key 变化 = 新连接：

- 重建 handle；
- `connectionGeneration += 1`；
- 若账号变了，`accountEpoch += 1`。

`subscribe()` 只用于可选的 reconnection watcher：channel 被替换时丢弃缓存 handle 并重新订阅（`docs/CONTRACT.md` 记录的已知限制所要求的消费方动作）。watcher 失败不影响读路径。

### 1.3 云目标身份双证与 pool 生命周期

`transport-provider.mjs` 的 `accountResolver(target, evaluate)` 并行执行 `portalCookieAccountResolver(target, evaluate)` 与官方 channel 的 `readIdentity()`。Cookie 证据、IM live identity、当前 `cloudSubject` 三者必须一致，否则 `ACCOUNT_MISMATCH` / `cloud-target-account-mismatch`。

pool 只在第一次云调用时创建；相同 `providerId + channel + cloudSubject + connectionGeneration` 复用，频道或账号代际变化时关闭旧 adapter/pool 并新建。每次调用都重新 `connection.resolve()`，不会把旧 handle 当作永久凭据。无 `readIdentity` → `ecpan-cloud-transport-unavailable` / `identity-check-unavailable`；卸载后调用 → `transport-provider-closed`。

---

## 2. 能力面三张清单

### 2.1 已实现

| 操作 | 域 | Scope | 依赖 | 说明 |
|---|---|---|---|---|
| `contacts.search` | collaboration | `contacts.read` | `channel.searchUsers` | 手机号强制掩码（`138****1111`） |
| `contacts.get` | collaboration | `contacts.read` | `channel.userInfo` | 未命中 → `RESOURCE_NOT_FOUND` |
| `drive.list/info/parents/capacity/read/download` | drive | `drive.read` | vendored drive adapter | 分页、元数据、容量、受控下载 |
| `groups.list/listFiles/listDirectories/path/getPath/getFile/read/download` | groups | `groups.read` | vendored group adapter | 目录、精确文件、受控下载 |
| `collaboration.list/permissions/info/read/download` | collaboration | `collaboration.read` | vendored collaboration adapter | 只读权限与 office snapshot |
| `wps.readWord/listExcelSheets/readExcel/waitForPersistence` | collaboration | `collaboration.read` | vendored WPS adapter | live editor 读取与持久化核对 |
| `knowledge.roots/search/read` | knowledge | `knowledge.read` | drive/groups transport + Grant roots | 有界 BFS、精确读取、`AMBIGUOUS_NAME` |
| `artifacts.renew/release` | drive 或 groups | `artifacts.lease` | 本地受控 artifact | 绑定账号代际的有限租约 |

另提供 Host 侧门面（非消费面）：`status()` `account()` `capabilityReport()` `settings.{list,get,set}` `grants.{list,get,create,update,revoke,confirm,migration}` `describe()` `capabilities(call)` `close()`。

插件详情页管理面板通过 Typert Remote 暴露 `status/account/settingsGet/settingsSet/grantsList/grantsCreate/grantsUpdate/grantsRevoke/grantsConfirm/groupsSearch/groupsResolve`。浏览器不接触 store；`src/cloud/management.mjs` 在 Host 重查 provider、账号代际、revision、patch 白名单与 scope/resource 兼容关系。新建 Grant 一律先停用，账号离线仅允许撤权。

### 2.2 明确不可用（有实现或需要外部提供者，缺条件时失败）

| 场景 | 错误码 | reason |
|---|---|---|
| `ctx.ecpanClient` 缺失/不完整 | `ecpan-cloud-unavailable` | `ecpan-client-absent` / `ecpan-client-incomplete` |
| 未连接任何 bot | `ecpan-cloud-unavailable` | `no-connected-bot` |
| provider 未就绪 | `ecpan-cloud-unavailable` | `not-ready` |
| provider 无已验证身份 | `ecpan-cloud-unavailable` | `identity-unverified` |
| 指定 provider 未连接 | `ecpan-cloud-provider-unknown` | `not-connected` |
| 多个 bot 且未指定 | `ecpan-cloud-provider-ambiguous` | `multiple-providers`（**连接层**行为；服务入口要求显式 `providerId`，缺失即 `INVALID_ARGUMENT`，见 B3） |
| 无 `ecpanCloudTransport` 提供者（被替换/移除） | `ecpan-cloud-transport-unavailable` | `no-transport-provider` |
| transport 缺方法 | `ecpan-cloud-transport-unavailable` | `transport-method-missing` |
| 官方 channel 不能重读身份 | `ecpan-cloud-transport-unavailable` | `identity-check-unavailable` |
| 本插件 transport 已关闭 | `ecpan-cloud-transport-unavailable` | `transport-provider-closed` |
| channel 缺方法 | `ecpan-cloud-transport-unavailable` | `channel-method-missing` |
| 服务已关闭 | `ecpan-cloud-unavailable` | `service-closed` |
| IM Turn 轨 | `ecpan-cloud-capability-not-implemented` | `im-turn-proof-bridge-missing` |

### 2.3 未做（一律显式报错）

`collaboration.share/revokeShare/deliverShare`、`wps.appendWord/writeExcelCell/save`。

报错码统一 `ecpan-cloud-capability-not-implemented`（reason `not-implemented`）。这些方法**存在且是函数**，因此能力探测会走到显式错误，而不是误判为「取到了错误的服务」。

未实现的是需要跨进程互斥与持久幂等账本的写操作。管理面使用 Typert Remote，不再新增旧 `/ecpan-cloud` RPC channel。

---

## 3. 授权语义

### 3.1 管路顺序

```
ready → handle(身份+代际) → resource → 域开关 → Grant → 限流 → 审计(started) → 操作 → 审计(success) → envelope
```

任一步失败即中止；失败也会落一条 `decision:'deny'` 的审计（`test/service.test.mjs`）。

### 3.2 Grant 字段

```
{ grantId, callerId, providerId, botId(=providerId, deprecated),
  cloudSubject, accountEpoch, scopes[], resources[], revision,
  expiresAt, notBefore, enabled, migrationState }
```

`resources` 是**结构化对象**，四种 kind：`drive-root` / `group-space` / `conversation` / `delivery-target`；精确比较，不支持 URL、通配符、前缀匹配（`src/cloud/grants.mjs`）。

`group-space.groupId` 统一去掉 `g` 前缀（`g1` 与 `1` 同名），配置里的授权群白名单同样归一（`src/cloud/config.mjs`）。

### 3.3 patch 白名单

**只允许**：`scopes` `resources` `expiresAt` `expiry` `notBefore` `enabled`。

身份字段（`grantId` `callerId` `providerId` `botId` `cloudSubject` `accountEpoch` `accountGeneration` `revision`）出现在 patch 里 → `ecpan-cloud-grant-identity-immutable`，且**不写入、不 +1 revision**（有逐字段单测）。

`createGrant` 的 `cloudSubject` / `accountEpoch` / `providerId` 只能由连接层注入；调用方传入不同值 → 同上错误。传入相同值（回声）被容忍，便于 Host 透传自己的上下文。

`grants.update({enabled:true})`：若该 Grant 的 `accountEpoch` 与当前连接不同，**拒绝**（`GRANT_ACCOUNT_CHANGED`，reason `legacy-epoch-cannot-be-enabled`）；`enabled:false` 恒允许。这是旧实现「旧代际只能停用不能启用」的等价实现（`cloud-rpc.mjs:334-337`，用例 D5）。

### 3.4 确认启用（唯一跨越 `enabled:false` 的路径）

`grants.confirm(grantId)` / `grantStore.confirmAccount()` 是迁移期唯一能把 Grant 重新打开的入口，subject 取自**当前连接层**。它对身份的两半都设了守卫：

| 当前 Grant 状态 | 请求的 providerId 与 Grant 相同 | 不同 |
|---|---|---|
| 已绑定（`cloudSubject` 非空），且账号相同 | 允许（幂等） | **拒绝** `provider-rebind-forbidden`，`allowProviderMapping` 也不放行 |
| 已绑定，账号不同 | — | **拒绝** `account-rebind-forbidden` |
| 迁移中（`needs-account-confirmation`，`cloudSubject` 为空） | 允许 | 默认**拒绝** `provider-mapping-required`；显式传 `allowProviderMapping:true` 才允许，并在审计里落 `action=grants.confirm, providerCode=PROVIDER_MAPPED` |

跨 bot 映射存在的唯一理由是 P4 切换：旧 `ecpan_<hash>` → 连接器 `bot-<hex>`。它必须是**可见的管理决定**，不能是确认时顺手发生的静默改写——否则「bot-2 的 Grant 被 bot-1 确认启用」就没有任何可追溯痕迹（回归用例：`test/service.test.mjs` 的 D1 用例）。

### 3.4 账户绑定（双条件）

```
allowed ⇔ enabled ∧ 时间窗 ∧ callerId 匹配 ∧ providerId 匹配
        ∧ cloudSubject 相等 ∧ accountEpoch 严格相等
        ∧ revision 相等 ∧ scope 命中 ∧ resource 精确命中
```

`accountEpoch` 用严格相等（`"7" !== 7`）。任一半失败都是 `GRANT_ACCOUNT_CHANGED`，并用 `reason` 区分：

- `cloud-subject-changed`：换了账号；
- `account-epoch-changed`：同一账号，但纪元已经因为中间换过号而前进过（A→B→A）；
- `cloud-subject-missing`：老 Grant 没有被确认过（正常情况会先被 `GRANT_DISABLED` 拦下）。

### 3.5 域开关与群语义

- 域默认全关；开启域仍不授予任何资源。
- 个人空间要求 `actor === cloudSubject`（显式回声，否则 `PERSONAL_ACTOR_MISMATCH`）。
- 群空间要求 `groupId ∈ authorizedGroupIds` 且该列表非空；**空列表 = 拒绝**（`reason: 'no-authorized-groups'`）。这是审计 §9.3 C9 的定案，不是旧实现的「空=不额外限制」——后者的兜底依赖 IM Turn，而本包不服务 IM Turn。
- `callKind: 'im-turn'` → `CAPABILITY_UNAVAILABLE`（reason `im-turn-track-not-served`），绝不下沉到 Service 规则。

---

## 4. 账号代际（最重要）

### 4.1 持久化

`<dataDir>/account-epoch.json`：

```json
{ "version": 1, "accountEpoch": 3, "epochAccountId": "u1234567", "updatedAt": "2026-12-14T…Z" }
```

`observe(cloudSubject)` 的判定：

| 情况 | 结果 | reason |
|---|---|---|
| 无基线（首次安装） | `epoch = 1`，写基线 | `baseline-created` |
| 有纪元但基线为空（撕裂文件） | `epoch = 原值 + 1` | `baseline-missing` |
| 同账号重连 | **纪元不变** | `account-unchanged` |
| 换账号 | `epoch = 原值 + 1` | `account-changed` |
| 基线存在但纪元为 0 | `epoch = 1` | `baseline-epoch-invalid` |

三条硬规则：

1. **全局单调**：只有「签名账号 ≠ 持久基线」才 +1；绝不按账号分键（A→B→A 会复活旧 Grant）。
2. **非变更不落盘**：同账号重连不重写文件（`mutateIf({write:false})`），并发观察被同一队列串行化。
3. **只有连接层产出**：`accountEpoch` 来自 `CloudConnection`；云服务只读 `handle.accountEpoch`，内部没有第二份计数器。

### 4.2 A→B→A 判据

`MIGRATION.md` §8 第 5 条：判据是错误码 `GRANT_ACCOUNT_CHANGED`，**不是**「epoch 值不同」。本包的实测输出见测试 `test/service.test.mjs` 的 `A→B→A` 用例与 `test/grants.test.mjs` 同名用例：

```
A 签发（epoch=1, cloudSubject=u-alpha）
→ 切 B：GRANT_ACCOUNT_CHANGED / cloud-subject-changed
→ 切回 A：GRANT_ACCOUNT_CHANGED / account-epoch-changed   ← cloudSubject 已与 Grant 相同，仍拒绝
```

### 4.3 老 Grant 迁移

- 没有 `cloudSubject` 的 Grant：`cloudSubject = null`、`enabled:false`、`migrationState:'needs-account-confirmation'`，并**立即以 version 2 回写**（D7 要求迁移在文件里可见且跨重启保持）。
- **绝不回填当前账号**（审计 §8.1.1 方案 A：明确排除）。
- `updateGrant({enabled:true})` 对迁移中的 Grant → `ecpan-cloud-grant-identity-immutable`（reason `confirmation-required`）。
- 唯一启用路径：`grants.confirm(grantId)` / `grantStore.confirmAccount(...)`，subject 取自**当前连接层**；已绑定的 Grant 不允许改绑（reason `account-rebind-forbidden`）。
- 审计取证：`attributeGrantsFromAudit` 只产出 `single-subject / multiple-subjects / no-evidence` 证据，`autoEnable` 恒为 `false`；零证据与多值一律 fail-closed。

---

## 5. 审计

字段白名单 21 项，未知字段**拒绝**（不是丢弃）。三条禁写正则（URL / 本地绝对路径 / 凭据形状）来自旧实现 `audit.mjs:20-22`。

**本包的改造**（审计 §8.3 R6 / 用例 E5）：`appFileId` / `inviteId` / `existingInviteId` / `fileId` 这类 `key=value` 段在审计里一律改写成 `sha256:<64 hex>`，不再明文落盘。

改写发生在**唯一入口** `createCloudAuditEntry()` 内，由**字段名**驱动（`redactAuditResourceId`），不是靠调用方自觉；重复改写幂等（已是 `sha256:` 的值不再套一层）。有单测覆盖「明文不落盘」「幂等」「只动已知键」「分享形状记录的结构前缀」。

**分享形状（share-shaped）记录的额外规则**：`wpsRoot` 是 `drive-root{parentId:appFileId, recursive:false}`，所以 `resourceId` 的**结构前缀**与 `appFileId=` 指向同一份文档。因此当记录里出现 `appFileId=`/`inviteId=`/`fileId=` 任一段时，`drive-root:<id>:<recursive>` 里的 `<id>` 也一并 hash（`-2` 哨兵除外）。普通目录列举不受影响，仍保留可读的 `drive-root:<folderId>:false`。

> **边界要说清**：这保证的是**机制**，不是**端到端验收**。E5 原文要求「协作分享一次后读 `audit.json`」，而 `collaboration.share` 本包未实现（见 §2.3），所以今天没有任何生产路径会生成 `inviteId=…`。E5 的端到端验收必须在 share 落地时按 E5 原文复跑；在那之前，本文只声明「一旦有带着这些键的审计条目，明文一定不会落盘」。

**不入审计**：`connectionGeneration`（§8.1.1 第 4 条：永不进入审计断言）。传入即 `UNSAFE_AUDIT_METADATA`。

有界保留默认 10000 条；损坏即 `ecpan-cloud-audit-store-corrupt`，不当作空日志。

---

## 6. 与官方 connector / 旧实现的边界

| 关注点 | 本包 | 说明 |
|---|---|---|
| CDP 连接 | 官方 IM channel 仍由 connector 独占；本插件另持 cloud-only lazy pool | `transport-provider.mjs`，close 释放 |
| `EcpanChannel` | 不构造 | `ctx.ecpanClient` 的 channel 是受限代理，生命周期成员调用即 `ecpan-client-forbidden` |
| IM Turn | 不服务 | 证明材料在 IM 宿主内部 |
| 消息发送 | 不发送 | 发送路径归 `ctx.ecpanMessaging` 的目标账本 |
| 云底座 | contract/core/adapter 源码 vendored 并 inline；Grant/Audit 仍用本插件结构化实现 | `vendor/ecpan-cloud/` |
| 旧 `dsh-im` runtime | 运行时无 import、无 cloudHandle、无 Service 依赖 | 三包源码只读快照已复制到本包 |

---

## 7. 未决项（需主 agent / 后续里程碑定案）

| ID | 内容 | 影响 |
|---|---|---|
| `R-PROVIDER-ID-AXIS` | `providerId` 目前 = connector 记录的 `botId`（`bot-<hex>`）。它仍是「机器人记录 id」，不是纯粹的「本机账号绑定 id」。审计 §7.3 期望后者；在 connector 提供稳定账号 id 之前，本包按 `providerId ?? botId` 双向兼容 | 语义债，不影响安全不变量（账号由 `cloudSubject` 精确绑定） |
| `R-DUAL-WRITER` | 与旧 `dsh-im` cloud host 并存时禁止共用一个 dataDir（原子写只保证进程内） | 默认数据目录已规避 |
| `R-UI` | 管理面板、Host Remote、真实 Typert/Gateway 双 Context 与构建产物端到端测试均已通过 | Desktop profile 内的浏览器视觉与真实客户端 CDP 验收仍由主 agent 执行 |
| `R-WRITE` | WPS 保存、分享、投递未实现；`wps.write` scope 已在 contract 里登记但无执行路径 | 需要跨进程互斥 + 持久幂等账本后才可做 |
