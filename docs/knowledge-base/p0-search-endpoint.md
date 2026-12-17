# P0 实测：云空间搜索端点能力边界（有没有正文检索？）

> 交付物 2/2。配套脚本：`docs/knowledge-base/tools/probe-search-index.mjs`（`--dry-run` / `--run`）。
> 被测环境：本机云空间客户端（CDP `127.0.0.1:9222`），页面 target `C393F95E…`
> → `https://www.ecpan.cn/portal/#/drive/2/750780/disk/750780`，node v24.22.3，零第三方依赖。
>
> **标注约定**：每条结论前标「实测」= 本轮真实请求/响应直接给出；「推断」= 由实测合理外推但未直接验证。
>
> **本文只回答一件事**：DESIGN v1.3 的核心假设「云空间没有服务端正文检索 → 必须自建 FTS5 正文索引」
> 是否成立。它决定 P1 工期，因此不接受推断，只接受实测。

---

## 0. 结论速览

| # | 问题 | 结论 | 依据等级 |
|---|---|---|---|
| 1 | `disk:searchIndex` + `diskType:2` 能否按文件名搜？返回哪些字段？ | **能**（HTTP 200 / `S_OK` / `recordCount` 有效）。条目 55 个字段里**只有一个正文类槽位 `contents`，且 16/16 恒为空串**；无 `snippet`/`highlight`/`excerpt`；envelope 的 `summary` 在成功响应里也是空串 | 实测 |
| 2 | `diskType:1` 是否同样可用？行为差异？ | **结构完全一致，但检索不出东西**：同一信封、同一 55 字段、`contents` 同样全空，可是对个人空间里 2 个**真实存在的文件**（中文名 + 纯 ASCII 名，共 3 次搜索）全部返回 0，而这些文件就在个人空间根目录列表里 | 实测 |
| 3 | `parentId` 是限定搜索范围还是被忽略？ | **被忽略**。`parentId:-2`、`parentId:"750780"`、`parentId:"517025"` 三次返回的 **16 条结果集 ID 完全相同**，且命中文件分属 4 个其它群组。唯一可观测效果：传某目录的 `appFileId` 时，该目录**自己**从结果里消失（16→15），子树并没有被限定 | 实测 |
| 4 | 是否存在任何正文/全文检索端点？ | **未发现**。正文专有词（`如下`、`因此`）在 `diskType=2` 与 `diskType=1` 全部返回 0；`contents` 恒空；无片段字段。允许范围内唯一的搜索函数就是 `disk:searchIndex`，入参只有 `fileName` | 实测 + 推断（见 §5 残留） |

**判定（一句话）**：DESIGN v1.3 的「必须自建正文索引」假设 **成立**——本轮实测未能推翻它；
但要补一句更难听的：**服务端连"按文件名 + 限定范围"都做不到，`parentId` 不是范围过滤器**。

---

## 1. 方法与边界（先说清楚我到底做了什么，未做什么）

### 1.1 硬边界（写死在脚本里，不靠自觉）

| 约束 | 实现 |
|---|---|
| 只读 | 仅 `GET /json/list`、`GET /json/version`，以及 POST 三个 func：`disk:searchIndex` / `disk:search` / `group:groupList`；其它路径 `assertAllowedPath()` 直接抛错 |
| 请求数 | 单次执行上限 `MAX_REQUESTS=20`，脚本自计并在输出里给 `requestCount` |
| 分页 | `pageSize` 上限 `MAX_PAGE_SIZE=20`，`assertBodySize()` 校验 |
| 不碰页面 | 只复用**已存在**的 `/portal/` page target；无 `createTarget`/`closeTarget`/`Page.navigate` |
| 连接 | 一条 WebSocket，`finally` 里必定 `close()` |
| 脱敏 | 不读也不打印 Cookie/token；正文类字段只报**形态与计数**（`string(empty)` / `nonEmpty` 计数），不打印内容；每步最多 5 条样例 |
| 不落盘 | 脚本不写任何文件（云端数据不落盘），因此不需要 `N:\pi-tmp`，也没有临时产物要清 |

### 1.2 执行轮次与请求预算（先看这一句，别把次数读错）

> **本文引用的 `--run` 输出是第 3 轮、16 次请求；本次探测累计发出 44 次请求（13 + 15 + 16）。**
> 全文出现的"16 次"一律指**本轮**，不是**全程**。

