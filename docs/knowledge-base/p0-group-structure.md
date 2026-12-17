# P0 实测：云盘群组空间（diskType=2）结构与根目录寻址

> 工具：`docs/knowledge-base/tools/probe-group-structure.mjs`（零依赖 / 只读 / 复用已登录的 portal 页）
> 探测时间：2026-12-16 20:2x（UTC+8）· node v24.22.3 · CDP `http://127.0.0.1:9222`（Chrome/90.0.4430.85）
> 本次实跑：**24/25** 次 HTTP（2 次 CDP 元数据 GET + 17 次门户 POST + 5 次受限递归），失败 0、重试 0
> 另有 `tools/census-group-corpus.mjs` 语料普查两次：**60/60**（初版下界）与 **220/220**（协调者 #31 批准后，见 §10）
> 目标空间：「数智能力开发组」→ 实测全名 **「数智能力开发组管理总控表」**，`groupId=750780`

**一句话结论（v2，含 §9 的补充）**：108 个群组空间能列、目标空间能精确命中；根目录**能列**，但**必须同时带 `createdByUsn`（= 空间创建者 USN）**——只给 `parentId` 时无论填 `"-2"`/`"<groupId>"`/`"0"` 都报「目录不存在」（§3 的 11 行矩阵），一旦补上 `createdByUsn` 立刻 `S_OK` 并返回 15 条（§9）。所以缺 `createdByUsn` 时那个报错是**权限上下文缺失**，不是目录不存在：DESIGN §7.1 的「不得假定 `'0'`」被实测**证实**，而 `todo.md:70-72` 的「`parentId:<groupId>` → 该群组根目录」是**不完整**的（漏了 `createdByUsn`）。

> ⚠ 阅读顺序：§3 的 11 行矩阵是"缺 `createdByUsn` 时的完整失败面"，仍然全部有效；结论在 §9 被推进。§6 的"默认拒绝"只作为**历史证据**保留，现行规则见 §9。

---

## 0. 结论速览

| # | 问题 | 结论 | 性质 |
|---|---|---|---|
| Q1 | `group:groupList` 能否列出群组空间、能否定位目标空间 | 能。`{diskType:2,isGroup:1,parentId:"-2"}` → `code:"S_OK"`，**108** 个空间；精确命中「数智能力开发组管理总控表」`groupId=750780`（唯一精确匹配，无歧义） | 实测 |
| Q1b | 108 个空间的形态 | **全部** `isFolderAsGroup=1, groupType=1, fileCount=0`——都是"文件夹即群组空间"，没有一个"普通群组" | 实测 |
| Q2 | 群根 `parentId` 填 `"-2"` / `"<groupId>"` / `"0"` | **三种都不行**。`"0"`、`"750780"`（字符串/数字两种）→ `code:"errors.findParentFolderNotExisted"`；`"-2"` → `S_OK` 但 `resultList` 为空（落在"空间列表域"，不是根目录） | 实测 |
| Q2b | 换 `group:groupList` 用 `<groupId>` 当 `parentId` | 同样 `errors.findParentFolderNotExisted`。能"列东西"的只有 `parentId:"-2"` 与 `""`，而它们列的又是那 108 个空间 | 实测 |
| Q2c | 抢救性组合能否救回来 | 不能。`<groupId>` 再加 `isGroup`/`groupId`/`rootUsn` → 仍报错；改用**空间内一个确定存在的目录 id**（`fileRecords[].parentId`，32 位十六进制）→ 仍报错。说明不是"根那一步特别" | 实测 |
| Q3 | 根目录下有哪些条目 | **缺 `createdByUsn` 时不可测量**（§9.5 实测补齐后根目录 **15 条**）。`rootItemCount=0` 只表示"列不出来"，**不是"空目录"**；递归没有起点，未执行 | 实测 |
| Q3b | 是否存在「管理总控表」 | 作为**文件或子目录都不存在**：`disk:searchIndex` 按文件名搜「管理总控表」**0 命中**（`recordCount:0`）。它是**空间名的一部分**，不是空间里的条目 | 实测 |
| Q3c | 空间内部有多深 | 从 `filePath` 还原出 **20** 条落在该空间下的真实路径，深度分布 `depth=1:1 / 2:14 / 3:2 / 4:3`，即**至少 4 层**，且内容非空 | 实测 |
| Q4 | `group:groupInfo` 能拿到什么 | 63 个字段名，只有 10 个非空（`createDate/createdById/createdByName/createdByUsn/groupId/groupName/memberCount/memberList/permission/resultCode`）。`appFileId`、`fileName`、`parentId`、`parentPath` **全是空串**，`fileType`/`diskType`/`recordCount` **全是 0**，`resultList` 恒空 | 实测 |
| Q2d | 补上 `createdByUsn` 之后 | `group:groupList` + `createdByUsn=10054994` → `S_OK`、`recordCount=15`（根目录 15 条）；换 `parentId=<子目录 appFileId>` → `S_OK`、16 条；条目自带 `filePath` 面包屑 | 实测（协调者抓包 + 本文件 §9） |
| Q3d | 语料规模（**下界**，60 POST 内） | 目录 **147** / 文件 **159** / 232.7 MiB / `maxDepth=3`；89 个目录未展开 | 实测 |
| Q3e | 语料规模（**放宽后口径**，`220 POST/深度4` 与 `200 POST/深度6` 两次；都仍截断） | 目录 384 / 548 文件 / **2,538.1 MiB（2.48 GiB）**（220 次）；目录 356 / 510 文件 / **2,492.8 MiB（2.43 GiB）**（200 次）；两次都**仍是下界**，且都**已超 2 GiB 默认水位** | 实测 |
| Q3f | 体积归因（`byExtBytes` 实测，字节降序） | **mp4 27.5%（仅 4 份）** · pptx 14.8% · doc 14.0% · xlsx 13.7% · zip 13.2% · … · **pdf 仅 3.0%**；而份数 Top3 是 xlsx 208 / docx 99 / pdf 69 → **份数最多 ≠ 体积最大** | 实测 |
| — | `resolveGroupDiskRoot()` 该用什么 | **没有可用规则**。实现必须默认拒绝（`dirId` 缺省即报错）：不得填 `'0'`、不得填 `<groupId>`、不得把空间列表哨兵当根 | 实测得出 |
| — | 对 P1 的影响 | `group-disk` 数据面在放行"根目录寻址"端点之前做不出来；P0-3 不是"填个常量"的小事 | 推断 |

