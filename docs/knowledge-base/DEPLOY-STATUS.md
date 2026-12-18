# 部署状态（2026-12-17 当前快照）

> 本文替代此前两份互相矛盾的交接快照（"0.2.1 已装 profile / 376 通过" 与 "cdacf05 未打包"）。
> 那两份都不成立了：一份描述的是已经不存在的构建状态，另一份被后续提交覆盖。
> 现在的结论都附**可复核的证据**（命令或文件位置），没有证据的写"未验证"。

## 1. 当前事实

| 项目 | 值 | 证据 |
|---|---|---|
| 仓库 HEAD | `89f9b82` | `git log --oneline -1` |
| 版本 | `0.2.4` | `package.json` |
| 全量测试 | **434/434 通过** | `npm test` |
| profile 已装版本 | **0.2.4** | `D:\DSH_HOME\profiles\desktop\node_modules\@tigaly\dsh-ecpan-cloud\package.json` |
| `/kb` 命令 | **可用**：`command/run {"name":"kb","args":" on"}` → `command/done success「知识库已开启」` | 会话日志 `session-b61d546e…` seq 2112-2113 |
| 三个工具 | **已在本会话可见**：`kb_search` / `kb_read` / `kb_index` | Host 工具目录（`cordis_inspect Tool.listTools`） |
| 插件行状态 | `include:ecpan-cloud` → `enabled: true` / `fiberPhase: active` | 插件管理器 |
| 安装副作用 | 无：`dsh-whale-pod` 的 `node_modules/zod` 在本轮 `pnpm install` 后仍在 | 目录存在性检查 |
| 云空间客户端 | 在跑，CDP `127.0.0.1:9222` 可访问（`/json/version` 200） | 本机探测 |
| IM 链 | `im-core` / `im-markdown` / `im` / `im-connector-safe` / `im-connector-ecpan` 全部 `active` | 插件管理器 |

**旧文档里"IM 链 pending（im-core 的 pathToRegexp 坏了）"已经过期**：这一层现在是通的。
（历史上确实坏过，但 2026-12-17 实测已恢复；不要再用它解释"知识库不可用"。）

**旧文档顶部"0.2.1 已装、376 通过"必须作废**：profile 里那版 0.2.2 构建的 `lib/index.js` 中
`ingestKnowledgeRootOnce` / `index-service` / `kb-index` 命中数都是 **0** ——
代码在仓库里、但**不在生产里**。本轮已重新构建并装入 0.2.3（上表可复核）。

## 2. 本轮修掉的缺陷（都是"功能在、用不到"类）

| # | 以前怎样 | 现在怎样 |
|---|---|---|
| 1 | `/kb` 命令**从未注册**：`installKbCommand` 零生产调用，药丸点击与手打 `/kb on` 都落到未知命令 | `installEcpanCloud` 里注册；`/kb on｜off｜index` 三动词 |
| 2 | 投影规则把"任何非 `on` 的成功 settle"置为 `false`，于是 `/kb index` 成功会**静默关掉**知识库 | 只有 `on`/`off` 移动开关；`KB_RULES_VERSION` = 2（旧行被丢弃后从 init 重折整条日志，历史 `/kb on` 仍恢复） |
| 3 | 纯正文命中的文档**永远打不开**：`readIndex` 从不往 `documentId→address` 登记表写，`kb_read(documentId)` 报 `KB_READ_LATEST_UNAVAILABLE` | `readIndex` 对每条正文命中登记地址 |
| 4 | 索引**不存 `dirId`**：即使记住地址，云盘读取在子目录里必然 `RESOURCE_NOT_FOUND` | `documents.dirId` 存 walker 报的 `parentId`；`KB_INDEX_VERSION` 1→2 |
| 5 | 抓取**无法续跑**：`maxFiles` 把 unchanged 也计数（覆盖率口径），固定限额让第 501 个之后的文件永远进不去 | `ingest({chunk})` 以 `progress().documents` 为基线前进，逐轮单调推进 |
| 6 | `/kb index <根>` **不可达**：命令只匹配整段文本恰好等于 `index`；且处理器收到没剥动词的输入，裸 `/kb index` 会请求一个名叫 `index` 的根，在真有授权空间的 Host 上答 `SCOPE_NOT_GRANTED`（读起来像"你没权限"） | 按首词路由；处理器收 `{invocation, argument}`，`argument` 是动词之后的文字 |
| 7 | **服务解析读不到**：插件声明 `inject = []`，真实 Host 里 `ctx.tools` / `ctx.commands` / `agent.ctx.tools` **不是可读属性**。于是 `installKbTools` 回 `tools-unavailable`（`kb_search`/`kb_read` **从未注册**）、`installKbCommand` 在 `ctx.commands.register` 上抛（**`/kb` 从来不是命令**）、门禁读不到注册表（开关关掉时工具不会隐藏） | 统一 `serviceOf(ctx, name)`：先试属性、失败走 `ctx.get(name)`；`installKbCommand` 增加 `commands` 显式入参；门禁 `toolsFor` 同样回退。测试新增 `lookupOnly` 模式固化这个真实形状 |

