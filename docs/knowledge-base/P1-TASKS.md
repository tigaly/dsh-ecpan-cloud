# P1 任务单（可验收拆解）

- 配套：`DESIGN.md` v1.4、`PLAN.md` v1.4
- 状态：**待用户批准开工**（本文只拆解，不含代码改动）
- 工期基线：6.5–7.5 人日（1 人全职）
- 依据的实测事实：`p0-group-structure.md`、`p0-search-endpoint.md`（P0 已过门禁）

## 0. 两条实测约束（先读，它们决定下面所有任务的写法）

1. **列目录必须带 `createdByUsn`**（空间创建者的 USN，不是登录用户）。
   body：`group:groupList {createdByUsn, diskType:2, isGroup:1, parentId:String(groupId|父条目 appFileId), reqPage:"1", pageSize:50, orderBy:"desc", orderField:"modify_date", picThumbnail:1, picWidth:72, picHeight:72, isGroupMembers:false}`
   缺它的后果是 `errors.findParentFolderNotExisted`（"目录不存在"），**错误信息会骗人**。
2. **`disk:searchIndex` 的 `parentId` 不收敛范围**（-2 / 两个 groupId 返回同一结果集）。
   所以授权过滤必须在本地按 `groupId` 做，且丢弃发生在组装阶段，模型不该看到未授权条目。

## 1. 任务依赖图

```
T1 group-disk 资源类型 ──┬─> T2 群组空间寻址 ──┬─> T3 元数据镜像/索引 ──> T6 kb_search
                          │                     │
T4 /kb 命令与投影 ────────┼─> T5 工具可见性/guard ──┼─> T6/T7
                          │                       │
T8 打开路由(代理) ────────┴───────────────────────┴─> T9 客户端卡片与开关
T10 提示词/覆盖度/错误码 ─> T11 审计与日志脱敏 ─> T12 文档与打包
```

## 2. 任务清单

### T1 · `group-disk` 资源类型（0.5 人日）
- 改动：`src/contract/constants.mjs:149-154`、`src/contract/resource-ref.mjs`、`src/cloud/grants.mjs:106-152`、`src/cloud/scope-resources.mjs:9-19,44`、`src/cloud/config.mjs`、`src/client/model.mjs:24,158-160,250-251`、`src/remote.mjs:12`、`src/client/remote-contribution.mjs:91-180`
- 必须同时改 `src/cloud/service.mjs:196-201`（`resourceId()` 未知 kind 落到 `delivery-target`）与 `:529`（`space` 判定非 group-space 即 personal），否则新类型在授权层被判成别的东西。
- 验收：`node --test test/grants*.test.mjs test/config.test.mjs` 通过，且新增用例断言 `group-disk` 的 `resourceId`/`space` 不被误判。
- 回退：全部为新增分支，删除即恢复。

### T2 · 群组空间寻址（`resolveGroupDiskRoot`）（0.5 人日）
- 新增 `src/cloud/group-disk.mjs`：`listGroupSpace({groupId, dirId})`，内部强制带 `createdByUsn`；`createdByUsn` 取空间列表里该空间的字段（缓存 + 失效）。
- 三条红线写进注释并加单测：不得省 `createdByUsn`；不得用 `"-2"`/`""` 当群根；不得用 `'0'` 当群根。
- 验收：单测用 fixture 断言请求 body 含 `createdByUsn`；缺它会抛具名错误而不是走默认值。
- 回退：能力开关关闭 → 抛 `GROUP_DISK_UNSUPPORTED`。

