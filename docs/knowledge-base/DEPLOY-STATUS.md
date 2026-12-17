# 部署状态（2026-12-17 当前快照）

> 本文替代此前两份互相矛盾的交接快照（"0.2.1 已装 profile / 376 通过" 与 "cdacf05 未打包"）。
> 那两份都不成立了：一份描述的是已经不存在的构建状态，另一份被后续提交覆盖。
> 现在的结论都附**可复核的证据**（命令或文件位置），没有证据的写"未验证"。

## 1. 当前事实

| 项目 | 值 | 证据 |
|---|---|---|
| 仓库 HEAD | `bc4d72e` | `git log --oneline -1` |
| 版本 | `0.2.3` | `package.json` |
| 全量测试 | **433/433 通过** | `npm test` |
| profile 已装版本 | **0.2.3** | `D:\DSH_HOME\profiles\desktop\node_modules\@tigaly\dsh-ecpan-cloud\package.json` |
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

第 6 条是合并前由独立 worker 复核抓到的，属于**接线层**缺陷；它同时暴露了一个测试盲区：
原来的接线测试用一台**没有任何授权根**的 Host，有 bug 和没 bug 都返回 `KB_INDEX_ROOT_UNAVAILABLE`。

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

**profile 的插件行目前没有 `citationSecret` / `citationDownloadHosts`**：

- 没有 `citationDownloadHosts` → 服务拒绝一切下载，`kb_read` 与**抓取**都会 `INVALID_ARGUMENT`；
- 没有 `citationSecret` → 命中不带 `citationId`，卡片没有精确引用/打开路由（搜索与正文照常）。

签名下载主机**必须实测得到精确主机名**再写进白名单，不能猜（白名单是精确主机名的安全边界）。
尚未做：本轮未执行真实下载，因此该值仍为空。

## 6. 真机验收现状

| 项 | 状态 |
|---|---|
| 插件能加载、`0.2.3` 生效 | ✅ 插件行 `active`，装的是新构建 |
| `/kb on` 后三个工具出现在会话 | ⬜ 未验证（本会话 `/kb` 开关默认关闭，工具被门禁挡住是**预期**行为；需要一次 `/kb on`） |
| 面板能建 `group-disk` 类型 Grant（groupId 750780） | ⬜ 未验证 |
| `kb_search` 命中文件名 / `kb_read` 读文本 | ⬜ 未验证（需要 Grant + 上面两项配置） |
| `kb_index` / `/kb index` 真实抓取 | ⬜ 未验证（同上；抓取还依赖 `citationDownloadHosts`） |

当前云配置：provider `bot-08e196aa97c5`（`enabled:false`）、群白名单为空、**没有 grants 文件**。
所以上面的"未验证"不是代码问题，是**授权与配置还没建**。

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

## 8. 下一步（按顺序）

1. 在 profile 上配 `citationSecret`（随便一个 ≥32 字符的随机串）+ 实测出签名下载主机后配 `citationDownloadHosts`；
2. 面板里启用 provider → 授权群 `750780` → 建并启用 `group-disk` Grant；
3. 一次 `/kb on`，确认 `kb_search` / `kb_read` / `kb_index` 出现在会话里；
4. 真实空间跑一次 `/kb index`（或 `kb_index`），看回执是否与目录里实际文件数一致；
5. 用正文词 `kb_search` → `kb_read` 读正文，确认 citation 卡片可点（需要第 1 步的 `citationSecret`）。