第 6 条是合并前由独立 worker 复核抓到的，属于**接线层**缺陷；它同时暴露了一个测试盲区：
原来的接线测试用一台**没有任何授权根**的 Host，有 bug 和没 bug 都返回 `KB_INDEX_ROOT_UNAVAILABLE`。

第 7 条是**最根本的一条**，比旧文档里所有条目都靠前：它让"知识库能力"在真实 Host 里连入口都不存在。
它同样解释了一个长期误判——"工具在不在"在测试里永远是绿的，因为测试替身把服务挂成了普通属性。
实机佐证：`/kb on` 之前**没有任何 `command/run` 事件**（命令不存在）；修完后再打一次，日志立刻出现 `command/run{name:kb}`，
且 `kb_search` / `kb_read` / `kb_index` 三个工具出现在会话里。

## 3. 索引触发面（不再有静默爬取）

抓取很贵（几百次 provider 请求），所以它只有两个**显式**入口，共用 `src/index.mjs` 的
`ingestGrantedRoots`：

| 入口 | 谁用 | 分片 | 说明 |
|---|---|---|---|
| `kb_index` 工具 | 模型 | 默认 120，上限 500 | 返回 `roots`/`totals`/`continues`；`continues=true` 表示再调一次会继续推进 |
| `/kb index [根…]` 命令 | 人 | 50 | 输出各根的 `documents / 未变 / filesSeen / bytesRead`，未扫完时提示"再执行一次" |

共同规则：只看 Grant 已覆盖的根；请求里的 `rootIds` 只能**收窄**、不能放宽；单根失败不取消其它根；
**全部**根失败才抛。加载时、定时器上、搜索时都不会触发抓取。

## 4. 怎么验证（可重复）

```powershell
cd D:\pi\dsh-ecpan-cloud
npm test                       # 433/433
npm run build                  # lib/index.js
# 构建产物必须含这些标记（缺一个就说明构建没进来）
node -e "const s=require('node:fs').readFileSync('lib/index.js','utf8');for(const k of ['kb_index','createKbIndex','ingestGrantedRoots','createKbIndexCommand','installKbCommand'])console.log(k,(s.match(new RegExp(k,'g'))||[]).length)"
```

跨模块冒烟是 `test/kb-e2e-smoke.test.mjs`（本轮补的，四条）：

1. 工具层：文件名与查询词无关的正文词 → `kb_search` 命中 → `kb_read` 读回正文；
2. 元数据+正文合并后，**模型文本不含 `citationId`**（卡片仍拿到）；
3. 撤权后：旧 `citationId` 读 → `GRANT_DISABLED`，`documentId` 读 → `SCOPE_NOT_GRANTED`，**provider 调用 0 次**；
4. 人类触发面：裸 `/kb index` 真的抓取、`[根]` 能收窄、写错的根被拒。

> 声明：这四条由协调者自己跑，属 **self-verified**，不是独立验证。

## 5. 部署前置（配置没做，功能就是半残）

两个值现在都已写进 `D:\DSH_HOME\profiles\desktop\cordis.patch.yml` 的 `ecpan-cloud` 行：

- `citationSecret`：48 字符随机串（`citationId` 与打开路由需要固定密钥）；
- `citationDownloadHosts`：`["eos-huhehaote-1.cmecloud.cn"]` —— **实测得到**，不是猜的。
  获取方式：`scripts/probe-download-host.mjs`（只读；走 `drive.read` → `getfileinfo.do` 的真实链路，
  只打印 `new URL(url).hostname`，不下载任何字节、不打印 URL/签名）。它必须实测，因为
  `download.js` 的白名单是按 `url.hostname` **精确匹配**，且拒绝时**不会**把域名带进错误里。

注意：签名主机与门户**不同源**（`cmecloud.cn` vs `www.ecpan.cn`），所以照抄门户域名会一律被拒。
该主机只覆盖 `group-disk` 这一面；IM 群空间（`group-space`）的签名主机可能不同，用到时需另测。

## 6. 真机验收现状