| 轮 | 脚本版本 | 请求数 | 是否采用 | 用途 / 作废原因 |
|---|---|---|---|---|
| 1 | 初版 | 13 | **整轮作废** | 校准轮。把 `点击` 误当"正文词"，实测它是**文件名命中**（16 条文件名 16/16 全含"点击"），关键词分类假设整轮不成立；同时群根寻址端点选错。**该轮结果不进本文任何结论。** |
| 2 | 修正版 | 15 | 部分采用 | 修正关键词分类（改 `如下` / `因此`）+ 群根两组端点；但个人空间正对照误选了目录名（文件夹打头），正对照无效，需再修 |
| 3 | 终版 | **16** | **交付证据（本文引用）** | 15 步 + 1 次历史重试（`附录G` → `附录G.doc`） |

**口径与裁决（原文含糊，这里写清）**：本节最初收到的硬约束写的是「总请求数 ≤ 20」，这句话本身有歧义。实际执行与最终判定口径是：

- **单轮 ≤ 20** —— 13 / 15 / 16，每轮达标；且由脚本内置硬上限 `MAX_REQUESTS=20` 强制，输出自带 `requestCount` 可核；
- **只读白名单** —— 仅 3 个 func + 2 个只读 GET，不碰页面生命周期；
- **累计 44 次**，其中第 1 轮整体作废；
- coordinator 已就此裁决（board #7，裁决一）：**合规，不返工**；并同步把规则改写为「单轮 ≤ 20；累计探索轮次须在报告里申报并说明作废原因」，不再使用含糊的"总请求数"。

不抹掉任何数字：本轮 16 次是事实，累计 44 次也是事实，两个数都摆在读者面前。

### 1.3 关键词为什么要分两类

判据完全不同，混用就会得出错误结论：

| 类别 | 词 | 用途 | 判据 |
|---|---|---|---|
| 文件名关键词 | `点击`、`总控表` | 证明"接口能按文件名命中" | 有命中 → 接口可用 |
| 正文专有词 | `如下`、`因此` | 证明"正文没被索引" | 若服务端索引正文，这类词必然大量命中；返回 0 → 正文未索引 |

`点击` 实测命中 16 条，且**每一条文件名都含"点击"（16/16，0 例外）**（`点击拨号` / `点击勾.png` /
`公有云流程点击框_u346.svg` / `09.移动云点击拨号产品培训（市场运营）.pptx` / `点击拨号产品白皮书.docx` …），
匹配方式是**文件名子串**（`点击` 出现在词中间也命中，如 `公有云流程点击框_u346.svg`）。
所以它是合格的文件名正对照，**不是**正文词。

---

## 2. 请求-响应样例（脱敏，225 字符）

```
POST /drive/service/disk/search.do?func=disk:searchIndex
body: {"diskType":2,"fileName":"点击","parentId":-2,"reqPage":1,"pageSize":20}
```

```json
{"code":"S_OK","errorCode":"","summary":"","var":{"pageCount":0,"recordCount":16,"resultList":[{"appFileId":"aae1e3f4…","fileName":"点击拨号","fileType":1,"diskType":2,"filePath":"群组空间\\产品归档（2024）\\产品材料\\点击拨号","contents":"",…}]}}
```

说明：`appFileId` 已截断，`…` 表示省略同构字段（省略处的字段名见 §4 全量清单）。
信封形状固定为 `{code, errorCode, summary, var}`，数据在 `var`，条数在 `var.recordCount`，条目在 `var.resultList`。
本轮共发出 **12 次** `disk:searchIndex` 请求（11 步 + 第 7 步 1 次换全名重试）；同一轮另有 `disk:search` 2 次、`group:groupList` 2 次，合计 15 步 / 16 请求。
其中记录到 `pageCount` 的 **11 次全是 0**（0 条 / 15 条 / 16 条命中一样是 0），
而同一账号下 `disk:search`（69 条）返回 4、`group:groupList`（108 条）返回 1 —— 说明 `searchIndex` 不填 `pageCount`。
因此「是否还有下一页」不能用它判断（推断：请用「返回条数 vs `recordCount`」判断）。

---

## 3. 逐问结论

### Q1 · `diskType=2`（群组空间）：接口可用，但没有正文

**实测请求**（任务书指定的原始 body）：

```
POST /drive/service/disk/search.do?func=disk:searchIndex
{"diskType":2,"fileName":"总控表","parentId":-2,"reqPage":1,"pageSize":20}
→ HTTP 200 · code:"S_OK" · var.recordCount=0 · var.resultList=[]
```

**返回 0 的原因已经查清，不是接口坏**：

