import { z } from 'zod';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';

export const ECPAN_CLOUD_REMOTE_PACKAGE = '@tigaly/dsh-ecpan-cloud';
export const ECPAN_CLOUD_NAMESPACE = 'ecpanCloud';

const PROVIDER = () => z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:@-]+$/u);
const GRANT_ID = () => z.string().min(1).max(512);
// `sourceId` 就是后台 Grant 的 id（见 `cloud/management.mjs` 的 `sourceIdOf`）：
// 不透明、单行、无通配。这里不校验 `grant_<uuid>` 这种具体形状——那会把客户端的
// 猜测变成一份需要与 Host 同步的第二真相。
const SOURCE_ID = () => z.string().min(1).max(512).regex(/^[^\s*]+$/u);
const REVISION = () => z.number().int().nonnegative().optional();
const RESOURCE = () => z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('drive-root'), parentId: z.string(), recursive: z.boolean() }),
  z.object({ kind: z.literal('group-space'), groupId: z.string(), dirId: z.string() }),
  // `group-disk` is a cloud-disk group space and is mirrored from the Host contract
  // field for field (`src/cloud/grants.mjs`): 1–32 digit space id, optional
  // `dirId` (absent = space root, never `''`), and `diskType` as the literal 2 —
  // not `z.number()`, because 1 is the personal drive and a widened codec is exactly
  // how a Grant for one data plane would start reading as a Grant for another.
  z.object({
    kind: z.literal('group-disk'),
    groupId: z.string().regex(/^[0-9]{1,32}$/u),
    dirId: z.string().min(1).optional(),
    diskType: z.literal(2),
  }),
  z.object({ kind: z.literal('conversation'), conversationId: z.string() }),
  z.object({ kind: z.literal('delivery-target'), targetId: z.string() }),
]);
const CONFIG = () => z.object({
  providerId: z.string().optional(),
  enabled: z.boolean(),
  domains: z.object({
    drive: z.boolean(), groups: z.boolean(), collaboration: z.boolean(), knowledge: z.boolean(),
  }),
  personal: z.object({ mode: z.literal('directOnly') }),
  groups: z.object({ authorizedGroupIds: z.array(z.string()) }),
  // `groupDisks` 是云盘群组空间的独立白名单（`src/cloud/config.mjs`）。这里必须声明它，
  // 否则 zod 会把一个"不认识的键"直接剥掉：面板每次 `settingsSet` 都会把 Host 上
  // `sourcesAdd` 写入的授权空间清空——那是"添加来源后，改一次开关就静默失效"的数据
  // 丢失，而不是一个可以留给 UI 去处理的表现问题。
  //
  // 声明为 optional 而不是 required：这个 codec 同时用于 `settingsGet`/`grantsList` 的
  // **结果**投影，而老快照（以及本仓库之外的调用方）没有这个键。缺省就如实保持缺省，
  // 由消费方按空列表处理；在编解码层替它补一个 `[]` 等于伪造一个用户没做过的选择。
  groupDisks: z.object({ authorizedSpaceIds: z.array(z.string().regex(/^[0-9]{1,32}$/u)) }).optional(),
});
const GRANT = () => z.object({
  grantId: z.string(), callerId: z.string(), providerId: z.string(), botId: z.string(),
  cloudSubject: z.string().nullable(), accountEpoch: z.number().int().positive(),
  scopes: z.array(z.string()), resources: z.array(RESOURCE()), revision: z.number().int().nonnegative(),
  expiresAt: z.string().nullable(), notBefore: z.string().nullable(), enabled: z.boolean(),
  migrationState: z.string().nullable(),
});
const ACCOUNT_ERROR = () => z.object({ code: z.string(), reason: z.string().nullable() }).nullable();
const ACCOUNT = () => z.object({
  providerId: z.string(), botId: z.string(), cloudSubject: z.string().nullable(),
  displayName: z.string().nullable(), mobile: z.string().nullable(),
  accountEpoch: z.number().int().positive().nullable(), accountGeneration: z.number().int().positive().nullable(),
  connectionGeneration: z.number().int().nonnegative().nullable().optional(),
  ready: z.boolean(), error: ACCOUNT_ERROR(),
});
const SNAPSHOT = () => z.object({
  providerId: z.string(), config: CONFIG(), grants: z.array(GRANT()), account: ACCOUNT(),
});
const STATUS = () => z.object({
  contractVersion: z.number(), available: z.boolean(), reason: z.string().nullable().optional(),
  connection: z.object({
    count: z.number(), ready: z.number(),
    bots: z.array(z.object({
      providerId: z.string(), ready: z.boolean(), connectionState: z.string().nullable(),
    })),
  }),
  transport: z.object({ available: z.boolean() }),
  providers: z.array(z.object({ providerId: z.string(), connected: z.boolean(), ready: z.boolean() })),
  // 解析能力（同 `kbStatus.extractDeps`）。`status()` 是云空间页唯一能读的 Host 级读数：
  // 那个页面是 `main` 的 root-scope 面板，没有 Session 可以喂给 `kbStatus(agent)`。
  extractDeps: EXTRACT_DEPS().optional(),
}).passthrough();
const GRANT_DRAFT = () => z.object({
  callerId: z.string(), scopes: z.array(z.string()), resources: z.array(RESOURCE()),
  expiresAt: z.string().nullable().optional(), expiry: z.string().nullable().optional(),
  notBefore: z.string().nullable().optional(), enabled: z.boolean().optional(),
}).strict();
const GRANT_PATCH = () => z.object({
  scopes: z.array(z.string()).optional(), resources: z.array(RESOURCE()).optional(),
  expiresAt: z.string().nullable().optional(), expiry: z.string().nullable().optional(),
  notBefore: z.string().nullable().optional(), enabled: z.boolean().optional(),
}).strict();
const GROUP = () => z.object({
  userId: z.string(), groupId: z.string(), kind: z.literal('group'),
  name: z.string().nullable(), memberCount: z.number().int().nullable(),
  label: z.string(), base: z.string(), deptName: z.string().nullable(),
});
const GROUP_SEARCH = () => z.object({ items: z.array(GROUP()), hasMore: z.boolean() });
// 云盘群组空间（`diskType=2`）的**选择用**投影：只有 `spaceId`（上游 `groupId`）与
// `name`（上游 `groupName`）。Host 在 `management.mjs` 里就把条目收敛到这两个字段，
// 所以这里绝不能再放宽成 `.passthrough()`——那会把 `createdByUsn` 之类的无关身份
// 放行到浏览器。`spaceId` 必须是 1–32 位纯数字，与 `grant` 里 `group-disk.groupId`
// 是同一条规则：带 `g` 前缀的是 IM 群，不属于这个命名空间。
const GROUP_DISK_SPACE = () => z.object({
  spaceId: z.string().regex(/^[0-9]{1,32}$/u),
  name: z.string().min(1),
});
// 「知识库来源」的**选择用**投影：用户在面板上只看得到一个空间 + 一个可选的目录。
// `dirId: null` 表示空间根（Host 用省略键表达同一件事）。`enabled` 是"此刻对这个
// 账号生效"，不是"Grant 文件里写着 enabled"——旧 epoch 的 Grant 永远是 false。
// 输出是**白名单**：`callerId`/`accountEpoch`/`cloudSubject`/`revision` 等 Grant 内部
// 字段一个都不出现，浏览器即使拿到也不该知道它们。
const SOURCE = () => z.object({
  sourceId: z.string().min(1).max(512),
  spaceId: z.string().regex(/^[0-9]{1,32}$/u),
  dirId: z.string().min(1).max(512).nullable(),
  enabled: z.boolean(),
  grantId: z.string().min(1).max(512),
});
// 输入同样是白名单 `.strict()`：夹带 `callerId`/`accountEpoch`/`cloudSubject` 的
// "来源"必须在这一层就被拒，而不是靠 Host 的 `assertKeys` 兜底。
const SOURCE_INPUT = () => z.object({
  spaceId: z.string().regex(/^[0-9]{1,32}$/u),
  // 目录 id 原样回传（provider 的 appFileId 是大小写敏感的 32 位十六进制），只做
  // "非空、单行、无通配"的形状校验；精确规则与 Grant 资源一致，由 Host 的
  // `normalizeCloudResource` 最终裁定。
  dirId: z.string().min(1).max(512).regex(/^[^\s\u0000-\u001f\u007f*]+$/u).optional(),
}).strict();
const SOURCE_ADD_RESULT = () => z.object({
  sourceId: z.string().min(1).max(512),
  spaceId: z.string().regex(/^[0-9]{1,32}$/u),
  dirId: z.string().min(1).max(512).nullable(),
  grantId: z.string().min(1).max(512),
  created: z.boolean(),
});
const SOURCE_REMOVE_RESULT = () => z.object({
  removed: z.literal(true),
  spaceId: z.string().regex(/^[0-9]{1,32}$/u),
  dirId: z.string().min(1).max(512).nullable(),
  spaceUnlisted: z.boolean(),
  grantId: z.string().min(1).max(512),
});
const CONFIRM_RESULT = () => z.object({
  grant: GRANT(),
  providerMapping: z.object({ from: z.string(), to: z.string() }).nullable(),
});

