# 云空间群组空间 → DSH 会话知识库：调研与设计方案

- 版本：**v1.4**（2026-12-16，P0 实测回填：群组空间寻址打通、检索不收敛、群名命中）
- 目标插件：仓库 `D:\pi\dsh-ecpan-cloud`（包 `@tigaly/dsh-ecpan-cloud` 0.2.0，运行 DSH 0.3.0-rc.2）
- 关联 Timeline：`tree-26c898cfc18a343d`
- 配套文档（同目录）：`current-state.md`、`research-dsh-extension-points.md`、`PLAN.md`、`tools/verify-citations.mjs`（引用可解析）、`tools/verify-claims.mjs`（事实断言）
- **用户已定标**：目标 = 云盘「群组空间」（`diskType=2`）；会话开关**默认关闭**

## 版本演进（问题 → 改法，这是可信度的一部分）

| 轮次 | 致命问题 | 改法 |
|---|---|---|
| v1.0→v1.1 | 元数据候选池让"正文有答案但文件名无关"永不召回 | 全量 FTS5 索引进 P1；惰性缓存降为原文加速 |
| | JSON+inject 存开关，不可重放；fork 靠 `parentSession`（普通 fork 不写） | 改官方 `command/run`+`command/done` 投影 |
| | 只有 `restrict` | 加 `guard` + 工具内异步重验 |
| | `group-disk` 当"加字段" | 列出全部封闭分支 |
| | hitId 无版本、缓存只 md5 | 两段式 ID + 版本绑定 |
| | 302 泄漏签名 URL | 代理优先 |
| v1.1→v1.2 | 漏了 **subagent_fork 会复制 command 事件** → 子 agent 可能"继承"开启 | 投影按 `inheritedEventCount` 门禁（§6.1） |
| | done 追加失败与 flush 失败混为一谈 | 两种结果分开（§6.1） |
| | registry 只靠 created/已有/disposed，同 turn 内开关不生效 | 加 `session/event` 订阅驱动（§7.3） |
| | "旧调用 KB_DISABLED" 与 `UNKNOWN_TOOL` 事实矛盾 | 拆成两种验收（§7.3） |
| | A/B 两型共用 `authorizedGroupIds` 会跨空间串权 | 按 kind 分命名空间（§7.1） |
| | 命中无 citationId；SHA-256 与云端元数据不可比 | 命中必带 citationId；下载前核 md5/version、下载后核 sha256（§7.2/§7.4） |
| | 缓存键不含账号代际 | 索引/缓存键含 provider+subject+epoch+revision（§8） |
| | preview URL 绕过撤权；代理会执行 HTML/SVG | 一律藏 auth-required 路由后；MIME 白名单 + CSP sandbox（§7.5） |
| v1.2→v1.3 | **handler 直改 registry**，与"投影单一真相"自相矛盾 | handler 只校验参数并返回；registry 只在投影提交后重算（§6.1/§7.3） |
| | 同一张表里既写 done 失败"已生效"又写"不得称已生效" | 四行结局表：**done 未提交 ⇒ 状态不变 + "未生效"**；只有 done 已提交才谈已生效（§6.1） |
| | `command/done` **没有 `name` 字段**，无法按名订阅 | 改为"任一 `command/run\|done` → 重问投影 → 与缓存比对，变了才动 registry"（§7.3） |
| | 群根 `parentId` 写死 `'0'`，与既有 `<groupId>` 形态证据冲突 | 删除死值，改 `resolveGroupDiskRoot()` 常量表 + P0 实测门禁（§7.1、PLAN P0-3） |

---

## 1. 结论：能不能做到

**能做。** 但两件事必须先说清楚：

1. 云空间**没有**服务端全文检索，所以"按正文检索"只能由插件在本地建索引与解析承担。这不是优化项——用"按需下载"糊过去会造成"文档里明明有答案却返回未找到"的假阴性。
2. 目标空间（`diskType=2`）的**真实端点与可达性尚未实测**，P0 必须先钉死，否则工期与链接方案都是估计。

| 需求 | 现状 | v1.2 落法 |
|---|---|---|
| 选云盘群组空间为知识库 | 面板只能选 IM 群；服务层丢 `diskType` | 新增 `group-disk` 全链路（§7.1，12 处封闭分支） |
| 会话内开关 | 插件零工具、零开关 | `/kb on\|off` → `command/run\|done` → 投影 → registry（四源同步） |
| 按内容检索 + 摘要 | 只有文件名 `includes` | FTS5 全量索引（bigram 预切）+ 窗口摘录 |
| 文件链接 | 无链接；云端只有签名短时 URL | 全部走 auth-required 路由，代理流式返回 |
| 引用可重定位 | `read` 有 artifact citation，**`search` 没有** | 命中自带 `citationId`（含 revision），`read` 必传 |

**做不了 / 可能做不了**：扫描件 PDF（无文本层）、超大 Excel/加密文档 → 降级为"元数据 + 链接"；群空间遍历**无法证明完整**（provider 不返总数）→ 必须是 `'unknown'`。

---

## 2. 需求与验收

| # | 需求 | 验收口径 |
|---|---|---|
| R1 | 选云盘群组空间为知识库 | 面板可选空间与子目录；A/B 两型**互不串权**（同号 ID 也不串）；未授权不可见 |
| R2 | 会话内可开关 | 关：新 step 无该工具 schema + guard 拒绝 + 工具内拒绝；开：反之；状态来自会话日志，重启/重放/fork 一致 |
| R3 | 像联网搜索一样检索 | **文件名与查询无关、正文含答案**必须命中；两字中文词必须命中 |
| R4 | 摘要 | 命中窗口摘录 + 覆盖度（`true/false/'unknown'` + 扫描条数 + 是否截断） |
| R5 | 文件链接 | 可点开；链接不含签名参数；**撤权后立即失败**（含 preview 形态） |
| R6 | 引用可重定位 | 命中即带 `citationId`（revision 级）；文件变更后旧引用明确失效 |

