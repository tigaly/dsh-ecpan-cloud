import { knowledgeRootsFromGrant } from './cloud/knowledge.mjs';
import { createEcpanCloudManagement } from './cloud/management.mjs';
import { ERROR_CODE_VALUES } from './contract/index.mjs';
import { readKbEnabled } from './kb/state.mjs';

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/**
 * The knowledge-base crawl's stable codes (`KB_INDEX_*`, `KB_INGEST_*`).
 *
 * `src/kb/tools-impl.mjs` and `src/index.mjs` already refuse with codes of exactly this
 * shape; naming the shape once is what lets `translateError` forward them without a
 * second, hand-maintained list that would rot the first time a new refusal is added.
 */
const KB_CRAWL_CODE = /^KB_[A-Z0-9_]{1,60}$/u;

/** Browser-callable methods. All other cloud methods stay Host-only. */
export const ECPAN_CLOUD_REMOTE_METHODS = Object.freeze([
  'status',
  'kbStatus',
  'account',
  'settingsGet',
  'settingsSet',
  'grantsList',
  'grantsCreate',
  'grantsUpdate',
  'grantsRevoke',
  'grantsConfirm',
  'groupsSearch',
  'groupsResolve',
  // 面板需要「按名字选云盘群组空间」：该空间没有名称搜索接口，只能由 Host 枚举后
  // 收敛成 { spaceId, name }。见 `cloud/management.mjs` 的 `listGroupDisks`。
  'groupDisksList',
  // 用户的心智是「把哪个空间接进来当知识库」，不是「手工拼一张 Grant」。这三个方法
  // 把 Grant 降为后台实现：一次添加 = 白名单 + 建 Grant + 启用。它们不是新的授权
  // 捷径——每次写前仍由 Host 实时校验账号，Grant 的 provider/epoch/revision 校验
  // 一个不少（见 `cloud/management.mjs` 的 `addSource`/`removeSource`）。
  'sourcesList',
  'sourcesAdd',
  'sourcesRemove',
  // 面板上的「手工全量」按钮：一次 `mode:'full'` 的抓取（强制重读、跳过 unchanged
  // 探针），与每周自动全量共用**同一个** single-flight runner。它不绕过任何授权：
  // 抓取仍走 `ingestGrantedRoots`，根必须落在 Grant 覆盖范围内。
  'kbIndexFull',
]);

function marker() {
  return Object.freeze({
    version: 1,
    methods: Object.freeze(ECPAN_CLOUD_REMOTE_METHODS.map((method) => Object.freeze({
      method,
      invocation: Object.freeze({ kind: 'direct' }),
    }))),
  });
}

/**
 * The one degraded reading of the knowledge switch.
 *
 * Returned instead of throwing whenever the switch cannot be read at all — no
 * registered projection, no Session behind the Agent, or an unreadable state
 * row. The pill (`../client/kb-toggle.mjs`) already renders exactly this as
 * "unknown + disabled", so a caller that cannot be told the truth is told
 * "unknown" and keeps a working UI. Throwing would turn one unready Session into
 * a blank panel, and would push the browser to invent a switch position it never
 * observed, which is the failure mode this whole design exists to prevent.
 */
const KB_STATUS_UNREADY = Object.freeze({
  enabled: false,
  durability: 'unconfirmed',
  pending: false,
  roots: 0,
  selectedRoots: Object.freeze([]),
  authorizedRoots: Object.freeze([]),
  unavailableRoots: Object.freeze([]),
  unready: true,
});

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

/**
 * Wrap whatever the Host handed over as "the document-extraction dependency reading".
 *
 * Two shapes are accepted because two callers exist: the probe object from
 * `kb/extract-deps.mjs` (`{ status(), ensure() }`, the production wiring) and a bare
 * getter (a composed Host or a test that owns the reading). `null` means *not wired*
 * and is deliberately different from "wired but not measured yet": the field is
 * omitted only in the first case.
 */
function extractDepsStatusProvider(value) {
  if (typeof value === 'function') return () => value();
  if (isObjectLike(value) && typeof value.status === 'function') return () => value.status();
  return null;
}

