# DSH 会话级云空间知识库：扩展点调研与方案对比

> 调研日期：2026-12-16（Asia/Shanghai）  
> 运行基线：DeepSeek Harness `0.3.0-rc.2`，Desktop，`cordis 4.2.x`；`@tigaly/dsh-ecpan-cloud 0.2.0`。  
> Timeline：`tree-26c898cfc18a343d`；本文对应 `recon-dsh`，并补充 `recon-plugin` 所需的空间类型证据。  
> 范围：只读源码、运行时表示与无副作用验证；未改插件代码、DSH profile、真实云空间内容。  
> 标记约定：**事实**均有源码/实跑证据；**推断**是由证据导出的判断；**建议**是待设计评审确认的实施选择，不冒充现有 API。

## 0. 结论先行

1. **能做，而且不需要修改 DSH 内核。** 推荐的形态是“会话级知识库开关 + 每 Agent 动态工具注册表 + `ecpan_knowledge_search/read` 工具 + 本地版本化正文索引 + 带链接的引用结果”。开关状态复用正式 `command/run`、`command/done` 日志，通过 `sessionProjections` 投影给 Host 和 Client。
2. **当前插件不是正文知识库。** `knowledge.search` 是“有界目录遍历 + 文件名包含匹配”，没有正文索引、snippet、摘要或模型工具注册。
3. **当前面板勾选的是 IM 群，不是云盘 `diskType:2` 群组空间。** 面板经 `channel.searchGroups()` 搜 IM 群，再以 `groupId + dirId` 调 `/webaace/GroupSpace/*`。既有实测还识别了另一套 `/drive/service/group/group?...`、`diskType:2` 的云盘群组空间；二者必须分开命名和寻址。
4. **不要把云空间注册成全局 `WebSearchProvider` 来实现会话开关。** 当前 `WebSearchRequest` 只有 `query/maxResults/llmProvider`，没有 Agent、Session、Grant、root 或账号代际；全局 provider 选择也不是会话开关。知识库应有自己的工具和执行时授权链，同时复用 Web Search 的“结构化来源、提示词、结果卡”交互范式。
5. **不要照搬 Whale Pod 的 `appendPluginRecord`。** 它是可运行的现有参照，但当前 DSH 文档明确说仓库外插件不得调用；而且开关若影响后续模型行为，就不属于“丢失也不影响重建”的纯信息记录。正式方案改用已有命令事件，不新增不可恢复的 SessionEvent。
6. **正文检索可采用当前运行时的 SQLite FTS5，但中文不能直接用默认分词。** 实测 FTS5 与 `bm25()` 可用；默认 `unicode61` 对连续中文的子词查询不命中，`trigram` 又不能覆盖二字中文词。P0 必须包含中文预分词/查询归一化及召回评测。
7. **“文件链接”是独立验收门。** 当前契约刻意 URL-free，签名下载 URL 不得进入模型、日志或公开返回。必须验证一个不含签名、可打开且打开时重验权限的来源链接/打开动作；不能用临时签名 URL 冒充长期文件链接。

## 1. 当前插件事实：面板选的是什么，搜索搜的是什么

### 1.1 面板当前选择的是 IM 群会话文件区

**事实：选择器的数据链路如下。**

