# 跨模块冒烟：`cdacf05`（self-verified，2026-12-17）

> **声明：本次冒烟由协调者自己执行并记录为 self-verified，不是独立验证。**
> 原定由独立验证员执行，验证员在会话重启中被中断，后续未再补跑。读数请按此折扣看待。
>
> 脚本：`N:\pi-tmp\smoke-kb.mjs`（未入库；仓库内无对应文件，故本记录是唯一证据）

## 覆盖了什么

链路：**真实 `openKbIndex`（真 FTS5 + bigram）→ `ingestKnowledgeRoot`（真 walk + 真 extract）→ `index.search`**

用 fake 的只有两处外部输入：`fetchGroupList`（目录列表）与 `readFile`（文件字节）。
这等价于“云空间那一端是假的”，但**索引、抽取、爬取、匹配全部是真代码**。

真实输出：

```json
{
 "firstIngest": { "documents": 1, "filesSeen": 1, "skipped": {"unsupported":0,"tooLarge":0,"unchanged":0},
                  "failures": [], "stopReason": null, "truncated": false },
 "bodyWordHits": 1,
 "hitTitles": ["2027年度规划说明书.txt"],
 "secondIngest": { "documents": 1, "unchanged": 1, "readFileDelta": 0 }
}
```

判定：

| 断言 | 结果 |
|---|---|
| 文件名/路径与查询词「量子退火」**完全无关**，仅正文含该词 | ✅ `bodyWordHits = 1` |
| 第二次 ingest 同一根 → **不重复下载** | ✅ `unchanged = 1`，`readFileDelta = 0` |

这说明“索引管线能把语料吃进去、并用正文命中”这件事**是真的**——这正是当初推翻 v1.0 方案的核心诉求。

## 没覆盖什么（重要）

1. **工具层未验**：本次没有经过 `kb_search` / `kb_read`（`createKbSearch` / `createKbRead` / `createToolDefinitions`）。工具层的等价性目前**只有单元测试**支撑。
2. **真机未触及**：`groupDisk.list`、`knowledge.read`、真实 provider 全部未跑。
3. **撤权边界未跑**：原定第二条冒烟（撤权后用旧 `citationId` 读 → 拒绝且 provider 调用 0 次）**没有执行**。相关证据目前只有 `test/actor-boundary.test.mjs`、`test/knowledge-read-reverify.test.mjs`、`test/kb-open-route.test.mjs` 里的单元级断言。

## 过程中发现的两条操作性事实

1. **二进制格式按设计被跳过**：第一次用 `.docx` 跑，`documents = 0`、且 `skipped.unsupported` 也是 0（该条目根本没进入抽取）——因为 `TEXT_EXTENSIONS` 只含文本类。这不是 bug，是已记录的能力边界：**Office/PDF 可检索元数据、可经 auth 路由打开原文件，但正文不入索引**。
2. **续跑依赖 listing 里稳定的 `fileMd5`/`version`**：第一次 fake 未提供 `fileMd5` 时，第二次 ingest 仍然重读（`readFileDelta = 1`、`unchanged = 0`）；补上 `fileMd5` 后变成 `unchanged = 1`、`readFileDelta = 0`。
   ⇒ **部署要求：provider 的目录列表必须带 `fileMd5`（或等效版本号），否则索引永远无法增量、每次爬取都会全量重下。** 这条要写进部署文档，否则在真实环境里会退化成“每次都在重下 2.5 GiB”。

## 结论

**“能搜正文”这一条，在索引/抽取/爬取层是真的；工具层与真机仍是未验证状态。** 因此不能据此宣称功能可用。