- **实测**：`group:groupList` 的 108 个群组空间里，`groupId=750780` 的名字正是 **「数智能力开发组管理总控表」**（成员 32、`isFolderAsGroup:1`）。
  也就是说「总控表」是**群组空间的名字**（`groupName`），不是任何文件的 `fileName`。
  而 `disk:searchIndex` 只搜 `fileName`，**搜群组空间名要用 `group:groupList`**，两者不是一回事。
- **实测**：同一端点换 `fileName:"点击"` → `recordCount=16`、16 条条目，证明接口本身完全正常。

**字段层面的关键证据（这是判断有无正文检索的核心）**：

| 检查项 | 实测结果 |
|---|---|
| 条目字段总数 | **55 个**（完整清单见 §4） |
| 正文类槽位 | 只有 `contents`，`string` 类型 |
| `contents` 有值吗 | **present 16/16，nonEmpty 0/16** —— 每条都带这个键，每条都是空串 |
| `snippet` / `highlight` / `excerpt` / `fragment` / `matchText` | **条目上根本不存在这些键** |
| 信封级 `summary` | 键存在，成功响应里是 `string(empty)`（错误响应里才有值：10 字符错误摘要） |
| `fileDesc` / `fileLabel` | 存在但恒空（16/16 空） |

**实测**：55 个字段里 15 个在 16 条样本上**恒为空**（都是框架残留，不是业务数据）：
`contents, fileDesc, fileExt, fileLabel, groupName, haveSub, historyKey, parentPath, permissionMap, resultCode, resultList, resultMsg, toShares, userInfo, var`。
其余 40 个有值。

**顺带对 DESIGN §7.2 有用的实测事实**：条目自带 `filePath`（完整路径，形如 `群组空间\产品归档（2024）\产品材料\点击拨号`）、
`groupId`、`parentId`、`appFileId`、`rootUsn`、`fileMd5`、`version`、`fileSize`、`modifyDate`。
但 **`parentPath` 恒为空**——面包屑要用 `filePath`，不能用 `parentPath`。

---

### Q2 · `diskType=1`（个人空间）：结构同款，检索不出东西

**实测**（5 次请求：第 3 行是一次搜索 + 一次换全名的重试）：

| # | 请求 | 结果 |
|---|---|---|
| 1 | `{diskType:1, fileName:"总控表", parentId:-2}` | 200 / `S_OK` / `recordCount=0` |
| 2 | `disk:search` `{diskType:1, parentId:-2, pageSize:20}` | 200 / `S_OK` / `recordCount=69`（`pageCount=4`），第一页 20 条含 8 个真实文件 |
| 3 | `{diskType:1, fileName:"附录G", parentId:-2}` → 重试 `"附录G.doc"` | 两次都 `recordCount=0` |
| 4 | `{diskType:1, fileName:"981c590a82c6138cde19e24ed7aa529a_2567380905467218365_m", parentId:-2}` | `recordCount=0` |

第 2 步列出的文件里，`附录G.doc` 的 `filePath` 就是 `个人空间`（根目录直接可见）；
第 3/4 步搜的就是它和另一个纯 ASCII 真实文件名，**结果都是 0**。
中文名、ASCII 名都试了，所以不是编码/分词问题。

**行为差异（实测）**：

| 维度 | `diskType=2` 群组空间 | `diskType=1` 个人空间 |
|---|---|---|
| 端点/信封/字段 | 一致（`{code,errorCode,summary,var}`，同样 55 字段） | 一致 |
| `contents` 是否为空 | 恒空 | 恒空 |
| 能否搜到真实存在的文件名 | **能**（`点击` → 16） | **不能**（真实文件名 → 0） |
| 列表接口 `disk:search` | 目录寻址另有坑（见 Q3） | 正常（`recordCount=69`） |

**推断**：个人空间这一侧的检索后端实际上**没有为该账号建立可用索引**（或该空间被策略排除），
`disk:searchIndex` 对 `diskType=1` 只剩"空壳可用"。
**残留**：我没有验证「`parentId` 指向个人空间某个具体目录时 d1 是否能返回结果」——见 §6。

---

### Q3 · `parentId`：不是范围过滤器，是被忽略的参数

同一关键词（`点击`，全局 `recordCount=16`），只改 `parentId`：