### T3 · 元数据镜像 + 正文索引（1.8 人日，最大一块）
- 新增 `src/kb/index/`：BFS 枚举（depth ≤6，受 `KNOWLEDGE_LIMITS` 约束）、SQLite FTS5（`node:sqlite`）、bigram 预切、可续跑进度、键含 `provider+cloudSubject+accountEpoch+rootId+kind+spaceId+resourceId+revision+parserVersion`。
- 验收：`node --test test/kb-index.test.mjs` —— ①「文件名与查询无关但正文有答案」必须命中；②二字词「知识」命中；③杀进程重启不重下已完成文件；④换 epoch 后旧索引行不命中。
- 回退：`kb.index.mode='off'` → 退回 T6 的纯元数据检索（召回变弱，UI 必须提示）。

### T4 · `/kb` 命令与会话投影（0.8 人日）
- 新增 `src/kb/state.mjs`：`commands.register('kb')` + `sessionProjections.register`（`stateVersion:1`），含 `inheritedEventCount` 门禁与 `sessions.flush` 语义。
- 验收：`node --test test/kb-state.test.mjs` —— 父 ON→`subagent_fork` 子 OFF；子自 ON→resume ON；普通 fork 继承 ON；done 未提交时状态不变且 `durability` 正确。
- 回退：不注册命令即功能消失，无残留状态。

### T5 · 工具可见性三层（1.0 人日）
- 新增 `src/kb/tools.mjs`：registry 四源（created / 已存在 agents / disposed / `session/event` 重算比对）+ `restrict` + `guard` + 工具体内 `exec.agent` 异步重验。
- 验收：`node --test test/kb-tools.test.mjs` —— ①关：新 step 无 schema；②同 turn 旧声明：`UNKNOWN_TOOL`（且 UI 映射为"未开启"）；③手工直调：guard 返回 `KB_DISABLED`；④同一 turn 内 `/kb on` 后下一 step schema 含 `kb_search`。
- 回退：关闭开关即隐藏，无副作用。

### T6 · `kb_search`（0.6 人日）
- 契约见 DESIGN §7.3：`{query, rootIds?, limit, scope:'file'|'group'|'both'}`；命中必带 `documentId` + revision 级 `citationId` + `groupName`（实测证实可稳定获取）。
- **本地授权过滤**：先按授权 `groupId` 白名单筛，再计分；未授权条目不进入结果、不计覆盖度。
- 验收：`node --test test/kb-search.test.mjs` —— ①跨组结果被丢弃（构造两条不同 groupId，只返回授权那条）；②`scope:'group'` 能命中"数智能力开发组"这类空间名查询；③无命中→`NO_EVIDENCE`。
- 回退：`kb.defaultEnabled=false`。

### T7 · `kb_read` + 证据新鲜度（0.6 人日）
- 四步重证（DESIGN §7.4）：citationId 校验 → 新鲜元数据 → 祖先链 → md5/version；下载前核 md5、下载后算 SHA-256。
- `kb_search` 的 Top-N 也做一次新鲜度复核，失败标 `evidenceState:'stale'` 且禁止作为答案证据。
- 验收：六类回归（递归/伪造兄弟/移动/改内容/跨根/A-B 同号）。

### T8 · 打开路由（Host 代理）（0.6 人日）
- 新增 `src/kb/open.mjs`：`GET /plugins/ecpan-kb/open/:citationId`，**auth required**，重验后服务端流式转发；`Cache-Control:no-store`、`Referrer-Policy:no-referrer`、`X-Content-Type-Options:nosniff`、`Content-Security-Policy: sandbox`；MIME 白名单（HTML/SVG/XHTML/JS/XML 强制 attachment 或 415）。
- 验收：`node --test test/kb-open.test.mjs` —— ①篡改/过期/撤权/跨 epoch 四类拒绝；②HTML 响应头是 `attachment`；③响应体与日志里都搜不到签名 URL。
- 回退：路由不注册 → 只给面包屑路径。

### T9 · 客户端卡片与会话开关（1.0 人日）
- 新增 `src/client/kb-card.mjs`（`tool.call.toolview` keyed by `kb_search`/`kb_read`）与 `src/client/kb-toggle.mjs`（`conversation.input.left` 药丸：读投影 + `commands.execute('/kb on|off')`）。
- 验收：桌面端实点——卡片渲染文件链接、点击走代理打开；关→开→关 三次状态正确；`durability:unconfirmed` 时文案正确。
- 回退：不注册 slot，工具仍有 Markdown 兜底。