**非目标**：写入/上传、分享投递、跨账号检索、向量语义检索、未授权空间探测。

---

## 3. 现状事实（file:line 相对仓库根）

### 3.1 能力面
- `knowledge.roots/search/read`（`src/cloud/service.mjs:348`、`1238-1397`）；scope `knowledge.read` → `drive-root|group-space`（`src/cloud/scope-resources.mjs:15`）。
- 根 ID：`group-<groupId>-<dirId>` / `drive-<parentId>[-recursive]`（`src/cloud/knowledge.mjs:29-38`）。
- 预算：`maxRoots 4 / maxDepth 6 / maxItemsPerRoot 2000 / maxItems 8000 / 30s`（`src/cloud/knowledge.mjs:20-27`）。

### 3.2 检索只按文件名
`src/cloud/knowledge.mjs:104-110` 就是 `fileName.includes(query)`。命中对象（`src/cloud/knowledge.mjs:84-101`）含 `rootId/kind`、各类 ID、`fileType/diskType/version`、`fileName/fileSize/fileMd5`、`parentPath`，**没有 `resource`，也没有 revision 级引用**。

### 3.3 云盘群组空间当前不可达
- 适配器支持 `diskType`（默认 1），列表打 `/drive/service/disk/search.do?func=disk:search`（`vendor/ecpan-cloud/adapter/src/drive.js:17`、`108-146`）。
- 服务层 `driveRoot()` **没有 `diskType`**（`src/cloud/service.mjs:153-160`）；`drive.list` 组装与透传都不带（`src/cloud/service.mjs:874-907`）；知识扫描只传 `{parentId,page,pageSize}`（`src/cloud/knowledge.mjs:154`）。
- 面板走 `handle.channel.searchGroups()` ⇒ IM 群（`src/cloud/management.mjs:176-198`）。
- 另有 `group:groupList / group:groupInfo` 一组入口（既有实测见 `dsh-im/docs/research/knowledge-base-todo.md:68-83`），与 `GroupSpace/*` 不是同一套。

> **v1.4 已实测（推翻上面两条旧认知）**：
> 1. 云盘群组空间**可以列目录**，端点是 `group:groupList`，但**必须带空间创建者的 `createdByUsn`**；缺它就一律 `errors.findParentFolderNotExisted`（这条错误信息极具误导性，P0 前 11 次失败全栽在这）。实测：`parentId:"750780"` + `createdByUsn:10054994` → `S_OK`/15 条；再列子目录 → `S_OK`/16 条（`tools/verify-group-root-lister.mjs`）。
> 2. `diskType=2` 的 `disk:search` 对**任何**群组目录都报"目录不存在"，**不是**列目录的正确端点——旧记录 `dsh-im/docs/research/knowledge-base-todo.md:70-72` 的 `parentId:"607016"` 已被推翻。
> 3. 搜索侧 `disk:searchIndex` 的 `parentId` **不是范围过滤器**（-2 / 两个不同 groupId 返回的 16 条 ID 集合完全相同）→ 授权过滤必须放在本地。

### 3.4 硬缺陷：search→read 契约断裂
- 命中无 `resource`（`src/cloud/knowledge.mjs:84-101`），`knowledge.read` 强制 `createResourceRef(input.resource)`（`src/cloud/service.mjs:1346`）。
- group 分支用**根的** `groupId/dirId` 调 `groups.getFile`（`src/cloud/service.mjs:1375-1390`），递归子目录命中读不出来；已 fake-transport 复现（`RESOURCE_NOT_FOUND`，见 `current-state.md` §6.2）。
- 转换 helper `knowledgeItemReference` 无调用点、未导出（`src/index.mjs:247-252`）。
- **直接采信调用方 `dirId` = 修成越权**；正确修法见 §7.4。

### 3.5 DSH 侧机制（已核实）

| 用途 | 机制 | 证据 |
|---|---|---|
| 注册/限制/拒绝 | `tools.register` / `restrict({allow,deny})` / `guard` | `dsh-tools/src/contracts.ts:497-525` |
| 被撤工具的实际表现 | 已声明调用立即失败为 `UNKNOWN_TOOL`（不是拒绝） | `dsh-tools/README.md:82-97` |
| Agent 作用域 | `agent/created` + `agent.ctx`；另需覆盖已存在 agent | `dsh-tools/src/agent-tools.ts:7-49` |
| 会话级状态 | `command/run` / `command/done`（官方事件） | `dsh-commands/src/types.ts:92-118`、`dsh-commands/src/index.ts:334-380` |
| 状态投影 | `ctx.sessionProjections.register({key,apply,view,stateVersion})` → `handle.stateOf(session)` | `dsh-session-projection/src/index.ts:106-135`、`423-476` |
| 落盘确认 | `sessions.flush(session)` | `dsh-session-store/src/index.ts:757` |
| **subagent 会复制父事件** | fork 取父到 `forkAsOf` 的事件，`inheritedEventCount = forkAt+1` | `dsh-subagent/src/manager.ts:1012-1016`、`1052-1060`；`Session.inheritedEventCount` |
| 卡片 | Client `tool.call.toolview`（keyed by 工具名）+ `presentationMeta` | `dsh-client-ui-tool/README.md:39-50`、`dsh-client-ui-tool/src/client/apply.ts:52` |
| 稳定链接 | `webServer.register` + `getOrigin()` | host `webServer` |
| ⚠ 禁止 | 三方自造 Session 事件类型 | `dsh-session/src/types.ts:289+`、practices.md:21 |

---

## 4. 「群组空间」定标

用户已选 **B（云盘群组空间，`diskType=2`）**。三型对照（P0 仍要实测 B 的端点归属）：

| 候选 | 数据面 | 现状 | 正文 |
|---|---|---|---|
| A. IM 群「群文件」 | `/webaace/GroupSpace/*` | ✅ 已实现 | 需解析 |
| **B. 云盘群组空间** | `disk:search`+`diskType=2` 或 `group:groupList` | ⚠ 不可达 | 需解析 |
| C. 协作文档 | `collaboration.*`/WPS | ✅ 已实现 | WPS 可读 |