---

## 1. 怎么复现

```bat
node "D:\pi\dsh-ecpan-cloud\docs\knowledge-base\tools\probe-group-structure.mjs" --dry-run
node "D:\pi\dsh-ecpan-cloud\docs\knowledge-base\tools\probe-group-structure.mjs" --run
```

- `--dry-run`：只打印 **17 步**请求计划（加 `createdByUsn` 那行之后由 16 步变 17 步，与 `--run` 实际发的一一对应）。该模式下 `globalThis.fetch` / `globalThis.WebSocket` 被替换成会抛错的陷阱，所以"没联网"可验证——输出 `"networkCalls": 0`，退出码 0。
- `--run`：真探测，输出人类可读摘要 + 可直接粘贴的 JSON 结论。退出码 0 = 探测完成（结论正负看 JSON 的 `blocker`）；2 = CDP/portal 页不可用。
- 只读白名单内建在脚本里（`ALLOWED_PATHS`），表外路径 `drivePost()` 直接抛错。

本次 `--run` 的真实汇总块（加 `createdByUsn` 行之后的当前版本）：

```
── 汇总 ──────────────────────────────────────────────────
  groupId            750780（置信度 certain）
  空间形态           isFolderAsGroup=1 groupType=1 fileCount=0
  根寻址             parentId = "750780" via group:groupList
  rootItemCount      15（可测量=true）
  maxDepth           2（依据 recursion）
  「管理总控表」       不是文件名，只出现在空间名里
  请求数             24/25
```

> 加 `createdByUsn` 之前那一版的同一块输出是「根寻址 无可用规则 / `rootItemCount 0（可测量=false）` / 请求数 18/25」——
> 两个版本的差异见 §9。`maxDepth=2` 这一版是**递归被 25 次预算截断**时的值（`recursionTruncated:true`），同样是下界。

---

## 2. Q1：群组空间能列，目标空间定位确定

请求（实测）：

```
POST /drive/service/group/group?func=group:groupList
{"diskType":2,"isGroup":1,"parentId":"-2"}
```

返回体形状（实测，本身就是 P0 结论）：

- 顶层键 `["code","errorCode","summary","var"]`，成功码 `code:"S_OK"`；
- **列表在 `var.resultList`**（不是 `resultList`，也不是 `data.resultList`）——brief 里给的 `j.resultList` / `j.data?.resultList` 在本 provider 上都取不到；
- `var.recordCount=108`、`var.pageCount=1`：一页取全，无分页风险；
- 条目 24 字段：`corpId, createDate, createdByName, createdByUsn, discussCount, diskType, fileCount, fileRecords, groupDesc, groupId, groupLabelList, groupMembers, groupName, groupType, isFolderAsGroup, isPublic, istopDate, istopFlag, memberCount, permission, permissionMap, status, userId, userName`。

> 与旧记录的差异：`todo.md` 记的「105 个群组空间」现在是 **108** 个（数量随时间增长，不是接口变化）。

目标空间元数据（实测）：

| 字段 | 值 |
|---|---|
| `groupName` | 数智能力开发组管理总控表 |
| `groupId` | 750780 |
| `isFolderAsGroup` | 1 |
| `groupType` | 1 |
| `fileCount` | 0 |
| `memberCount` | 32 |
| `createDate` | 2025-11-21 15:08:44 |

**语义澄清（实测）**：`groupId=750780` 与页面 URL `#/drive/2/750780/disk/750780` 的两段数字一致，但它**不是**该空间根目录的 `parentId`（见 Q2）。

请求-响应样例 1（脱敏 + 截断到 300 字符）：

```
{"code":"S_OK","errorCode":"","summary":"","var":{"pageCount":1,"recordCount":108,"resultList":[{"corpId":790250712,"createDate":"2026-12-14 09:25:35","createdByName":"薛宇航","createdByUsn":10054011,"discussCount":1,"diskType":2,"fileCount":0,"fileRecords":[{"appFileId":"5b7cb9a1f76211f1844fbc16950455…(5996 chars)
```

---

## 3. Q2：根目录寻址矩阵——全都是否（本次最硬的结论）

11 次请求的完整矩阵（`--run` 原样输出，`items` = `var.resultList` 长度）：