### T10 · 提示词 / 覆盖度 / 错误码（0.6 人日）
- `src/kb/prompt.mjs`：`systemPrompt.section` 的 text 按 session 出文本（关闭时为空）；覆盖度三态 `true|false|'unknown'` 进工具输出与文案。
- 验收：关闭时提示词不含引用规范（有断言）；群空间遍历完必须报 `'unknown'`，不得说"没有"。

### T11 · 审计与访问日志脱敏（0.3 人日）
- 复用 `src/cloud/audit.mjs:18-23` 白名单；`query` 不进审计；访问日志对 `citationId`/`Location`/文件名只记 hash 前缀。
- 验收：跑一轮检索后检查审计文件，字段集合等于白名单，且无 query 内容。

### T12 · 文档与打包（0.5 人日）
- README 增章节、`docs/CONTRACT.md` 补 `group-disk`/`kb_*`/打开路由/审计字段；`npm run check` + `npm pack` + 无 `node_modules` 目录 import。
- 验收：三处文档与实现逐条对齐（docs 工程师核对）；打包产物在空目录可 import。

## 3. 每个任务都必须过的通用门

| 门 | 命令 / 判据 |
|---|---|
| 单测 | `node --test test/*.test.mjs` 全绿 |
| 引用与事实 | `node tools/verify-citations.mjs` + `node tools/verify-claims.mjs` 均 PASS（实现推进时同步改 `baselineAbsent` 断言） |
| 真实客户端 | 至少一次 CDP 真机验证（只读 + 一次手动点开文件），不得只跑 fake transport |
| 授权 | 任何新读取路径都要过 `#execute`（Grant + epoch + 资源），不得旁路 |
| 回退 | 每个任务写明"关掉什么就恢复"，且实际演练一次 |

## 4. 明确不做的（避免范围蔓延）

- 写入/上传/删除/分享投递
- 向量/embedding 检索
- 服务端不支持的"按目录范围搜索"（已实测 `parentId` 不收敛，不做假承诺）
- 跨账号检索
- preview URL 作为主路径（降级为可选加分项，默认走 Host 代理）

## 5. 当前待用户决定

- **A**：按本任务单开工（从 T1 起）
- **C**：本任务单先给你逐条改，改完再开工

（P0-2c 语料统计仍在跑，结果只影响 T3 的水位参数与总估时，不改变任务边界。）

## 6. T2c 接线完成后的新增待办（2026-12-16 实测确认）

| 缺口 | 事实 | 影响 | 归入 |
|---|---|---|---|
| **`knowledge.read` 未接入 `group-disk`** | `service.mjs` 的 read 只有 drive-root / group-space 两支，`group-disk` 的引用会被判 "reference kind does not belong to this knowledge root" | 云盘群空间的**文件打开与正文读取**做不了——检索能给命中，点不开 | T7 |
| **IM 群读取仍用根的 `dirId`** | `service.mjs:1402` 与 `:1408` 用 `root.resource.dirId` 而非命中目录 | A 型（IM 群）递归子目录命中读不出来（P0 已用 fake-transport 复现过） | T7 |
| `citationMatches` 不比 `revision` | 它只比对授权轴（providerId/accountEpoch/grantId/rootId/documentId） | 「解析器升级即失效」必须落在 `decodeVerifier`/索引读路径，**不能**指望 citation 自我失效 | T7 |

> 这三条已被 `tools/verify-claims.mjs` 用断言钉住（`read-group-uses-root-dir-known-gap` 等），
> 修好时断言会红，逼着同步改文档——不会靠记忆。
### 6.1 T7 的三条实现要求（来自 verifier 复核，缺一条就等于没修）