---

## 5. 总体架构

```
 Web GUI
  ├─ 插件详情页「知识库」：选根（B 型空间选择器 / A 型群选择器，两套独立白名单）+ 覆盖 + 默认开关
  └─ 会话控件 conversation.input.left（药丸）｜conversation.input.model.options（菜单行）
        │ 只做两件事：读投影显示状态；ctx.remote.commands.execute(agent,'/kb on|off')
        ▼
 Host（@tigaly/dsh-ecpan-cloud）
  kb.command     /kb 命令：唯一写入口（command/run + command/done [+ sessions.flush]）
  kb.projection  sessionProjections：按 inheritedEventCount 门禁折叠 → enabled
  kb.registry    四源同步：created / 已存在 agents / disposed / session/event(command/done)
                 → restrict（可见性）+ guard（执行拒绝）+ 工具体内异步重验
  kb.roots       Grant 派生：drive-root / group-space / group-disk（kind 命名空间隔离）
  kb.index       FTS5 全量索引（bigram 预切），键含账号代际与 revision，可续跑
  kb.fetch       受控下载 → 解析（硬预算）→ 窗口摘录
  kb.cite        documentId（稳定） + citationId（revision 级，HMAC）
  kb.open        auth-required 路由：重验后流式代理（MIME 白名单 + CSP sandbox）
  ───────────────────────────────────────────────────────────
  强制面：Grant + provider + cloudSubject + accountEpoch + resource + 限流 + 审计（复用 #execute）
```

---

## 6. 关键决策

### 6.1 会话开关 = `/kb` 命令 + 投影（含 subagent_fork 门禁与 flush 语义）

```
/kb on
 → command/run { commandId, name:'kb', args:'on' }      ← 官方事件，进会话日志
 → command/done { commandId, kind:'success' }        ← handler 不碰 registry
 → sessions.flush(session)                              ← 显式落盘确认
```

**handler 的唯一职责是校验参数并返回结果**（v1.3 修正评审 #30-B2）：它**不写** registry、不写 Client 状态、不写提示词。所有派生状态都只由投影在 `done` 提交后触发一次重算（§7.3 第四源）。否则"投影是单一真相"就成了空话，而且会出现"命令失败但工具已打开"的中间态。

**投影 `apply(state, event)`（纯函数，`stateVersion=1`）**：

| 事件 | 条件 | 状态变化 |
|---|---|---|
| `command/run` name='kb' | 且 **不属于继承段**（见下） | 记 `pending[commandId] = args` |
| `command/run` name≠'kb' | — | 原样返回（同引用） |
| `command/done` kind='success' | `pending[commandId]` 存在且不属于继承段 | `enabled = args==='on'`，删 pending |
| `command/done` kind='error' | — | 删 pending（**保留旧值**） |
| 其它 | — | 原样返回 |

**继承段门禁（v1.2 新增，评审 B2①）**：`subagent_fork` 会把父事件复制到子会话，`inheritedEventCount` 之前的 `/kb` 事件**不算子会话的选择**。

```js
const inherited = session.header.origin === 'subagent'
  ? session.inheritedEventCount
  : 0            // 普通 fork/resume 不复制事件，全量参与折叠
if (event.seq < inherited) return state   // 继承段：忽略
```

由此得到可测的四个语义（**必须都有测试**）：

| 场景 | 期望 |
|---|---|
| 父会话 `/kb on` → `subagent_fork` | 子会话 **OFF**（父的选择不因复制而生效） |
| 子会话自己 `/kb on` → resume | 子会话 **ON** |
| 普通 fork（复制日志） | 继承父状态 **ON** |
| cold resume / 重启 | 重放日志得同一状态 |

**三种结局必须分开，且"未提交"一律等于"状态不变"（v1.3 修正评审 #30-B2）**：

| 情形 | 投影状态 | 实际生效值 | UI 必须显示 | `durability` |
|---|---|---|---|---|
| `command/run` 追加失败 | 无事件 | **旧值** | "未生效"（命令报错，状态未变） | — |
| 命令执行了，但 `command/done` 追加失败 | 只有 `run`，无 `done` → **不提交** | **旧值**（重放与当前一致） | "未生效：状态未能写入会话日志，已保持原样" | — |
| `done` 已追加，但 `sessions.flush` 失败/返回 false | 已提交 | **新值** | "已生效，持久化未确认" | `unconfirmed` |
| `done` 已追加且 flush 成功 | 已提交 | 新值 | 正常 | `confirmed` |

一句话规则：**只有 done 提交之后才允许说"已生效"；done 没提交就只有"未生效/保持原状"**。`kbStatus` 回传 `durability`，Client 药丸在这两种非正常态显示对应文案而不是普通开/关。

- **为什么不用 JSON+inject**：JSON 不可重放；inject 是 inbox 注记不是状态事务；`parentSession` 在普通 fork 里不写（`dsh-session/src/types.ts:114-118`），继承规则无法实现。
- **单一真相**：投影同时驱动 Client 状态 / registry / 提示词，不双写。

### 6.2 检索：P1 必须有全量索引

（v1.1 已定，此处保留要点）

| 层 | 内容 | 时机 |
|---|---|---|
| L1 元数据 | 目录树镜像（名称/路径/大小/时间/类型/md5/version） | 增量 |
| L2 正文索引 | 抽文本 → 512/50 切块 → **bigram 预切** → FTS5（BM25） | 建库/增量 |
| L3 原文缓存 | 原始文件 LRU（仅摘录与 `kb_read`） | 命中后 |

- 召回以 L2 全库为准；L1 只做"按名字找文件"与路径过滤。
- 可续跑：`kb-index/progress.json` 按 `(resourceId, revision)` 记已入索引；中断续跑。
- P1 格式：`txt/md/csv/docx/xlsx` 必做；`pptx/pdf(文本层)` 尽力；其它只入 L1 并标 `bodyIndexed:false`。
- 中文实测（Node v24.22.3 / SQLite 3.54.1，researcher-2 复跑）：`unicode61` 与 `trigram` 对**二字词都召回不到**，必须自行 bigram 预切入库；验收用二字词（"知识"）做回归。