// The wire field of the kernel's `agent` lookup is `agentId`, and its value is a
// Session id (`@deepseek-ai/dsh-agent#Agent`, wire
// `@deepseek-ai/dsh-session/types#SessionId`). It stays a bounded non-empty
// string here: the Host resolves it, and a Client that guessed at the id's shape
// would refuse a Session the Host would have accepted.
const AGENT_ID = () => z.string().min(1).max(512);
// `unready` is only present on the degraded reading (no projection handle, no
// Session, unreadable state). It is not a failure: the pill renders it as
// "unknown + disabled" instead of inventing a switch position.
//
// `selectedRoots` / `authorizedRoots` / `unavailableRoots` are the **scope** half of
// the same reading (`/kb spaces`). They are declared here and nowhere else because the
// codec is the wire boundary: a field missing from this object is silently stripped by
// zod, so omitting them would make the picker render "no roots" while the Host kept
// answering with a real list. `rootId` is the exact string `kb_search.rootIds` and
// `/kb spaces` take — never a bare space id.
const KB_ROOT = () => z.object({
  rootId: z.string().min(1).max(512),
  title: z.string().min(1).max(512),
});
// 「解析能力」读数：Host 在安装时探测外部 Python 与 openpyxl / python-docx /
// python-pptx / pypdf / Pillow 在不在。
//
// - `ok` 是**三值**：`true` 齐全、`false` 缺依赖、`null` 还没测完。`null` 必须能在线上
//   通过，否则"刚装好、探测还没落地"的那一瞬间要么被读成"依赖齐全"，要么让整次读取失败；
// - `missing` 是 **import 名**（`docx`、`PIL`），`installHint` 是可直接粘贴的 `pip`
//   命令（发行名）——两个不同的事实，面板不该自己再拼一遍。
//
// 为什么必须显式声明：结果 codec 会剥掉未声明的键，"Host 说了、用户看不到"正是这一轮
// 要修的问题。
const EXTRACT_DEPS = () => z.object({
  ok: z.boolean().nullable(),
  missing: z.array(z.string()),
  installHint: z.string(),
});
const KB_STATUS = () => z.object({
  enabled: z.boolean(),
  durability: z.enum(['confirmed', 'unconfirmed']),
  pending: z.boolean(),
  roots: z.number().int().nonnegative(),
  // 空数组 = 未限定（搜全部已授权根），与 `/kb spaces all` 的语义一致。
  selectedRoots: z.array(z.string().min(1).max(512)),
  authorizedRoots: z.array(KB_ROOT()),
  // 选中但当前已撤销/未授权的根：前端可忽略，但它让"为什么没有结果"有答案。
  unavailableRoots: z.array(z.string().min(1).max(512)).optional(),
  // 解析能力：`.optional()` 是给旧 Host 的（它不带这个字段），缺了不能让整次读取解挂。
  extractDeps: EXTRACT_DEPS().optional(),
  unready: z.boolean().optional(),
});
// 「手工全量」的入参：`rootIds` 缺省 = 全部已授权根，与 `kb_index` 同名字段同义。
// `.strict()` 是刻意的：这是浏览器的输入边界，多带的键必须在这一层被拒，而不是靠
// Host 的 `grantedRootFor` 兜底——一个"顺手带上了 callerId"的请求不该走那么远。
const KB_INDEX_FULL_INPUT = () => z.object({
  rootIds: z.array(z.string().min(1).max(512)).max(64).optional(),
}).strict();
// 结果有两种形态，且它们不能混：一次运行给三个总量，正在进行时给 `busy`。
// 如果用一个"三个字段都可选"的对象，浏览器读 `result.documents ?? 0` 就会把一次
// **被跳过**的调用读成"这次同步完成了 0 个文档"——两种事实必须能在编解码层区分开。
const KB_INDEX_FULL_RESULT = () => z.union([
  z.object({ busy: z.literal(true) }),
  z.object({
    documents: z.number().int().nonnegative(),
    failures: z.number().int().nonnegative(),
    continues: z.boolean(),
  }),
]);

