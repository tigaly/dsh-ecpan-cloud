# 群空间知识库：当前实现事实基线

> 核对日期：2026-12-16  
> 代码基线：`@tigaly/dsh-ecpan-cloud` 0.2.0（`package.json:2-4`），DSH Desktop 0.3.0-rc.2（`C:\Users\Admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\package.json:2-5,13`）。  
> 本文只描述当前代码已经实现的行为，不把后续设计写成现有能力。除示例中的说明外，结论逐项标为 **事实 / 推断 / 建议**；事实附 `file:line`。除上一行明确写出的 DSH 安装清单外，路径均相对于 `D:\pi\dsh-ecpan-cloud`。

## 1. 先回答“现在配置群空间后，检索到的是什么”

- **事实**：当前 `knowledge.search` 在 Grant 指定的 `drive-root` 或 `group-space` 根资源内逐层扫描目录，只对**文件名**做包含匹配或精确匹配；返回的是文件元数据和父路径，不读取正文、不生成摘要、不计算相关性分数，也不返回云端文件 URL。匹配逻辑见 `src/cloud/knowledge.mjs:104-109`，扫描及公开字段见 `src/cloud/knowledge.mjs:130-197,200-246`，Service 入口见 `src/cloud/service.mjs:1259-1337`。
- **事实**：当前面板的 `group-space` 由 `groupId + dirId` 精确定址，授权群通过 IM channel 的 `searchGroups()` 选择，文件读取最终调用 vendored `GroupSpaceAdapter` 的 `/webaace/GroupSpace/*` 端点（`src/cloud/management.mjs:176-198`，`src/cloud/grants.mjs:123-132`，`vendor/ecpan-cloud/adapter/src/group.js:17-20,130-150`）。因此，按当前代码，配置后检索的是 **IM 群会话文件及目录树**，不是 `diskType=2` 的云盘群组空间。
- **事实**：`drive-root` 与 `group-space` 两种 Grant 资源都没有 `diskType` 字段；`diskType` 可见于云盘条目和知识搜索命中项的公开元数据（`src/cloud/grants.mjs:105-151`，`src/cloud/service.mjs:203-217`，`src/cloud/knowledge.mjs:84-101`）。**推断**：如果产品把另一种 `diskType:2` 的云盘“群组空间”也称为群空间，它不能与当前 `group-space` 自动视为同一资源；空间类型必须由后续设计另行消歧，不能只改 UI 文案。
- **事实**：vendored 云盘 adapter 的 `list` 与 `getParents` 接受 `diskType` 且默认 `1`，`list` 会把它传给 `/drive/service/disk/search.do?func=disk:search`（`vendor/ecpan-cloud/adapter/src/drive.js:17,108-146,166-182`）。但当前 Service 的 `driveRoot()` 不含 `diskType`，`drive.list` 不透传，知识扫描也只传 `{parentId,page,pageSize}`，所以这些列表/扫描路径始终使用 adapter 默认值 `1`（`src/cloud/service.mjs:153-160,881-896`，`src/cloud/knowledge.mjs:154-158`）。`knowledge.read` 构造云盘引用时同样取 `input.diskType ?? 1`（`src/cloud/service.mjs:1352-1358`）。因此“adapter 能接受 diskType=2”不等于当前面板或知识搜索已经能发现该空间。
- **事实**：`knowledge.read` 会把精确文件下载为受控本地 artifact，并返回 citation；签名下载 URL 只在 adapter 内部使用，不进入搜索结果或 citation（`src/cloud/service.mjs:659-732`，`vendor/ecpan-cloud/adapter/src/group.js:219-253`，`vendor/ecpan-cloud/contract/src/resources.js:121-169`）。因此当前返回的是**本地文件路径 + 结构化云端资源引用**，不是可直接打开的云端网页链接。
- **事实**：本包当前公开的是 Host 侧 `ctx.ecpanCloud` 和插件详情页管理面板；浏览器 Remote 方法白名单不包含 `knowledge.roots/search/read`（`src/remote.mjs:6-19,45-55`），Client 只注册语言资源、Remote 和管理面板（`src/client/index.mjs:17-40`）。本包源码中没有现成的“会话内启用知识库”开关，也没有面向 Agent 的 `knowledge_search` 工具注册入口。