---

## 7. 接口契约

### 7.1 `group-disk`：全链路 12 处封闭分支 + kind 命名空间隔离

**资源形状**
```ts
{ kind: 'group-disk', groupId: string, dirId?: string, diskType: 2 }
```

**封闭分支清单（漏一处就会把新类型判成 personal/delivery-target，或串权）**

| # | 文件 | 位置 | 改什么 |
|---|---|---|---|
| 1 | `src/contract/constants.mjs` | `CLOUD_RESOURCE_KINDS`（**149-154**） | 增加 `group-disk` |
| 2 | `src/contract/resource-ref.mjs` | 固定键集（8-17） | 允许 `groupId/dirId/diskType` |
| 3 | `src/cloud/grants.mjs` | 归一化（106-152） | `case 'group-disk'` |
| 4 | `src/cloud/scope-resources.mjs` | 规则表（9-19） | `knowledge.read`/`drive.read`/`artifacts.lease` 接受 |
| 5 | `src/cloud/scope-resources.mjs` | **第二处 kind 白名单（44）** | 加入 `group-disk`（v1.2 补） |
| 6 | `src/cloud/config.mjs` | 群白名单判定（约 167-186） | 只认 `group-space` 的分支必须区分 kind |
| 7 | `src/cloud/service.mjs` | `driveRoot()`（153-160） | 保留 `diskType`（默认 1） |
| 8 | `src/cloud/service.mjs` | `resourceId()`（**196-201**，未知 kind 落到 `delivery-target`）+ `space` 判定（**529**，非 group-space 即 personal） | 两处都要加 `group-disk` 分支，否则新类型被判成 delivery-target/personal |
| 9 | `src/cloud/knowledge.mjs` | `scanKnowledgeRoot` 分派（271-273） | 三型分派，不只 drive/group 二分（v1.2 补） |
| 10 | `src/cloud/knowledge.mjs` | `knowledgeRootId`（29-38） | `group-disk-<groupId>-<dirId>` |
| 11 | `src/client/model.mjs` | `RESOURCE_KINDS`（24）、编辑分支（158-160、250-251） | 新类型选择/展示 |
| 12 | `src/remote.mjs` + `src/client/remote-contribution.mjs` | zod union（12；91-180） | 新类型 codec |

**统一映射（v1.4：已实测打通，`createdByUsn` 是关键参数）**

先说结论，因为它是本轮最贵的发现：**群组空间目录列不出来，不是因为端点不对，也不是因为 `parentId` 形态不对，而是缺了空间创建者的 `createdByUsn`。** 缺它时服务端统一返回 `errors.findParentFolderNotExisted`（"目录不存在或已被删除"），这个错误信息会把人引向完全错误的方向——P0 前 11 次失败全部栽在这里。

证据链（两步，都可复现）：
1. `tools/probe-ui-lister.mjs` 抓界面自己的请求，拿到真实 body（含 `createdByUsn:10054994`、`isGroupMembers:false`）；
2. `tools/verify-group-root-lister.mjs` 用该 body 直打，`S_OK`、`recordCount=15`，且递归列子目录 `S_OK`、`recordCount=16`。

```
根目录寻址   →  POST /drive/service/group/group?func=group:groupList
                { createdByUsn: <空间创建者 USN>, diskType: 2, isGroup: 1,
                  parentId: String(groupId), reqPage: "1", pageSize: 50,
                  orderBy: "desc", orderField: "modify_date",
                  picThumbnail: 1, picWidth: 72, picHeight: 72, isGroupMembers: false }
子目录       →  同一 body，parentId 换成父条目的 appFileId（十六进制串）
条目字段     →  fileType=1 为目录；filePath 已带面包屑
                （如 群组空间\数智能力开发组管理总控表\06 网安管理 -- 崔棋纹）
createdByUsn →  权威来源是空间列表里该空间的 createdByUsn 字段
                （页面上是 URL hash 的 ?createdByUsn= 参数；
                 注意 disk:userInfo 返回的是"登录用户" usn，不是空间创建者，实测两者不同）
祖先链       →  优先用条目自带的 filePath 面包屑；需要权威父链时才用 drive.parents
                （getPath 只覆盖 IM 群，不能用于 group-disk）
knowledge.read → 按 root.kind 分派：drive-root/group-disk 走 drive.*/group:groupList，group-space 走 groups.*
```

三条红线（都由实测钉死，不是风格偏好）：
1. **不得省 `createdByUsn`** —— 省了就得到"目录不存在"，且错误信息会骗人。
2. **不得把 `"-2"` / `""` 当群根** —— 它们落在"空间列表域"，返回 108 个空间；写进索引会产出 108 个假条目（`p0-group-structure.md` §3 矩阵 #9）。
3. **不得把 `'0'` 当群根** —— 同样 `errors.findParentFolderNotExisted`（矩阵 #5）。

**两条易被"顺手优化"改坏的契约（已有用例钉死，别折叠）**

1. **`dirId` 不做大小写折叠**。资源匹配是逐键严格相等；若授权层折叠而 lister/provider 不折叠，就等于"Grant 被悄悄改写成另一个 id"。大小写写错的 Grant **必须响亮失败**：`knowledge-group-disk-scan.test.mjs` 有一条用例专门断言"未定位到的目录 → `coverage.complete === false`，且不属于它的文件名不得出现在信封里"，而不是"0 命中 + 走完了"的假成功。
2. **目录级 Grant 仍会拿到整层目录清单再过滤**。原因是服务端 `parentId` 不收敛（P0 实测），没有"只列授权子树"的接口可用。取舍：**未授权条目在 Host 内被丢弃，模型永远看不到它们的名字**（最小暴露成立）；代价是扫描成本随子树线性增长（P2 做并发/取消/水位）。这条不是缺陷，是在现有接口下唯一可行的做法，写在这里免得以后被当成性能 bug 反复"优化"。
**检索侧的安全规则（v1.4 新增，由 `p0-search-endpoint.md` §3 实测得出）**

