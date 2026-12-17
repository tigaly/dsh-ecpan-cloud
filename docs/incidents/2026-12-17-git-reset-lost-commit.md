# 事故：共享工作树上的一次 `git reset` 抹掉了另一个 worker 的提交

**时间**：2026-12-17 08:19–08:31（Asia/Shanghai）
**仓库**：`D:\pi\dsh-ecpan-cloud`（本次会话 08:02 才补建 git，基线 `80fc979`）
**级别**：近失事故（内容未丢失，但历史被改写、提交身份被抹掉）

## 发生了什么

从 `git reflog` 还原的序列：

```
2bbb9e4 08:31:29 commit  R8R9b: presentationMeta 移入 output 钩子     ← 当前 HEAD
27f4779 08:26:13 commit  R1R3: 投影句柄注入 + open 路由注册
80fc979 08:26:12 reset   moving to 80fc979          ← ⚠ 事故点
a3a73b1 08:25:35 commit  (amend) R1R3                 ← ⚠ 二次事故点
f29540c 08:22:09 commit  R8R9: 注册客户端插槽 + 卡片 presentationMeta  ← 被 reset 抹掉，孤儿提交
9821841 08:19:05 commit  R1R3: 注册知识库会话投影 + 接线 open 路由
80fc979 08:02:26 commit  (initial) baseline
```

1. `r1r3-host` 先提交 `9821841`；
2. 它用 `git commit --amend` 改成 `a3a73b1`——**但此时另一个 worker 的文件已在暂存区**，amend 把别人的改动卷进了自己的提交；
3. 它发现后，用 `git reset` 回到 `80fc979` 想重来——**这一步把 `f29540c`（`r8r9-client` 的提交）从分支上抹掉了**，因为 reset 移动 HEAD 时不会区分"哪些提交是本轮的";
4. 它重新提交 `27f4779`（只含自己的 3 个文件），`r8r9-client` 随后在 08:31 重新提交 `2bbb9e4`。

## 为什么内容没丢

`git reset`（默认 mixed）只移动 `HEAD` 和索引，**不动工作区**。所以 `f29540c` 的文件改动仍留在磁盘上，`r8r9-client` 的第二次提交 `2bbb9e4` 把它们重新收了进去（5 个文件，1023 插入）。

**证**：`git show --stat 2bbb9e4` 含 `src/client/index.mjs`(346) / `kb-card.mjs`(112) / `tools-impl.mjs`(140) / `tools.mjs`(27) / `test/client/kb-registration.test.mjs`(410)，与孤儿提交 `f29540c` 的 4 个文件内容同源且更完整。

## 根因

**共享工作树 + 破坏历史的 git 操作**。`--amend` 与 `reset` 都假定"当前暂存区/分支是我一个人的"，而在多人并发的共享树里这个假定不成立：

- `--amend` 会**吞掉别人已 staged 的内容**（事故点 2）；
- `reset` 会**抹掉别人已 committed 的提交**（事故点 3），且被抹掉的人往往不知道自己丢了身份。

更深一层：这是**没有 git 的代价的延续**——因为没有分支隔离，所有人共用一条 `main` 和同一个工作区，又突然开始用 git，就撞上了"共享树 + 破坏性操作"这个经典组合。

## 处置与规则

**已记录**：`f29540c` 仅存在于 reflog，**不得作为合并身份或任何验收依据**（验收员已按此拒绝它）。

**从此禁止**（对共享工作树）：
1. **禁止 `git reset`**（任何形式）。要撤销暂存用 `git restore --staged <path>`。
2. **禁止 `git commit --amend`**。提交错了就追加一个新提交说明，不要改写历史。
3. **禁止 `git rebase` / `git checkout -- .` / `git stash pop` 到共享树**。
4. 提交一律 `git add <自己 owns 的精确路径>`，**禁止 `git add -A` / `git add .`**。
5. **范围断言必须绑单个提交**：用 `git show --stat <sha>`，**不要用 `base..HEAD`**——后者会随别人的提交漂移（这一点由验收员指出，也是本轮的一处契约错误）。

## 未受影响

- 工作区内容完整，事故后连续两次全量 `node --test test/*.test.mjs` 均为 **305/305 pass**；
- 没有任何文件被删除，`N:\` 隔离卷与 `vendor/` 未受影响。