## 2. 入口与授权准备

### 2.1 管理面板实际入口

- **事实**：面板挂在插件详情页的 `plugins.bundle.config` slot，key 为 `@tigaly/dsh-ecpan-cloud`（`src/client/index.mjs:5-15`）。用户入口是 **插件 → `@tigaly/dsh-ecpan-cloud` 详情页**。
- **事实**：面板提供云内容总开关，以及 `drive / groups / collaboration / knowledge` 四个域开关（`src/client/model.mjs:5-10`，`src/client/panel.mjs:754-779`）。默认总开关和四个域全部关闭（`src/cloud/config.mjs:11-28`）。
- **事实**：授权群选择器调用 `channel.searchGroups(keyword)`，将选中的群 ID 写入待保存草稿的 `groups.authorizedGroupIds`，点击保存后才持久化；最多展示 20 条结果（`src/cloud/management.mjs:176-198`，`src/client/panel.mjs:129-293,621-645,754-779`）。它只维护群白名单，**不会自动创建 Grant，也不会选择知识库目录**。
- **事实**：Grant 编辑器可选择 `knowledge.read`，资源类型可选择 `group-space`，但 `groupId` 和 `dirId` 都是手工填写的文本框；目录提示为“群根目录通常为 0”，没有目录浏览/点选控件（`src/client/panel.mjs:296-340`，`src/client/locales.mjs:289-321`）。
- **事实**：通过 UI 新建 Grant 时 `enabled:false`，之后需要在列表中单独启用；启用、停用均需确认并携带 revision（`src/client/panel.mjs:343-365,670-686`，`src/client/locales.mjs:272-284`）。

### 2.2 一次群知识库读取必须同时满足的边界

1. **事实**：调用必须显式携带 `providerId`（也接受旧别名 `botId`），不能依赖“当前唯一连接”的隐式选择（`src/cloud/service.mjs:470-475`）。
2. **事实**：`call.auth.kind` 必须为 `service`，并携带与 Grant 匹配的 `callerId + grantId`；IM Turn 轨会明确报错，不会降级为 Service 轨（`src/cloud/service.mjs:506-558`，`src/contract/call-context.mjs:44-68`）。
3. **事实**：云内容总开关与 `knowledge` 域开关必须开启（`src/cloud/service.mjs:86-88,535-546`，`src/cloud/config.mjs:147-186`）。
4. **事实**：群根资源还必须出现在 `authorizedGroupIds` 中；空列表表示拒绝全部群。`g1` 与 `1` 会归一为同一群 ID（`src/cloud/config.mjs:67-80,104-125,177-185`）。
5. **事实**：Grant 必须启用、在时间窗内，并精确匹配 `callerId / providerId / cloudSubject / accountEpoch / revision / knowledge.read / group-space{groupId,dirId}`（`src/cloud/service.mjs:548-558`，`src/cloud/grants.mjs:278-324`）。
6. **事实**：`knowledge.*` 使用 `knowledge` 域，不会因为根资源是群空间就额外要求 `groups` 域开启；`groups` 域用于直接调用 `groups.*`。本次最小复现也在 `groups:false、knowledge:true` 下成功完成了群搜索。判定依据是各操作声明的 domain（`src/cloud/service.mjs:73-88`）和统一授权入口（`src/cloud/service.mjs:535-542`）。
7. **事实**：个人云盘根必须传 `actor`，且 `actor === cloudSubject`；群根不强制要求 `actor`（`src/cloud/service.mjs:529-542`，`src/cloud/config.mjs:170-186`）。

**建议**：后续“会话开关”只能在上述授权交集之内决定是否允许 Agent 使用工具，不能替代总开关、域开关、群白名单或 Grant，也不能把 `sessionId` 当作授权凭据；当前契约明确说明 `sessionId` 只是定位/审计字段（`src/contract/call-context.mjs:24-35`）。