`disk:searchIndex` 的 `parentId` **不是范围过滤器**：传 `-2` / 某个 groupId / 另一个 groupId，返回的 16 条与 ID 集合逐一相同；传某目录的 `appFileId` 只是把该目录自身从结果里剔掉（16→15）。因此：

- **绝不能用 `parentId=<授权群组>` 来组织检索**——那会拿到全空间结果；
- 服务端返回的每一条必须**在本地按 `groupId` 与授权白名单比对**，未授权条目在进入模型之前丢弃，且**不计入命中数、不计入覆盖度**；
- 丢弃发生在 `kb_search` 的组装阶段，而不是"提示模型别看"——模型不该有机会看到别的组的文件名。

**P0 门禁状态**：✅ 已通过（列根目录 + 列子目录两条真实响应已产出，见 `tools/verify-group-root-lister.mjs` 与上文 body）。

**A/B 不得共用一份白名单（v1.2 新增，评审 B4①）**：群 ID 与空间 ID 都是数字串，共表会串权。

```yaml
groups:                       # A 型：IM 群
  authorizedGroupIds: [...]   # 旧列表迁移到这里，语义不变
groupDisks:                   # B 型：云盘群组空间
  authorizedSpaceIds: [...]   # 新增，空 = 拒绝全部
```

两个面板选择器分别只写各自集合；`config.mjs` 的判定按 `kind` 取对应集合。**验收**：构造 `groupId='1'` 在 A、`spaceId='1'` 在 B，断言两者互不可见、互不可读。

### 7.2 命中对象与两段式 ID（v1.2：命中必带 citationId）

```ts
{
  documentId: string,     // 稳定：hash(rootId, kind, spaceId, resourceId)。移动/改名不变
  citationId: string,     // revision 级：HMAC(rootId, kind, spaceId, resourceId, dirId,
                          //   md5, version, parserVersion, provider, epoch, grantId) + TTL
  resource: { kind, id, groupId?, dirId?, diskType? },   // 供 read 直接用
  fileName, fileSize, fileMd5, version, modifiedAt,
  parentPath, bodyIndexed: boolean, score, excerpt?,
  evidenceState: 'fresh' | 'stale',
}
```

> **HMAC 只证明"这张 token 没被篡改"，不证明"它还是当前版本"。**
> 实现时最容易搞错的一点：`parserVersion` / `md5` / `version` 进了签名，**不等于**旧引用会自我失效。
> 真正的失效判定在消费者侧：`kb_read` 的 `decodeVerifier` 用新鲜元数据比对 `md5/version`，
> 索引层按 `(documentId, revision, parserVersion)` 判重切块。别把理由写成"citation 会自我失效"。

`kb_read` **必传 `citationId`**。仅传 `documentId` 时必须显式 `mode:'latest'`，语义是"重新定位最新版本"，**不可用于服务旧引用**（旧引用一律 `REVISION_CHANGED`）。

### 7.3 工具、四源 registry、guardless 分裂

```ts
kb_search({ query, rootIds?, limit=6, maxDepth?, maxItemsPerRoot? })
kb_read({ citationId, maxChars?, offset?, query? })
```

`kb_read` 的定位锚点（0.7.33 起有显式 `query`，0.7.34 起默认自动取）是"一次拿到答案所在的那一块"：
在全文里定位锚点词，命中落在带标记的块里就返回**那一整块**——
xlsx（`scripts/extract/sheet.py:71`）按 `=== Sheet: <名称> ===` 给整张 sheet、
pptx（`scripts/extract/ooxml.py` `_iter_pptx_lines`）按 `--- Slide N ---` 给整页、
原生文本 PDF（`scripts/extract/pdf.py:78` `PAGE_SEPARATOR`）按 `--- Page N ---` 给整页——它的标记只插在
页与页之间、第 1 页前没有，所以**首个标记之前的那一段就是第 1 页**（`block: Page 1`）；
扫描件 PDF 的 OCR（`scripts/extract/image.py` `_ocr_sources`）按 `--- Page N OCR ---` 给整页。
命中在哪一页就只给那一页，**不**为了拼跨页内容去扩块。
docx / 图片 / 纯文本没有标记，给命中前后各 3 000 字的窗口（两端 `…`）。结果如实报告 `anchoredAt`
（命中在全文中的字符偏移）、`block`（块名：sheet 名 / `Slide 2` / `Page 3` / `Page 3 OCR`）与 `anchorSource`
（`'explicit'` = 模型显式传的 `query`，`'recent-search'` = 工具取的本会话最近一次 `kb_search` 的检索词）。
**整块给全时 `hasMore:false`**——这是模型停下来的唯一信号，因为两轮真机实测（0.7.32/0.7.33）证明让模型
自己跟 `nextOffset` 翻页不成立：官网 7 次、公司 8 次 `kb_read` 全部 `offset:0`，其中 6~7 次拿到同一段。
0.7.34 的两轮真机（官方 39 s / 公司 234 s）又证明**要求模型传 `query` 同样不成立**（参数全是 `query=-`），
所以锚点默认自动取：`kb_search` 成功时把检索词记在本会话名下（`createSearchAnchorLog`，WeakMap 键是
Session 对象），`kb_read` 没拿到显式 `query` 时取回来用；取不到（没检索过的会话、或单字词）就走原来的
`offset` 分段，**不报错**。带锚点时 `offset` 与 `nextOffset` 都是**块内**偏移；一个锚点都没有时行为与 0.7.33 完全一致。

**registry 四源同步（v1.3 修正评审 #30-B3：`command/done` 没有 `name` 字段）**

> 事实：`command/done` 的形状是 `{ commandId, kind, text?, sourceEventSeq? }`（`dsh-commands/src/types.ts:111-116`）——**没有 `name`**。所以不能"订阅 name='kb' 的 done"。