| # | 端点 | `parentId` | `code` | `items` | `recordCount` | 判读 |
|---|---|---|---|---|---|---|
| 1 | `disk:search` | `-2`（数字，完整 body） | `S_OK` | **0** | 1 | 不报错，但没有任何条目 |
| 2 | `disk:search` | `"-2"`（最小 body） | `S_OK` | **0** | 1 | 最小 body 与完整 body 结果一致，说明不是"少传字段" |
| 3 | `disk:search` | `"750780"` 字符串 | `errors.findParentFolderNotExisted` | 0 | 0 | **`<groupId>` 形态无效** |
| 4 | `disk:search` | `750780` 数字 | `errors.findParentFolderNotExisted` | 0 | 0 | 类型差异无关，都无效 |
| 5 | `disk:search` | `"0"` | `errors.findParentFolderNotExisted` | 0 | 0 | **死值 `"0"` 无效 → DESIGN §7.1 的禁令被证实** |
| 6 | `disk:search` | `"750780"` + `isGroup:1` + `groupId` + `rootUsn` | `errors.findParentFolderNotExisted` | 0 | 0 | 补作用域参数救不回来 |
| 7 | `disk:search` | `c45d0c8f55aa11f1b992bc16950460f6`（空间内**确定存在**的目录 id） | `errors.findParentFolderNotExisted` | 0 | 0 | **不是"根那一步特别"**：往下走一步也不行 |
| 8 | `group:groupList` | `"750780"` | `errors.findParentFolderNotExisted` | 0 | 0 | 换端点同样无效 |
| 9 | `group:groupList` | `""` | `S_OK` | **108** | 108 | 又列出那 108 个**空间**，不是根目录内容 |
| 10 | `group:groupList` | `"750780"`（不带 `isGroup`） | `errors.dbException` | 0 | — | `isGroup` 必填，缺了服务端直接抛库异常 |
| 11 | `disk:search` | `-2` 但 `diskType:1`（**对照组**） | `S_OK` | **50** | 69 | 同一 body、同一登录、同一页面，**个人空间能正常列目录** |
| 12 | `group:groupList` | `"750780"` **+ `createdByUsn:10054994`**（界面真实 body） | `S_OK` | **15** | 15 | **翻盘行**：补上 `createdByUsn` 后根目录立刻列得出来 → 见 §9 |

**三点关键判读：**

1. **对照组排除了"我们请求写错了"**：完全相同的请求形状，`diskType:1` 能列 50 条，`diskType:2` 拿 `<groupId>` 当 `parentId` 就报「目录不存在」。问题不在 transport、不在 body、不在登录态，**在群组空间的寻址语义**。
2. **`"-2"` / `""` 是"空间列表域"的哨兵值，不是根目录**。这是最危险的坑：实现若把 `-2` 当群根传下去，拿回来的会是 **108 个群组空间**，很容易被当成"根目录下的 108 个条目"写进索引——比直接报错更难发现。因此脚本对"条目又是空间列表"的响应单独打 `isSpaceListNotRoot` 标记，并排除在根寻址候选之外。
3. **`isFolderAsGroup=1` 是全部 108 个空间的共同形态**（实测直方图 `{"isFolderAsGroup=1,groupType=1,fileCount>0=false":108}`）。这不是某个空间的怪癖，**整个 B 型数据面都是"文件夹即群组"**，本节否定结论覆盖全部 108 个空间。

请求-响应样例 2（脱敏 + 截断，`disk:search` 用 `parentId:"750780"`）：

```
{"code":"errors.findParentFolderNotExisted","errorCode":"","summary":"目录不存在或已被删除","var":{"pageCount":0,"parentPath":null,"recordCount":0,"resultList":[]}}
```

---

## 4. Q3：根目录条目与「管理总控表」

### 4.1 根目录条目：列不出来 ≠ 空目录

`rootItemCount = 0` 且 `rootItemCountMeasurable = false`；`recursionSkippedReason = "NO_ROOT_LISTER"`，递归**没有起点所以未执行**（不是跑了 0 条）。这一条在设计里必须写成"未覆盖"，不能读成"该空间是空的"：空间壳上的 `fileCount=0` 与内容存在与否无关——4.3 节 20 条真实路径可证内容非空。

### 4.2 「管理总控表」既不是文件也不是子目录

`disk:searchIndex`（全库按文件名，`diskType:2`）实测：

| 关键词 | `recordCount` / 命中 |
|---|---|
| `管理总控表` | **0** |
| `数智能力开发组` | 31 / 取回 20 条 |
| `数智员工` | 取回 20 条（用来验证更深层级） |

结合 Q1 的空间名 **「数智能力开发组管理总控表」**，结论（实测 + 推断）：用户说的「管理总控表」**就是该群组空间名的一部分**，不是空间下的某个文件或子目录。若按"在空间里找名为管理总控表的子目录"实现，会永远找不到——这是需求侧必须先对齐的一条。

> `disk:searchIndex` 的 `parentId` 是否收窄检索范围，是 `p0-search-endpoint.md`（另一份 P0）的负责范围，本文件不替它下结论；这里只把它当"按文件名取证"的工具用。

### 4.3 空间内部真实层级（可复现）

`filePath` 证据 42 条（`fileRecords` + 两次关键词检索命中），其中落在「数智能力开发组管理总控表」下的 20 条，深度分布：

```
depth=1: 1    depth=2: 14    depth=3: 2    depth=4: 3      → maxDepth = 4（下界）
```