| 项 | 状态 |
|---|---|
| 插件能加载、`0.2.4` 生效 | ✅ 插件行 `active`，装的是新构建 |
| `/kb on` 后三个工具出现在会话 | ✅ 已验：`/kb on` 产生 `command/run`+`command/done`，工具目录里有三个 `kb_*` |
| 面板能建 `group-disk` 类型 Grant（groupId 750780） | ⬜ 未验证（需要官方连接器在线，当前在别处处理） |
| `kb_search` 命中文件名 / `kb_read` 读文本 | ⬜ 未验证（需要 Grant + `citationDownloadHosts`） |
| `kb_index` / `/kb index` 真实抓取 | ⬜ 未验证（同上） |

当前云配置：provider `bot-08e196aa97c5`（`enabled:false`）、群白名单为空、**没有 grants 文件**。
所以上面的"未验证"不是代码问题，是**授权与配置还没建**。

> **外部依赖（2026-12-17 晚）**：官方连接器 `im-connector-ecpan` 目前显示离线，正在由别的会话处理。
> 云端实时调用（account/grant/knowledge）都依赖它，所以本轮的"真实抓取/读取"只能等它恢复后再验。

## 7. 仍然存在的缺口（不是本轮能顺手修掉的）

1. **模型可见字段是白名单**（`src/kb/tools-impl.mjs` 的 `MODEL_VISIBLE_FIELDS`）：新增合法答案字段
   必须显式加进去，否则会静默不显示。这是刻意的方向（宁可少给模型看），但新人必须知道。
2. **`maxBytes` 是"读之前"的闸门**：可能超出预算最多 2 MiB（实测 1200 字节 vs 限额 900）。
   需要硬上限的调用方要自行二次校验。
3. **索引 v1→2 不兼容**：`documents.dirId` 是地址的一部分，旧索引文件会被 `PRAGMA user_version`
   拒绝，必须重建（重建 = 删掉 `<dataDir>/kb-index/*.sqlite` 后重新抓取）。
4. **抓取续跑依赖目录列表带 `fileMd5`/`version`**：没有版本线索的文件每轮都会重读，
   对 2.5 GiB 级别的空间会退化成"每次都在重下"。这是 provider 侧的前提，不是本插件能补的。
5. **`kb_index` 没有卡片**：它的结果是抓取回执而不是命中列表，用通用工具视图渲染。
   客户端的卡片只注册 `kb_search` / `kb_read`（`KB_CARD_TOOL_NAMES`）。
6. **未做**：真实云端的 `knowledge.read` 下载、真实群目录列举、面板点选 Grant ——
   没有一条在本轮真机上跑过，所有"能用"的结论目前都停在 fake-provider 的接缝上。

## 8. 待办（2026-12-17 收尾时的真实状态）

### 已完成
- [x] `citationSecret` 已写进 `D:\DSH_HOME\profiles\desktop\cordis.patch.yml` 的 `ecpan-cloud` 行
      （48 字符随机串，原文件备份 `cordis.patch.yml.bak-20261217-pre-kbcfg`）。
- [x] 0.2.4 打包、装进 profile、插件行重载为 `active`。
- [x] `/kb on` 实跑成功，三个工具在会话里可见。

### 被外部依赖挡住（**先等官方连接器恢复**）
- [ ] **面板启用 provider**（`bot-08e196aa97c5`）——需要连接器在线才能解析账号；
- [ ] **授权云盘群组空间 `750780`**（`groupDisks.authorizedSpaceIds`，空列表＝拒绝全部）。
      **不是**「授权群」：`groups.authorizedGroupIds` 管的是 IM 群会话文件，`cloud/config.mjs` 的
      group-disk 分支明确不读它（两者 id 都长得像数字，共用会让一个 IM 群的数字碰巧授权一个云盘空间）。
      面板此前**没有**这个控件（只能建 group-disk Grant、无法授权空间，于是永远 `GROUP_NOT_AUTHORIZED`），
      0.2.5 已补上「云盘群组空间」一栏 —— 这一条是本轮发现的产品缺口，不是配置疏漏。
- [ ] **建并启用 `group-disk` Grant**（`groupId 750780`、`dirId` 留空＝空间根）。

> 这三步都在云端实时校验账号（`cloud/management.mjs` 的 `currentAccount`），连接器离线时做不了，
> 也不该用改 JSON 的方式绕过：那会跳过登录态校验。

### 待补的一个值
- [x] `citationDownloadHosts`：云空间签名下载的**精确主机名**（禁止通配）—— 实测 `eos-huhehaote-1.cmecloud.cn`。
      缺失时 `kb_read` 与 `kb_index` 会在发请求前被 `INVALID_ARGUMENT` 拒。
      获取方式：客户端里下载任一文件看地址域名，或用一次真实下载抓包确认。**不要猜。**