/**
 * The `kbStatus.extractDeps` projection: `{ ok, missing, installHint }`.
 *
 * `ok: null` is the honest third value, not a defect: a probe that has not finished
 * inside its wait budget must never be rendered as "the parsers are all installed".
 * `missing` carries **import** names (what the scripts import); `installHint` is the
 * pasteable pip command (distribution names), because those two are different facts
 * and a panel that reconstructed the command would be a second, drifting mapping.
 */
function extractDepsReadingOf(provider) {
  if (typeof provider !== 'function') return null;
  let raw;
  try {
    raw = provider();
  } catch {
    raw = null;
  }
  const source = isObjectLike(raw) ? raw : {};
  const missing = Array.isArray(source.missing)
    ? Object.freeze(source.missing.filter((module) => typeof module === 'string' && module !== ''))
    : Object.freeze([]);
  return Object.freeze({
    ok: source.ok === true ? true : source.ok === false ? false : null,
    missing,
    installHint: typeof source.installHint === 'string' ? source.installHint : '',
  });
}

/**
 * Resolve the projection handle from its configured source.
 *
 * `options.kb.projectionHandle` is either the handle returned by
 * `ctx.sessionProjections.register()` or a zero-argument getter. The getter
 * exists because the projection is registered by the `/kb` installer, which this
 * package's install does not own yet: the Remote is constructed first, so a
 * caller that registers the projection later hands over a getter and the call
 * site reads it lazily. A getter that throws, or that has not seen the
 * registration yet, is the same "no handle" answer as never being given one.
 */
