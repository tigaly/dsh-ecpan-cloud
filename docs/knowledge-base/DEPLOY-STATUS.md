# 部署状态（2026-12-17 09:4x）

## 已完成
- P1 全链路代码：`git log --oneline -3` → `37c578d`(bump 0.2.1) / `adcaab5`(R12R13R5b) / `9ac4808`(R12R13R5)
- 全量测试 **376/376 pass**
- 构建产物含全部能力：`lib/index.js` groupDisk=70 kbStatus=7 mint=2 tools.register=5
- 已打包并装进 desktop profile：`@tigaly/dsh-ecpan-cloud@0.2.1`（此前 0.2.0）
- 修掉安装副作用：pnpm 重装把 `dsh-whale-pod` 的 `node_modules/zod` 剪掉了，已用 junction 指回 profile 根的 zod

## 重启后要查的第一件事
`ecpan-cloud` 目前是 `pending (waiting for service: ecpanClient)`。
重启后若仍是 pending，说明提供者是 `@tigaly/dsh-im-connector-ecpan`，它需要云空间桌面客户端（CDP 9222）在位。
检查顺序：
1. 云空间客户端是否在运行、是否已登录；
2. `im-connector-ecpan` 是否 active；
3. 再判 `ecpan-cloud` 是否 active。

## 重启后要验的三件事（R4）
1. 会话里能看到 `kb_search` / `kb_read` 工具；
2. 插件面板能建 `group-disk` 类型 Grant（groupId 750780）；
3. `/kb on` 后药丸可切换、`kb_search` 能返回文件名命中、`kb_read` 能读文本文件。

## 已知缺口（不影响部署验证）
- **R15**：`readIndex` 无生产供料 ⇒ 正文检索尚未接通，`kb_search` 只能按文件名/元数据命中
- R10 `drive.info/parents` 仍把 actor 透传给 provider；R14 `MODEL_HIDDEN_FIELDS` 是黑名单应改白名单

## 部署前置条件（2026-12-17 实测，必须写在最前面）

**`kb_search` / `kb_read` 要真正能用，需要 `ecpanClient` 服务在位。** 现状与依赖链：

```
im                  ← 被更高优先层覆盖（agent preset），enable 后 application: "overridden"
 └─ im-connector-safe   pending (waiting for: im)
     └─ im-connector-ecpan  pending (waiting for: imConnector)
         └─ ecpanClient     ← 本插件需要它
```

上游两个失败点（**不是本插件代码问题**）：
- `im-core`：`TypeError: pathToRegexp is not a function`（声明依赖 `path-to-regexp ^8.3.0` + `path-to-regexp-typed ^8.0.0`，实际解析到不兼容的形状）
- `im-markdown`：`pending (waiting for service: satori)`

**本插件的降级契约（0.2.3 起）**：
- 插件**总能加载**（`inject = []`），面板/药丸/卡片照常；
- `kb_search`/`kb_read` **照常注册**，调用时返回具名 `ecpan-cloud-transport-unavailable`，
  而不是让工具凭空消失——排查时能看到"缺什么"，而不是 `UNKNOWN_TOOL`；
- 索引与检索逻辑照常，只是没有数据源。

**结论**：要端到端可用，必须先修好 IM 链的依赖（属 DSH profile 侧），
本插件不负责也不应该在代码里绕过它。

## 两个必须知道的残余（来自独立复核）

1. **模型可见字段是白名单，且是维护点**：`MODEL_VISIBLE_FIELDS`（`src/kb/tools-impl.mjs`）之外的字段
   **默认不进模型文本**。将来新增合法答案字段时，**必须显式加进白名单**，否则会静默不显示。
   方向是刻意选的（宁可少给模型看），但新人必须知道这一点。
2. **`maxBytes` 是"读之前"的闸门**：可能超出预算最多 2 MiB（实测 1200 字节 vs 限额 900）。
   需要硬上限的调用方要自行二次校验。

## 会话交接（2026-12-17 05:00 状态快照）

### 已完成且经独立复核
| commit | 内容 | 证据 |
|---|---|---|
| `80fc979` | 基线（本会话补建 git） | 138 文件 |
| `c653d60` | R15 正文抽取 + 爬取入库管线 | 独立检出 15/15 |
| `7256a9d`/`7108dfc` | R14 白名单；R10 三处 actor 剔除 | 独立检出 396/396 |
| `f859cfb` | R16b 三处边界断言（含“旧代码会红”复现） | 399/399 |
| `7283fe1` | R15b 索引接进 Host（懒开 + 显式爬取入口） | 407/407 |
| `cdacf05` | R15b 修：裸 group id 进入 wantedGroup | 407/407，三写法同一 spaceKey |

当前 HEAD `cdacf05`，全量 **407/407 pass**，工作区干净。

### 未完成（按优先级）
1. **跨模块冒烟未跑**：`cdacf05` 上应验两条——(a) 选根 → ingest → `kb_search` 命中正文词（文件名无关）→ `kb_read` 读正文 → 模型文本无 `citationId`；(b) 撤权后用旧 `citationId` 读 → 拒绝且 provider 调用 0 次。
   **两条都没跑过**，因此“拼起来能用”未被证明。
2. **未打包**：`lib/` 是旧的；`package.json` 仍是 0.2.2，装进 profile 的版本**不含本轮 R15/R15b/R16 的任何代码**。
3. **未真机验证**：工具是否出现在会话里、调用是否返回具名错误，均未实测。
4. **索引触发时机未设计**：`ingestKnowledgeRootOnce` 是显式入口，但“谁在什么时候调用它”（命令/按钮/后台）尚未决定，因此真实用户第一次搜索**必然搜不到正文**（索引为空）。
5. **环境前置未解决**：`ecpanClient` 缺失（上游 `im-core` 的 `pathToRegexp` 依赖坏），任何真实云调用都会返回 `ecpan-cloud-transport-unavailable`。

### 下一步建议顺序
1. 跑冒烟（可自己跑并标注 self-verified，或派新 worker）；
2. 决定索引触发时机并实现（建议 `/kb index` + 进度可见，不做静默后台爬取）；
3. `npm run build` → grep 产物含 `ingest`/`index-service`/`tools.register` → 升 0.2.3 → 装 profile → 重启；
4. 真机验“工具在、报错对”，再谈修 IM 链。
