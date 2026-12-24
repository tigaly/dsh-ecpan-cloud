# 云空间云内容

为 DeepSeek Harness 提供云空间（Ecpan）的**云内容能力**：个人云盘、群空间、知识库、协作文档与 WPS，按 Grant 精确授权并做脱敏审计。

本包自己携带云底座（vendored `@ecpan/cloud-*`）、自持 lazy CDP target pool，不依赖任何旧版 `dsh-im`。

## 云空间三件套之一

云空间能力拆成三个插件，**必须一起安装**，单独装这一个不会生效：

| 包 | 负责 |
|---|---|
| `@tigaly/dsh-im-connector-ecpan` | 官方 IM 连接器，持有唯一的一条 CDP 连接 |
| `@tigaly/dsh-ecpan-policy` | 逐会话策略与人/群白名单 |
| **`@tigaly/dsh-ecpan-cloud`**（本包） | 云内容与 Grant 授权 |

```powershell
pnpm --dir $env:DSH_HOME\profiles\desktop add @tigaly/dsh-im-connector-ecpan @tigaly/dsh-ecpan-policy @tigaly/dsh-ecpan-cloud
```

装完重启 DSH。

## 配置入口

**左侧导航 →「云空间」页**。账号与连接、知识库来源、云内容开关、人与群白名单、Grant 授权都在那一页，插件详情页只放说明文档。

## 能力

- 个人云盘：列目录、文件信息、读取、受控下载
- 群空间：目录树、路径解析、读取、下载
- 知识库：根资源、检索、读取（带 citationId）
- 协作文档：列表、权限信息、读取、下载
- WPS：读 Word、列 Excel 工作表、读 Excel、等待持久化
- 暂存文件：租约续期与释放

## 安全边界

- 每次调用重读 live handle：portal Cookie 身份与官方 channel 的 `readIdentity()` 必须同时等于当前 `cloudSubject`，否则 `ACCOUNT_MISMATCH`。
- 账号代际 `accountEpoch` 全局单调：换号不复活旧 Grant，A→B→A 报 `GRANT_ACCOUNT_CHANGED`。
- 已绑定的 Grant 不能换 provider（`provider-rebind-forbidden`）；过渡态映射需显式 opt-in 并落 `PROVIDER_MAPPED` 审计。
- 不做静默兜底：不可用时不返回空列表或伪造回执，错误保留稳定 `code` 与 `reason`。

详见包内 `README.md` 与 `docs/CONTRACT.md`。