| # | `parentId` | `recordCount` | 与 `-2` 结果集 ID 对比 | 说明 |
|---|---|---|---|---|
| a | `-2`（全局） | 16 | 基准 | 命中分属 **4 个**不同群组：`750076`/`545325`/`603135`/`545440` |
| b | `"750780"`（页面所在群组，真实存在） | 16 | **完全相同**（onlyInBase=0, onlyInOther=0） | 结果里**没有一条**属于 750780（16 条的 `groupId` 仍是上面那 4 个） |
| c | `"517025"`（`group:groupList` 取到的另一个群组） | 16 | **完全相同** | 同上，也没有一条属于 517025 |
| d | `"aae1e3f4…"`（命中结果里某**目录**的 `appFileId`） | 15 | 恰少 1 条：`点击拨号` | 少掉的正是这个目录**自己**，其它 15 条不变 |

结论（实测）：

1. `parentId` 传群组 ID **完全不起作用** —— 三次 16 条、ID 集合逐一相等，且 b/c 的命中文件属于别的群组。
2. `parentId` 传目录 `appFileId` **也不是子树限定** —— 只是把该目录自身从结果里剔掉（16→15），
   其余 15 条仍散落在多个群组、多个目录，与传入目录无父子关系。
3. 因此：`disk:searchIndex` 的 `parentId` **不能用来做"在这个群组里搜"**。
   > 这条对安全很关键：若 P1 按 `parentId=<授权群组>` 组织检索，返回的会是**全空间**结果，
   > 直接违反 DESIGN §7.1「A/B 两型互不串权」与 §10「最小暴露」。

**顺带两组逆向证据（实测，供 P0-2/P0-3 用）**：

| 请求 | 结果 |
|---|---|
| `disk:search` `{diskType:2, parentId:"750780", …}` | 200 但 `code:"errors.findParentFolderNotExisted"`，`recordCount=0` |
| `group:groupList` `{diskType:2, isGroup:1, parentId:"750780"}` | 同样 `errors.findParentFolderNotExisted` |
| `group:groupList` `{diskType:2, isGroup:1, parentId:"-2"}` | 正常，`recordCount=108` |

**实测**：`'0'` 与 `<groupId>` **单独**作 `parentId` 都不行（两个真实 groupId 都被判"父目录不存在"）；但其原因是**缺 `createdByUsn`**（见下方「已被 P0-2 实测证实」块），**不是** `parentId` 形态选错。
这也解释了为何与 `dsh-im/docs/research/knowledge-base-todo.md:70-72` 记的「`parentId:"607016"` → 该群组根目录」对不上：该记录只记了部分 body，大概率省略了 `createdByUsn`（**推断**，未复核对方原始请求）。

**✅ 已被 P0-2 实测证实（board #14，2026-12-16）——以下是他人实测，不是我的，故标注引用：**
我当时给的方向（缺 `createdByUsn`/`rootUsn`）是对的，但**根因不是 `parentId` 形态错，而是缺 `createdByUsn`**：

| 引用事实（P0-2 实测） | 值 |
|---|---|
| 可用 body（界面自身请求，CDP Network 抓取后直打） | `{"createdByUsn":10054994,"diskType":2,"isGroup":1,"parentId":"750780","reqPage":"1","pageSize":50,"orderBy":"desc","orderField":"modify_date","picThumbnail":1,"picWidth":72,"picHeight":72,"isGroupMembers":false}` |
| 根目录 | `S_OK`，`recordCount=15`，`groupName="数智能力开发组管理总控表"` |
| 递归子目录（`parentId` 换父条目 `appFileId`） | `S_OK`，`recordCount=16` |
| 条目自带面包屑 | `filePath` = `群组空间\数智能力开发组管理总控表\06 网安管理 -- 崔棋纹` |

关键区别（引用）：`createdByUsn=10054994` 是**空间创建者**的 USN；`disk:userInfo` 返回的是**登录用户** usn（10055007）。
两者不同——**拿登录用户的 usn 去填 `createdByUsn`，会继续报 `errors.findParentFolderNotExisted`**。
所以本文 §3-Q3 里那两组"父目录不存在"的失败，起因是**缺这个参数**，不是 `parentId` 取值形态。
（本文自己的结论不受影响：`parentId` 在 `disk:searchIndex` 里仍然不收敛范围——那是另一个端点的另一件事。）

---

### Q4 · 有没有正文/全文检索端点：未发现

**实测（3 次请求，全是正文专有词；表末那行 `点击` 是对照，已记在 §3-Q1，不重复计）**：

| 关键词 | `diskType` | 命中 |
|---|---|---|
| `如下` | 2 | **0** |
| `因此` | 2 | **0** |
| `如下` | 1 | **0** |
| （对照）`点击` | 2 | 16 |