### 连接器恢复后要跑的验收（顺序）
1. `/kb on`（本会话已开，重连后重打一次即可）；
2. `kb_index`（或 `/kb index`）→ 回执的 `filesSeen` 应与该空间实际文件数一致，`continues` 反映是否还有下一片；
3. 用**只在正文里出现**的词 `kb_search` → 命中应标 `source: body`；再看 `bodyIndex.ok` 是否为 `true`
   （为 `false` 说明索引没建成，`code` 会写明原因）；
4. `kb_read({documentId, mode:"latest"})` → 正文能读回；撤掉 Grant 后再用旧 `citationId` 读 → 必须被拒且 provider 0 调用；
5. 命中卡片应能点开（依赖 `citationSecret` 已配 + 下载白名单已配）。

## 9. 交互重构（用户反馈驱动的改动，2026-12-18）

用户原话的两条批评都成立：**Grant 这种运维概念不该出现在用户主路径上**；**让用户手填数字 id
等于不让他用**。据此重做两件事。

### 9.1 入口：从"插件详情页"搬到左侧一级入口

- 用 `sidebar.panellist`（侧栏条目）+ `main`（主区域按条目 id 选中的页面）两个 slot 注册
  **「云空间」** 入口，与「研发管理」「免费搜索」同一机制（`ctx.inject(['layout'], …)`，
  已从运行中的 `dsh-workbench` 核实形状，并确认 `sidebar.panellist` 在活体 slot 目录中存在）。
- 插件详情页的面板**保留**（老入口不破坏），但不再是唯一入口。
- 已知边界：`@tigaly/dsh-ecpan-policy` 的策略编辑器是它自己的 client bundle（`window.__ModuleLoader__`
  自注册），不能 import 复用。**已改用一个子 slot 解决**：云空间页声明 `ecpan-cloud.policy` 并
  `renderSlot`，policy 侧（`@tigaly/dsh-ecpan-policy` 0.1.2）把同一块面板注册进去——面板、Remote、
  策略模型都只有一份，只多一个渲染位置，跨包零 import。真机已看到「云空间人与群白名单」区块。

### 9.2 Grant 降为后台实现：用户只添加"知识库来源"

新增三个 Host 方法（`src/cloud/management.mjs`，全部进 `ECPAN_CLOUD_REMOTE_METHODS`）：

| 方法 | 语义 |
|---|---|
| `sourcesList(providerId)` | 列出**此刻对该账号生效**的来源（`sourceId` 就是后台 Grant id） |
| `sourcesAdd(providerId, { spaceId, dirId? })` | 一步完成：补 `groupDisks.authorizedSpaceIds` → 幂等判断 → 建 Grant（停用）→ 启用；返回 `created` |
| `sourcesRemove(providerId, sourceId)` | 撤该 Grant（`enabled→false`，行保留给审计）；该空间再无生效来源时同步收回白名单 |

关键设计决定（写下来是为了以后不要再争）：

1. **`sourceId === grantId`**：引用与审计都以 grantId 为轴，再包一层不透明编码只会让"删的是哪张授权"需要反解。
2. **顺序：先白名单、再幂等、最后建 Grant**。中断时落在"空间已授权但无 Grant"——安全方向（授权不了任何东西）；
   反过来会得到"Grant 已启用但空间未授权"，面板看着可用、每次读都 `GROUP_NOT_AUTHORIZED`。
3. **`sourcesAdd` 不替用户打开全局开关**（`enabled` / `domains.knowledge`）：静默改全局开关属于越权。
   UI 必须在添加前引导用户明确开启，否则会得到"来源加好了但读不到"。
4. **不调 `grantsConfirm`**：它只服务 `needs-account-confirmation` 的历史迁移；新建 Grant 的身份直接取自当前连接。
5. **`sourcesRemove` 只认"固定 callerId + 当前 provider + 恰好一个 `group-disk` 资源"**，其余一律 `RESOURCE_NOT_FOUND`
   （不区分"别人的 Grant"和"不存在"，避免泄露他人授权的存在性）。

顺带修掉一个会**静默失效**的既有缺口：Client `CONFIG` codec 没声明 `groupDisks`，投影时被剥掉，
面板拿到的快照不含白名单，下一次保存把 `authorizedSpaceIds` 整份覆盖成 `[]`——`sourcesAdd` 写进去的
授权空间会被静默清空。现已声明为 optional 并用真实 Gateway 的 e2e 钉住"不被剥离"。

### 9.3 已知边界（未做，别当成已做）