function projectionHandleOf(source) {
  try {
    const value = typeof source === 'function' ? source() : source;
    return isObjectLike(value) && typeof value.stateOf === 'function' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Session whose log decides the switch value.
 *
 * The first branch is the only one the wire ever reaches: a Host parameter
 * literally named `agent` is a Typert *lookup* parameter (the kernel registers
 * `ctx.typert.lookups` key `agent`, parameter `agent`, wire `agentId`, resolved
 * by `ctx.agents.get(sessionId)`), so the Gateway hands the method a live Agent
 * and `agent.session` is its Session. Reading it is guarded because a released
 * Agent throws from that accessor.
 *
 * The second branch serves an in-process caller that names an Agent by id (or
 * hands over the Session itself); it is a lookup only, never a second authority:
 * the value still comes from the Agent that registry owns.
 */
function sessionOf(agent, agentResolver) {
  try {
    if (isObjectLike(agent?.session)) return agent.session;
  } catch {
    // A disposed Agent cannot be read; fall through to the id lookup.
  }
  if (typeof agentResolver !== 'function') return undefined;
  try {
    const id = typeof agent === 'string' ? agent : agent?.id;
    if (typeof id !== 'string' || id === '') return undefined;
    const resolved = agentResolver(id);
    return isObjectLike(resolved?.session) ? resolved.session : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The locally derivable display name of one knowledge root.
 *
 * `title` is what the picker renders; a missing space name must still produce a
 * title a person can act on, so the fallback names the *kind* and the id rather than
 * the empty string (an empty label is indistinguishable from "the picker is broken").
 */
function rootTitleOf(root, spaceTitles) {
  const resource = root?.resource ?? {};
  if (resource.kind === 'group-disk') {
    // A cache that throws must cost a **name**, never the whole reading: the picker can
    // render `云盘群组空间 <id>` and still be correct, while a thrown title would blank
    // `kbStatus` and take the switch's own state down with it.
    let name;
    try {
      name = typeof spaceTitles?.titleOf === 'function' ? spaceTitles.titleOf(resource.groupId) : undefined;
    } catch {
      name = undefined;
    }
    return typeof name === 'string' && name !== '' ? name : `云盘群组空间 ${resource.groupId}`;
  }
  if (resource.kind === 'drive-root') {
    return resource.recursive === true ? '个人云盘（递归）' : '个人云盘';
  }
  if (resource.kind === 'group-space') return `群文件 ${resource.groupId}`;
  return root?.rootId ?? '未知知识根';
}

/**
 * Every root the knowledge tools may currently search, in picker order.
 *
 * The set is the same one the tool bodies fan out over (`knowledgeGrantsOf` in
 * `index.mjs`): enabled Grants carrying `knowledge.read`, one entry per distinct
 * `rootId`. Deduplicating here is what keeps the picker's count and `kb_search`'s
 * reachable roots agreeing — two Grants over one space is one checkbox.
 */
function authorizedRootsOf(grants, spaceTitles) {
  const listed = (() => {
    try {
      const value = typeof grants?.list === 'function' ? grants.list() : grants;
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  })();
  const byRootId = new Map();
  for (const grant of listed) {
    if (!isObjectLike(grant) || grant.enabled === false) continue;
    for (const root of knowledgeRootsFromGrant(grant)) {
      if (!byRootId.has(root.rootId)) {
        byRootId.set(root.rootId, Object.freeze({ rootId: root.rootId, title: rootTitleOf(root, spaceTitles) }));
      }
    }
  }
  return Object.freeze([...byRootId.values()]
    .sort((left, right) => {
      const byTitle = left.title.localeCompare(right.title, 'zh-Hans-CN');
      return byTitle !== 0 ? byTitle : left.rootId.localeCompare(right.rootId, 'en');
    }));
}

/**
 * Build the read face behind the `kbStatus` Remote method.
 *
 * Everything is injected and synchronous: no Cordis context, no clock, no
 * filesystem, so the four branches (on, off, pending, unready) are exercised
 * with fakes. The switch value itself is never cached here — `readKbEnabled` is
 * the only authority, which keeps the pill and the `kb_*` tool gate reading the
 * same Session projection.
 *
 * @param {object} options
 * @param {object|(() => object)} [options.projectionHandle] the registered unit,
 *   or a getter for a Host that registers it after this Remote is constructed.
 * @param {{ list?: () => object[] }} [options.grants] the Grant facade
 *   (`service.grants`); its `list()` feeds `roots`/`authorizedRoots`.
 * @param {{ titleOf?: (spaceId: unknown) => string|undefined }} [options.spaceTitles]
 *   the space-name cache (`./kb/space-titles.mjs`); absent, a `group-disk` root is
 *   titled `云盘群组空间 <id>` — never left blank.
 * @param {(agentId: string) => object|undefined} [options.agentResolver]
 *   optional id → Agent lookup for an in-process caller.
 * @param {object|(() => object)|undefined} [options.extractDeps]
 *   the document-extraction dependency reading: `{ status(): {ok, missing, installHint} }`
 *   (the probe from `./kb/extract-deps.mjs`) or a bare getter. Absent, the field is
 *   omitted entirely; wired but not measured, `ok` is `null` — never `true`.
 * @returns {(agent: object|string) => Readonly<object>} the total read: it never
 *   throws, and answers {@link KB_STATUS_UNREADY} when the switch is unreadable.
 */
export function createKbStatusReader({ projectionHandle, grants, agentResolver, spaceTitles, extractDeps } = {}) {
  return function readKbStatus(agent) {
    // Warm the space-name cache for the *next* read.
    //
    // `titleOf` is synchronous by contract — it can only answer from an already-warm
    // map — and this read is synchronous too, so a name can never be awaited here.
    // Nothing else in the Host warmed the cache, so on the live path the whole module
    // was dead code and every root fell back to `云盘群组空间 <id>` while the unit
    // tests stayed green (they inject a fake sync `titleOf`). `ensure()` no-ops while
    // the list is fresh, is single-flight, waits a bounded budget and never rejects, so
    // kicking it per read costs nothing and cannot fail the read.
    try {
      const warming = spaceTitles?.ensure?.();
      if (warming && typeof warming.catch === 'function') warming.catch(() => {});
    } catch {
      // A name lookup must never fail a status read.
    }
    const handle = projectionHandleOf(projectionHandle);
    if (handle === undefined) return KB_STATUS_UNREADY;
    const session = sessionOf(agent, agentResolver);
    if (session === undefined) return KB_STATUS_UNREADY;
    let status;
    try {
      status = readKbEnabled({ session, projectionHandle: handle });
    } catch {
      // A Session this unit never projected, or a corrupted fold: "unknown" is
      // the only honest reading, and it must not become an RPC failure.
      return KB_STATUS_UNREADY;
    }
    const authorizedRoots = authorizedRootsOf(grants, spaceTitles);
    const authorizedIds = new Set(authorizedRoots.map((root) => root.rootId));
    // `selectedRoots` is the user's stored choice, **not** intersected with the live
    // Grant list: a scope that outlived its Grant is a fact the UI has to be able to
    // show ("you picked a space that is gone"), and silently dropping it would make
    // the picker look like it forgot a choice the session log still records.
    const selectedRoots = Array.isArray(status.spaces) ? Object.freeze([...status.spaces]) : Object.freeze([]);
    const unavailableRoots = Object.freeze(selectedRoots.filter((rootId) => !authorizedIds.has(rootId)));
    // Read once per call: the probe's own cache (`kb/extract-deps.mjs`) is what keeps
    // repeated `kbStatus` reads local; a probe that throws must not fail the read.
    const deps = extractDepsReadingOf(extractDeps);
    return Object.freeze({
      enabled: status.enabled === true,
      durability: status.durability === 'confirmed' ? 'confirmed' : 'unconfirmed',
      pending: status.pending === true,
      // `roots` keeps its original meaning — a **decoration** count of the authorized
      // roots — and is derived from the same list as `authorizedRoots`, so the two can
      // never disagree because of two code paths. If a caller ever sees them diverge
      // (an older Host computing `roots` differently), `authorizedRoots` is the
      // authoritative list and `roots` is only a number to render.
      roots: authorizedRoots.length,
      selectedRoots,
      authorizedRoots,
      unavailableRoots,
      // 「解析能力」是读取面的一部分：缺 openpyxl 时 xlsx 永远不会进索引，而在此之前
      // 用户能看到的只有"某些文件搜不到内容"。字段为 null 表示这台 Host 没有接线。
      ...(deps === null ? {} : { extractDeps: deps }),
    });
  };
}

/**
 * Publish the complete Host service, with a small management surface marked for
 * Remote. If the optional protocol peer is absent the caller publishes the plain
 * service instead, so all non-UI cloud consumers continue to work.
 */
export async function provideEcpanCloudRemote(ctx, service, options = {}) {
  const { RemoteError, TypertRemoteService } = await import('@deepseek-ai/dsh-typert-protocol');
  if (typeof TypertRemoteService !== 'function') return null;

  const kb = options.kb && typeof options.kb === 'object' ? options.kb : {};
  /**
   * The manual full sync is a **management** method (`src/cloud/management.mjs`
   * `kbIndexFull`), like every other browser-callable operation: this prototype method
   * is only the Remote marker plus the error projection. The runner is handed to the
   * management boundary here because the install built it
   * (`createKbFullSync({ index: rootIndexer })`) so the button and the weekly timer
   * share one single-flight crawl.
   */
  const fullIndex = typeof kb.runFullIndex === 'function' ? kb.runFullIndex : undefined;
  // `ctx.agents.get(sessionId)` is the kernel registry that owns live Agents. It
  // is read lazily, by name and without `inject`, so a Host that never loads that
  // service still answers every other Remote method; a host that cannot answer is
  // the same "no Agent" branch as an unknown id.
  const resolveAgentById = (agentId) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('agents')?.get?.(agentId) : undefined;
    } catch {
      return undefined;
    }
  };
  const readKbStatusNow = createKbStatusReader({
    projectionHandle: kb.projectionHandle,
    grants: service?.grants,
    agentResolver: resolveAgentById,
    spaceTitles: kb.spaceTitles,
    // `kb.extractDeps` is the probe from `./kb/extract-deps.mjs`, or a getter a composed
    // Host owns. Not wiring it leaves the field out (that is the pre-existing shape).
    extractDeps: extractDepsStatusProvider(kb.extractDeps) ?? undefined,
  });
  /**
   * 解析能力读数，两处读面共用**同一个**来源。
   *
   * `kbStatus.extractDeps` 需要一个 Session（它的 `agent` 是 Typert lookup 参数），而
   * 云空间页是 `main` 的 root-scope 面板，**没有** Session 可喂进去；它能读的只有
   * `status()`。所以同一个读数同时挂在两个地方，字段名与形状完全一致（
   * `{ ok, missing, installHint }`，`ok: null` = 还没测完）。未接线时两处都不出现该字段。
   */
  const extractDepsProvider = extractDepsStatusProvider(kb.extractDeps);
  const readExtractDeps = () => (extractDepsProvider === null ? null : extractDepsReadingOf(extractDepsProvider));
  /**
   * The published read, warmed by the name cache.
   *
   * `kbStatus` must not fail because a space name could not be fetched, so `ensure()`
   * is caught here and never re-thrown; the reader then answers with whatever titles it
   * can derive locally. The wait is bounded inside the cache (`space-titles.mjs`), which
   * is also what keeps a slow provider from stalling the pill's mount.
   *
   * The dependency probe is awaited the same way and for the same reason: one bounded
   * cold call per process (`kb/extract-deps.mjs`), after which every read is local. Its
   * `ensure()` never rejects, so a broken interpreter still yields a reading
   * (`ok: false` + `reason`) instead of an RPC failure.
   */
  const readKbStatus = async (agent) => {
    try {
      await kb.spaceTitles?.ensure?.();
    } catch {
      // A cache that cannot refresh answers with fallback titles, not an error.
    }
    try {
      await kb.extractDeps?.ensure?.();
    } catch {
      // A probe that cannot finish answers `ok: null`, not an error.
    }
    return readKbStatusNow(agent);
  };

  class EcpanCloudController extends TypertRemoteService {
    constructor(host, facade) {
      super(host, 'ecpanCloud');
      this.facade = facade;
      this.management = createEcpanCloudManagement(facade, {
        ...(fullIndex === undefined ? {} : { fullIndex }),
      });
      // Preserve every existing Host consumer. Only the listed prototype methods
      // carry Remote markers; the facades below are not browser-callable merely
      // because they are properties of this service.
      this.contractVersion = facade.contractVersion;
      this.drive = facade.drive;
      this.groups = facade.groups;
      this.knowledge = facade.knowledge;
      this.contacts = facade.contacts;
      this.collaboration = facade.collaboration;
      this.wps = facade.wps;
      this.artifacts = facade.artifacts;
      this.settings = facade.settings;
      this.grants = facade.grants;
      this._internals = facade._internals;
    }

    describe() { return this.facade.describe(); }
    capabilities(call) { return this.facade.capabilities(call); }
    capabilityReport() { return this.facade.capabilityReport(); }
    close() { return this.facade.close(); }

    translateError(error, remote) {
      if (!remote || error?.isDSHRemoteError === true) return error;
      // The knowledge base's crawl codes (`KB_INDEX_UNAVAILABLE`, `KB_INGEST_*`,
      // `KB_INDEX_ROOT_UNAVAILABLE`) are stable **by name** but are not contract codes:
      // `ERROR_CODE_VALUES` lists what a generic cloud consumer understands. Folding
      // them into `gateway/internal` would cost the panel the only thing it can act on
      // ("the index is unavailable" vs "another run is going"), so they are forwarded
      // as Remote errors. The message is rebuilt here from the code and never taken from
      // the error, because a provider message can carry a path or a signed address.
      if (typeof error?.code === 'string' && KB_CRAWL_CODE.test(error.code)) {
        return new RemoteError(error.code, `knowledge base full sync failed: ${error.code}`, {
          ...(typeof error.reason === 'string' ? { reason: error.reason } : {}),
        }, { cause: error });
      }
      if (!ERROR_CODE_VALUES.includes(error?.code)) return error;
      // Connection preserves RemoteError but folds an ordinary CloudError into
      // gateway/internal. Convert only in the Gateway-derived invocation so the
      // original Host API keeps throwing its original CloudError class.
      return new RemoteError(error.code, error.message, {
        ...(error.reason === undefined ? {} : { reason: error.reason }),
        ...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
      }, { cause: error });
    }

    invoke(operation) {
      const remote = this.ctx.invocation !== undefined;
      try {
        const result = operation();
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
          return Promise.resolve(result).catch((error) => { throw this.translateError(error, remote); });
        }
        return result;
      } catch (error) {
        throw this.translateError(error, remote);
      }
    }

    /**
     * 连接/传输/账号状态，外加**解析能力**读数。
     *
     * 云空间页（`main`，root scope，无 Session）读的就是这个方法，所以 `extractDeps`
     * 必须挂在这里才到得了用户眼前——`kbStatus(agent)` 在这个页面上根本调不到。
     * 没有接线时返回的仍是管理面原来那份对象（旧形状不变）。
     */
    status() {
      return this.invoke(() => {
        const base = this.management.status();
        const deps = readExtractDeps();
        return deps === null ? base : Object.freeze({ ...base, extractDeps: deps });
      });
    }

    /**
     * The `/kb` switch of one Session, as the pill renders it.
     *
     * The parameter name is the wire contract: the Gateway derives a source-mode
     * descriptor from this signature, matches `agent` against the kernel's
     * `agent` lookup, and resolves the wire field `agentId` to a live Agent
     * before the call arrives. `roots` is the best-effort Grant count, and an
     * unreadable switch is `unready` rather than a thrown error.
     */
    kbStatus(agent) { return this.invoke(() => readKbStatus(agent)); }

    account(providerId) {
      // Preserve the original Host call `account({})` for a single connected
      // provider. Browser calls use the explicit string declared by Remote.
      if (providerId === undefined || (providerId && typeof providerId === 'object' && providerId.providerId === undefined)) {
        return this.invoke(() => this.facade.account(providerId ?? {}));
      }
      const selected = typeof providerId === 'string' ? providerId : providerId?.providerId;
      return this.invoke(() => this.management.account(selected));
    }
    settingsGet(providerId) { return this.invoke(() => this.management.settingsGet(providerId)); }
    settingsSet(providerId, config) { return this.invoke(() => this.management.settingsSet(providerId, config)); }
    grantsList(providerId) { return this.invoke(() => this.management.grantsList(providerId)); }
    grantsCreate(providerId, draft) { return this.invoke(() => this.management.grantsCreate(providerId, draft)); }
    grantsUpdate(providerId, grantId, patch, expectedRevision) {
      return this.invoke(() => this.management.grantsUpdate(providerId, grantId, patch, expectedRevision));
    }
    grantsRevoke(providerId, grantId, expectedRevision) {
      return this.invoke(() => this.management.grantsRevoke(providerId, grantId, expectedRevision));
    }
    grantsConfirm(providerId, grantId, expectedRevision, allowProviderMapping) {
      return this.invoke(() => this.management.grantsConfirm(providerId, grantId, expectedRevision, allowProviderMapping));
    }
    groupsSearch(providerId, keyword) { return this.invoke(() => this.management.groupsSearch(providerId, keyword)); }
    groupsResolve(providerId, groupIds) { return this.invoke(() => this.management.groupsResolve(providerId, groupIds)); }
    groupDisksList(providerId) { return this.invoke(() => this.management.groupDisksList(providerId)); }
    // 参数名就是线格式：`source` 与 `sourceId` 必须和 `remote-contribution.mjs` 里
    // 声明的参数名一致，否则 Gateway 会把它当成一个多余参数拒掉。
    sourcesList(providerId) { return this.invoke(() => this.management.sourcesList(providerId)); }
    sourcesAdd(providerId, source) { return this.invoke(() => this.management.sourcesAdd(providerId, source)); }
    sourcesRemove(providerId, sourceId) { return this.invoke(() => this.management.sourcesRemove(providerId, sourceId)); }

    /**
     * The manual full sync, for the panel's button. `options` is the one wire parameter
     * (`kbIndexFull({})`, or `{ rootIds }` to narrow).
     *
     * Answers `{ documents, failures, continues }` for the run it made, or
     * `{ busy: true }` when a full sync — this method's own previous call or the weekly
     * pass — is already running. It never stacks a second crawl and never waits for the
     * running one: the caller asked for *a* run, and "one is already going" is the
     * honest answer to that question.
     */
    kbIndexFull(options) { return this.invoke(() => this.management.kbIndexFull(options)); }
  }

  Object.defineProperty(EcpanCloudController.prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: marker(),
  });
  return new EcpanCloudController(ctx, service);
}

export { createEcpanCloudManagement } from './cloud/management.mjs';