**逻辑**：`如下`/`因此` 在中文公文里几乎必然出现，且几乎不可能出现在文件名里。
若服务端索引了正文，这两个词必然大量命中；实测两个空间都是 0，而文件名词能命中 16 —— 结论是**只匹配文件名**。

**结构侧交叉证据（实测）**：
- 条目上没有任何片段/高亮字段（`snippet`/`highlight`/`excerpt`/`fragment`/`matchText` 全不存在）；
- 唯一的候选槽位 `contents` 16/16 恒为空串；
- 信封级 `summary` 在成功响应里是空串（错误响应里才装 10 字符错误摘要，是错误信息字段，不是正文摘要）。

**表达边界（推断 + 如实声明）**：在任务书允许的探测范围（三个只读 func、无副作用、不许盲扫路径）内，
搜索类能力**只有** `disk:searchIndex` 一个，它的入参只有 `fileName`，**未发现**任何正文/全文检索端点。
这不等于"云空间里绝不存在别的端点"——只是"按允许的方式探测不到"。我没有、也不会为了这个结论去扫路径或猜参数。

> 顺带修正一条既有记录：`knowledge-base-todo.md:22-32` 把 `点击` 列为"正文高频词 → 0"。
> **实测推翻**：`点击`（diskType=2）返回 **16 条**，且 16 条文件名全都含"点击"。
> 该表的"文件名词→有命中 / 正文词→0"两行结论方向仍然成立，但那几行里至少 `点击` 一行是错的，
> 不能当作"正文未被索引"的证据。真正的判据应是 `如下`/`因此` 这类文件名里不可能出现的词。

---

## 4. 完整字段名清单（判断有无正文检索的关键证据）

`disk:searchIndex` + `diskType=2` 返回条目的**全部 55 个字段名**（字母序）：

```
appFileId, comeFrom, contents, corpId, createDate, createdByUsn, currentPage,
deleteUsn, dfsFileId, diskType, downloadUrl, encrypt, fileCount, fileDesc,
fileExt, fileLabel, fileLevel, fileMd5, fileName, filePath, fileSize, fileSort,
fileType, folderType, followStatus, groupId, groupName, haveSub, historyKey,
isFolderAsGroup, isShare, modifyDate, pageCount, parentId, parentPath,
permission, permissionMap, picDownloadUrl, recordCount, resultCode, resultList,
resultMsg, rootUsn, security, status, todoState, toShares, uploadSize,
uploadTime, userId, userInfo, userName, usn, var, version
```

在这 16 条样本上逐字段统计：

| 分类 | 数量 | 字段 |
|---|---|---|
| **恒为空**（框架残留，16/16 空） | **15** | `contents, fileDesc, fileExt, fileLabel, groupName, haveSub, historyKey, parentPath, permissionMap, resultCode, resultList, resultMsg, toShares, userInfo, var` |
| 有值 | 40 | 其余全部（`fileName, filePath, fileSize, fileMd5, version, groupId, parentId, appFileId, rootUsn, modifyDate, fileType, diskType, createdByUsn, permission, security, status, …`） |

**读法**：正文类字段一个都没有数据。`contents` 存在但恒空——这比"字段不存在"更容易被误读成"支持正文"，
所以必须连值一起看：**有槽位、无数据**。

`group:groupList`（列群组空间）的条目是另一套 24 个字段（无 `contents`，与检索无关）：
`corpId, createDate, createdByName, createdByUsn, discussCount, diskType, fileCount, fileRecords, groupDesc, groupId, groupLabelList, groupMembers, groupName, groupType, isFolderAsGroup, isPublic, istopDate, istopFlag, memberCount, permission, permissionMap, status, userId, userName`。
注意 `fileRecords` 只有 2 条（"最近文件预览"，**不是**全量清单，与既有记录一致）。

---

## 5. 对 DESIGN 的影响（本文件写作基线是 v1.3；**v1.4 已吸收下表结论**，含 board #14 的 `createdByUsn` 打通）