## 3. `ctx.ecpanCloud.knowledge` 真实调用契约

### 3.1 公共 call 与返回 envelope

以下示例假定已经通过面板创建并启用一个 Grant：

- `callerId = plugin:my-consumer`
- `scopes = ['knowledge.read']`
- `resources = [{ kind: 'group-space', groupId: '1', dirId: '0' }]`
- `providerId = bot-1`

```js
export const inject = ['ecpanCloud'];

const providerId = 'bot-1';
const grantId = 'grant-from-the-management-panel';
const makeCall = () => ({
  auth: { kind: 'service', callerId: 'plugin:my-consumer', grantId },
  requestId: crypto.randomUUID(),
  reason: '在授权群知识根内检索并读取文件',
});
```

- **事实**：`requestId` 必须是规范 UUID，`reason` 最长 200；Service 调用的 `sessionId` 可选且最长 256（`src/contract/call-context.mjs:12-21,49-76`）。
- **事实**：成功返回统一包含 `contractVersion / requestId / auditId / providerId / botId / accountEpoch / observedAt / data / coverage`；当前 `contractVersion = 1`（`src/contract/constants.mjs:18-19`，`src/contract/envelope.mjs:14-17,28-52`）。
- **事实**：`coverage.complete` 是 `true | false | 'unknown'` 三态，不能用“返回了数组”推断扫描完整（`src/contract/coverage.mjs:11-23`）。

### 3.2 `knowledge.roots(call, input)`

**事实：输入**

| 字段 | 规则 |
|---|---|
| `providerId` / `botId` | 必填，二者是同一身份轴的别名（`src/cloud/service.mjs:470-475`）。 |
| `rootId` | 可选，只列一个已授权根。 |
| `rootIds` | 可选，优先于 `rootId`；数组含 1～4 个不重复根 ID。 |
| 未传根 ID | 默认取该 Grant 上全部知识根；若总数超过 4，也会因上限报错，需显式选择。 |
| `actor` | 个人云盘根必填并等于当前账号；群根不强制。 |

根选择及校验见 `src/cloud/service.mjs:1178-1203`，授权执行见 `src/cloud/service.mjs:1238-1257`。

**事实：根 ID 生成规则**（`src/cloud/knowledge.mjs:29-45`）

| Grant resource | rootId |
|---|---|
| `{kind:'drive-root', parentId:-2, recursive:false}` | `drive--2` |
| `{kind:'drive-root', parentId:-2, recursive:true}` | `drive--2-recursive` |
| `{kind:'group-space', groupId:'g1', dirId:0}` | 归一后为 `group-1-0` |

**事实：输出**：`data.items[]` 每项为 `{rootId, resource}`；`data.roots[]` 每项为 `{rootId, complete}`。多根合并结构见 `src/cloud/service.mjs:1206-1235`。

### 3.3 `knowledge.search(call, input)`

**事实：输入参数**

| 字段 | 当前语义与限制 | 证据 |
|---|---|---|
| `providerId` / `botId` | 必填。 | `src/cloud/service.mjs:470-475` |
| `rootId` / `rootIds` | 与 `roots` 相同；只能选 Grant 已登记的 1～4 个根，否则 `SCOPE_NOT_GRANTED` 或 `INVALID_ARGUMENT`。 | `src/cloud/service.mjs:1178-1203` |
| `query` | 文件名包含匹配，忽略大小写；未使用精确名称时必须为非空字符串。 | `src/cloud/knowledge.mjs:104-109`，`src/cloud/service.mjs:1262-1267` |
| `name` / `exactName` | 精确文件名匹配；`name` 优先。精确匹配存在多个不同候选时抛 `AMBIGUOUS_NAME`，不会任选其一。 | `src/cloud/service.mjs:1262-1266,1324-1336`，`src/cloud/knowledge.mjs:111-128,274-277` |
| `maxDepth` | 整数 `0..6`，默认 6；0 表示只扫描根目录条目。 | `src/cloud/service.mjs:1268-1273`，`src/cloud/knowledge.mjs:163-172,229-237` |
| `maxItemsPerRoot` | 整数 `1..2000`，默认 2000；限制扫描的目录与文件条目总数，不是“最多返回多少条命中”。 | `src/cloud/knowledge.mjs:154-161,221-227`，`src/cloud/service.mjs:1268-1273` |
| `actor` | 个人云盘根必填；群根不强制。 | `src/cloud/service.mjs:529-542` |