| 深度 | 文件名 | `filePath` |
|---|---|---|
| 1 | 数智员工场景列表.xlsx | `群组空间\数智能力开发组管理总控表\99-工具分享` |
| 2 | 数智能力开发组-12月份缺陷.xlsx | `群组空间\数智能力开发组管理总控表\03 质量管理 -- 卢禹炜&姚磊\66 部门经分会分析` |
| 3 | 数智员工建设与运营进度.xlsx | `群组空间\数智能力开发组管理总控表\02 产品管理 -- 数&智&通\05 数智员工\AI虚拟员工` |
| 4 | 灵犀·数智员工产品介绍和实操演示.pdf | `群组空间\数智能力开发组管理总控表\02 产品管理 -- 数&智&通\05 数智员工\学习材料\磐匠学习资料` |

由此可还原一级目录形如 `00 综合事务 -- 邢爽`、`02 产品管理 -- 数&智&通`、`03 质量管理 -- 卢禹炜&姚磊`、`99-工具分享`（实测，通过 `filePath` 反推，**不是**通过目录列举接口）。也就是说「覆盖所有目录」在数据上**有内容可覆盖**，缺的只是"如何列出目录"这一项能力。

---

## 5. Q4：`group:groupInfo` 的字段

请求 `{"groupId":"750780","diskType":2}` → `S_OK`，`var` 是**扁平对象**（63 字段），不是列表：

```
appFileId, comeFrom, corpId, createDate, createdById, createdByName, createdByUsn,
dfsFileId, discussCount, diskType, downloadUrl, encrypt, fileCount, fileDesc, fileExt,
fileExtends, fileLabel, fileLevel, fileMd5, fileName, filePath, fileSize, fileSort,
fileType, fileVersion, followStatus, groupDesc, groupId, groupName, groupType,
groupUserCount, haveSub, historyKey, isAdmin, isAttention, isEncrypt, isFolderAsGroup,
isLock, memberCount, memberList, modifyDate, modifyUser, pageCount, parentId, parentPath,
permission, permissionMap, picDownloadUrl, recordCount, resultCode, resultList, resultMsg,
rmUin, security, status, todoState, uploadSize, uploadTime, userId, userName, usn, var, version
```

- 非空仅 10 个：`createDate, createdById, createdByName, createdByUsn, groupId, groupName, memberCount, memberList, permission, resultCode`。
- **陷阱（实测）**：`appFileId` / `fileName` / `filePath` / `parentId` / `parentPath` 都是**空串**，`fileType` / `diskType` / `pageCount` / `recordCount` 都是 **0**，`resultList` 恒为空数组 —— `groupInfo` **不返回**根目录的 `appFileId`/`parentId`，"从 groupInfo 取根 id"这条路不通。
- 别用 `groupInfo` 判断空间形态：这里 `isFolderAsGroup` 是 **0**，而 `groupList` 里同一个空间是 **1**。

---

## 6. `resolveGroupDiskRoot()` 应当采用什么规则

> **本节结论已被 §9 取代，保留作为"缺 `createdByUsn` 时"的历史证据**（11 行矩阵仍然全部成立）。
> 现行规则见 §9；本节"默认拒绝"只适用于 `createdByUsn` 确实拿不到的场景。

**结论：现在没有任何可以填进常量表的实测值。** 硬写任何值都是在制造一个"看起来能跑、实际拿错数据"的洞。规则必须是"默认拒绝 + 指回 P0"：

```js
// 现状（P0-3 未通过）：群根寻址规则尚不存在实测值，实现必须默认拒绝。
// 证据：docs/knowledge-base/p0-group-structure.md §3（11 行矩阵）
//   parentId:"0"           → errors.findParentFolderNotExisted（DESIGN §7.1 的禁令被证实）
//   parentId:"<groupId>"   → errors.findParentFolderNotExisted（todo.md:70-72 的记载被推翻；
//                            再加 isGroup/groupId/rootUsn，或换成确定存在的子目录 id，同样报错）
//   parentId:"-2" / ""     → 落在"空间列表域"，返回 108 个空间，绝不能当根目录条目
function resolveGroupDiskRoot(root) {
  if (root.dirId) return { parentId: root.dirId, diskType: 2 };   // 只接受调用方显式给定
  throw capabilityUnavailable('GROUP_DISK_ROOT_UNRESOLVED',
    '群组空间根目录寻址尚未实测通过；请显式提供 dirId（见 p0-group-structure.md）');
}
```

三条硬约束（都来自 §3 的实测行）：

1. **不得默认 `'0'`** —— DESIGN §7.1 的禁令成立（矩阵 #5）。
2. **不得默认 `<groupId>`** —— todo.md 的记载不成立（矩阵 #3/#4/#6/#7）。
3. **不得把 `"-2"` / `""` 当群根** —— 它们返回的是**空间列表**（矩阵 #9），写进索引会产出 108 个假条目。

另有两条实现契约（实测）：`group:groupList` 的 `isGroup` **必填**，缺了 `errors.dbException`（矩阵 #10）；`disk:search` 的 `diskType:2` 组合对群组目录一律报「目录不存在」，不要靠加参数抢救（矩阵 #2/#6 已排除）。

**下一步需要放行的能力（建议，不是本次结论）**：放行祖先链端点（`/drive/getAllParentPath.do`）或确认 UI 实际用于"群空间目录列表"的端点后单独实测。**不得盲扫路径猜端点**——`getAllParentPath.do` 只是已知存在的候选，其在 `diskType=2` 下的行为尚未实测。