1. **`decodeVerifier` 必须比对 `payload.revision.parserVersion`，且缺失即拒**。
   铸侧 `parserVersion` 可选，消费侧必须强制——否则"忘传"的 token 与改动前等价，解析器升级后会静默复用旧证据。
2. **`citationMatches` 不负责 revision**：它只比授权轴（providerId / accountEpoch / grantId / rootId / documentId）。
   版本失效必须由 `decodeVerifier` + 索引层 `(documentId, revision, parserVersion)` 判重切块共同完成。
3. **`knowledge.read` 要按 `root.kind` 分派**：目前只有 drive-root / group-space 两支，`group-disk` 会被判 "reference kind does not belong to this knowledge root"；且 IM 群分支仍用根的 `dirId`（`service.mjs:1402/1408`）——两处都要改成"以命中目录为准 + 重证祖先链"。

> 发布前还必须 `npm run build` 重建 `lib/`：当前 `lib/index.js` 是 12/15 的产物，**不含 `groupDisk` 域**，
> 直接打包发布出去的包会缺这个能力（源码对、产物旧，是最容易被放过的一类错）。
### 6.2 待做优化：目录级 Grant 的起点（已被用例挡住，需带测试一起改）

**现状**：`walkGroupDisk` 总是从空间根（`groupId`）开始 BFS，所以**目录级 Grant 也会走整个空间**，
把同级目录的清单从 provider 拉回本地再过滤掉。这既是成本，也是不必要的暴露面。

**已就绪**：`group-disk-lister.mjs` 的 `walkGroupDisk` 已支持可选 `startParentId`（缺省=空间根，行为不变），
已用手工探针验证：传 `startParentId` 时第一个请求的 `parentId` 就是它。
`knowledge.mjs` 里**故意还没有接线**（见下）。

**为什么没直接接**：接线后 `knowledge-group-disk-scan.test.mjs:396` 那条守卫的**证明形状**会变——
它原本断言"授予的目录没被遍历到 → `coverage.complete === false`（响亮失败，不得 0 命中+走完）"。
接线后"定位"这一步不存在，错误形态变成"上游报 `findParentFolderNotExisted`"走 `failures` 路径。
**注意：守卫的保障不变，变的是它的证明路径**（这一点最初被我误述为"守卫前提被抽掉"，是错的）。

**重写时的硬要求（否则会写出恒真的假绿）**：接线后**必须同时把 fake 变严**——
未知 `parentId` 要返回拒信（`errors.findParentFolderNotExisted`），而不是像现在这样"任何非空 parentId 都兜底返回那个文件"。
否则断言会退化成"fake 回什么就断言什么"，等于自己给自己发合格证，只是伪装成了"按新契约校准"。

新用例应同时断言三件事：① 请求**确实发到了授权目录 id**（`calls` 里 `parentId` 等于授权 `dirId`，证明起点正确）；
② `0 命中` + `complete === false` + **`coverage.failures` 里一条 `UPSTREAM_REJECTED`**（失败响亮）。
③ 整个 envelope 不含该子树任何名字（不泄露）。

**要求**：做这件事的人必须同时改：(1) `knowledge.mjs` 接线；(2) 那条用例重写为新契约
（起步目录不存在/大小写不符 → `coverage.complete === false` 或具名上游错误，**绝不允许** 0 命中 + `'unknown'`）；
并由独立验收确认新用例非空转。
**已落地（协调者，2026-12-17 00:0x）**：`scanGroupDiskRoot` 现在把探测层的 `failures` 透到 `coverage.failures`
（`{resource:{kind:'scan-root',id:rootId}, code:'UPSTREAM_REJECTED'}`，截断 1000 条），用的就是 `createCoverage` 既有字段，
没有新增 schema。端到端探针已验证：上游对目录回 `findParentFolderNotExisted` 时，
输出为 `complete:false` + 一条 `UPSTREAM_REJECTED` + 0 命中。
因此 §6.2 重写第 10 例时可以断言"**确有一条 UPSTREAM_REJECTED**"，而不是退化为只断言 `complete:false`。
### 6.3 T9c：卡片与工具输出之间的形状契约（验收员实测发现的缺口）