**事实：扫描行为**

- 个人云盘根只有 `recursive:true` 才递归；群空间资源没有 `recursive` 属性，扫描会从 `dirId` 开始按 `maxDepth` 递归子目录（`src/cloud/knowledge.mjs:130-197,200-246`）。
- 每次调用都重新遍历 transport，没有在此调用链上建立全文索引、内容缓存或增量游标；多个根在 Service 中串行处理（`src/cloud/service.mjs:1275-1323`）。
- 多根查询允许部分根失败并合并其他根结果，但合并后的 `coverage.complete=false`，失败写入 `coverage.failures`；授权、参数、账号等 fatal 错误直接抛出（`src/cloud/service.mjs:1312-1337`）。

**事实：命中项字段**（`src/cloud/knowledge.mjs:84-101`）

```text
rootId, kind, appFileId, fileId, parentId, dirId, groupId,
rootUsn, fileType, diskType, version, fileName, fileSize, fileMd5, parentPath
```

- **事实**：`data.items[]` 是上述命中项；`data.roots[]` 记录各根完整性；没有正文片段、摘要、score 或 URL 字段（`src/cloud/service.mjs:1206-1235,1306-1309`）。
- **事实**：群条目的 `kind` 来自根资源，因而是 `group-space`；文件标识在 `fileId`，不是 `appFileId`。后续 `read` 需要另构造 `resource.kind='group-file'`（`src/cloud/knowledge.mjs:84-101,284-303`，`src/cloud/service.mjs:1375-1390`）。
- **事实**：源码虽定义了 `knowledgeItemReference(candidate)` 转换 helper，但它在 `src` 内只有定义、没有调用方，也未从包入口导出（`src/cloud/knowledge.mjs:284-303`，`src/index.mjs:247-252`）。因此当前 Service 没有自动完成 search-hit → read-resource 的接线。

**结构示例（ID 仅为示意，不是真实云端响应）**：

```js
const found = await ctx.ecpanCloud.knowledge.search(makeCall(), {
  providerId,
  rootIds: ['group-1-0'],
  query: '周报',
  maxDepth: 6,
  maxItemsPerRoot: 2000,
});

// found.data.items[0] 的形状：
// {
//   rootId: 'group-1-0', kind: 'group-space', appFileId: null,
//   fileId: 'gf1', parentId: null, dirId: '0', groupId: '1',
//   rootUsn: null, fileType: null, diskType: null, version: null,
//   fileName: '项目周报.docx', fileSize: 12345, fileMd5: '<md5>', parentPath: ''
// }
```

### 3.4 `knowledge.read(call, input)`

**事实：公共必填参数**

| 字段 | 规则 |
|---|---|
| `providerId` / `botId` | 必填。 |
| `rootId` | 必填且只能定位一个 Grant 根；`read` 会强制按这个单根选择。 |
| `resource` | URL-free 结构化文件引用，不是搜索命中项整体。 |
| `download.allowedHosts` | 非空精确主机名白名单；在实际 materialize 下载前校验，缺失报 `INVALID_ARGUMENT`。群文件在此之前已可能调用 `getFile`，个人云盘也可能已调用 `drive.info`。 |
| `actor` | 个人云盘根必填；群根不强制。 |

证据：`src/cloud/service.mjs:1339-1395,629-656`，`src/contract/resource-ref.mjs:4-17`。

**事实：resource 形状**