---

## 7. 与既有文档的对账

| 文档里的说法 | 本次实测 | 判定 |
|---|---|---|
| DESIGN.md §7.1 / 变更表 #30-B4：「群根 `parentId` 不许写死 `'0'`」 | `"0"` → `errors.findParentFolderNotExisted` | **证实** |
| DESIGN.md §3.3 / §14-1：「`diskType=2` 是否走 `disk:search`」 | `disk:search` + `diskType:2` 对**任何**群组目录（含确定存在的子目录）都报「目录不存在」；能列目录的只有 `diskType:1` | **推翻**（至少对本账号全部 108 个 `isFolderAsGroup=1` 空间不成立） |
| `todo.md:70-72`：「`{diskType:2,isGroup:1,parentId:"607016"}` → 该群组根目录」 | 用本账号实测的两个空间 id（750780、517025）都报 `errors.findParentFolderNotExisted` | **推翻** |
| `todo.md:42`：「群组空间 105 个」 | 现为 **108** 个 | 数量更新 |
| `todo.md:50`：「云盘群组空间 = `group:groupList`」 | 列**空间列表**成立；列**空间内容**不成立 | 部分证实 |
| DESIGN.md §7.1「P0 门禁追加：必须贴上列根目录与列子目录两条真实请求/响应」 | 目前只有"列空间列表"能贴；"列根/列子目录"两条**无法产出** | 门禁**未通过** |

---

## 8. 证据边界（这次实测没做到什么）

- **只读**：全程只 `GET /json/list`、`/json/version` 与 `POST group:groupList / groupInfo / disk:search / disk:searchIndex`；`ALLOWED_PATHS` 白名单强制，表外路径直接抛错；没有上传/删除/改名/分享/`getDownUrl`。没有新建或关闭任何 CDP target，只复用已存在的 portal 页；单条 WebSocket，结束 `close()`。
- **量级**：`--run` 单次 **18/25** 次请求（16 次门户 POST + 2 次 CDP 元数据 GET），`pageSize ≤ 50`；递归上限 3 层/300 条因"0 起点"未被触发。
- **容错**：传输层失败允许**一次**重试（请求幂等只读），本次 `failed:0, retried:0`；重试次数照样计入请求总数与 JSON。
- **脱敏**：不打印 Cookie/token；`url/token/sign/md5/downloadUrl` 类字段值一律 `«redacted»`；条目最多打印前 20 条；脚本自身不写任何文件。
- **已移除的一步**：早期版本曾用 `disk:searchIndex {fileName:""}` 取"全库样本"当对照，该请求在服务端会跑满 20 s 超时（两次实测失败），且对四问无贡献，已从脚本删除——所以本文件不再引用"全库 77598 条"这个数字。
- **未验证（不要当成结论）**：
  1. 群组空间根目录 id 到底是什么形态（十六进制文件夹 id？某个未暴露的 numeric 域 id？）——本账号下取不到。
  2. 是否存在**第五个**只读端点能列群组目录（未测，因不在本次白名单内；盲扫路径被明令禁止）。
  3. `isFolderAsGroup=0` 的"普通群组空间"是否存在、其根寻址是否等同 `<groupId>` —— 本账号 108 个**全是 1**，没有对照组。
  4. 采样仅 20 条命中路径，`maxDepth=4` 是**下界**，不是空间真实最大深度。

---

## 9. 补充（协调者实测）：`createdByUsn` 打通

> 来源：@coordinator 在 #14 抓界面真实请求（`tools/probe-ui-lister.mjs`）+ `tools/verify-group-root-lister.mjs` 复现；
> 本文件用 `tools/probe-group-structure.mjs` 的第 12 行（`q2-gid-createdbyusn`）独立复跑确认，见下。

### 9.1 决定性差异只有一个字段

```
POST /drive/service/group/group?func=group:groupList
{"createdByUsn":10054994,"diskType":2,"isGroup":1,"orderBy":"desc","orderField":"modify_date",
 "pageSize":50,"parentId":"750780","picHeight":72,"picThumbnail":1,"picWidth":72,
 "reqPage":"1","isGroupMembers":false}
```

与 §3 那 11 行的差别就只有 **`createdByUsn`**（以及若干无害的排序/缩略图字段）。本文件 `--run` 的第 12 行实测：

```
✓ q2-gid-createdbyusn code="S_OK" items=15 recordCount=15  parentId="750780"
```

**结论推进（实测）**：缺 `createdByUsn` 时返回的 `errors.findParentFolderNotExisted` / 「目录不存在或已被删除」是**权限上下文缺失**的误导性报错，**不是**目录真的不存在。所以之前的判断"四个 func 无法寻址群组空间"要改写成：**四个 func 能寻址，但 `<groupId>` 必须与 `createdByUsn` 一起给**。

### 9.2 `createdByUsn` 是"空间创建者"，不是登录用户

- 目标空间创建者 USN：**10054994**（`group:groupList` 空间条目里的 `createdByUsn` 字段，与页面 URL `…?createdByUsn=10054994` 一致）。
- 登录用户的 usn 是另一个值（`disk:userInfo` 给他的那个，实测与 10054994 不同）。
- 拿错（用登录用户 usn）就继续报「目录不存在」——这个坑与 `rootUsn` 无关，**不能靠猜**。
- 本文件取值的优先顺序：空间条目自带的 `createdByUsn` → 页面 URL 的 `?createdByUsn=` → 都取不到才放弃。注意它在 **hash 片段**里，`location.search` 拿不到。