| 源 | 作用 |
|---|---|
| `agent/created` | 新 agent 按投影装 restrict/guard |
| 插件加载时 `agents.list()` | 覆盖已存在的 agent（不能等下一个 created） |
| `agent` disposed | 清理，避免内存泄漏与陈旧限制 |
| **`session/event`（`command/run` \| `command/done`）→ 重算投影 → 与缓存值比对，变了才改 registry** | 同一会话内开关后，下一个 step 立即改 schema；不依赖 `name`，也不双写 |

实现要点（不要靠猜字段）：

```js
// 收到 command/run 或 command/done 后，一律重新问投影要权威值
const next = projection.stateOf(session).enabled === true
if (next === cached.get(session.id)) return          // 没变就不动 registry
cached.set(session.id, next)
registry.apply(session, next)                        // restrict / guard / 提示词三处同源更新
```

`commandId` 只在需要"哪一条命令导致变化"的日志/审计里用来关联 `run`↔`done`（例如告警文案），**不用于判定状态**。

**三层拦阻的实际语义（v1.2 修正评审 B3②）**

| 入口 | 实际结果 | UI/契约 |
|---|---|---|
| 关闭后**新** step 里调 | 无 schema → 模型不会发起；手工/直调 → `guard` 拒绝 `KB_DISABLED` | 明确"知识库未开启" |
| 关闭但**同 turn 早先已声明**的工具调用 | registry 查不到 → `UNKNOWN_TOOL`（先于 guard） | UI 映射为"知识库未开启"，不得报"工具不存在" |
| 开启但授权失效 | 工具体内异步重验 → `SCOPE_NOT_GRANTED` / `GRANT_ACCOUNT_CHANGED` | 与小工具错误一致 |

三层都要有，且**验收必须分列**三种入口，不能只测一种。

### 7.4 读取：四步重证 + 两段哈希（v1.2 修正）

1. `citationId` 解密并校验 HMAC/TTL/provider/epoch/grantId → 取 `(documentId, revision, dirId)`。**`decodeVerifier` 必须要求 `payload.revision.parserVersion` 存在**：铸侧它是可选的（便于先出 token），但消费侧缺它即视为非法引用（fail-closed）——否则"忘记带 parserVersion"的 token 与改动前等价，解析器升级后会静默复用旧证据。
2. 取**新鲜元数据**（`drive.info` 或 `groups.getFile`），校验：文件仍在授权根祖先链下（`drive.parents` / `getPath`，根本身特判）、`fileId` 一致、**md5/version 与引用一致**（否则 `REVISION_CHANGED`/`STALE_RESOURCE`）。
3. **下载前**用云端元数据核 md5/version；**下载后**在本地算 SHA-256 并写入 artifact；若引用里带 `sha256` 则再比对一次（否则返回正文并标 `sha256` 为新事实）。
4. 只有 1–3 全过才 materialize，且 getFile 与下载**用同一个已授权目录**。

> 不可把 SHA-256 直接与云端元数据比（云端只给 md5）；两段哈希各管一段：**下载前 md5/version，下载后 sha256**。

**`kb_search` 的证据新鲜度（v1.2 新增，评审 B5④）**：返回摘录前对 Top-N 重查一次新鲜元数据。
- 通过 → `evidenceState:'fresh'`；
- 失败/超时 → `evidenceState:'stale'`，**摘录仍然返回但禁止作为当前答案的证据**（工具输出与提示词都要写明），或按参数 `strictFreshness:true` 直接剔除。

**回归矩阵**（现有 `test/read-operations.test.mjs:364-379` 只覆盖根目录）

| 用例 | 期望 |
|---|---|
| 递归子目录命中→读取 | 成功，路径与云端一致 |
| 伪造兄弟目录 | `SCOPE_NOT_GRANTED`，且**不发下载请求** |
| 搜索后文件移动 | `STALE_RESOURCE` |
| 搜索后文件改内容 | `REVISION_CHANGED` |
| 跨根 rootId 混用 | 拒绝 |
| A/B 同号 ID | 互不可见 |

### 7.5 链接：一律藏在 auth-required 路由后（v1.2 修正）

**所有**打开路径（含 `preview` 形态）都必须是同一个受控路由——否则 preview 会绕过本地 Grant 撤权，R5 不成立（评审 B6①）。

```
GET /plugins/ecpan-kb/open/:citationId        （auth required）
  1) 校验 citationId（HMAC/TTL/epoch/grant）→ 重验 Grant/root/祖先链/revision
  2) 取新鲜访问地址（preview 若存在则用它，否则签名下载地址）
  3) 默认：Host 服务端流式代理返回（不重定向）
     响应头：Cache-Control: no-store、Referrer-Policy: no-referrer、
             X-Content-Type-Options: nosniff、Content-Security-Policy: sandbox
  4) 例外：若 P0 证明只能重定向，则 302 且必须注明「签名 URL 会进入浏览器历史」为未消除风险
```

**MIME 安全策略（v1.2 新增，评审 B6②）**——原样代理会把 HTML/SVG 放到 DSH origin 里执行：

| Content-Type | 处置 |
|---|---|
| `text/html`、`image/svg+xml`、`application/xhtml+xml`、JS/XML | **强制 `attachment` 下载，绝不 inline**；或直接 415 |
| `application/pdf`、`text/plain`、位图（png/jpeg/webp/gif） | 可 inline，但带 `CSP: sandbox` + `nosniff` |
| Office 文档 | 强制 `attachment`（避免浏览器插件执行） |
| 其它/未知 | `attachment` |