- 个人云盘：使用 `drive-*` 类型，例如 `{kind:'drive-file', id:'f1', parentId:'-2'}`；Service 会重读 `drive.info` 并校验文件仍在授权根内。可用 `expected.fileMd5` 和 `expected.version` 做搜索后修订检查（`src/cloud/service.mjs:1346-1374`）。
- 群空间：必须是 `{kind:'group-file', id, groupId, dirId}`（`src/cloud/service.mjs:1375-1390`）。不要用搜索结果中的 `kind:'group-space'` 代替文件引用类型。

**事实：下载约束与输出**

- `download.maxBytes` 默认 50 MiB，Service 硬上限 120 MiB；文件必须落在受控临时根内（`src/cloud/service.mjs:106-110,629-656`）。
- `data` 包含 `metadata / artifact / citation`。artifact 含本地 `path`、字节数、SHA-256、来源、修订和租约时间；citation 含标题、父路径、结构化 `resource` 和 artifact 摘要，但没有云端 URL（`src/cloud/service.mjs:659-732`，`vendor/ecpan-cloud/contract/src/resources.js:75-113,121-169`）。
- 初始租约 15 分钟；单次续租 `ttlMs` 为 1～15 分钟，总寿命最长 60 分钟。release 或 Service close 会删除本地文件（`src/cloud/service.mjs:106-110,447-458,826-864`）。

**结构示例（仅读取根目录中的精确群文件）**：

```js
const materialized = await ctx.ecpanCloud.knowledge.read(makeCall(), {
  providerId,
  rootId: 'group-1-0',
  resource: { kind: 'group-file', id: 'gf1', groupId: '1', dirId: '0' },
  download: {
    // 测试占位主机；实际调用必须填写签名下载 URL 的真实精确主机。
    allowedHosts: ['files.example.test'],
    maxBytes: 50 * 1024 * 1024,
  },
});

// materialized.data = { metadata, artifact, citation }
// citation.resource = { kind: 'group-file', id: 'gf1', groupId: '1', dirId: '0' }
// citation.artifact = { leaseId, path, bytes }；没有云端网页 URL。
```

## 4. `KNOWLEDGE_LIMITS` 与实际预算

**事实**：Service 常量如下（`src/cloud/knowledge.mjs:20-27`），“调用方可调”列区分了常量存在与 API 真正开放的参数。

| 限制 | 当前值 | 调用方可调 | 用尽后的表现 |
|---|---:|---|---|
| `maxRoots` | 4 | 只能选择 1～4 个根，不能提高上限 | 参数错误；未授权根为 `SCOPE_NOT_GRANTED`。 |
| `maxDepth` | 6 | `0..6` | 未继续扫描的目录使结果为不完整。 |
| `maxItemsPerRoot` | 2000 | `1..2000` | 返回部分结果，`coverage.complete=false`。 |
| `maxItems` | 8000 | 否，跨根共享 | 预算耗尽后停止扫描并标记不完整。 |
| `maxDurationMs` | 30000 | 否 | 停止扫描并标记不完整，而非假装完整。 |
| `maxConcurrency` | 1 | 否 | 多根在 Service 中串行扫描。 |

- **事实**：预算计数包含目录和文件条目，不只包含命中文件；`ScanBudget` 同时按条目和墙钟时间约束（`src/cloud/knowledge.mjs:48-82,154-161,221-227`）。
- **事实**：个人云盘单页最多请求 50 条（`src/cloud/knowledge.mjs:154-158`）；群目录没有可用于证明完整性的分页游标，因此即使本地队列全部走完，`complete` 仍为 `'unknown'`，被截断时才为 `false`（`src/cloud/knowledge.mjs:200-246`）。
- **事实**：所有云读取另有每 `callerId` 60 次/60 秒的进程内限流（`src/cloud/service.mjs:325,559`，`src/cloud/limits.mjs:1-37`）。

## 5. 群空间 adapter 四个 HTTP 端点与字段

### 5.1 端点映射

**事实**：当前 adapter 只有下列四个 GroupSpace HTTP 路径（`vendor/ecpan-cloud/adapter/src/group.js:17-20`）。`getFile` 是本地目录解析，不是第五个 HTTP 端点。