**事实**：仓库里**没有任何 `presentationMeta` 生产者**（`grep presentationMeta src/` 为 0），
而 `kb_read` 的真实返回是**扁平对象**（`citationId/documentId/text/title/path…`，**没有 `hits`**）。
把真实返回喂给卡片会渲染成 `rows:0` + "没有命中"——**看起来像"查无结果"，实际是形状不匹配**。

**所以接线时必须做两件事（否则 UI 会骗人）**：

1. **`kb_search` 必须在工具 `output.presentationMeta` 里产出与卡片一致的形状**：
   `{ hits: [{ title, path, citationId, score, excerpt?, evidenceState }], coverage: { complete, scannedCount, failures? } }`。
2. **`kb_read` 不能复用"命中列表"卡片**：它返回的是单文档正文。要么给它单独的视图（正文 + 面包屑 + 版本），
   要么在当前卡片里区分 `kind: 'document'` 分支。**不得**把扁平对象硬塞进 `hits` 数组去凑形状。

**另外 `href` 目前是死的**：真实命中不带 `url`（设计如此——签名地址不入会话）。
卡片只接受 `https?://` 或 `/` 开头的地址，所以接线时必须由 Host 用 `citationId` 拼出
`/plugins/ecpan-kb/open/<citationToken>`；在接线完成前，卡片渲染纯文本行是**正确行为**，不是缺陷。

**验收口径**：接线后必须有一条用例直接拿 `kb_search` 的**真实输出**（不是手写 meta）喂给卡片，
断言渲染出的行数等于命中数——用真实产出物验证形状，而不是两边各写一份 fixture。
### 6.4 T7b：`kb_read` 对**个人盘命中**目前走不通（验收员实测发现，比测试更硬）

**事实**（`verifier-10` 用"会校契约的 fake transport"探出，非推断）：

- `service.mjs` 的 drive 分支取 `rootUsn` 的来源是 `input.rootUsn ?? input.fileCreator`；
- 但 `citation.mjs` 的 payload **没有 `rootUsn` / `parentId`**，所以纯 citation 驱动的读取传不进这两个值；
- vendored `drive.info` 强制要求 `rootUsn` + `parentId`（`vendor/ecpan-cloud/adapter/src/drive.js:55`），实测调用形态为
  `drive.info {appFileId:'f1', parentId:'-2', rootUsn:undefined}` → `INVALID_ARGUMENT`；
- 个人盘读取还需要 `actor`（`service.mjs:616`）。

**结论**：`kb_read` 对 **group-disk / IM 群**命中可用（已 wire 且有测试），对**个人盘命中目前走不通**——
而现有用例的 fake 不校 `rootUsn`，所以测试是绿的。**这是最危险的一类绿：测试通过了，真机走不通。**

**修法二选一（必须选一个并写进契约，不能两者都留）**：
1. **扩展 citation payload**：把 `rootUsn`（以及必要时 `parentId`）纳入签名白名单与校验；
   好处是引用自洽；代价是 payload 变大、且这些值属于 provider 侧标识，要确认它们不敏感。
2. **命中携带、调用方透传**：hit 上带 `rootUsn/parentId/actor`，`kb_read` 显式接收并转发；
   好处是不动 citation 契约；代价是调用方必须原样回传，漏传即 `INVALID_ARGUMENT`。

**验收要求（这次必须用会校验的 fake）**：新增用例的 fake transport **要真的校 `rootUsn`/`parentId`/`actor`**，
缺失即抛——否则又会得到一次"绿但走不通"。并补一条 group-disk 的真机旁证（若 T12 已做真机验证可复用）。
---

