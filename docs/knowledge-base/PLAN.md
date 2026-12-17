# 云空间群组空间知识库：P 级推进建设计划

- 配套设计：`DESIGN.md` **v1.2**
- 关联 Timeline：`tree-26c898cfc18a343d`
- 仓库：`D:\pi\dsh-ecpan-cloud`（非 git 仓库，按 tarball 发布到 desktop profile）
- **用户已定标**：目标 = 云盘「群组空间」（`diskType=2`）；会话开关**默认关闭**
- 总量：**14–17.5 人日**（1 人全职）
- 分级原则：每级可独立上线、独立回退；门禁不过不进下一级。

---

## 0. 为什么是这个工期（相对初版的全部涨价依据）

| 变更 | 依据 | 影响 |
|---|---|---|
| 全量索引从 P2 **前移 P1** | 惰性取证无法召回"文件名无关但正文有答案"（评审 B1） | +1.5 |
| 会话状态改 `command/run\|done` 投影 | JSON 不可重放；普通 fork 不写 `parentSession`（评审 B2） | +0.5 |
| **subagent_fork 会复制父事件**，需 `inheritedEventCount` 门禁 | `dsh-subagent/src/manager.ts:1012-1016,1052-1060`（评审 B2① / v1.2） | +0.3 |
| done/flush 两种失败语义分离 | 同上（B2②） | +0.2 |
| registry 加 `session/event` 驱动 | 否则同一 turn 内开关下一 step 不生效（B3① / v1.2） | +0.3 |
| `UNKNOWN_TOOL` 与 `KB_DISABLED` 分列验收 | 被撤工具先于 guard 失败（B3② / v1.2） | +0.1 |
| `group-disk` 12 处封闭分支 | 漏改会判成 personal/delivery-target（B4） | +0.5 |
| **A/B 白名单 kind 命名空间隔离** | 同号 ID 会跨空间串权（B4① / v1.2） | +0.4 |
| 命中必带 citationId + 两段哈希 + 证据新鲜度 | hitId 无版本、SHA-256 与云端元数据不可比（B5 / v1.2） | +0.6 |
| 索引进/缓存键含账号代际与 revision | 只 rootId+md5 会串版串号（B5③ / v1.2） | +0.2 |
| 链接一律 auth-required + MIME/CSP | preview 绕过撤权；HTML/SVG 会在 DSH origin 执行（B6 / v1.2） | +0.6 |
| 保守合计 | | **+4.2 ≈ 13→14 起，上限 17.5** |

---

## 1. 分级总览

| 级别 | 主题 | 工期 | 一句话验收 | 可独立上线 |
|---|---|---|---|---|
| **P0** | 打通与定标 | 2–2.5 | 端点归属 + `diskType=2` 可达性 + 链接形态 + 越权修法定稿 | ✅ 只出结论 |
| **P1** | 可用闭环 | 6.5–7.5 | 开关 → 全量索引检索（含正文召回）→ 摘要 → 点链接打开 | ✅ 默认关=未上线 |
| **P2** | 质量与性能 | 3–4 | 中文召回达标 + 大目录稳 + 解析安全 + 覆盖度诚实 | ✅ 可退回 P1 |
| **P3** | 生产化 | 2–3 | 真机端到端 + 撤权失效实证 + 审计 + 打包发布 | ✅ 发布即交付 |

---

## P0 · 打通与定标（2–2.5 人日，全部只读）