function codec(create, { jsonSchema, jsonSchemaError, description } = {}) {
  return {
    mode: 'strict',
    typeSymbol: `${ECPAN_CLOUD_REMOTE_PACKAGE}#remote`,
    create,
    ...(description === undefined ? {} : { description }),
    ...(jsonSchema === undefined ? {} : { jsonSchema }),
    ...(jsonSchemaError === undefined ? {} : { jsonSchemaError }),
  };
}

function parameter(name, description, create, projection = {}) {
  return { name, description, source: 'json', codec: codec(create, projection), strictCodec: codec(create, projection) };
}

/**
 * A parameter the Host resolves through a Typert lookup instead of taking the
 * value as JSON.
 *
 * `kbStatus(agent)` is such a method: the Host signature names the parameter
 * `agent`, the kernel lookup `agent` carries it on the wire field `agentId`, and
 * the Gateway turns that identity into a live Agent before the Host method runs.
 * Declaring `wire: 'agentId'` here is what makes the browser call and the Host
 * descriptor agree; a parameter named only `agent` would be rejected as an
 * unexpected argument.
 */
function lookupParameter(name, wire, lookup, description, create, projection = {}) {
  return {
    name,
    wire,
    source: 'lookup',
    lookup,
    description,
    codec: codec(create, projection),
    strictCodec: codec(create, projection),
  };
}