| DESIGN 位置 | 原假设 | 本轮实测 | 该怎么办 |
|---|---|---|---|
| §1 / §6.2「没有服务端全文检索 → 必须自建 FTS5 全量索引」 | 必须自建 | **成立，未推翻** | P1 的 FTS5 全量索引不能砍。理由不止"没有正文检索"，还多一条：连文件名检索都**不能限定范围**（Q3） |
| §7.1「群根 `parentId` 禁止写死 `'0'`，可能是 `<groupId>` 形态」 | `<groupId>` 可能是群根 | **`<groupId>` 单独用被否定**（两个真实 groupId → `errors.findParentFolderNotExisted`）；**P0-2 已证实真正的缺口是 `createdByUsn`**（board #14：带 `createdByUsn=10054994` + `parentId:"750780"` → 根目录 15 条） | 常量表填 `{parentId:<groupId>, createdByUsn:<空间创建者 USN>, diskType:2}`；**不要**用 `disk:userInfo` 的登录用户 usn 顶替创建者 USN |
| §7.1 / §10 检索必须限定在授权群组内 | 靠 `parentId` 收敛 | **`parentId` 不可用于收敛** | P1 若想让检索不串群组，只能"自己遍历自己索引"，再在本地按 `groupId` 过滤；**绝不能**把授权范围交给服务端 `parentId` |
| §7.2 命中对象 | 需要 `parentPath`/面包屑 | `parentPath` 恒空，`filePath` 有完整路径 | 面包屑取 `filePath`；`groupId`/`rootUsn`/`fileMd5`/`version` 可直接从命中条目取 |
| §3.3/§4「群组空间不可达」 | 待 P0-2 | `group:groupList parentId:"-2"` 可列 108 个群组空间；本文 `disk:search`+`diskType=2` 列群根失败 | 列群组清单用 `group:groupList`；进群组根目录已由 **P0-2（board #14）**打通，写法见上一行 |

**额外一条产品口径建议（推断）**：「总控表」是**群组空间名**而不是文件名。所以用户说"找总控表"时，
按文件名搜永远搜不到——`kb_search` 必须同时覆盖 `groupName`（空间名）这一层，否则会给出"未找到"的假阴性。
这正是 DESIGN §8「禁止把未命中表述成空间里没有」的具体案例。

---

## 6. 本轮未验证（不要当成已验证）

1. `recordCount` 在命中很多时是否被截断（本轮最大 108，未触发上限）。
2. `diskType=1` 在 `parentId` 指向**具体目录**时是否可返回（我只测了 `parentId:-2`）。
3. ~~群组根目录真正的 `parentId` 形态~~ → **已由 P0-2 关闭**（board #14）：缺口是 `createdByUsn`（空间创建者 USN），不是 `parentId` 形态。
   本文只负责证明"`'0'` 与 `<groupId>` 单独用都不行"，正解与常量表归 P0-2/P0-3；本文不再发包，避免同一客户端被两人同时探测。
4. 除 `disk:searchIndex` 外是否还有别的搜索端点——受"不许盲扫"约束，**未探**。
5. `searchIndex` 是否覆盖全部 108 个群组空间（命中只证明"跨 4 个群组"，未证明"全覆盖"）。

---

## 7. 复现方式

```pwsh
cd D:\pi\dsh-ecpan-cloud

# 1) 零网络：只看会发什么
node "docs\knowledge-base\tools\probe-search-index.mjs" --dry-run
#   → exit 0；输出 mode:"dry-run"、networkRequests:0、plannedRequestCount:15

# 2) 真实执行（只读，单次 ≤20 请求，pageSize 20）
node "docs\knowledge-base\tools\probe-search-index.mjs" --run
#   → exit 0；stdout 含 summary.resultCount 与 summary.fields
#     summary.answers.q1/q2/q3/q4 就是本文四个结论的机器可读版本
```

本轮 `--run` 实测输出（节选，`requestCount:16`）：

```
summary.resultCount = 191          # 15 步返回条目总数
summary.fields = 66 个字段名（并集，含 group:groupList 的字段集）
summary.bodySegmentFields = ["contents"]
summary.answers.q1.verdict = "works"          controlCount=16  briefKeywordCount=0
summary.answers.q2.searchable = false         controlCount=0   asciiControlCount=0
summary.answers.q3.parentIdHonored = "ignored"
              setComparison.pageGroup.identical   = true   (16 vs 16, 0/0 差异)
              setComparison.otherGroup.identical  = true   (16 vs 16, 0/0 差异)
              setComparison.directory.onlyInBaseNames = ["点击拨号"]
summary.answers.q4.verdict = "no-server-side-body-search"
```

---

## 8. 一句话回答任务书

**DESIGN 的「必须自建正文索引」假设成立（被实测确认，未被推翻）**——
云空间只做文件名子串匹配，无片段字段、`contents` 恒空、正文专有词一律 0 命中；
并且 `parentId` 不构成范围限定，所以"限定在某群组内检索"必须由本地索引承担，不能交给服务端。
