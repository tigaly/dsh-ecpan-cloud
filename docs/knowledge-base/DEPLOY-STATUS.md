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