const schemaLimit = 'typert tool schema: structured cloud administration payloads are validated by their Remote codecs and again by the Host';
const methods = {
  status: {
    description: '连接、传输与可管理 provider 的只读状态。',
    parameters: [], result: STATUS,
  },
  kbStatus: {
    description: '读取某会话的知识库开关（/kb）状态与检索范围：是否开启、持久化是否确认、是否有切换在途、'
      + '当前限定的 knowledge root（selectedRoots，空=未限定）、可选的全部已授权根（authorizedRoots，含展示名），'
      + '以及选中但已失效的根（unavailableRoots）。',
    parameters: [lookupParameter('agent', 'agentId', 'agent', '目标会话的 Agent 标识（Session id）。', AGENT_ID)],
    result: KB_STATUS,
  },
  account: {
    description: '当前已连接的账号与登录代际。',
    parameters: [parameter('providerId', '精确的 provider 标识。', PROVIDER, { jsonSchema: { type: 'string' } })],
    result: ACCOUNT,
  },
  settingsGet: {
    description: '读取指定 provider 的内容配置、账号状态与全部可审阅 Grant。',
    parameters: [parameter('providerId', '精确的 provider 标识。', PROVIDER, { jsonSchema: { type: 'string' } })],
    result: SNAPSHOT,
  },
  settingsSet: {
    description: '在账号就绪后保存完整内容配置，返回最新快照。',
    parameters: [
      parameter('providerId', '精确的 provider 标识。', PROVIDER),
      parameter('config', '完整云内容配置。', CONFIG),
    ], result: SNAPSHOT,
  },
  grantsList: {
    description: '读取 Grant 列表与当前账号快照。',
    parameters: [parameter('providerId', '精确的 provider 标识。', PROVIDER)], result: SNAPSHOT,
  },
  grantsCreate: {
    description: '创建默认停用的精确 Grant，身份只取当前连接。',
    parameters: [
      parameter('providerId', '精确的 provider 标识。', PROVIDER),
      parameter('draft', 'Grant 草稿；不能携带身份字段。', GRANT_DRAFT),
    ], result: GRANT,
  },
  grantsUpdate: {
    description: '按白名单和 expectedRevision 更新 Grant。',
    parameters: [
      parameter('providerId', '精确的 provider 标识。', PROVIDER),
      parameter('grantId', 'Grant 标识。', GRANT_ID),
      parameter('patch', '只允许 scopes/resources/time/enabled。', GRANT_PATCH),
      parameter('expectedRevision', '乐观并发修改次数。', REVISION),
    ], result: GRANT,
  },
  grantsRevoke: {
    description: '停用并撤权；账号离线时也允许。',
    parameters: [
      parameter('providerId', 'Grant 自身绑定的 provider。', PROVIDER),
      parameter('grantId', 'Grant 标识。', GRANT_ID),
      parameter('expectedRevision', '乐观并发修改次数。', REVISION),
    ], result: GRANT,
  },
  grantsConfirm: {
    description: '把旧 Grant 显式确认到当前账号；跨 provider 必须单独 opt-in。',
    parameters: [
      parameter('providerId', '当前 provider 标识。', PROVIDER),
      parameter('grantId', 'Grant 标识。', GRANT_ID),
      parameter('expectedRevision', '乐观并发修改次数。', REVISION),
      parameter('allowProviderMapping', '是否显式允许旧 Grant 的 provider 映射。', () => z.boolean().optional()),
    ], result: CONFIRM_RESULT,
  },
  groupsSearch: {
    description: '通过当前共享 channel 搜索授权群。',
    parameters: [
      parameter('providerId', '当前 provider 标识。', PROVIDER),
      parameter('keyword', '群名关键字。', () => z.string().min(1).max(200)),
    ], result: GROUP_SEARCH,
  },
  groupsResolve: {
    description: '解析已保存授权群的显示名。',
    parameters: [
      parameter('providerId', '当前 provider 标识。', PROVIDER),
      parameter('groupIds', '最多 60 个精确群 ID。', () => z.array(z.string()).max(60)),
    ], result: () => z.array(GROUP()),
  },
  groupDisksList: {
    description: '列出当前账号可见的云盘群组空间（名称 + 数字 id），供面板按名字选择授权。',
    parameters: [parameter('providerId', '当前 provider 标识。', PROVIDER)],
    result: () => z.array(GROUP_DISK_SPACE()),
  },
  sourcesList: {
    description: '列出本插件创建的知识库来源（空间 + 可选目录），`enabled` 表示此刻对当前账号生效。',
    parameters: [parameter('providerId', '当前 provider 标识。', PROVIDER)],
    result: () => z.array(SOURCE()),
  },
  sourcesAdd: {
    description: '添加一个知识库来源：补空间白名单、创建并启用后台 Grant；同坐标重入不新建。',
    parameters: [
      parameter('providerId', '当前 provider 标识。', PROVIDER),
      parameter('source', '来源坐标：spaceId（1–32 位数字）与可选 dirId（缺省=空间根）。', SOURCE_INPUT),
    ],
    result: SOURCE_ADD_RESULT,
  },
  sourcesRemove: {
    description: '移除一个由本插件创建的知识库来源；该空间无其他来源时同步收回白名单条目。',
    parameters: [
      parameter('providerId', '当前 provider 标识。', PROVIDER),
      parameter('sourceId', '来源标识（即后台 Grant 的 id）。', SOURCE_ID),
    ],
    result: SOURCE_REMOVE_RESULT,
  },
  kbIndexFull: {
    description: '手工触发一次知识库全量同步（回填：只重读还缺可读正文的文档，已有正文的计 unchanged），'
      + '返回本次运行的文档数 / 失败数 / 是否还有后续；已有一次全量在跑时直接返回 '
      + '{ busy: true }，不叠加第二次抓取。',
    // 参数名就是线格式：客户端必须传一个对象（`kbIndexFull({})` 或
    // `kbIndexFull({ rootIds: [...] })`），Host 方法名与参数名要和 `src/remote.mjs`
    // 里的签名一致，否则 Gateway 会把它当成多余参数拒掉。
    parameters: [parameter('options', '可选对象：rootIds 限定本次全量的根（缺省=全部已授权根）。', KB_INDEX_FULL_INPUT)],
    result: KB_INDEX_FULL_RESULT,
  },
};

const contributions = {};
for (const [method, definition] of Object.entries(methods)) {
  contributions[`${ECPAN_CLOUD_NAMESPACE}/${method}`] = {
    service: ECPAN_CLOUD_NAMESPACE,
    description: definition.description,
    invocation: { kind: 'direct' },
    parameters: definition.parameters,
    result: codec(definition.result, { jsonSchemaError: schemaLimit }),
  };
}

export const TYPERT_REMOTE = createTypertRemoteInfo({
  package: ECPAN_CLOUD_REMOTE_PACKAGE,
  methods: contributions,
}, z);

export default TYPERT_REMOTE;