### 9.3 根 / 子目录两条真实响应（脱敏，≤300 字符）

根目录（`parentId=750780`，15 条，`fileType=1` 的 14 个目录 + 1 个文件）：

```
{"code":"S_OK","errorCode":"","summary":"","var":{"pageCount":1,"recordCount":15,"resultList":[{"appFileId":"…","fileName":"06 网安管理 -- 崔棋纹","fileType":1,"fileExt":"","filePath":"群组空间\\数智能力开发组管理总控表\\06 网安管理 -- 崔棋纹"…(…)
```

子目录（`parentId=<父条目 appFileId>`，16 条）：

```
{"code":"S_OK","errorCode":"","summary":"","var":{"pageCount":1,"recordCount":16,"resultList":[{"fileName":"…","fileType":1,"filePath":"群组空间\\数智能力开发组管理总控表\\03 质量管理 -- 卢禹炜&姚磊\\66 部门经分会分析"…
```

### 9.4 现行 `resolveGroupDiskRoot()` 规则

```js
// 实测：<groupId> 必须与 createdByUsn 一起给；只给 parentId 会误报"目录不存在"。
// 证据：本文件 §3 的 12 行矩阵 + §9.1
function resolveGroupDiskRoot(root, space) {
  // createdByUsn 只能来自可信来源：空间列表条目 / 页面 URL，不要从登录用户 usn 推
  if (!space.createdByUsn) throw capabilityUnavailable('GROUP_DISK_USN_UNRESOLVED',
    '缺 createdByUsn：该空间的目录列表会误报"目录不存在"（见 p0-group-structure.md §9）');
  return { parentId: root.dirId ?? String(root.groupId), createdByUsn: space.createdByUsn, diskType: 2 };
}
```

- 仍然成立的三条禁令：不得默认 `'0'`（§3 #5）、不得把 `-2`/`""` 当根（它们返回 108 个空间，#9）、`isGroup` 必填（#10）。
- 新增一条：**`createdByUsn` 不得用登录用户 usn 代替**，也不得缺省。
- 递归时 `createdByUsn` 要**原样带上**：换成不带该字段的 body 会退回「目录不存在」（本文件 `--run` 的递归分支就是这么实现的）。

### 9.5 与 §4 的关系（措辞不许退化）

- §4.1 的 `rootItemCount = 0` 当时的含义是**"不可测量"，不是"空目录"**；现在补上 `createdByUsn` 后已实测为 **15**。两个数不矛盾：前者是权限上下文缺失导致的"列不出来"，后者是补齐上下文后的真实结果。
- §4.3 的 `maxDepth = 4` 仍然只是**"来自 20 条 filePath 的下界"**，不是空间真实最大深度；§10 的 `maxDepth=3` 是另一个口径（BFS 在 60 POST 内触顶），两者都是下界。

---

## 10. 语料规模普查（P0-2c，工具 `tools/census-group-corpus.mjs`）

命令（两次都真跑过；第二次是 #31 批准的预算）：

```bat
node "D:\pi\dsh-ecpan-cloud\docs\knowledge-base\tools\census-group-corpus.mjs" --dry-run
node "D:\pi\dsh-ecpan-cloud\docs\knowledge-base\tools\census-group-corpus.mjs" --run
node "D:\pi\dsh-ecpan-cloud\docs\knowledge-base\tools\census-group-corpus.mjs" --run --max-posts 220
```

第一次（默认 60）的原始汇总块：

```
── 普查汇总 ──────────────────────────────────────────────
  目标空间           数智能力开发组管理总控表（groupId=750780，createdByUsn=10054994 ← default constant 10054994）
  dirCount           147
  fileCount          159（合计 232.7 MB）
  byExt              {"xlsx":66,"pdf":36,"docx":32,"pptx":12,"txt":3,"md":3,"png":2,"doc":2,"xls":1,"mp4":1,"rar":1}
  maxDepth           3（上限 4；深度边界上还有 0 个目录未下钻）
  requestCount       60/60（其中取页 59 次，失败 0，重试 0）
  truncated          true（stopReason=maxPosts）
  未展开目录         89 个（其内容完全未统计）→ 以上计数是**下界**：true
  目录深度分布       {"depth=1":14,"depth=2":76,"depth=3":57}
  fileType 直方图    {"fileType=1":147,"fileType=2":159}
  耗时               11955 ms
```

> 单位注（#37）：这一行原文把 **232.7 MiB** 写成了 "232.7 MB"。除的是 1024²，正确单位是 **MiB**（243,973,918 B）；对 2 GiB 水位的比例判断没有影响。工具的标签已同步改为 MiB。

### 10.0 三行并列：60 下界 / 220 下界 / 200+深度6 结果（完整真值仍未取得）

**① 下界（60 POST 内，#15 原始上限）**

```
dirCount 147 · fileCount 159 · 232.7 MiB · maxDepth 3 · requestCount 60/60 · truncated true (stopReason=maxPosts)
byExt {xlsx:66, pdf:36, docx:32, pptx:12, txt:3, md:3, png:2, doc:2, xls:1, mp4:1, rar:1}
未展开目录 89 个 · 目录深度分布 {1:14, 2:76, 3:57} · 耗时 11.9 s
```