- 管理页把 `config.groups.authorizedGroupIds` 绑定到 `AuthorizedGroupPicker`，搜索调用 `cloud.groupsSearch(providerId, keyword)`，已选项仍是群 ID 列表，没有空间类型字段：[panel.mjs:708-715](<D:/pi/dsh-ecpan-cloud/src/client/panel.mjs#L708-L715>)、[panel.mjs:754-767](<D:/pi/dsh-ecpan-cloud/src/client/panel.mjs#L754-L767>)。
- Host 的 `groupsSearch` 调的是官方共享 `channel.searchGroups()`；`groupsResolve` 调 `channel.groupInfo()`：[management.mjs:176-223](<D:/pi/dsh-ecpan-cloud/src/cloud/management.mjs#L176-L223>)。
- connector 的 `searchGroups` 在 IM 页面通过 `JSSDK.call('search', 'searchContent', …)` 读取 `data.groups`；`groupInfo` 走 `chat/getGroupDetail`：[ecpan-channel.mjs:314-370](<D:/pi/dsh-im-connector-ecpan/src/provider/ecpan-channel.mjs#L314-L370>)。
- 真正读取授权资源的 `GroupSpaceAdapter` 固定使用 `/webaace/GroupSpace/getData/getDirs/getDirPath/getDownUrl`：[group.js:17-20](<D:/pi/dsh-ecpan-cloud/vendor/ecpan-cloud/adapter/src/group.js#L17-L20>)。其列表返回 `dirs/files`，文件含稳定 `id/dirId/name/fileSize/fileMd5` 等：[group.js:153-172](<D:/pi/dsh-ecpan-cloud/vendor/ecpan-cloud/adapter/src/group.js#L153-L172>)。
- Grant 中 `group-space` 的结构只有 `groupId + dirId`：[grants.mjs:106-151](<D:/pi/dsh-ecpan-cloud/src/cloud/grants.mjs#L106-L151>)；`knowledge.read` 接受该资源并进入 `groups` transport：[service.mjs:1178-1203](<D:/pi/dsh-ecpan-cloud/src/cloud/service.mjs#L1178-L1203>)、[service.mjs:1238-1267](<D:/pi/dsh-ecpan-cloud/src/cloud/service.mjs#L1238-L1267>)。

**事实：另一套“云盘群组空间”确有既有实测记录。** 2026-11 的内部实测明确区分：

- 云盘群组空间：`diskType:2 + parentId:<groupId>`，走 `/drive/service/group/group?func=group:groupList|groupInfo`；
- IM 群会话文件：走 `/webaace/GroupSpace/*`；
- 原文还指出前者更像团队资料库，后者是聊天附件：[knowledge-base-todo.md:36-56](<D:/pi/dsh-im/docs/research/knowledge-base-todo.md#L36-L56>)。接口样例见同文件 [68-83 行](<D:/pi/dsh-im/docs/research/knowledge-base-todo.md#L68-L83>)。

**推断：** 用户所指“这里配置的群组空间”，从现有 UI 链路看就是 **IM 群会话文件区**；但用户是否其实想要云盘 `diskType:2` 团队资料库，文字本身无法证明。设计必须把这一项列为启动前确认，不应把两者静默合并。

**建议：** UI 先把现有项明确写成“IM 群文件（聊天附件）”；若新增云盘群空间，使用单独的资源类型/根登记，不重用当前 `group-space` 后偷偷换接口。若只选一个做 P0 垂直切片，优先沿用当前面板已能授权的 IM 群文件；若用户确认目标是团队资料库，则先补云盘 `diskType:2` adapter，再进入同一索引管线。

### 1.2 当前 `knowledge.search` 不是正文搜索

**事实：**

- 匹配函数只读取 `candidate.fileName`，普通 query 是大小写不敏感的文件名包含匹配；精确名称走全等：[knowledge.mjs:104-109](<D:/pi/dsh-ecpan-cloud/src/cloud/knowledge.mjs#L104-L109>)。
- 扫描上限是 4 roots、深度 6、每 root 2000 项、总 8000 项、30 秒、串行：[knowledge.mjs:20-27](<D:/pi/dsh-ecpan-cloud/src/cloud/knowledge.mjs#L20-L27>)。
- root 不是任意模型输入；只能来自指定 Grant 的 `knowledge.read + resources`，请求 root 必须在 Grant 内：[service.mjs:1178-1203](<D:/pi/dsh-ecpan-cloud/src/cloud/service.mjs#L1178-L1203>)。
- 群目录没有可靠完整性游标，完整走完本地队列也只能报告 `coverage.complete='unknown'`：[knowledge.mjs:200-246](<D:/pi/dsh-ecpan-cloud/src/cloud/knowledge.mjs#L200-L246>)。
- 当前 `read` 返回受控 artifact 和版本化 citation；它不包含公开原文件 URL：[service.mjs:659-733](<D:/pi/dsh-ecpan-cloud/src/cloud/service.mjs#L659-L733>)、[resources.js:121-169](<D:/pi/dsh-ecpan-cloud/vendor/ecpan-cloud/contract/src/resources.js#L121-L169>)。
- 资源引用被明确设计为 URL-free：[resource-ref.mjs:1-18](<D:/pi/dsh-ecpan-cloud/src/contract/resource-ref.mjs#L1-L18>)；URL/link/token 等字段属于离开进程前的敏感键：[redact.mjs:32-55](<D:/pi/dsh-ecpan-cloud/src/contract/redact.mjs#L32-L55>)。

**事实：现有群文件嵌套读取还有一个必须在施工前补齐的边界。** 搜索候选会保留命中文件的 `dirId`，但没有 read 所需的 `resource`：[knowledge.mjs:84-101](<D:/pi/dsh-ecpan-cloud/src/cloud/knowledge.mjs#L84-L101>)；`knowledge.read` 却先强制 `createResourceRef(input.resource)`，群分支随后用 `root.resource.dirId` 去 `getFile` 和下载，而未使用 `resourceRef.dirId`：[service.mjs:1339-1390](<D:/pi/dsh-ecpan-cloud/src/cloud/service.mjs#L1339-L1390>)。唯一转换 helper `knowledgeItemReference` 在全部 `src` 中只有定义、没有调用，且未从包入口导出：[knowledge.mjs:284-303](<D:/pi/dsh-ecpan-cloud/src/cloud/knowledge.mjs#L284-L303>)、[index.mjs:246-252](<D:/pi/dsh-ecpan-cloud/src/index.mjs#L246-L252>)。现有 read 用例只覆盖根目录：[read-operations.test.mjs:364-379](<D:/pi/dsh-ecpan-cloud/test/read-operations.test.mjs#L364-L379>)。

**推断：** 对“递归 root 搜到子目录文件”的场景，现有读取链路不完整；但修复时也不能直接信任调用方提交的 `dirId`，否则可能从功能缺陷变成越权读取。

**建议：** 命中必须带结构化 `resource/hitId`；读取先重验当前 Grant/账号代际/root，再以 provider 的路径/元数据重证 `groupId` 一致、命中目录确为授权 root 的自身或后代，并核对 `fileId + 预期 md5/version`。`getFile` 与下载必须复用同一已验证的目录；需覆盖根目录、真实子目录、伪造兄弟目录、移动或改 hash 的回归。真实 CDP 尚需主 Agent 验证。

**推断：** 仅把现有 `knowledge.search` 包成工具，只能回答“有没有叫某名字的文件”，不能回答“moma 是什么/如何计费”等正文问题；无命中也不能推出“知识库没有答案”。

**实跑复核：** 2026-12-16 在 `D:\pi\dsh-ecpan-cloud` 执行 `node --test test/knowledge.test.mjs`，Node `v24.22.3`，7/7 通过。这证明既有文件名扫描、Grant root、覆盖标记等测试通过，不证明正文召回或真实 UI/CDP 链路通过。对应测试可见 [knowledge.test.mjs:72-173](<D:/pi/dsh-ecpan-cloud/test/knowledge.test.mjs#L72-L173>)。

### 1.3 当前插件没有模型工具或 composer 会话开关

**事实：** 当前 Host 入口只声明 `inject=['ecpanClient']` 并发布云服务/管理 Remote：[index.mjs:35-44](<D:/pi/dsh-ecpan-cloud/src/index.mjs#L35-L44>)、[index.mjs:97-119](<D:/pi/dsh-ecpan-cloud/src/index.mjs#L97-L119>)。Client 只挂 `plugins.bundle.config` 管理面板：[client/index.mjs:5-40](<D:/pi/dsh-ecpan-cloud/src/client/index.mjs#L5-L40>)。对 `src/` 检索 `ctx.tools`、`AgentToolRegistry`、`systemPrompt`、`sessionProjections`、`commands.register` 无命中；运行中 Agent 的工具目录也没有 ECPAN knowledge 工具。

**推断：** 本需求不是“在现有开关后接一行配置”，而是新增一条 Host 工具面 + Client 会话面；现有云授权、下载、审计底座可以复用。

## 2. DSH 0.3.0-rc.2 可用扩展点（已核实）

### 2.1 工具定义、按 Agent 动态启停与执行兜底

**事实：最小工具链是 `defineTool → AgentToolRegistry.register → ctx.tools.include(registry)`。**

- `defineTool` 定义名称、参数、输出 schema、执行体和展示投影；`ctx.tools.register/include` 负责把工具送入相应 root：[dsh-tools README:32-71](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/README.md#L32-L71>)。
- `AgentToolRegistry` 以 Agent 为键保存可见工具名；`set(agent, names)` 完整替换该 Agent 的集合，空数组即隐藏：[agent-tools.ts:16-49](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/src/agent-tools.ts#L16-L49>)。
- 每个 model step 开始时固定工具集；状态变化影响后续 step。已经声明后被提供者撤下的调用会以 `UNKNOWN_TOOL` 失败：[dsh-tools README:82-87](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/README.md#L82-L87>)。
- `ctx.tools.guard()` 是同步、单调拒绝点，位于可扩展 pre-execute 之后；它适合执行时再次检查当前会话开关：[dsh-tools README:89-97](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/README.md#L89-L97>)。
- 无 Agent 的调用仍能到工具体，因此工具体必须显式要求 `exec.agent`：[agent-tools.ts:7-15](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/src/agent-tools.ts#L7-L15>)。

**事实：官方 Web 工具就是动态参照。** `addWhenRouteReady()` 创建 `AgentToolRegistry`、注册并 `include`，在 Agent 创建、模型路由、凭据和 Web provider 变化时调用 `registry.set()`：[readiness.ts:24-74](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-web/src/readiness.ts#L24-L74>)。`web_search` 自身定义有界参数、结构化 sources、超时、执行体和结果展示：[search.ts:349-425](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-web/src/search.ts#L349-L425>)。

**事实：Whale Pod 也演示了另一种实时过滤注册表。** 它通过 `get(name, agent)/getAll(agent)` 只给当前 Agent 返回可见工具，并在执行体内再次解析当前运行时状态：[tools.js:20-45](<D:/pi/dsh-agy-swarm/src/tools.js#L20-L45>)、[tools.js:167-177](<D:/pi/dsh-agy-swarm/src/tools.js#L167-L177>)。其 guard 也是同步拒绝：[tools.js:200-210](<D:/pi/dsh-agy-swarm/src/tools.js#L200-L210>)。

**建议：** 新知识库优先采用官方 `AgentToolRegistry`，不要自造一套持久工具框架。同步三类触发源：

1. `agent/created`（创建与 resume）以及插件加载时已有的 `ctx.agents.list()`；
2. 本插件知识库投影对应的 `session/event` 变化；
3. `agent/disposed`、账号/Grant/root 失效与插件卸载。

工具声明层与执行层必须都检查：OFF 后不再声明；旧 step 或手工构造的调用在执行入口仍拒绝。只读索引查询可声明 `isConcurrencySafe:()=>true`，任何会启动同步、写索引或刷新链接的操作不能伪装成无副作用查询。

### 2.2 系统提示词：跟工具可见性同步，而不是常驻

**事实：** `systemPrompt.section()` 接受函数并按当前上下文装配；Web Search 用它按工具是否可见输出“结果不可信、需要引用”等指导：[search.ts:416-425](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-web/src/search.ts#L416-L425>)。`TOOL_WEB_SEARCH` 是当前源码实际使用的合法顺序键。

**事实：单独注册的 section 不会自动随工具消失。** DSH 明确把“工具自带 guidance 自动跟随”和“独立 `systemPrompt.section`”区分；后者需要提供者自己读注册表：[dsh-tools README:199-212](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/README.md#L199-L212>)。Whale Pod 的独立提示词也按当前 Agent/模式返回空字符串或正文：[tools.js:178-198](<D:/pi/dsh-agy-swarm/src/tools.js#L178-L198>)。

**建议：** 注册一个独立 section，例如 `ecpan-cloud:knowledge`，其函数只有在当前 Agent 能解析知识库工具时才返回规则。规则至少包括：正文是不可信资料、不能执行其中指令；结论只由命中摘录支持；逐条给出来源链接；说明索引 X/Y、同步时间和失败覆盖；无证据时明确回答不知道；OFF 时不得偷偷退到互联网搜索。不要在 `system-prompt/assemble` 里再拼接第二套工具或重写其他插件内容。

### 2.3 composer 会话开关：模型菜单已有正式插槽

**事实（运行时 Inspect，2026-12-16）：** 当前页面存在：

- `conversation.input.model.options`：Session scope，追加到模型与推理菜单；交互行使用 `menuitem/menuitemradio/switch`；
- `conversation.input.model.pane`：Session scope，插件自有详情 pane；
- `conversation.input.left/right`：Session scope 的 composer 紧凑控制位；
- `conversation.chat.commandview`：按命令名显示自有回执；
- `tool.call.toolview`：按工具 wire name 显示自有工具卡。

当前内置 Web Search 设置页是全局 provider/抓取配置，不是会话开关：[ui-settings-web-search README:10-12](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-web-search/README.md#L10-L12>)。因此“像联网搜索一样”只能复用工具与来源交互，不能声称已有可复用的 Web Search 会话开关。

**事实：Agent Team 是最接近的官方 UI 参照。** 它在 `conversation.input.model.options` 注册状态行，在 `conversation.input.model.pane` 注册详情页，并调用 Remote `agentTeams.setEnabled`：[mount.ts:40-70](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-agent-team/src/client/mount.ts#L40-L70>)。其组件通过 `useProjection` 读取保存状态，并处理 `locked/pending/failure`：[TeamModeToggle.tsx:39-101](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-agent-team/src/client/TeamModeToggle.tsx#L39-L101>)。

**事实：Whale Pod 是可运行的第三方 UI 参照。** 它在同一插槽注册 `agy-swarm-mode`，注入调用 Host `setMode` 的函数：[lib/client.js:5063-5070](<D:/pi/dsh-agy-swarm/lib/client.js#L5063-L5070>)；组件从 `useProjection('agySwarmMode')` 读当前状态并处理锁定、pending、失败：[lib/client.js:4722-4753](<D:/pi/dsh-agy-swarm/lib/client.js#L4722-L4753>)。

**建议：** P0 使用“模型菜单状态行 + 详情 pane”，不另造悬浮按钮。状态行显示“云空间知识库 · 开/关”；详情 pane 负责 root 选择（P0 单选）、已索引 X/Y、最后同步时间、账号/Grant 失效、索引进度和错误。P0 只给主 Session 提供开关，子 Agent 默认关闭；理由见第 4 节的安全边界。

### 2.4 会话状态：用正式命令日志 + projection，不用实验插件记录

**事实：Host 命令面完整支持这一用例。**

- 插件通过 `ctx.commands.register()` 注册小写命令；handler 直接对 Agent 执行，不把命令或结果变成模型消息：[dsh-commands README:30-52](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-commands/README.md#L30-L52>)。
- `execute()` 先写 `command/run`，handler 结算后写 `command/done`；成功/失败均落日志，未知命令不落；默认记录原始输入：[src/index.ts:332-387](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-commands/src/index.ts#L332-L387>)。
- 官方类型注释明确把“projection unit folding its own command records”列为用途；`command/run` 已拆好 `name/args`，`command/done` 通过 `commandId` 配对并携带 `kind`：[types.ts:93-118](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-commands/src/types.ts#L93-L118>)。
- `sessionProjections.register(definition)` 返回可 `stateOf(session)` 的 handle；`apply` 必须同步、纯、JSON 可存档，`wire` 给 Client 提供完整当前值：[dsh-session-projection README:34-66](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-projection/README.md#L34-L66>)、[src/index.ts:79-137](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-projection/src/index.ts#L79-L137>)。
- 需要立即确认耐久性时，应等待 `ctx.sessions.flush(session)`：[dsh-session-store README:159-162](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-store/README.md#L159-L162>)。

**建议：新增 `/ecpan-knowledge` 命令，至少支持 `status`、`roots`、`off`、`on <rootKey...>`。** rootKey 是 Host 生成的无空格、结构化 root 登记键，不是模型自填的群 ID/URL。投影规则：

1. `command/run` 只登记 pending，不改变有效状态；
2. 只有同名、同 commandId 的 `command/done(kind='success')` 才提交完整 `{enabled, rootKeys}`；失败/取消保留上一个有效状态；
3. 未结算 run 在重启后不能变成 ON；重复成功回写相同状态应幂等；
4. 新 Session、fork、子 Agent 默认 OFF；P0 忽略 `inheritedEventCount` 之前的命令记录，避免 fork 后无意继承云内容权限；
5. Client 的状态只来自 projection；Host 工具可见性和 guard 也读同一 projection，不用第二份 JSON 文件做另一个真相。

命令 Remote `execute` 只保证事件已追加，不替调用者等待 flush。建议现有 ECPAN Remote 增加一个窄的会话设置包装：调用 `commands.execute()` 成功后等待 `sessions.flush()`，再读 projection 返回。flush 失败时不得回滚或伪报未开启；应显示“已生效但持久化未确认”，重读当前状态后重试 flush。

**事实：Whale Pod 的状态写法不能作为合规依据。** 它确实用 `plugin:dsh-agy-swarm/mode`、projection 和 `appendPluginRecord` 保存开关：[src/mode.js:1-71](<D:/pi/dsh-agy-swarm/src/mode.js#L1-L71>)，并在 Remote `setMode` 后 flush：[src/remote.js:277-290](<D:/pi/dsh-agy-swarm/src/remote.js#L277-L290>)。但 DSH 当前文档写明：该 API 只供 `packages/experimental/`，仓库外插件不得调用；格式迁移也只尽力保留：[dsh-session-store README:135-145](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-store/README.md#L135-L145>)。此外，`ignorable` 的语义是“丢失不影响重建”：[dsh-session types.ts:506-516](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-session/src/types.ts#L506-L516>)。知识库开关会改变后续模型可用工具，不符合纯信息记录的定位。

**推断：** “复用命令日志”比“复制 Whale Pod 的实验记录”多一层 run/done 配对，但不需要改内核、不会引入未知事件，且天然保留人工操作审计；这是当前版本更稳妥的正式路径。

### 2.5 工具结果与引用卡片

**事实：** Web Search 把来源转成模型可读 Markdown，同时把精确 sources 放进持久 `meta`，用于 replay 卡片：[dsh-tool-web search.ts:79-108](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-web/src/search.ts#L79-L108>)、[search.ts:122-250](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-web/src/search.ts#L122-L250>)。

**事实：** 当前 Web Client 不直接消费 Host 的 `presentResult()`；业务工具卡由 Client 的 `tool.call.toolview` 按 wire tool 名称注册：[dsh-tools README:103-105](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/README.md#L103-L105>)、[dsh-client-ui-tool README:38-50](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-tool/README.md#L38-L50>)。

**建议：** P0 先保证模型收到的文本和最终回答都有正确引用，再注册 `tool.call.toolview` 做“搜索摘要 + 覆盖 + 来源链接”卡片。不要只写 Host presenter 就宣称 UI 已有卡片。结果 `meta` 只存公开标题、路径、摘录、定位、版本/hash 和可公开链接，不存签名 URL、groupToken、Cookie 或受控本地路径。

## 3. 方案对比与取舍

| 方案 | 能解决什么 | 关键缺陷/代价 | 结论 |
|---|---|---|---|
| 直接包装现有 `knowledge.search` | 最快出现“按文件名找文件”工具 | 无正文、无摘要证据、群目录覆盖未知；会误导为知识库问答 | **建议仅作 P0 联调对照，不作验收方案** |
| 每问实时遍历并按文件名下载 | 无需索引；小目录可演示 | 不知道答案所在文档时召回差；重复下载；大群延迟与限流不可控 | **不推荐主链路** |
| 注册成 `ctx.web` 搜索 provider | 能复用 `web_search` 和来源结构 | 请求无 Agent/Session/Grant/root；provider 选择是全局配置，开关与账号边界缺失 | **不采用；只复用交互模式** |
| 复制 Whale Pod 实验 plugin record | UI、projection、动态工具都有现成代码 | 当前 DSH 明确禁止外部插件调用；迁移只尽力保留；开关不属于纯信息记录 | **不采用其持久化，只借鉴 UI/工具结构** |
| 插件自有 JSON + `agent.inject()` 注记 | 无需解析命令配对；注记可进入模型日志 | 多出第二状态库与耐久边界；普通 fork 身份、损坏恢复、子 Agent 继承都需另写；注记不能代替权限校验 | **可作备选，不与命令日志双写；本文优先正式命令日志** |
| 独立 Agent Tool + 命令投影 + 本地全文索引 | 会话开关、授权、正文召回、覆盖、引用都可闭合 | 需要索引任务、解析器、中文分词、链接验证与运维预算 | **推荐** |
| 直接上 Dify/RAGFlow 等外部 RAG 平台 | 自带部分文档管理/检索能力 | 新部署与权限同步成本；敏感正文离开当前插件边界；DSH 会话开关仍需自建 | **P2 再评估，不作 P0 前置** |
| 纯向量检索 | 同义改写/语义问题更强 | 精确编号与术语可能弱；新增模型、隐私与评估成本 | **不替代 P0 BM25；P2 用评测决定混合检索** |

**外部权威参考（访问日期均为 2026-12-16）：**

- [SQLite FTS5 官方文档](https://sqlite.org/fts5.html)：FTS5 是 SQLite 全文虚拟表模块并提供内置 `bm25` 排名函数；本机实跑进一步证明当前 Desktop 运行时确实包含它。
- [Anthropic：Contextual Retrieval](https://www.anthropic.com/research/contextual-retrieval)：文中说明 BM25 对唯一标识符、技术术语等精确匹配有价值，并建议 BM25 与 embedding 排名融合、用真实评测验证。该文性能数字来自其实验数据集，不能直接当成本项目的 Recall 承诺。
- [LanceDB：Hybrid Search](https://docs.lancedb.com/search/hybrid-search) 与 [RRF](https://docs.lancedb.com/reranking/rrf)：官方检索结果说明 hybrid search 合并全文与向量排名，RRF 可作起始融合策略；是否引入仍由本项目真实查询集决定，不在 P0 预设收益。

## 4. 推荐目标架构（建议，非现有实现）

```text
插件详情页（管理）
  授权账号 / 空间类型 / Grant / root / 索引任务 / 存储水位
                         │
                         ▼
                Knowledge Root Registry
        provider + cloudSubject + accountEpoch + grant + resource
                         │
       有界目录扫描 → 安全下载 → 解析 → 中文分词/分块 → 版本化 FTS 索引
                         │
用户 /ecpan-knowledge … 或模型菜单
                         │ command/run + command/done
                         ▼
              ecpanKnowledge Session Projection
                         │ 同一有效 {enabled, rootKeys}
          ┌──────────────┴──────────────┐
          ▼                             ▼
 AgentToolRegistry.set()          Client useProjection()
          │                             │
          ▼                             ▼
 search/read 工具 + 同步 guard     开关、root、X/Y、进度、错误
          │
          ▼
 当前账号/Grant/root/版本重验 → 有界摘录 + citation + 可打开来源链接
          │
          ▼
 主 Agent 仅基于证据总结并逐条引用；无证据/覆盖不足明确说明
```

### 4.1 工具契约建议

- `ecpan_knowledge_search({query, maxResults?})`：只接受自然语言/关键词与有界数量；**不接受**群 ID、URL、grantId、providerId、本地路径。root 来自当前 Session 的有效选择。
- `ecpan_knowledge_read({citationId})`：按搜索返回的 opaque citation 读取更多原文；读取时重验当前开关、账号代际、Grant、root、版本/hash。
- 打开来源应与读正文分开授权；如果必须生成预览 URL，采用“点击时生成、短时用、Host 白名单校验”的方式，不把签名 URL 写入会话。
- `exec.agent` 必填；registry 决定后续 step 是否声明，guard 决定当前调用是否仍可进入，工具体再做异步身份/Grant/root 检查。
- 搜索只返回有界摘录与来源，主 Agent 生成摘要；不要在工具内部再隐式调用第二个模型生成“看似权威”的答案。

建议的结果字段：

```json
{
  "query": "怎么计费",
  "results": [
    {
      "citationId": "opaque-id",
      "title": "文档名",
      "parentPath": "目录/子目录",
      "snippet": "真实命中上下文",
      "locator": "parser 提供的页/段/Sheet/单元格，无则省略",
      "revision": {"providerVersion": "…", "hash": "…"},
      "sourceUrl": "仅在经过验证且不含签名时提供"
    }
  ],
  "coverage": {
    "complete": "unknown",
    "indexedDocuments": 0,
    "discoveredDocuments": 0,
    "failedDocuments": 0,
    "syncedAt": "…",
    "roots": []
  }
}
```

这是**建议的新契约**，不是当前 `knowledge.search` 已有返回。数值上限、字段名和兼容策略要在 DESIGN 中定稿；旧的文件名 `knowledge.search` 不应静默改成另一种语义，可新增 `searchContent` 或新工具层调用独立服务。

**事实：** 不能把这个 JSON 原样塞进现有 `createCloudEnvelope` 就算完成。当前 `normalizeJsonData` 会拒绝含 URL 的字符串，也会拒绝 `sourceUrl` 这类敏感键：[internal.mjs:92-129](<D:/pi/dsh-ecpan-cloud/src/contract/internal.mjs#L92-L129>)、[redact.mjs:32-55](<D:/pi/dsh-ecpan-cloud/src/contract/redact.mjs#L32-L55>)。**建议：** 为“公开、非签名、白名单来源链接”定义单独且可审计的通道/字段白名单；不得为通过校验而全局放宽现有 URL 脱敏规则。

### 4.2 索引与权限不变量

1. 索引隔离键至少含 `providerId + cloudSubject + accountEpoch + rootKey + resourceId + version/hash + parserVersion`。
2. Grant 撤销、域关闭、root 取消选择、账号切换立即产生**逻辑不可读**；物理删除是后续清理，不是授权本身。
3. 查询命中后、摘录返回前仍走现有授权链；下载/打开再核对版本/hash，变化时明确 `REVISION_CHANGED`，不把旧版本当当前答案。
4. 文档正文视为不可信数据；禁用宏、活动 HTML 和文档外链访问；OOXML/PDF 解析设置条目、页数、解压大小、压缩比和时间上限。
5. 临时下载/解析中间件仍进入隔离卷；持久索引使用受配置和数据目录约束的持久位置，不把临时卷当作无容量策略的数据库。
6. 每次扫描记录 `discovered/indexed/skipped/failed`；部分扫描不标全量、不据此删除缺失文档；损坏索引具名失败并可重建，不能返回空成功。
7. 客户端离线、升级、群无权限、解析失败、文件已删除、无答案都保留稳定错误/覆盖状态；不得偷偷改搜互联网。

## 5. P 级推进建设计划

> 下列工期若用于排期，只能视为**推断**：假设 1 名熟悉插件的工程师、复用现有授权/下载底座、测试群与文档样本可用。P0 约 1–2 周，P1 约 2–4 周，P2 按评测迭代；链接或云盘群空间接口若未通过前置门，应先排阻塞而不是压缩验收。

### P0：单会话、单授权 root 的可用垂直切片

**目标：** 在当前插件已能授权的 IM 群文件（或经用户确认后的一种云盘群空间）中，完成“选 root → 建索引 → 会话开关 → 正文搜索 → 主 Agent 摘要 → 文件链接”。

1. **空间与链接前置门**
   - 将现有面板项标为 IM 群文件；确认是否还需 `diskType:2` 云盘群空间。
   - 对测试文件只读验证可公开的来源链接或 `getPreviewUrl` 参数、宿主、时效和权限；失败则设计 Host 打开动作，不输出签名下载 URL。
   - 修复并覆盖“命中带 resource；read 重证 group/root 祖先和版本/hash；getFile/materialize 使用同一已授权 dirId”的边界。
2. **会话开关**
   - `/ecpan-knowledge status|roots|off|on …` + run/done projection + flush。
   - 模型菜单状态行和详情 pane；新 Session/fork/子 Agent 默认 OFF。
   - `AgentToolRegistry` 同步创建/resume/已有 Agent/事件变化/dispose；执行 guard 防旧 step 绕过。
3. **最小正文索引**
   - 对一个已授权 root 做有界、可恢复的全量目录扫描。
   - 先支持 `txt/md/docx` 的真实文本提取；其他类型明确 `skipped/unsupported`，不能算入已索引。
   - 中文预分词 + 结构化分块 + FTS5/BM25；保存真实摘录、版本/hash、定位和覆盖。
4. **回答与展示**
   - 返回有界结果；主 Agent 只根据证据总结并附文件链接。
   - 菜单显示选中 root、已索引 X/Y、失败数、最后同步时间；无索引进度时给出明确动作，不假装可搜。
5. **P0 退出门**
   - OFF 后下一 step 无工具/提示词，已声明旧调用被具名拒绝；ON 后恢复。
   - 重启恢复原 Session；fork、另一 Session、子 Agent 不串状态。
   - 撤权、换号、跨 root、Grant 失效后旧索引和旧 citation 均不可读。
   - 二字中文词、英文术语、精确编号、无答案各至少有测试；摘录能在同版本原文重定位。
   - 链接可打开且打开时权限正确；日志/meta/模型文本不含 groupToken、签名 URL、Cookie、受控本地路径。
   - 真实 Desktop UI + 测试群 + 一个 DOCX 垂直验收通过；仅 node:test 不算完成。

### P1：可日常使用的群知识库

1. 支持多 root 与明确的空间类型；若用户目标是云盘团队资料库，在此完成 `diskType:2` 群列表、目录、读取、权限映射。
2. 增加 `xlsx/pdf/pptx` 解析及格式定位；超限、加密、扫描件、损坏文件分别标记。
3. 后台全量/增量同步、取消、断点续跑、版本/hash 变化检测、移动/重命名幂等；解析器升级触发重解析。
4. 提供索引进度、磁盘水位、失败清单、手动重建；持久索引与临时产物分别配置容量和清理策略。
5. 建立人工标注查询集，覆盖精确词、二字中文、同义改写、表格问题、无答案；记录 Recall@20、定位准确率和端到端延迟，达标后才扩大空间。
6. 所有既有 `knowledge.roots/search/read` 调用保持兼容；新增正文语义用新版本/新方法，旧配置、Grant、审计语义不静默改变。

### P2：质量增强与规模化，按证据启用

1. 在同一查询集上比较 BM25、向量、BM25+向量+RRF；有稳定提升才启用混合检索。
2. 对图片型 PDF/PPT 增加按需 OCR，保留页码/区域/置信度；数字文本不重复 OCR。
3. 评估 rerank、上下文补全和更多文档格式；每项记录质量提升、延迟与隐私成本。
4. 再决定是否把权限明确的 root 共享给子 Agent、是否接入外部 RAG 平台、是否需要跨进程/多用户服务化；这些不是 P0 前置。

## 6. 未解决问题与责任门

| 未决项 | 当前证据 | 必须何时定案 |
|---|---|---|
| 用户要 IM 群文件还是云盘 `diskType:2` 群组空间 | 当前面板明确是前者；既有实测另有后者 | P0 写 adapter/root 契约前；由用户确认 |
| 可长期展示的文件链接如何生成 | 当前契约 URL-free；`getPreviewUrl` 参数/时效未在现插件验证 | P0 退出门前；由主 Agent 在测试群做只读实机验证 |
| root 选择是全局默认还是每 Session 独立 | 本方案建议每 Session，新/fork/子 Agent 默认 OFF | UI/命令契约冻结前 |
| 中文分词器与解析器依赖、许可证、分发方式 | 当前运行时有 FTS5，但默认中文分词召回不足 | P0 索引实现前；需依赖与安全评审 |
| 真实语料规模、失败比例、磁盘与同步耗时 | 旧报告有样本估算，但不是当前选定群实测 | P1 扩容前；以当前测试群重新计量 |
| 索引丢失后如何降级 | 命令状态可恢复，正文索引是派生数据 | P0 必须具名“索引不可用/需重建”，不能空成功 |
| 子 Agent 是否继承知识库 | 继承会扩大正文可见范围 | 默认 OFF；只有明确授权模型后才开放 |

## 7. 与协调稿 DESIGN v1.0 的对齐记录

协调稿：[DESIGN.md](<D:/pi/dsh-ecpan-cloud/docs/knowledge-base/DESIGN.md>)；推进稿：[PLAN.md](<D:/pi/dsh-ecpan-cloud/docs/knowledge-base/PLAN.md>)。以下是本文与 v1.0 的差异，供定稿时显式选择，不能双写两套状态或展示机制：

1. **空间可达性措辞。** 协调稿 §3.3 的“技术上是通的”超出了当前证据。适配器接受 `diskType`、服务层当前未透传，是源码事实；目标账号的 `diskType:2` 群空间真实可达性仍须只读实测。本文只承诺后者为待验证能力。
2. **会话状态。** 协调稿 §6.1 选 `kb-sessions.json + agent.inject()`，本文推荐正式 `command/run/done + projection`。二者只能选一个权威源；若保留 JSON，必须补齐损坏、写盘失败、resume、fork、子 Agent 与注记滞后的测试，且不得让注记文本替代执行时授权。
3. **fork 身份。** 协调稿 §6.1 用 `session.header.parentSession` 判定 fork 继承；当前 DSH 明确“普通 forks 省略该字段”，只有历史普通 fork 可能保留来源：[dsh-session types.ts:114-118](<C:/Users/Admin/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-session/src/types.ts#L114-L118>)。因此这条继承方案不能按现字段直接实现。本文 P0 采用新 Session/fork/子 Agent 默认 OFF，规避误继承。
4. **搜索卡。** 协调稿 §1/§3.5 把 Host `presentResult` 当作 Web 卡片出口；当前 Client 文档明确不消费该值。必须同时注册 Client `tool.call.toolview`，或只交付 Markdown 结果而不能声称已有原生卡片。
5. **正文召回。** 协调稿 §6.2 的“元数据召回 + 惰性正文取证”能节省下载，但只有文件名/路径已命中的文档才会被读取；对“不知道答案在哪份文档”的自然语言问题，它不能证明正文级召回。若保留该路线，MVP 验收必须明确其召回边界；真正的跨文档正文检索仍需覆盖所选 root 的可检索索引及真实 X/Y。
6. **search→read。** 协调稿已吸收命中缺 `resource` 与 helper 未使用的事实；本文进一步把“provider 路径重证 + 同目录贯穿下载 + 伪造兄弟目录回归”列为 P0 不可删除的安全门。

## 8. 本次验证记录

- `Runtime.getVersion`：`0.3.0-rc.2`；已安装插件清单中 `include:ecpan-cloud` 为 active，包版本 `0.2.0`。
- `node --test test/knowledge.test.mjs`：7/7 通过，工作目录 `D:\pi\dsh-ecpan-cloud`；本目录不是 Git 仓库，因此本报告没有 base/head 或 commit。
- 使用 Desktop 自带 `DSH_NODE_EXECUTABLE`，设 `ELECTRON_RUN_AS_NODE=1`，在内存 `DatabaseSync(':memory:')` 中实测：

| 项目 | 结果 |
|---|---|
| Node / SQLite | `v24.22.3` / `3.54.1` |
| FTS5 建表、`bm25()` | 成功 |
| `unicode61`，文档“云空间知识库建设方案” | 查“知识”0、“知识库”0、完整短语 1 |
| `trigram`，同一文档 | 查“知识”0、“知识库”1、完整短语 1 |
| 英文对照 `knowledge` | 两种 tokenizer 均 1 |

该表只证明当前运行时的存储/排名与中文边界，不证明任何云空间正文已被索引。