## 7. 收尾清单（2026-12-17 01:35 快照：全量 298/298、client 48/48、断言 27/0、引用 180/0）

以下四项**未完成**，缺任一项都不能宣称可用：

| # | 待办 | 事实 | 归属 |
|---|---|---|---|
| R1 | **`kbStatus` 生产侧句柄注入** | `apply(ctx, config)` 只透 `{config}`，从不传 `options.kb`；`createKbProjection` 无生产调用者 ⇒ 构建后 `kbStatus` 恒返 `unready:true`，药丸永远是“未知” | T9b 作者（提案已给：`ctx.sessionProjections.register()` 同步返回 thenable，resolve 后即 `{dispose,stateOf,readerFor}`） |
| R2 | **`kb-toggle` 的 `unready` 判定顺序** | 现在只把非布尔映射成 unknown，`{enabled:false,unready:true}` 会被渲染成“知识库 关”——**假信息**；必须**先判 `unready`**（健康读数没有该键） | `src/client/kb-toggle.mjs` |
| R3 | **open 路由注册** | `src/kb/open.mjs` 至今**没有任何 import**，“点开文件”在运行时是断的；需注册 auth-required 路由并接 `citationId → /plugins/ecpan-kb/open/<token>` | 协调者 |
| R4 | **T10 提示词 / T11 审计脱敏 / T12 打包** | T12 含：`npm run build` 重建 `lib/`、**验证产物含 `groupDisk` 与 `kbStatus`**（现 `lib/index.js` 是 12/15 旧产物，grep `kbStatus` 与 `groupDisk` 均为 0）、真机端到端（选根→检索→点开读正文） | 协调者 |

**两条方法论提醒（本轮踩过）**：
1. **fake 不校契约 = 自己给自己发合格证**。已出现三次（`startParentId`、`rootUsn`、客户端 codec）。新用例的 fake 必须真的校验它声称校的字段。
2. **sha 是版本号，mtime 不是**。本轮出现过“内容未变但 mtime 变新”和“上传后并发写盘导致瞬时红”，都靠 sha + 复跑排除。
**R5（t7b 交接时新增，2026-12-17）**：**Host 侧 mint 从未接线**。
`src/kb/citation.mjs` 的 `createCitation` 目前**没有任何生产调用者**（只有测试），
所以真实运行中根本不会产出带 `rootUsn`/`parentId` 的 token——
`kb_read` 对个人盘命中仍会因缺值被 provider 拒。
即：T7b 修的是"**读侧能消费这两个值**"，而"**铸侧把这两个值写进去**"仍是空白，
与 R1（`kbStatus` 句柄注入）、R3（打开路由注册）同属"Host 接线"这一批，必须一起做、一起验。
**R6（t1b 披露，2026-12-17）**：**面板的可选类型与文案没跟上**。
codec 通了，但 `src/client/panel.mjs` 的资源类型下拉里**没有 `group-disk` 选项**，
且 `src/client/locales.mjs` 里 `knowledge.read` scope 仍渲染成"未知内容"。
⇒ 用户即便能解析 `group-disk`，**在面板里仍然选不到它**。
修它要动 `panel.mjs` + `locales.mjs`（两个文件都还没被任何 worker 拥有），属 R4 之前必须做的一条。
**R7（T7b 复核披露，2026-12-17）**：三处小瑕疵 + 一条潜在风险，接线时一并处理：