**② 放宽后 · 第一次（220 POST / 深度 4，#31 批准；仍触顶）**

```
dirCount 384 · fileCount 548 · 2538.1 MiB (2.48 GiB) · maxDepth 4 · requestCount 220/220 · truncated true (stopReason=maxPosts)
byExt {xlsx:215, docx:106, pdf:92, pptx:49, md:18, zip:15, json:15, xls:10, doc:10, txt:7, mp4:4, png:3, rar:2, exe:1, jpeg:1}
未展开目录 8 个（还在队列里）+ 158 个 depth=4 目录未打开 · 目录深度分布 {1:14, 2:76, 3:136, 4:158}
失败 0 · 重试 0 · 空页异常 0 · 耗时 38.6 s
```

**③ 放宽后 · 第二次（200 POST / **深度 6** / 含 `byExtBytes`，#44 批准；仍触顶）**

```
dirCount 356 · fileCount 510 · 2492.8 MiB (2.43 GiB) · totalBytes 2,613,928,784 B · maxDepth 4
requestCount 200/200 · truncated true (stopReason=maxPosts) · unexpandedDirCount 158 · countsAreLowerBound true
目录深度分布 {1:14, 2:76, 3:136, 4:130} · 失败 0 · 重试 0 · 空页异常 0 · 耗时 36.3 s
limits {maxDepth:6, maxPosts:200, ...overridden:{maxDepth:true,maxPosts:true}}
```

> **③ 的一个硬发现**：把深度从 4 抬到 6 **在本轮没有买到任何额外覆盖**——因为 **POST 上限先于深度上限生效**：预算在"打开 depth=4 的目录"之前就烧完了（158 个 depth=4 目录仍在队列里、`maxDepth` 仍是 4）。所以要数准，**该抬的是 POST 预算，不是深度**。

| 指标 | ① 下界（60 POST） | ② 放宽后（220 POST，仍截断） | 性质 |
|---|---|---|---|
| `dirCount` | 147 | **384** | 实测；②仍截断 |
| `fileCount` | 159 | **548** | 实测；②仍截断 |
| 文件体量 | 232.7 MiB | **2,538.1 MiB = 2.48 GiB**（2,661,351,650 B） | 实测；**已超 2 GiB 默认水位** |
| `byExt` | xlsx 66 / pdf 36 / docx 32 / pptx 12 | xlsx 215 / docx 106 / pdf 92 / pptx 49 / md 18 / zip 15 / json 15 | 实测 |
| `maxDepth` | 3 | **4（= 深度上限）** | 实测；②是**深度截断**，不是树到底了 |
| `requestCount` | 60/60 | **220/220** | 实测 |
| `truncated` / `stopReason` | `true` / `maxPosts` | `true` / `maxPosts` | 实测 |
| 根目录条目 | 15 | 15 | 实测，与协调者一致 |

**两条口径必须分列，不许用②覆盖①**：①证明"我们没瞎猜、按预算如实标了下界"，②证明真实规模。

> **完整真值未取得**：②③ 都是 `truncated:true`、`stopReason=maxPosts`（② 166 个目录未覆盖、③ 158 个未覆盖），所以**没有**"真值：N 目录 / M 文件 / X GiB / 深度 D"这一行可写（#37/#44 的写法只在 `truncated:false` 时成立）。
> 这**不影响 §10.1 的结论强度**：水位判断用的是"**≥** 2.43 GiB"（③）/ "**≥** 2.48 GiB"（②）这种下界论证——未覆盖部分只会让真实体积更大，所以"2 GiB 不够"这个结论不会因补跑而反转（两次独立跑都超 2 GiB，且都还有上百目录没打开）。

### 10.0.1 ② 里还有多少没算进来（决定"真值"能不能叫真值）

- BFS 队列里剩 **8 个目录**未展开（预算耗尽）。
- **158 个 `depth=4` 目录**只被"列出"、没有"打开"——因为 #15 把深度写死为 4，它们的内容完全没统计。
- 合计 **166 个目录的内容未覆盖**，所以 ② 仍然是**下界**：真实规模 ≥ 548 文件 / ≥ 2.48 GiB。
- 一级目录 14 个（实测样例）：`00 综合事务` / `01 项目管理` / `02 产品管理` / `03 质量管理` / `05 运维管理` / `06 网安管理` / `07 专项管理` / `08 材料编写汇总` / `09 外协&合同管理` / `10-监督管理` / `11 数据治理工作` / `99-工具分享` / `绩效管理` 等，与"管理总控表"的业务结构吻合。

### 10.1 对索引水位（默认 2 GiB）的判断 —— **更正：2 GiB 不够**

> ⚠ **本条推翻我上一版结论**（当时只有 60 POST 的下界 232.7 MiB，据此推断"2 GiB 大概率够用"）。220 POST 的 ② 测得 **2,538.1 MiB（2.48 GiB）**，而且**还没算完**：单这一个空间就已经超 2 GiB 默认水位。

- **实测**：548 个文件合计 **2.48 GiB**（平均 ≈4.6 MiB/文件，比 60 POST 那批 1.5 MiB/文件重得多）。
- **体积归因：已从"推断"升级为"实测"（`byExtBytes`，③ 那轮采集，字节降序）** —— 同时**更正我上一版写错的推断**（当时写"体量主要由 pdf/pptx/zip 撑"）。