| # | 任务 | 产出 | 估时 |
|---|---|---|---|
| P0-1 | 用户在面板指认**具体**云盘群组空间（名称 + 可见层级） | 定标记录 | 0.2 |
| P0-2 | ✅ **已完成**：`disk:search` + `diskType=2` 全否；`group:groupList` 缺 `createdByUsn` 也全否；抓界面真实请求后打通（根 15 条 / 子目录 16 条） | `p0-group-structure.md` + `tools/verify-group-root-lister.mjs` | 0.8 |
| P0-2c | 目标空间**语料规模有界统计**（递归 ≤4 层、≤60 请求）：目录数/文件数/按扩展名分布，用于索引水位与 P1 估时 | 一段统计 JSON + 结论 | 0.3 |
| P0-3 | `drive.info` / `drive.parents` 在 `diskType=2` 下可用性；`rootUsn/creatorUsn` 取法；**群根寻址实测**（`parentId` 到底是 `'0'` 还是 `<groupId>` 形态——已知实测证据指向后者，不许写死） | 结论 + 样例外形 + `resolveGroupDiskRoot()` 常量表 | 0.5 |
| P0-4 | 正文抽样：3 个文件（docx/xlsx/pdf）下载+解析 | 成功率表 + 失败码 | 0.4 |
| P0-5 | **链接形态**：是否存在非签名 preview URL；若无，验证 Host 代理流式返回（auth required + no-store + no-referrer + CSP sandbox + MIME 白名单）。**必须含"撤权后点击失败"这一门** | 链接形态定案 | 0.4 |
| P0-6 | `search→read` 修法定稿（§7.4 四步 + 两段哈希 + 六类回归），reviewer 签字 | 签字 | 0.2 |
| P0-7 | FTS5 + **bigram 预切**验证：**二字词「知识」**能命中（"知识库"命中是 trigram 的自然结果，不能作为门） | 召回 demo | 0.2 |

### 门禁
- [ ] 定标结论明确且用户确认。
- [ ] 端点矩阵给出确定答案（B 型用哪组、`diskType=2` 可达或不可达，贴脱敏证据）。**不得以"看起来支持"结案。**
- [ ] `drive.info/parents` 的 `diskType` 与 usn 取法已确认；**群根 `parentId` 寻址已实测并写入常量表**（不得写死 `'0'`，既有证据是 `<groupId>` 形态）。
- [ ] ≥2 种格式取到正文。
- [ ] 链接形态定案且**撤权后点击失败**已验；若只能 302，方案明写浏览器历史风险。
- [ ] 越权修法与六类回归获 reviewer 认可。
- [ ] **二字词「知识」**召回 demo 通过。