| Adapter 方法 | 端点 / 实现 | 可取回的内容 | 当前知识库链路是否使用 |
|---|---|---|---|
| `list({groupId,dirId})` | `POST /webaace/GroupSpace/getData` | 当前目录的 `dirs[] + files[]`、目录/文件元数据；`recursive:false`，完整性为 `'unknown'`。 | `search` 对每个遍历目录调用；`read` 的 `getFile` 也间接调用。 |
| `listDirectories({groupId,dirId})` | `POST /webaace/GroupSpace/getDirs` | 当前目录的子目录列表。 | 公共 `groups.listDirectories` 使用；`knowledge.search` 不单独调用，因为 `getData` 已返回 dirs。 |
| `getPath({groupId,dirId})` | `POST /webaace/GroupSpace/getDirPath` | 面包屑数组，每项为 `{id,name}`，字符串项会归一为 `{id:null,name}`。 | 公共 `groups.path/getPath` 使用；知识搜索的 `parentPath` 来自本地 BFS 队列，而非此端点。 |
| `downloadFile(reference,options)` | 先 `getData` 定位，再 `POST /webaace/GroupSpace/getDownUrl` | 取得签名 URL，受控下载后返回 `{metadata,artifact}`。 | `knowledge.read` 使用。 |

证据：`vendor/ecpan-cloud/adapter/src/group.js:153-217,219-253`，知识扫描调用见 `src/cloud/knowledge.mjs:200-246`，Service transport 映射见 `src/cloud/transport.mjs:35-45`。

- **事实**：`getData / getDirs / getDownUrl` 会先通过 `imCall('chat','getGroupDetail')` 获取 `groupToken`；token 仅存在于请求局部且不返回。`getDirPath` 直接 `imPost`（`vendor/ecpan-cloud/adapter/src/group.js:130-150,186-200,219-225`）。
- **事实**：`getFile` 必须且只能提供 `fileId` 或 `name` 之一。按名称遇到多个不同文件会抛 `AMBIGUOUS_NAME`；按 ID 找不到会抛 `RESOURCE_NOT_FOUND`（`vendor/ecpan-cloud/adapter/src/group.js:82-110,203-217`）。

### 5.2 adapter 能标准化出的字段

**事实：目录项**（`vendor/ecpan-cloud/adapter/src/group.js:46-59`）

```text
resource: {kind:'group-directory', id, groupId, dirId?},
id, dirId, groupId, name, type:'directory'
```

**事实：文件项**（`vendor/ecpan-cloud/adapter/src/group.js:61-80`）

```text
resource: {kind:'group-file', id, groupId, dirId?},
id, fileId, dirId, groupId, name, fileName, type:'file',
fileSize, fileMd5, mimeType
```

- **事实**：名称来自 `name ?? fileName ?? dirName`；文件 MD5 来自 `hashval ?? fileMd5 ?? hash`（`vendor/ecpan-cloud/adapter/src/group.js:22-27,61-79`）。
- **事实**：adapter 的原始字段并不全部进入 `knowledge.search`。例如 `mimeType` 不在知识命中项公开字段中；`groups.list` 的 Service 公开映射也会缩成 `id/fileName/type/fileSize/fileMd5/updatedAt/groupId/dirId`（`src/cloud/service.mjs:220-230`，`src/cloud/knowledge.mjs:84-101`）。
- **事实**：`getDownUrl` 返回的 `data.url` 只交给 `consumeSignedDownload`，最终公开 `{metadata,artifact}`，不公开该 URL（`vendor/ecpan-cloud/adapter/src/group.js:219-253`）。

## 6. 当前缺口、边界与复现结果

### 6.1 与“像联网搜索一样引用回答”的差距