1. **`actor` 被当额外参数传进了 provider 调用**。目前安全，仅因为 vendored `toDriveFileReference` 会**丢弃未知键**（`drive.js:38-56,149-150`）；若将来换成会**校验入参键集**的 transport，会被拒。接线时要么把 `actor` 从 provider 调用参数里移出（它实际只在 `#execute` 的身份校验里用），要么在契约上明确允许。
2. **`reason: drive-actor-missing` 不可达**：`#execute` 里的 `identifier(input.actor,'actor')` 会先抛 `INVALID_ARGUMENT`，所以那个分支永远不会命中；用例只断言 code，没暴露这点。要么删掉该分支，要么让它成为唯一入口。
3. **"`drive.info` 与 `drive.read` 同一断言"只成立于 `drive.info`**：测试在 `drive.read` 处强制塞入了 `actor`（`test:141`），所以读取侧的 fake 校验其实被绕过了。
4. **残留**：T7b 的全部结论都建立在"fake 照着 `drive.js:55` 的样子校"之上，**没有真实 adapter/provider 调用**；且本仓库不产 token，所以要等 Host 铸侧写入 + `lib/` 重建后才可能真机生效。
**R6 补充（T1b 复核实测，比“选不到”更严重）**：面板里 `group-disk` 行的**渲染是错的**，不只是缺失：

- `panel.mjs:314-321` 的类型下拉**没有 `group-disk`** ⇒ 显示空白类型；
- `:326-340` 的字段三元式**落到 delivery-target 的 `targetId` 输入框** ⇒ 编辑时看到一个"目标 ID"框；
- `:448` 的 `resourceSummary` 回退到 `resourceUnknown`（"未知内容"）；
- `:386` 的 scope 提示沿用同一回退，混在 kinds 行里。

**更正（2026-12-17）**：我曾写"没有任何测试渲染面板"，这是错的——`test/client/panel.test.mjs`（29,438 B，27 例）**已在用 `react-test-renderer` 渲染真实组件树**。缺的不是"渲染能力"，是 **`group-disk` 的覆盖**。因此 R6 的修复补的是覆盖缺口，不是从零建立渲染测试。修它要动 `panel.mjs` + `locales.mjs`（含 en/zh 字典键，T1b 已在报告 #144 给出可直接套用的补丁片段）。

另：`lib/client.js` 是 92,184 B / 12-15 21:59 的产物，`group-disk` 出现 **0 次**——构建前已安装插件仍会 `invalid_union`。测试只 import src，所以看不见这一层。
**R8（r2/r6 复核披露，2026-12-17）**：**客户端组件没有被注册到任何插槽**。
`createKbToggle`（`src/client/kb-toggle.mjs`）与 `createKbCardViews`（`src/client/kb-card.mjs`）目前**在仓库里零 importer**（grep 只命中自身）。
即：模块写得对、测试全绿，但**界面上根本不会出现这个药丸和卡片**——`src/client/index.mjs` 没把 toggle 注册进 `conversation.input.left`，也没把卡片的 `kb_search`/`kb_read` 视图注册进 `tool.call.toolview`。

**R9（T9 残留，2026-12-17 确认未做）**：**没有 `presentationMeta` 生产者**。
`grep presentationMeta src/` 为 0；而 `kb_read` 的真实返回是扁平对象（无 `hits`）。把真实返回喂给卡片会渲染成"没有命中"——**看起来像查无结果，实际是形状不匹配**。
另：命中不带 `url`（设计如此），所以卡片行的 `href` 必须由 Host 用 `citationId` 拼 `/plugins/ecpan-kb/open/<token>`；在拼之前 `href` 是死的（这是正确行为，不是缺陷）。

验收口径（R8+R9 合并要求）：必须有一条用例直接拿 `kb_search` 的**真实输出**喂给卡片，断言渲染行数等于命中数——用真实产出物验形状，而不是两边各写一份 fixture。
**R10（r5r7-mint 披露，2026-12-17）**：`actor` 边界只修了个人盘读取那一处，**同源问题仍在公共操作上**。
`drive.info` / `drive.parents` 直接 `...spread` 调用方 input，而个人空间调用又必须在 input 里带 `actor`
⇒ 这两条公共操作上的身份**仍会到达 provider**。现在同样靠 vendored `toDriveFileReference` 丢弃未知键掩盖。
修法与 R7 同理（从发往 provider 的参数对象里剔除身份字段），但范围更大，需单列任务并为 `drive.info`/`drive.parents` 各加一条"不得携带身份"的断言。
**R11（R5R7 复核披露，2026-12-17）**：`KB_SECRET_MISSING`/`KB_SECRET_TOO_WEAK` 与 `CITATION_SECRET_TOO_WEAK` 是**同一缺陷的两个错误码**（分层重复）。
接线时统一：要么让 `mint.mjs` 复用 `citation.mjs` 的既有码并删掉重复定义，要么在契约层明确定义"密钥策略归哪一层"。
现状不算错（两个码都在测试里断言过），但它会让使用者面对"同一个问题两个名字"。