### 止损
B 型不可达 → 停下报告用户，给 A/C 替代与重估，**不得静默改做 A**。产物写 `N:\`，结束清理。

---

## P1 · 可用闭环（6.5–7.5 人日）

| # | 任务 | 关键文件 | 估时 | 验收 |
|---|---|---|---|---|
| P1-1 | `group-disk` **12 处封闭分支** + 三型统一映射 | `src/contract/constants.mjs:18-23`、`src/contract/resource-ref.mjs:8-17`、`src/cloud/grants.mjs:106-152`、`src/cloud/scope-resources.mjs:9-19,44`、`config.mjs`、`src/cloud/service.mjs:153-160,196-200,529-542`、`src/cloud/knowledge.mjs:29-38,271-273`、`src/client/model.mjs:24,158-160,250-251`、`src/remote.mjs:12`、`src/client/remote-contribution.mjs:91-180` | 1.2 | 新类型不被判成 personal/delivery-target；旧 Grant 不变 |
| P1-2 | **A/B 白名单 kind 命名空间隔离**（`groups.authorizedGroupIds` 只当 A；新增 `groupDisks.authorizedSpaceIds`）+ 两套选择器 | `config.mjs`、`src/cloud/management.mjs:176-224`、`client/panel.mjs` | 0.5 | A/B 同号 ID 互不可见互不可读 |
| P1-3 | 修 search→read + 四步重证 + 两段哈希（pre-md5 / post-sha256） | `src/cloud/knowledge.mjs:84-101`、`src/cloud/service.mjs:1339-1400` | 1.0 | 六类回归全绿 |
| P1-4 | 元数据镜像 + **正文索引**（可续跑、键含账号代际与 revision、bigram 预切、FTS5） | 新增 `src/kb/index/*` | 1.8 | 正文召回/二字词/续跑三例 |
| P1-5 | 解析器 + 硬预算（OOXML 条目/解压/压缩比、PDF 页数/时长、输出上限、signal、禁活动内容） | 新增 `src/kb/parse/*` | 1.0 | zip 炸弹/巨 PDF/无文本层均具名降级 |
| P1-6 | `/kb` 命令 + 投影（**含 `inheritedEventCount` 门禁**）+ `sessions.flush` 语义 | 新增 `src/kb/state.mjs` | 0.8 | 父 ON→subagent_fork 子 OFF；子自 ON→resume ON；普通 fork 继承 ON；done/flush 失败话术正确 |
| P1-7 | registry **四源**同步（created / 已存在 / disposed / `session/event(command/done)`）+ `restrict` + `guard` + 工具内 `exec.agent` 异步重验 | 新增 `src/kb/tools.mjs` | 1.0 | 同一 turn 内 `/kb on` → 下一 step schema 含 kb_search；三种入口分列 |
| P1-8 | `kb_search`/`kb_read`（命中必带 citationId；read 必传）+ **Top-N 证据新鲜度** + `presentationMeta` | 工具层 | 0.8 | stale 摘录不得作为答案证据 |
| P1-9 | Client 卡片 `tool.call.toolview`（kb_search/kb_read）+ Markdown 兜底 | 新增 `src/client/kb-card.mjs` | 0.6 | 重放不丢；无卡片仍有文本 |
| P1-10 | 打开路由：auth-required + **MIME 白名单 + CSP sandbox + 强制 attachment** + citationId(HMAC/TTL/绑 epoch/grant/revision) | 新增 `src/kb/open.mjs` | 0.8 | preview/代理两条都在授权后；HTML/SVG 不 inline；撤权即失败 |
| P1-11 | 面板知识库配置区（B 选择器 + 目录 + 覆盖 + 默认开关） | `client/panel.mjs`、`model.mjs`、`locales.mjs` | 0.7 | 可增删根、`kbStatus` 反映 |
| P1-12 | 会话控件：`conversation.input.left` 药丸（读投影 + `commands.execute`）+ durability 提示 | 新增 `src/client/kb-toggle.mjs` | 0.4 | 无双写；unconfirmed 话术正确 |
| P1-13 | 提示词（按 session 出文本）+ 跨根合并与单根失败 + 错误码 + 覆盖度三态 | `src/kb/prompt.mjs`、`src/cloud/service.mjs` | 0.6 | 一根失败仍返回其余 + 失败清单 |
| P1-14 | 审计与访问日志脱敏（不记 query/文件名/签名 URL/citationId 原文） | `audit.mjs` 复用 | 0.3 | 日志抽取检查通过 |

### 门禁
- [ ] `node --test` 全绿，且新增用例覆盖 DESIGN §12 的「契约 / 召回 / 集成 / 链接」四栏。
- [ ] **召回硬门**：文件名无关但正文有答案 → 命中；二字词「知识」→ 命中；无答案 → `NO_EVIDENCE`。
- [ ] 开关三入口分列成立（新 step 无 schema / guard `KB_DISABLED` / 同 turn 旧声明 `UNKNOWN_TOOL` 且 UI 映射正确）。
- [ ] 同一 turn 内开关下一 step 生效；父 ON→subagent_fork 子 OFF；flush 失败话术正确。
- [ ] A/B 同号 ID 互不串权。
- [ ] 链接：preview 与代理都在授权后；撤权后点击失败；HTML/SVG 不 inline。
- [ ] 性能：≥200 文档语料上 `kb_search` p50/p95 实测记录。
- [ ] `npm run check` + `npm pack`（无 node_modules 可 import）。

---

## P2 · 质量与性能（3–4 人日）

| # | 任务 | 估时 | 验收 |
|---|---|---|---|
| P2-1 | 中文召回优化（bigram vs trigram；长查询切分；停用词） | 0.6 | 真实语料对比表（二字词/长句/混合中英） |
| P2-2 | 排序去重：BM25 × 元数据 × 时间衰减；同文档多块合并 | 0.6 | 30 查询人工标注排序表 |
| P2-3 | 增量刷新与水位：md5 变更重索引、删除同步、**可配单空间预算（默认 6 GiB）双向水位**、超 80% 即停标 `coverage=partial` | 0.8 | 改/删/移动三类同步正确；水位触发可见且带 partial 标记 |
| P2-4 | 大目录性能：分页、并发上限、取消、断点续扫 | 0.6 | 3000+ 文件不超时，截断可见 |
| P2-5 | 解析扩展：pptx/pdf 文本层稳定化；扫描层明确降级 | 0.6 | 20 文件成功率 ≥80% |
| P2-6 | 覆盖度三态进卡片与回答模板 | 0.4 | 三种取值各有文案 |
| P2-7 | 恶意内容/格式攻击回归（zip 炸弹/超长/异常编码/活动内容/HTML 代理） | 0.4 | 安全降级，无外部动作 |

## P3 · 生产化（2–3 人日）

| # | 任务 | 估时 | 验收 |
|---|---|---|---|
| P3-1 | 真机端到端：选根→索引→检索→点链接→`/kb off`→撤权→再点 | 0.9 | 录屏/截图 + 脱敏审计片段 |
| P3-2 | 换号/代际回归（A→B→A 后旧 Grant 与旧 citationId） | 0.4 | `GRANT_ACCOUNT_CHANGED`，旧链接失效 |
| P3-3 | 审计报表（次数/命中/失败码/索引覆盖） | 0.4 | 示例报表 |
| P3-4 | 文档：README + `docs/CONTRACT.md`（`group-disk`/`kb_*`/打开路由/审计字段） | 0.5 | docs 工程师逐条核对 |
| P3-5 | 发布：`npm run check` → `npm pack` → 装入 profile → 重启验证 | 0.5 | 开关/面板/旧功能正常 |
| P3-6 | DSH 升级韧性 checklist（slot/工具契约回归项） | 0.3 | 一页清单 |

### 门禁
- [ ] 真机端到端通过；**撤权后旧链接失效**有实证。
- [ ] 发布产物在本机 profile 生效；旧 `knowledge.*` 不回归。
- [ ] 三处文档一致（README / CONTRACT / 面板文案）。

---

## 节奏（1 人全职）

```
第 1 周：P0 全部（含用户确认与真机探测） → P1-1、P1-3
第 2 周：P1-2、P1-4 ~ P1-8 → P1 门禁
第 3 周：P1-9 ~ P1-14 → P2-1 ~ P2-4
第 4 周：P2-5 ~ P2-7 → P3 全部 → 发布
```

若 P0 结论为"B 型不可达且用户接受 A 型"：可降到 **10–12 人日**（索引仍必需；省 `group-disk` 与 `drive.parents` 相关改造，A/B 隔离仍需保留以防后续加 B）。

---

## 回退

| 场景 | 动作 | 影响 |
|---|---|---|
| 开关/工具异常 | `kb.defaultEnabled=false` + 面板停用根 | 等同未上线，云读不受影响 |
| 索引损坏/磁盘吃紧 | `kb.index.mode='off'`，删 `kb-index` | 回退到"元数据 + 按需解析"，召回变弱须提示 |
| 链接方案不可行 | 关打开路由，只给面包屑 | 失去一键打开 |
| 越权风险暴露 | 配置级停用 `group-disk` + 撤回插件授权 | 只留已审计旧路径 |
| 整包回退 | 装回上一版 tgz | 分钟级恢复 |

---

## 定标记录

| 项 | 结论 | 时间 | 证据 |
|---|---|---|---|
| 目标空间类型 | **B. 云盘群组空间（diskType=2）** | 2026-12-16 | 用户确认 |
| 开关默认值 | **关闭** | 2026-12-16 | 用户确认 |
| 具体群组空间 | **「数智能力开发组管理总控表」，`groupId=750780`**（用户原话整句即空间名） | 2026-12-16 | 用户指认 + 实测 `group:groupList` 返回 `groupName` |
| B 型列目录端点 | **`POST /drive/service/group/group?func=group:groupList`**，body 必带 `createdByUsn`（空间创建者，实测 10054994）、`isGroup:1`、`parentId:String(groupId)`；子目录 `parentId` 换成父条目 `appFileId` | 2026-12-16 | `tools/verify-group-root-lister.mjs`：根 15 条 / 子目录 16 条，均 `S_OK` |
| `diskType=2` 可达性 | **可达**（可列目录、可递归）；但 `disk:search` 对群组目录一律报 `errors.findParentFolderNotExisted`，不是列目录端点 | 2026-12-16 | `p0-group-structure.md` §3 矩阵 + 上一条 |
| 检索是否可服务端收敛 | **不可**：`disk:searchIndex` 的 `parentId` 不生效，-2 / 两个 groupId 返回同一 16 条 | 2026-12-16 | `p0-search-endpoint.md` §3 |
| 是否有服务端正文检索 | **没有**（`contents` 16/16 空、无 snippet/highlight、`如下`/`因此` 0 命中） | 2026-12-16 | `p0-search-endpoint.md` §4 |
| 群组空间数量 | 108（旧记录 105 已过时），且 108 个均 `isFolderAsGroup=1` | 2026-12-16 | `p0-group-structure.md` §2 |
| 目标空间语料规模 | **待统计**（P0-2c：有界递归，≤60 请求） | | |
| 链接形态（preview / proxy / 302） | 待 P0-5 | | |