- **事实**：当前没有正文全文/语义检索，只有文件名匹配；没有 snippet、摘要或回答生成字段（`src/cloud/knowledge.mjs:104-109`，`src/cloud/service.mjs:1223-1235`）。
- **事实**：当前没有云端文件链接字段；只有 URL-free 资源引用与本地 artifact。`createResourceRef` 明确称为 URL-free（`src/contract/resource-ref.mjs:4-17`）。
- **事实**：当前管理 Remote 不暴露知识搜索/读取，面板没有会话开关，也没有目录点选；Agent 若要用，必须由另一个 Host 消费方持有匹配 `callerId` 的 Service Grant 并调用 `ctx.ecpanCloud`（`src/remote.mjs:6-19,45-55`，`src/client/panel.mjs:296-340`）。
- **事实**：当前搜索是每次实时 BFS，群列表无法证明完整，且有 4 根、6 层、8000 条目、30 秒、串行等预算。它不是已建立索引的知识库服务（`src/cloud/knowledge.mjs:20-27,200-246`，`src/cloud/service.mjs:1280-1323`）。

**推断**：只把现有 `knowledge.search` 包装成工具，可以得到“按文件名找文件并下载”的体验，但不能可靠满足“根据正文引用回答”；正文提取、索引/检索、摘要生成和可点击云端定位都需要独立建设。

### 6.2 群子目录命中后的读取边界（已做最小复现）

- **事实（源码）**：群搜索会把子目录命中项放入结果，并保留 provider 返回的 `dirId`（缺省时为 `null`）；但 `knowledge.read` 调用 `groups.getFile` 和后续 materialize 时，使用的是 `root.resource.groupId/dirId`，不是命中引用的 `dirId`（`src/cloud/knowledge.mjs:84-101,200-240`，`src/cloud/service.mjs:1375-1390`）。
- **事实（本地 fake-transport 复现）**：授权根为 `groupId=1,dirId=0`，子目录 `d1` 中有 `nested.txt`。搜索能返回 `parentPath='子目录'` 的命中；随后即使 read 引用明确传 `dirId='d1'`，Service 实际仍以 `{groupId:'1',dirId:'0',fileId:'gf1'}` 调用 `groups.getFile`，并得到 `RESOURCE_NOT_FOUND`。同一复现中 `groups:false、knowledge:true` 的群搜索成功。
- **推断**：在按目录取文件的真实 provider 上，只有根目录 Grant 时，递归搜到的子目录文件可能无法通过同一 `rootId` 读取。本次没有调用真实云客户端，因此不能把 fake-transport 结果冒充真实 CDP 验收。
- **建议**：后续实现不能简单把根 `dirId` 换成调用方传入值。应由命中引用定位文件，再通过 provider 元数据/路径重证 `groupId` 一致、目标目录等于授权根或位于其后代中（含根目录特判），并核对 `fileId` 与预期 MD5/version；随后让 `getFile` 和 materialize 使用同一个已授权目录。需要为“根文件、子目录文件、伪造兄弟/越界目录、文件在搜索后移动或改 hash”补契约测试，不能为绕过错误而扩大到整群读取。

### 6.3 结果完整性必须进入回答

- **事实**：群搜索完整遍历后仍为 `complete:'unknown'`，预算截断为 `false`；多根任一失败也会使合并结果为 `false`（`src/cloud/knowledge.mjs:243-246`，`src/cloud/service.mjs:1206-1235`）。
- **建议**：后续 Agent 工具与最终回答必须原样保留并展示覆盖状态、扫描条目和失败根；不能把“未命中”总结成“知识库没有相关内容”，也不能在 `unknown/false` 时声称已经全文检索整个群空间。

## 7. 本地核验记录

- **事实**：2026-12-16 在源码目录运行 `node --test test/knowledge.test.mjs test/read-operations.test.mjs`，Node `v24.22.3`，31/31 通过、0 失败。覆盖了根派生、文件名搜索、重名拒绝、群覆盖状态、预算截断、精确读取、artifact 与下载约束。
- **事实**：另以隔离卷 `N:\pi-tmp` 中的一次性脚本完成 §6.2 最小复现；脚本只使用 fake channel/transport，不访问真实 CDP、真实群文件或 DSH profile，结束后删除临时脚本与测试目录。
- **事实**：本次是源码与单元级事实核对；没有执行真实云空间 UI 点选、真实群目录列举、真实文件下载或云端链接跳转，因此这些仍属于后续实机验收项，而不是本文已证明的能力。