### 9.0 根因第 8 条（2026-12-18 定位并修复）：`ecpanClient` 晚到被永久记住

**现象**：连接器插件行全是 `active`，连接器自己的日志显示
`services.provided ecpanClient`（06:10:07，重启后约 300ms），但插件面板始终报
`ecpan-cloud-unavailable / ecpan-client-absent`，写操作全部禁用。

**根因**：`src/index.mjs` 在 `apply()` 里做了一次
`const client = ctx.get('ecpanClient')`，把这个快照交给 `CloudConnection`，而
`CloudConnection` 又在构造函数里一次性 `createSharedClientPort(client)` 并冻结成
`this.port`。连接器**晚于**本插件提供该服务，于是那次读取拿到的 `undefined` 被永久记住，
之后每一次云调用都如实报告"服务不存在"——服务其实一直在。

**为什么之前的排查没抓到**：面板把这种状态显示成"未就绪"，看起来像连接器没起来；
而 `active` 只表示插件的 `apply` 跑完没抛错，**不表示它 `provide` 了服务**。两个信号都
指向"上游坏了"，实际是消费侧读早了。

**修复**：`CloudConnection` 接受**解析器**（`client: () => ctx.get('ecpanClient')`），
按**对象身份**缓存 port——服务出现就用，连接器重连换了新对象也跟着换。配套回归测试
`test/connection.test.mjs`「晚到的 ecpanClient 会被后续调用取到」先把"安装时确实不可用"
钉住，再钉"服务出现后同一个实例立刻可用并能解析出账号"。

**修复后实测**：面板从「未就绪」变成「已就绪」，用户名解析出真实账号，写操作从
「仅停用撤权可用」变成「可配置」。

### 9.4 根因第 9、10 条（同日紧接着暴露，都已修）

真机打通后才浮出来的两条，都属于"错误码指向错误的地方"：

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| 9 | `kb_index` 恒报 `KB_INGEST_CRAWLER_UNAVAILABLE / missing-fetch-group-list`，看着像上游没提供 `groupDisk` 域 | `service.transport` 传进工具装配的是**状态投影**（`{ available }`）而不是 `TransportRegistry`，所以 `typeof service.transport.fn === 'function'` 恒为 false，`listOperation` 恒为 null | 解析兼容两种形态：先试注册表 `fn('groupDisk.list')`，否则退回已发布的 `ctx.ecpanCloudTransport.groupDisk.list` |
| 10 | `kb_search` 报 `value is not lossless JSON`（索引与命中都正常） | 上游搜索结果里会带 `undefined` 属性 / `NaN` / `Date`，内核要求工具返回值可无损 JSON 往返，一个畸形字段就让**整个工具**失败 | 工具唯一出口处 `toLosslessJson()` 规范化（丢 `undefined`、非有限数→`null`、`Date`→ISO、去自定义原型），配 6 条断言 |

两次都是"码在骂上游，其实是自己读错了形状"。因此本轮还顺手加了两处**形状诊断**：
爬虫不可用时把 `kind` / `groupId` / 两个 hook 的类型写到数据目录的
`kb-crawler-diagnostic.json`（只含类型与键名，不含语料或地址），以及让 `kb_index`
保留自家 pipeline 的 `reason` 枚举（provider 错误仍只留 code）。

### 9.5 真机已跑通（2026-12-18 08:20）

链路（全程用户只做了"按名字选空间 + 点确认"）：

1. 左侧「云空间」→「知识库来源」→ 搜索 `数智能力开发组管理总控表` → 添加；
2. 后台自动：写 `groupDisks.authorizedSpaceIds=['750780']` + 建 Grant
   （`callerId=iface:ecpan-cloud:kb`, `enabled=true`, epoch 1）+ 启用；
3. `kb_index` → `documents: 60`、`filesSeen: 1334`、`bytesRead: 4.4MB`、
   `skipped.unsupported: 1226`、`continues: true`（48 次 `RATE_LIMITED`，需分片续跑）；
4. `kb_search("计提")` → 命中 1 条，`bodyIndexed: true` 且带正文摘录；
5. `kb_read(documentId, mode:"latest")` → 返回 4681 字正文。

- `sourcesAdd` 不开全局开关（见上，属设计而非缺陷）；
- `remote.mjs#countAuthorizedRoots`（`kbStatus.roots`）只按 `grant.enabled` 计数、不比对 `accountEpoch`，
  换号后旧代际来源会短暂计进 roots；
- 云空间页的「策略」不是自己的代码：它是 `@tigaly/dsh-ecpan-policy` 通过子 slot 渲染的；
  该包没装或版本 < 0.1.2 时，这个分区就是空的（不是错误）。