> **口径说明（verifier #69 / 协调者 #70 要求）**：本表份额来自 **③（200 POST / 深度 6 → 356 目录 / 510 文件 / 2.43 GiB）这个子集**，**不是**最强下界 ②（≥2.48 GiB），也**不是**真实总量的份额。
> 两者用途不同：**"2 GiB 不够"仍由 ② 的 ≥2.48 GiB 成立**（③ 2.43 GiB 只是旁证），③ 只用来说明"体积由哪些格式构成"。**不得用 ③ 替换 ② 作为最强下界。**

| 格式 | 字节 | 占比 | 份数 | 说明 |
|---|---|---|---|---|
| **mp4** | 719,469,559 | **27.5%** | **4** | 4 个视频文件撑起超过四分之一体积 |
| pptx | 387,751,571 | 14.8% | 49 | |
| doc | 365,535,758 | 14.0% | 10 | |
| xlsx | 358,803,736 | 13.7% | **208** | **份数第一，体积只排第四** |
| zip | 345,312,653 | 13.2% | 15 | |
| docx | 187,766,555 | 7.2% | 99 | |
| exe | 98,388,029 | 3.8% | 1 | |
| **pdf** | 79,161,365 | **3.0%** | 69 | **我上一版把它当体积主力，是错的** |
| xls / rar / png / jpeg / md / json / txt | 71,739,558（68.4 MiB） | 2.7% | 43 | 七类合计 |

- **结论（实测，③ 子集口径）**：体积由 **mp4 + pptx + doc + xlsx + zip** 五类撑起 —— 2,176,873,277 B / 2,613,928,784 B = **83.3%**（逐项 27.5+14.8+14.0+13.7+13.2 也对上），**pdf 不是主力（3.0%）**；而份数榜是 xlsx 208 / docx 99 / pdf 69 —— **份数第一的 xlsx 体积只排第四，份数第二的 docx 只占 7.2%**。与"不要用扩展名计数推体积"这条方法论教训完全一致；verifier #48-① 要求"别让归因冒充测量结果"，本表每个数字都来自 `byExtBytes`，且限定在 ③ 子集内。
- **仍未覆盖**：② 有 166 个目录未覆盖（8 队列 + 158 depth=4 未打开）；③ 有 158 个（全在 depth=4 队列）。所以 **2.43–2.48 GiB 都是下界**，真实体积只会更大。
- **结论（实测支撑，不再是推断）**：**2 GiB 默认水位对「数智能力开发组管理总控表」这一个空间就不够用**。要么把默认水位抬到按空间可配（建议 ≥6 GiB 且可配），要么把"2 GiB"从"硬水位"改成"单空间预算 + 部分覆盖"语义。
- **仍然成立的部分**（上一版建议保留）：索引前先算 `sum(fileSize)` 做**可观测指标**；到 80% 水位即停并标 `coverage=partial`；不要让"覆盖部分语料"静默通过。
- **不要**把 2.48 GiB 当成空间总体积——它也是**下界**。

### 10.2 还没做完的部分（如实交代）

- **220 与 200 都触顶**：② 166 个目录未覆盖（8 队列 + 158 未打开）、③ 158 个未覆盖 → ①②③**全是下界**。按 ≈180 ms/POST 的实测速率，把 ③ 的 158 个目录补完约需再 **≈30 s / ≈160 POST**。
- **硬卡点是 POST 预算，不是深度**：③ 已按 #44 把深度抬到 6，但预算在打开 depth=4 之前就烧完，`maxDepth` 仍是 4、`depthBoundaryDirCount=0`——**抬深度没买到覆盖**。下次要准，抬 POST 而不是深度。
- **`limits` 字段已修**（verifier #48-②）：输出的 `limits` 现在反映**生效值**（`maxDepth:6, maxPosts:200`），并附 `declaredDefaults:{maxDepth:4,maxPosts:60}` 与 `overridden:{...:true}`；不再出现"summary 220/220 而 `limits.maxPosts:60`"的自相矛盾。
- **"冒烟不占预算"的说法作废**（verifier #48-③）：`--run --max-posts 3` 那 3 次是**真实请求、计入预算**，只是数额小；已在报告里改为"冒烟 3 次，已计入累计"。
- **默认仍是 60**：工具支持 `--max-posts N`，但默认值写死 60，超 60 需要批准（本次 220 是 #31 批的）。**我没有为凑数加跑**。
- 已排除的两条"省请求"捷径（实测，各 1 次 POST，**保留作为"不做无效优化"的证据**）：`IsNotCheckSub:1` **不会**递归展开子树（返回仍是 15 条）；`pageSize:200` 被接受但根目录只有 15 条，对节点数没帮助。
- **分格式体积：已采集（③ 口径）**——`byExtBytes` 已在 ③ 那轮真实采集并按字节降序输出，见 §10.1 的表。**仍然未采的是**：② 那一轮（≥2.48 GiB，最强下界）的 `byExtBytes`——②跑在加字段之前，所以它的 166 个未覆盖目录也不在份额里。所以 §10.1 的份额要按"③ 子集"读，不能当成真实总量的份额（协调者 #70 明确要求保留这个区分）。
- 异常页：**0 条**（没有任何"返回空但 `recordCount>0`"的分页异常，`emptyButNonZeroPageCount=0`）；失败 0、重试 0（#31 规则 2 的严格模式：非 `S_OK` 即停，本次一次都没触发）。