---

## 8. 版本控制（2026-12-17 补建，此前的失误）

仓库此前**完全没有 git**，这是协调者的失误：我把"非 git"当成环境事实接受了，然后用 sha256 钉基线、拷 N: 副本、靠 mtime 推断"只改了这些文件"等变通手段绕过去——而 `.gitignore` 本来就在仓库里（写着 `node_modules/`、`lib/`、`*.tgz`），说明有人打算用 git，只是没人 `git init`。

**已补**：基线提交 `80fc979`（138 文件，工作区 clean）。

**代价**：`80fc979` 之前的历史无法重建——损失的是"过程"而非代码。此前所有"只改了 N 个文件"的结论都只能靠 mtime 支撑，每次复核都把它列为 residual risk。

**从现在起的硬要求**：
1. 每个 worker 的报告**必须带 `git diff --stat` 与自己的 commit**；
2. 验收员**直接读 `git diff`**，不再靠 mtime 与本文件条数推断范围；
3. 合并身份 = commit sha（不再是"文件清单 + 时间戳"）；
4. `lib/` 仍在 `.gitignore`（构建产物）⇒ **R4 的"产物里有没有 `groupDisk`"不能靠 git 证明，必须 build 后 grep 产物**。
**R14（R8R9c 复核披露，2026-12-17）**：`MODEL_HIDDEN_FIELDS` 是**黑名单**（denylist），
即"凡是没被列进去的新字段，默认会进模型可见文本"。今天没问题（只列出 `citationId`/`score`/`href`/`url`/带图标字段），
但将来任何人在 `kb_search`/`kb_read` 的返回里加一个新字段，**默认就是泄露方向**。
应改为**白名单**（只允许 `documentId/title/path/evidenceState/excerpt/coverage` 等明确列出的字段进模型文本），
这样新增字段默认是"不给模型看"，由人显式放行。属安全默认值问题，不是当前缺陷。
**R15（R12 交付时披露，2026-12-17）：`readIndex` 无生产供料 ⇒ 正文检索实际不可用。**
`createKbSearch` 接受注入的 `readIndex`，但主人没供——所以 `kb_search` 现在**只搜文件名/元数据**，
FTS5 索引（T3，37KB 的 `index-store.mjs`）虽然写好并有 5 条测试，但**没有任何爬取/入库链路**，
即“索引建好了，但从没被喂过东西”。

交付方对这种情况的处理是对的：让它具名抛 `KB_INDEX_UNAVAILABLE`，而不是返回 `[]`
（`[]` 会让 `coverage` 谎称 `complete:true`，等于告诉模型“确实没有”）。

这正是当初评审推翻 v1.0 方案的核心理由：**云空间无服务端正文检索，自建索引是唯一出路**。
所以 R15 不是可选项，是 P1 的核心能力缺口。它需要：
1. 一个爬取/入库循环：`group-disk` 根 → `walkGroupDisk` → 取文件 → 抽取正文 → `upsertDocument`；
2. 下载与解析（文本格式直读；Office/PDF 需要解析，**这是新增依赖决策点**，与“零新增依赖”冲突，必须单独裁决）；
3. 索引水位（可配预算 + 80% 即停 + `coverage=partial`，DESIGN §14 已定）。