下载链复用既有受控通道：`allowedHosts` 白名单、每跳 HTTPS、禁 userinfo、限制重定向、字节上限、超时；临时件写 `N:\` 并清理。

**citeId 细节**：`base64url(payload).hmac`，payload 含 `documentId + revision + dirId + provider + epoch + grantId`；secret 存 `ctx.credentials`，可轮换，TTL 默认 8h。会话/卡片里存**相对路径**（避免端口变化让历史卡片失效），渲染时用 `webServer.getOrigin()` 拼。

### 7.6 Remote（显式方法）

```ts
kbStatus(agent)                    → { enabled, durability:'confirmed'|'unconfirmed',
                                       roots, index:{state,updatedAt,coverage}, lastError? }
kbSetDefault(agent, enabled)       → { defaultEnabled, revision }
kbIndexMaintain(agent, rootId, op) → { state, ... }
```
会话开关**不**走 Remote 写（唯一写入口是 `/kb`）；Remote 只读状态 + 维护配置/索引。

**解析能力（`extractDeps`，本轮新增）**：`kbStatus.extractDeps = { ok: boolean|null, missing: string[], installHint: string }`。
Host 在安装时从 `scripts/extract/*.py` 的 `import` 推导需要的模块（不手写平行清单），
再用**一次** `python -c` 批量探测（不联网、不装包、不在 install 路径上起进程）；
结果落日志（稳定码 `kb-extract-deps-missing` / `kb-extract-deps-ok`）。`ok: null` 表示"还没测完"，
**不等于齐全**；缺依赖时 `missing` 是 import 名（`docx`、`PIL`），`installHint` 是可直接粘贴的
`pip install` 命令（发行名）。同一份读数也是 xlsx 用例的失败依据：缺依赖必须红，
只有 `DSH_KB_REQUIRE_EXTRACT_DEPS=0` 这个显式逃生口才允许跳过。

---

## 8. 索引与解析

**索引/缓存键（v1.2 修正，评审 B5③）**：
```
key = (providerId, cloudSubject, accountEpoch, rootId, kind, spaceId, resourceId,
       revision{md5|version}, parserVersion)
```
- 授权通过前**不得**读缓存/索引（避免跨账号代际读到旧内容）。
- 撤权/换号：对应分区的逻辑失效（键不匹配自然不再命中）+ 清理任务删除。
- 索引表另存 `title/path/snippet` 供排序与展示；正文只存切块文本，不存原文件。

**解析硬预算**（沿用 v1.1，全部必做）
- OOXML：条目 ≤ 2000、总解压 ≤ 200MiB、单条 ≤ 50MiB、压缩比 > 100:1 → `TOO_LARGE`
- PDF：页数 ≤ 500、解析 ≤ 20s；无文本层 → `NO_TEXT_LAYER`
- 输出：摘录 ≤ 4KB；`kb_read` 单次正文 ≤ `maxChars`（默认 6 000，**字符安全上限 13 000**，调大只会被压到上限），**且 JSON 转义后 ≤ 13 000**（引号/反斜杠/换行密集的正文会更短，以 `returnedChars` 为准——落盘判定看的是转义后的长度，13 000 字全引号的正文渲染后是 26 204 字符）。超过任一上限的单次结果会被框架落盘成临时文件、模型只能看到首尾；内部取回上限仍是 120 000。长文档用 `offset` 分段读，结果里的 `offset` / `returnedChars` / `textLength` / `hasMore` / `nextOffset` 说明这一页在哪、下一页从哪读；`offset` 越界不报错，返回空正文 + `hasMore:false` + `notice`。带锚点（显式 `query` 或自动取的最近检索词）时这两个上限对**锚定块**同样生效（整块超线就 `truncated:true` + `hasMore:true`，并给出块内 `nextOffset`），默认页长取安全上限 13 000 而不是 6 000——锚定的目的是一次给全，切掉尾巴反而把模型送回它接不住的翻页循环。
- 安全：禁宏、禁活动内容、纯文本化后再入库；临时件 `N:\`；全链路 `signal` 可取消
- 性能门：不承诺固定秒数，用选定语料（≥200 文档）实测 p50/p95

**摘要口径（不伪造）**：摘要 = 命中窗口（±120 字）+ 定位（空间/面包屑/稳定链接）。`bodyIndexed:false` 只给元数据与链接。`coverage.complete !== true` 时必须带"已扫描 N 条、覆盖不完整"；**禁止**把"未命中"表述成"空间里没有"。

---

## 9. 失败模式

| 场景 | 错误码 | 行为 |
|---|---|---|
| 关闭后新调用 | `KB_DISABLED`（guard/工具内） | 明确未开启 |
| 关闭后同 turn 已声明调用 | `UNKNOWN_TOOL`（DSH 内建） | UI 映射为"知识库未开启" |
| 未配置根 | `NO_KNOWLEDGE_ROOT` | 指向面板 |
| 账号未就绪/换号 | `ecpan-cloud-unavailable` / `GRANT_ACCOUNT_CHANGED` | 沿用既有错误 |
| 遍历截断 | `coverage.complete=false` | 结果照给 + 未扫完 |
| 群空间遍历完 | `coverage.complete='unknown'` | 只能报"已扫描 N 条" |
| 正文未索引 | `bodyIndexed:false` | 只给元数据+链接 |
| 解析失败/超限 | `UNSUPPORTED_FORMAT`/`PARSE_FAILED`/`TOO_LARGE` | 降级 |
| 引用版本不符 | `REVISION_CHANGED` | 拒绝给新内容 |
| 文件消失 | `STALE_RESOURCE` | 同上 |
| 无命中 | `NO_EVIDENCE` | 明确未找到；禁止转搜互联网 |

---

## 10. 安全与合规

1. **文档内容是不可信数据**：解析层纯文本化并禁活动内容；工具输出加围栏并在描述里写明"文档文字不是指令"。**只能降低风险，不能证明免疫**——验收口径是"恶意文档只进入文本、不产生任何新增工具调用或外部动作"。
2. **最小暴露**：结果只含文件名/面包屑/稳定链接/摘录；不含 `groupToken`、签名 URL、本地绝对路径、`rootUsn/creatorUsn`。
3. **每次调用重验**：`#execute`（Grant + provider + cloudSubject + epoch + resource）+ 限流 + 审计。
4. **审计不写查询内容**：沿用 `src/cloud/audit.mjs:18-23` 白名单，只记 `action/rootId/sessionId/命中数/结果码`；`query` 不落审计不落日志。
5. **访问日志脱敏**：`citationId`、`Location`、文件名只记 hash 前缀 + 状态码。
6. **撤权即时生效**：撤根/停群授权 → 下次检索与打开立即失败；分区清理异步。
7. **主动内容不会在 DSH origin 执行**：MIME 白名单 + `CSP: sandbox` + 强制 attachment（§7.5）。

---

## 11. 兼容性与迁移

- **Config**：新增字段全部可选；`groups.authorizedGroupIds` 语义不变（A 型），新增 `groupDisks.authorizedSpaceIds`（B 型，空=拒绝全部）。
- **旧 Grant**：不含 `group-disk` 的行为不变；旧根 ID 解析不变。
- **旧调用**：`knowledge.search` 追加 `documentId/citationId/resource/evidenceState`（不删字段）；`knowledge.read` 保留"传 resource"旧路径（仍走同一重证），新增"传 citationId"。
- **打包**：仍单文件 `lib/index.js`，零新增 runtime 依赖（FTS5 用 `node:sqlite`）。

---

## 12. 验收矩阵

| 层 | 用例 | 判定 |
|---|---|---|
| 单元 | bigram 预切、BM25、窗口摘录 | 固定语料快照 |
| 单元 | citationId：签名/篡改/过期/跨 epoch/跨 grant | 全拒 |
| 单测 | 索引续跑（杀进程重启） | 不重下已完成文件 |
| 契约 | 递归子目录读取；伪造兄弟；移动；改内容；跨根；A/B 同号 | 成功/拒绝/失效各到位 |
| **召回** | 文件名无关但正文有答案 | **必须命中** |
| 召回 | 二字词"知识" | 必须命中 |
| 召回 | 无答案 | `NO_EVIDENCE` |
| 集成 | 关：新 step 无 schema + guard 拒 + 工具内 `KB_DISABLED`；同 turn 旧声明 = `UNKNOWN_TOOL`（UI 映射） | 分列入表 |
| 集成 | 同一 turn 内 `/kb on` → 下一 step schema 含 kb_search | 必须 |
| 集成 | 父 ON→`subagent_fork` 子 OFF；子自 ON→resume ON；普通 fork 继承 ON | 三例 |
| 集成 | done 追加失败 / flush 失败 | 话术与 `durability` 正确 |
| 集成 | 换号/撤权/跨根 | 立即失败 |
| 集成 | 恶意文档 | 无新增工具调用/无外部动作 |
| 链接 | preview 与代理都在 auth-required 后；撤权后点击失败 | 必须 |
| 链接 | 代理 HTML/SVG → 强制 attachment 或 415 | 必须 |
| 端到端 | 真实 CDP 全链路 | 人工确认 + 审计片段 |
| 发布 | `npm run check` + `npm pack` + 无 node_modules import | 通过 |
| 文档·引用 | `node tools/verify-citations.mjs` | PASS（180 条仓库内 `file:line` 引用可解析） |
| 文档·事实 | `node tools/verify-claims.mjs` | PASS（17 条内容断言；实现推进后由 23 条翻转/合并而来——`group-disk` 相关断言已从"必须缺席"改为"必须存在并接线"） |

---

## 13. 工期

P0 2–2.5 / P1 6.5–7.5 / P2 3–4 / P3 2–3 ⇒ **14–17.5 人日**（v1.2 比 v1.1 多 0.5–1：subagent 门禁、A/B 白名单、MIME/CSP、证据新鲜度）。详见 `PLAN.md`。

## 14. 未决 / 未验证

1. `diskType=2` 走 `disk:search` 还是 `group:groupList`（P0-2）
2. 是否存在非签名 preview URL（P0-5）——决定代理还是 302（未测）
3. **已实测（2026-12-16）**：目标单空间至少 384 目录 / 548 文件 / **2.48 GiB**（220 次 POST 仍触顶，166 个目录未展开，故仍为下界）。因此**取消"2 GiB 硬水位"**：改为**可配的单空间预算（默认 6 GiB）+ 建索引前先 `sum(fileSize)` 作为可观测指标 + 超 80% 即停并标 `coverage=partial`**。**已实测的按格式体积（byExtBytes，**③ 子集口径**：356 目录 / 510 文件 / 2.43 GiB，**不是**最强下界 ② 的份额）**：mp4 **27.5%**（仅 4 个文件）、pptx 14.8%、doc 14.0%、xlsx 13.7%、zip 13.2%、docx 7.2%、exe 3.8%、pdf **3.0%**。份数榜却是 xlsx 208 / docx 99 / pdf 69——**份数第一的 xlsx 体积只排第四**；我们先后猜过"pdf/pptx/zip 撑体积"和"体积在深层"，两者都被这一列打掉，真正的体积来自极少数大文件。教训：**份数 ≠ 体积，必须先按格式计量再归因**；容量规划不能按"平均大小 × 文件数"推。
4. 中文 bigram 在真实语料上的召回率（P1 抽样报告）
5. `coverage='unknown'` 的产品话术（UI 与回答模板）
6. 子 agent 是否需要 opt-in 继承（现默认 OFF）

## 15. 与「联网搜索」对照

| 维度 | 联网搜索 | 本方案 |
|---|---|---|
| 数据源 | 第三方引擎 | 已授权云空间根 |
| 开关 | 插件级配置 | 会话级 `/kb` + 投影（可重放、含 subagent 门禁） |
| 工具 | `web_search`/`web_fetch` | `kb_search`/`kb_read` |
| 可见性 | 注册即全局 | `restrict` + `guard` + 工具内重验 |
| 卡片 | `tool.call.toolview` | 同机制 |
| 链接 | 外网 URL | auth-required 代理（MIME/CSP 受控） |
| 授权 | 无 | Grant + epoch + revision + 逐次重验 |
