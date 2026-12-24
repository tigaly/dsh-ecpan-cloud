# @tigaly/dsh-ecpan-cloud

云空间（Ecpan）云内容能力，作为**独立账号层插件**运行在 DeepSeek Harness 上。本包自己携带云底座、创建云 transport 并管理本地 artifact；运行时不需要旧 `@xmanrui/dsh-im`。

- 插件名：`ecpan-cloud`
- 注入：`inject: ['ecpanClient']`
- 提供：`ctx.ecpanCloud`（授权、审计、Grant 与内容门面）
- 提供：`ctx.ecpanCloudTransport`（本插件自持有的只读云适配器门面）
- 提供：左侧导航「云空间」页的完整配置界面（账号与连接、知识库来源、云内容开关、人与群白名单、Grant 授权）
- 运行环境：Node >= 22.19，`engines.dsh = ^0.3.0-rc.2`

## ⚠️ 必须三个包一起装，单独装一个不能工作

云空间能力拆成三个插件，它们**互相依赖、共享同一条 IM 连接**：

| 包 | 负责 | 缺了它会发生什么 |
|---|---|---|
| [`@tigaly/dsh-im-connector-ecpan`](https://github.com/tigaly/dsh-im-connector-ecpan) | 官方 IM 连接器：唯一持有本机 CDP 连接，发布 `ecpanMessaging` / `ecpanClient` | 另外两个包永远 `pending`——没有连接可复用，什么都跑不起来 |
| [`@tigaly/dsh-ecpan-policy`](https://github.com/tigaly/dsh-ecpan-policy) | 逐会话策略 + 人/群白名单 | 私聊与群消息按默认拒绝处理；白名单在界面上无法配置 |
| [`@tigaly/dsh-ecpan-cloud`](https://github.com/tigaly/dsh-ecpan-cloud) | 云内容：个人/群空间、知识库、协作文档、WPS、Grant 授权 | 左侧没有「云空间」页；云内容完全不可读 |

一条命令装齐（推荐）：

```powershell
pnpm --dir $env:DSH_HOME\profiles\desktop add @tigaly/dsh-im-connector-ecpan @tigaly/dsh-ecpan-policy @tigaly/dsh-ecpan-cloud
```

装完**重启 DSH**：插件清单在进程生命周期内缓存，刷新页面不够。

## 配置入口在左侧「云空间」页，不在插件详情页

云空间的全部配置——账号与连接、知识库来源、云内容开关、**人与群白名单**、Grant 授权——都在**左侧导航 →「云空间」**这一页里。

三个包的**插件详情页只显示说明文档与「包含的组件」**，那里没有配置表单是**正常的**，不是加载失败。这样设计是为了让同一份配置只有一个入口：详情页再放一份，会让人以为改了两个地方。

## 前置条件与装载顺序

1. DSH 桌面端 release line 必须满足 `engines.dsh`（当前 `^0.3.0-rc.2`）。
2. 安装相同 release line 的官方 `@deepseek-ai/dsh-im-bundle`，以及提供 `ctx.ecpanClient` 的 `@tigaly/dsh-im-connector-ecpan`。
3. 本机云空间桌面客户端必须已登录，并仅在本机 `127.0.0.1:9222` 开启 CDP。
4. 连接器与 `@tigaly/dsh-ecpan-policy` 的 patch 行必须排在官方 `@deepseek-ai/dsh-im-bundle` **之后**。

## 连接与身份边界

1. **官方 IM 生命周期只有 owner**：只读取 `ctx.ecpanClient` 的 `list()` / `get(botId)` / `status()` / `subscribe()`，不构造 `EcpanChannel`，不调用其 `connect/start/stop/close`，不增加消息 binding。
2. **云 pool 由本插件持有**：`transport-provider.mjs` 在本机 `127.0.0.1:9222` 上 lazy 创建 `CdpTargetPool`，使用 vendored adapter 的 `im/portal/wps` targetOptions 做只读求值；卸载时关闭 adapter 与 pool。它不接管官方 IM 的消息订阅或生命周期。
3. **每次调用重读 live handle**：`accountResolver` 并行读取 portal Cookie 身份与官方 channel 的 `readIdentity()`，二者都必须等于当前 `cloudSubject`，否则 `ACCOUNT_MISMATCH`。无连接、无身份、多 bot 未指定、pool 已关闭都具名失败。
4. **不做静默兜底**：不可用时不返回空列表或伪造下载回执；错误保留稳定 `code` 与必要的 `reason`。

## 独立性与 vendored 底座

`vendor/ecpan-cloud/` 包含 contract、core、adapter 三包的完整 `src/` 与原始清单。包间引用已改为可移植相对路径，esbuild 将运行时代码内联到 `lib/index.js`，根包没有 runtime `dependencies`，也没有指向本机目录的 `file:` 依赖。来源快照与改动说明见 `vendor/ecpan-cloud/VENDORED.md`。

因此，发布 tgz 在**没有 `node_modules`** 的目录中也能直接：

```js
const plugin = await import('./lib/index.js');
```

仍需要的宿主能力是官方连接器发布的 `ctx.ecpanClient`；它是身份与受限 IM channel 的来源，不是旧 `dsh-im` runtime。

## 快速使用

```js
export const inject = ['ecpanCloud'];

export async function apply(ctx) {
  const call = {
    auth: { kind: 'service', callerId: 'plugin:my-consumer', grantId },
    requestId: crypto.randomUUID(),
    reason: '列出我的个人空间',
  };
  const env = await ctx.ecpanCloud.drive.list(call, {
    providerId: 'bot-xxxx',          // 也接受旧的 botId 别名
    actor: 'u1234567',               // 必须等于当前 cloudSubject
    parentId: -2,
    page: 1,
  });
}
```

## 能力面

| 类别 | 已实现（只读） | 显式未做 |
|---|---|---|
| 通讯录 | `contacts.search` `contacts.get` | — |
| 个人空间 | `drive.list/info/parents/capacity/read/download` | upload、delete |
| 群空间 | `groups.list/listFiles/listDirectories/path/getPath/getFile/read/download` | 写、删 |
| 协作 | `collaboration.list/permissions/info/read/download` | `share` `revokeShare` `deliverShare` |
| WPS | `readWord` `listExcelSheets` `readExcel` `waitForPersistence` | `appendWord` `writeExcelCell` `save` |
| 知识库 | `knowledge.roots/search/read` | — |
| 本地 artifact | `artifacts.renew/release` | 跨进程租约持久化 |

显式未做能力仍保留同名函数，并抛 `ecpan-cloud-capability-not-implemented`。`ctx.ecpanCloud.capabilityReport()` 返回运行时的「已实现 / 当前不可用 / 未做」三张清单。

### 下载与 artifact

- `download.allowedHosts` 是非空精确主机白名单；每一跳都强制 HTTPS、禁止 userinfo、限制重定向。
- 默认 50MiB，Service 硬上限 120MiB；支持 MD5/SHA-256 与 Content-Type 校验。
- 文件只能落在 `ECPAN_DOWNLOAD_TEMP_DIR` 指定的受控根内；签名 URL 与 groupToken 不进入 envelope、审计或公开 transport。
- 成功下载注册带 SHA-256 revision 的 artifact/citation，租约绑定 `providerId + cloudSubject + accountEpoch`。换账号代际不能续租；release/close 删除本地文件。

## 账号代际与授权

- 持久化 `{accountEpoch, epochAccountId}`，全局单调递增；A→B→A 后旧 Grant 必须 `GRANT_ACCOUNT_CHANGED`。
- Grant 同时绑定 `providerId`、`cloudSubject`、`accountEpoch` 与结构化资源；所有读取经过域开关、精确 Grant、限流和 started/success（或 deny）审计。
- 老 Grant（无 `cloudSubject`）一律停用并进入 `needs-account-confirmation`，绝不用当前账号静默回填。
- 仅支持 Service Grant 轨。IM Turn 证明材料不在账号层插件内，故 fail-closed 为 `ecpan-cloud-capability-not-implemented`。

完整契约见 `docs/CONTRACT.md`。

## 数据目录

默认 `<DSH_HOME>/integrations/dsh-ecpan/cloud-next`，可用 `ECPAN_CLOUD_DATA_DIR` 或插件配置 `dataDir` 覆盖。默认不使用旧 `integrations/dsh-ecpan/cloud`，避免并存期间双写；旧目录迁入仍需人工确认账号。

## 管理面板

在 **插件 → `@tigaly/dsh-ecpan-cloud`** 详情页，description 与 rows 之间会显示管理面板。功能包括：

- 多 provider 选择、当前账号/登录代际/就绪状态；账号未就绪时只允许停用撤权。
- 云内容总开关、个人云盘/群空间/协作文档/知识库四个内容开关，以及授权群搜索、按精确 ID 添加、名称解析与移除。**授权群留空 = 拒绝全部群**。
- Grant 新建/编辑、九种精确 scope、四种结构化资源、永久或指定到期时间、启停二次确认与 revision 冲突刷新。
- 旧 Grant 不自动回填账号；只可显式确认到当前账号。跨 provider 映射需单独勾选，Host 写 `PROVIDER_MAPPED` 审计。

面板通过 `ctx.remote.$mount(TYPERT_REMOTE)` 连接 Host 的 `ecpanCloud` TypertRemoteService。Remote 缺失或挂载失败时只显示明确提示，不显示假数据，也不影响原 Host 云读取服务。协议 peer 是可选的，但真实面板需要当前 DSH 的 Typert Gateway 与 Remote 客户端设施。

### 知识库全量同步

- **手工全量**（面板按钮）走 Remote 端点 `kbIndexFull`：一次 `mode:'full'` 抓取，即**回填**——只重读还缺可读正文（`bodies` 行）的文档，已有正文的计 `unchanged` 且不再重读，所以对同一批资料反复点会一路推进直到跑完（`continues: true` 表示本次没跑完，下一次从未处理的部分继续）。返回 `{ documents, failures, continues }`。已有一次全量在跑时**立即**返回 `{ busy: true }`，不叠加第二次抓取；失败只给稳定码（`KB_INDEX_UNAVAILABLE`、`KB_INDEX_ROOT_UNAVAILABLE` 等），不透出 provider 原文。注意：`force: true` 是另一个指令（无条件重读全部，重建/调试用），`mode:'full'` 不再等价于它。
- **每周自动全量**：安装在 `ctx` 上注册一个周期任务，间隔常量 `KB_WEEKLY_SYNC_MS = 7 * 24 * 3600 * 1000`。**安装阶段不跑、不抓、不发任何请求**，第一次执行只发生在第一个周期到期时。每次触发都以稳定码 `kb-weekly-sync` 记日志（开始 / 完成含三个总量 / 因已有全量在跑而跳过 / 失败含稳定码）。
- **关闭方式**：插件配置 `kbWeeklySync: false`，或环境变量 `ECPAN_KB_WEEKLY_SYNC=0|false|off|no`。关闭后连定时器都不注册。
- 手工全量与每周任务共用同一个 single-flight runner（`src/kb/full-sync.mjs`），并且与 `kb_index`、`/kb index` 共用**同一条**抓取入口（`createKbRootIndexer` → `ingestGrantedRoots`）：授权仍然是 Grant 的，`rootIds` 只是收窄范围，不会放宽它。

## 开发与发布检查

```powershell
npm install
npm run check     # Host/Client build + 全量 node:test + manifest/双端产物自检
$env:ECPAN_CLOUD_TEST_BUILT='1'; node --test test/remote.e2e.test.mjs; Remove-Item Env:ECPAN_CLOUD_TEST_BUILT
npm pack          # 生成可发布 tgz；本任务不执行 npm publish / git push
```

测试与打包临时产物使用隔离卷 `N:\`。测试包含真实 `npm pack`、解包到无 `node_modules` 目录并导入 `lib/index.js` 的验收。`test/remote.e2e.test.mjs` 使用真实 Cordis、TypertRegistry、TypertGatewayService 与 ClientRemote，覆盖每个已声明的 Remote 端点（含 `kbIndexFull` 的稳定码投影）、RemoteResult、业务码和面板写回；上面的第二条命令再从构建后的 `lib/index.js` 重跑这三条真链路用例。

## 尚未纳入本包

- IM Turn 授权轨、云内容写入、分享与投递。
- Desktop profile 内的浏览器视觉/真实客户端 CDP 验收由主 agent 统一执行；测试不触碰真实消息、真实 CDP 或 DSH profile。最小真实 Typert/Gateway 端到端已通过，不把这条边界冒充为已完成的实机 UI 验收。
