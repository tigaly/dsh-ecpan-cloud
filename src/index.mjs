/**
 * `@tigaly/dsh-ecpan-cloud` — cloud content on the one shared Ecpan connection.
 *
 * The plugin consumes `ctx.ecpanClient` only for the official connector's live
 * identity and restricted channel. It never constructs an `EcpanChannel`, calls
 * its lifecycle, or binds message handlers. A separate, lazy cloud target pool
 * is owned by `transport-provider.mjs` for portal/group/WPS read operations.
 *
 * 1. If `ctx.ecpanClient` is missing or exposes nothing usable, the plugin still
 *    loads and still answers every cloud call — with `ecpan-cloud-unavailable`
 *    and a named reason. It does not silently succeed and it does not fall back to
 *    a connection of its own.
 * 2. The plugin itself publishes `ctx.ecpanCloudTransport`; it no longer depends
 *    on the legacy dsh-im cloud runtime or on another transport provider.
 *
 * Data lives outside the legacy directory by default so two hosts never write the
 * same `grants.json` (see `src/cloud/paths.mjs`).
 *
 * The knowledge switch (`/kb`, `src/kb/state.mjs`) is the one Session-scoped
 * reading the UI needs: `options.kb.projectionHandle` carries the handle (or a
 * getter for it) of the registered projection unit through to the Remote, so
 * `kbStatus` answers from the same fold the `kb_*` tools gate on. Nothing else
 * about the install order changes; without that option the method reports
 * `unready` instead of failing.
 *
 * The same install is what puts the two knowledge tools in front of a model
 * (`installKbTools` below): `createKbToolDefinitions` supplies the schemas and the
 * in-body re-check, `createKbSearch`/`createKbRead` the bodies, this file the three
 * collaborators they were only ever tested with — the Grant fan-out, the
 * `documentId → latest body` resolver, and `mintKnowledgeCitation` for the card's
 * `citationId`. A Host without a tool registry (a CLI context, a unit test double)
 * still installs: the tools report `registered: false` with a named reason instead
 * of taking the cloud facade down with them.
 */

import { randomUUID } from 'node:crypto';
import { open as openFile } from 'node:fs/promises';
import { extname } from 'node:path';

import { CloudError, createCallContext } from './contract/index.mjs';
import { AccountEpochStore } from './cloud/account-epoch.mjs';
import { CloudAuditLog } from './cloud/audit.mjs';
import { CloudConfigStore } from './cloud/config.mjs';
import { CloudConnection } from './cloud/connection.mjs';
import { CloudGrantStore } from './cloud/grants.mjs';
import { knowledgeRootsFromGrant } from './cloud/knowledge.mjs';
import { createEcpanCloudManagement } from './cloud/management.mjs';
import { defaultCloudDataDir, legacyCloudDataDir } from './cloud/paths.mjs';
import { createEcpanCloudService } from './cloud/service.mjs';
import {
  EcpanCloudTransportProvider,
  createEcpanCloudTransportProvider,
} from './cloud/transport-provider.mjs';
import { TransportRegistry } from './cloud/transport.mjs';
import { provideEcpanCloudRemote } from './remote.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { decodeCitation } from './kb/citation.mjs';
import { mintKnowledgeCitation, requireCitationSecret } from './kb/mint.mjs';
import { createKbProjection, installKbCommand, readKbEnabled } from './kb/state.mjs';
import {
  KB_WEEKLY_SYNC_CODE,
  KB_WEEKLY_SYNC_MS,
  createKbFullSync,
  kbWeeklySyncEnabled,
  startKbWeeklySync,
} from './kb/full-sync.mjs';
import { createKbSectionText } from './kb/prompt.mjs';
import { createSpaceTitleCache } from './kb/space-titles.mjs';
import { registerKbOpenRoute } from './kb/open-route.mjs';
import { createExtractDepsProbe } from './kb/extract-deps.mjs';
import {
  KbToolImplError,
  KB_READ_LATEST_UNAVAILABLE,
  KB_SELECTION_UNAVAILABLE,
  createKbIndex,
  createKbRead,
  createKbSearch,
  createSearchAnchorLog,
  kbIndexPathsUnknown,
} from './kb/tools-impl.mjs';
import { createKbToolDefinitions, createKbToolGate, syncExistingAgents } from './kb/tools.mjs';
import {
  EXTERNAL_EXTRACT_LIMITS,
  defaultBridgePath,
  PACKAGED_EXTRACTOR_EXTENSIONS,
  createExtensionProbe,
  createExternalExtractor,
  resolvePythonPath,
} from './kb/extract-external.mjs';
import { KB_EXTRACT_LIMITS, extractText, extensionOf, isIndexableName } from './kb/extract.mjs';

export const name = 'ecpan-cloud';
/**
 * **不硬依赖 `ecpanClient`。**
 *
 * 历史上这里写的是 `inject: ['ecpanClient']`，后果是：只要上游 IM 连接器没起来
 * （`im` 行被更高优先级层覆盖 → `imConnector` 缺 → `ecpanClient` 缺），本插件
 * 就整体 `pending`，**连不依赖云连接的功能（知识库开关、面板、卡片、工具注册）
 * 也一起不激活**。2026-12-17 实测：整条链 `im-connector-safe → im`、
 * `im-connector-ecpan → imConnector`、`ecpan-cloud → ecpanClient` 全是 pending。
 *
 * 现在的契约：
 * - 本插件**总能加载**，工具与界面照常注册；
 * - 云调用时用惰性查找 `ctx.get('ecpanClient')`（见 apply 内的守卫），
 *   取不到就返回具名错误 `ecpan-cloud-transport-unavailable`，而不是让插件消失。
 *
 * 一个可选兄弟没运行，不应该让本插件变成"不存在"。
 */
export const inject = [];

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

/**
 * The service behind `ctx.<name>`, injected **or** looked up.
 *
 * This export declares `inject = []` on purpose (a Host with no IM chain must still
 * load the plugin), and an uninjected Cordis service is *not* a readable property:
 * `ctx.tools` / `ctx.commands` / `ctx.agents` are absent, so a direct read yields
 * `undefined` (or throws, depending on the service kind) and the lookup
 * `ctx.get(name)` is the only supported way to reach it.
 *
 * That distinction cost the knowledge base its whole surface in production: with no
 * fallback, `installKbTools` read no registry and answered `tools-unavailable`
 * (`kb_search` / `kb_read` never registered), and `installKbCommand` threw on
 * `ctx.commands.register`, so `/kb on` was not a command at all. Both were green in
 * tests because the test doubles exposed those members as plain properties.
 *
 * @param {object} ctx a Cordis-like context
 * @param {string} name the exact service key
 * @returns {object|null} the service, or `null` when this Host publishes none
 */
function serviceOf(ctx, name) {
  try {
    const injected = ctx?.[name];
    if (isObjectLike(injected)) return injected;
  } catch {
    // Reading an uninjected service may throw; the lookup below is the real path.
  }
  try {
    const looked = typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
    return isObjectLike(looked) ? looked : null;
  } catch {
    return null;
  }
}

function readConfig(config) {
  const source = config && typeof config === 'object' ? config : {};
  return {
    dataDir: typeof source.dataDir === 'string' && source.dataDir.trim() ? source.dataDir.trim() : null,
    verifyIdentity: source.verifyIdentity !== false,
    watchConnection: source.watchConnection !== false,
    // The citation key and the download allowlist are deployment facts, not
    // defaults: the service mints and verifies citation tokens with the key
    // (`cloud/service.mjs:402-408`), and a download may only reach a host this
    // deployment names. Both are read here so one config feeds both wiring points.
    citationSecret: typeof source.citationSecret === 'string' && source.citationSecret.length > 0
      ? source.citationSecret : null,
    citationDownloadHosts: Array.isArray(source.citationDownloadHosts)
      ? Object.freeze(source.citationDownloadHosts
        .filter((host) => typeof host === 'string' && host.trim())
        .map((host) => host.trim()))
      : null,
    citationMaxBytes: Number.isSafeInteger(source.citationMaxBytes) && source.citationMaxBytes > 0
      ? source.citationMaxBytes : null,
    // The weekly full sync is on by default and has to be switchable off without a
    // reload of anything else: an automatic crawl spends the account and the disk, so a
    // deployment that does not want it must be able to say so in config.
    kbWeeklySync: source.kbWeeklySync !== false,
  };
}

/* -------------------------------------------------------------------------- */
/* The knowledge tools: a switch nobody wires is a switch nothing can call (R12) */
/* -------------------------------------------------------------------------- */

/**
 * The parser version a minted citation pins (`revision.parserVersion`).
 *
 * `src/kb/index-store.mjs` owns `KB_PARSER_VERSION` and the consume side requires the
 * field (`CITATION_MISSING_PARSER_VERSION`), but importing that module from here would
 * pull `node:sqlite` into every plugin load of a Host that may never open an index.
 * The value is therefore repeated, and `test/host-wiring.test.mjs` asserts it equals
 * `KB_PARSER_VERSION`: drift fails a test instead of minting citations that name a
 * parser nobody used.
 */
export const KB_CITATION_PARSER_VERSION = 1;

/** The `reason` an automatic knowledge call carries, so the audit line names it. */
const KB_SEARCH_REASON = 'knowledge base tool';
const KB_READ_REASON = 'knowledge base read';

/**
 * How much body a local/provider read may *retrieve* before `kb_read` cuts it.
 *
 * The tool's own hard top, deliberately not the caller's default: the cut has to
 * happen once, in `finishRead`, which is the only layer that also knows the
 * document's full length (`totalChars`). Cutting here would make a 6 000-character
 * request look like a 6 000-character document (`truncated: false`) — the real field
 * bug where a 110 255-character workbook reported `textLength: 60000`.
 */
const KB_READ_FETCH_MAX_CHARS = 120_000;

/** The local index pass's default page size (`src/kb/index-store.mjs` caps at 200). */
/** 命中随带的正文字符数：足够回答“这份文档说了什么”，又不至于把上下文塞满。 */
const KB_SEARCH_PREVIEW_CHARS = 800;
const KB_INDEX_DEFAULT_LIMIT = 20;

/**
 * How many documents one `kb_index` call admits when the caller names no `chunk`.
 *
 * The crawl is bounded on purpose: filling an index means walking a whole space and
 * downloading every text file in it (hundreds of provider requests for a small
 * corpus, thousands for a large one). A single tool call has to be short enough to
 * finish inside a turn, so it advances by a *chunk* and says whether another call
 * will add more. `src/kb/index-service.mjs` makes that resumable by treating the
 * count already in the index as the budget's baseline (`progress().documents`), so
 * repeated calls walk forward instead of re-counting the same prefix.
 *
 * The command surface (`/kb index`) uses a smaller chunk: a human waits for it, and
 * an interrupted crawl is only worth its cost if the result comes back soon enough
 * to try again.
 */
const KB_INDEX_DEFAULT_CHUNK = 120;
const KB_INDEX_COMMAND_CHUNK = 50;

/** The service's own scan ceilings (`KNOWLEDGE_LIMITS`), applied where the walk starts. */
/**
 * Hard ceiling on `kb_index`'s directory recursion.
 *
 * 6 was chosen when the walk budget (500 page requests) always ran out first, so the cap
 * never bound. With the request ceiling raised, the real space turned out to be deeper:
 * the walk now reports `filesSeen: 1681` against 1334 at depth 6, i.e. **347 files live
 * below that level** and were silently invisible to the index. A depth cap that hides
 * files is not a safety limit, it is a correctness bug — the schema's default stays 6
 * (so callers see the documented behaviour) and this only raises what a caller may ask for.
 */
const KB_MAX_DEPTH = 40;
const KB_MAX_ITEMS_PER_ROOT = 2_000;
const KB_MAX_ROOTS = 4;

/**
 * How many `documentId → address` rows one install remembers.
 *
 * The register is what makes `kb_read({documentId, mode:'latest'})` a *Host* read
 * instead of a guess: a model only ever receives a `documentId`, while the address
 * (root kind, group, folder, drive parent) is what the service needs. It is bounded
 * and FIFO because it is a cache of what this process handed out, never a store.
 *
 * The bound is load-bearing rather than cosmetic: a long-running Host must not grow a
 * map from every document it ever searched. An id that was **evicted** and an id that
 * was **never handed out** are deliberately indistinguishable to a reader — both fall
 * through the same lookup and raise the same named `KB_READ_LATEST_UNAVAILABLE`, so a
 * cache miss can never be mistaken for "this document does not exist" or, worse, read
 * as an authorized read of whatever address happened to be there.
 */
export const KB_DOCUMENT_ADDRESS_LIMIT = 2_000;

/** The byte ceiling one leased artifact is read with before it is decoded. */
const KB_ARTIFACT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Extensions whose bytes are *text*.
 *
 * A body is fetched as a file, so the text of a body is only available when the file
 * itself is a text document. Anything else (PDF, Office, images) has no parser in
 * this package, and pretending otherwise would feed a model binary noise —
 * `KB_READ_EMPTY` is the honest answer, exactly as `src/kb/tools-impl.mjs` documents
 * for a body that cannot be returned.
 *
 * **This is a user-visible capability boundary, not a bug, and the docs must say so**:
 * clicking a PDF/Office hit still opens the file through the auth-required open route,
 * but `kb_read` cannot return its *text* until an extraction layer exists. A reader
 * who expects the body will otherwise read `KB_READ_EMPTY` as "the file is empty".
 * Adding a format here without a real extractor would be the lie this comment exists
 * to prevent; the list grows only with a parser that earns its entry.
 */
const KB_TEXT_ARTIFACT_EXTENSIONS = Object.freeze([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'json', 'yaml', 'yml',
  'xml', 'html', 'htm', 'sql', 'ini', 'conf', 'properties',
]);

/** The hex spelling of an md5 this package will pin in a citation. */
const KB_MD5 = /^[a-f\d]{32}$/iu;

/** A one-line bounded string, or `undefined` (`tools-impl`'s rule, locally repeated). */
function kbTextOf(value, max = 512) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > max) return undefined;
  if (/[\u0000-\u001f\u007f]/u.test(text)) return undefined;
  return text;
}

/** A provider id that may arrive as a number, normalized to its text form. */
function kbIdOf(value, max = 512) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return kbTextOf(value, max);
}

/**
 * Every Grant a knowledge call may run under: enabled, `knowledge.read`-scoped, and
 * declaring at least one root. Nothing else is a candidate — a Grant with no root
 * authorizes no document, and an unreadable store is "no candidate", never "all".
 */
function knowledgeGrantsOf(service) {
  let listed;
  try {
    listed = typeof service?.grants?.list === 'function' ? service.grants.list() : [];
  } catch {
    return [];
  }
  if (!Array.isArray(listed)) return [];
  return listed.filter((grant) => isObjectLike(grant)
    && grant.enabled === true
    && knowledgeRootsFromGrant(grant).length > 0);
}

/** The Grant a citation or a remembered address names, or `null`. */
function knowledgeGrantOf(service, grantId) {
  const id = kbTextOf(grantId, 200);
  if (id === undefined) return null;
  try {
    const grant = typeof service?.grants?.get === 'function' ? service.grants.get(id) : null;
    return isObjectLike(grant) ? grant : null;
  } catch {
    return null;
  }
}

/**
 * The provider whose account can name the spaces a knowledge root points at.
 *
 * Names come from the space-list plane, so the lookup needs a provider. The order is
 * deliberate: the Grant that authorizes a cloud-disk root already names the provider
 * the search runs under, so it wins; the connected bot is the fallback for a Host
 * whose picker is being read *before* anything was granted (there is then nothing to
 * name yet, but a refresh is still harmless and warms the cache for the first pick).
 *
 * `undefined` means "no provider to ask" — the caller then skips the lookup instead of
 * inventing one, because a wrong provider would label spaces with another account's
 * names.
 */
function knowledgeProviderIdOf(service) {
  try {
    const listed = typeof service?.grants?.list === 'function' ? service.grants.list() : [];
    for (const grant of Array.isArray(listed) ? listed : []) {
      if (!isObjectLike(grant) || grant.enabled !== true) continue;
      if (typeof grant.providerId !== 'string' || grant.providerId === '') continue;
      if (knowledgeRootsFromGrant(grant).some((root) => root.resource?.kind === 'group-disk')) {
        return grant.providerId;
      }
    }
  } catch {
    // A damaged Grant store is not a provider source; fall through to the connection.
  }
  try {
    const bots = service?.status?.()?.connection?.bots;
    if (Array.isArray(bots)) {
      const ready = bots.find((bot) => bot?.ready === true && typeof bot.providerId === 'string' && bot.providerId);
      if (ready !== undefined) return ready.providerId;
      const first = bots.find((bot) => typeof bot?.providerId === 'string' && bot.providerId);
      if (first !== undefined) return first.providerId;
    }
  } catch {
    // No connected bot: nothing to name.
  }
  return undefined;
}

/**
 * The call context every knowledge operation runs under.
 *
 * One helper for the two places that need it (the tool bodies and the explicit
 * crawl) so a Grant is always stated the same way: `callerId`/`grantId` as a
 * `service` actor and a fresh `requestId`, never anything read from the model.
 */
function callContextFor(grant, reason) {
  return createCallContext({
    auth: { kind: 'service', callerId: String(grant.callerId), grantId: String(grant.grantId) },
    requestId: randomUUID(),
    reason,
  });
}

/**
 * The group ids this Host may see, as the local search filter reads them.
 *
 * `src/kb/tools-impl.mjs` drops every hit whose claimed `groupId` is not in this
 * list, because the provider's `parentId` does not converge (`p0-search-endpoint.md`
 * §3-Q3) and a search therefore returns other spaces' file names. The list is derived
 * from the *Grant roots* rather than from a name-based allowlist: a root is the only
 * thing the service itself authorizes, and every group-scoped root carries the id the
 * hits will claim. `group-disk` is the live plane; an IM `group-space` root
 * contributes its `groupId` for the same reason — dropping it would make every hit of
 * a granted IM space unreadable while the service happily searched it.
 *
 * **This is not an oversight, and the scope of the set is the point**: what the filter
 * asks is "which `groupId`s are *authorized*", never "which spaces are `group-disk`".
 * Reading it as the latter (the live plane only) is exactly the bug above — a granted
 * IM group space would then have every hit dropped locally while the provider kept
 * returning them, which reads as "no evidence" instead of "you are not allowed".
 * A grant that authorizes a group declares it in its root; that root is the only
 * admissible source for this set, so a name-based allowlist must never replace it.
 */
function authorizedGroupIdsOf(grants) {
  const ids = [];
  for (const grant of grants) {
    for (const root of knowledgeRootsFromGrant(grant)) {
      const groupId = root.resource?.groupId;
      if (groupId === undefined || groupId === null) continue;
      const text = String(groupId).trim();
      if (text && !ids.includes(text)) ids.push(text);
    }
  }
  return ids;
}

/**
 * The address of one search hit, as far as this Host can prove it.
 *
 * Everything comes from the hit itself plus the Grant root that produced it; nothing
 * is inferred from a file name. `null` means "this hit cannot be re-located later",
 * and such a hit is not remembered — it is still returned, because searching works
 * without reading.
 */
function addressOfHit(raw, grant) {
  if (!isObjectLike(raw)) return null;
  const documentId = kbIdOf(raw.documentId) ?? kbIdOf(raw.appFileId) ?? kbIdOf(raw.fileId) ?? kbIdOf(raw.id);
  const rootId = kbIdOf(raw.rootId) ?? kbIdOf(raw.resource?.rootId);
  if (documentId === undefined || rootId === undefined) return null;
  const roots = knowledgeRootsFromGrant(grant);
  const root = roots.find((candidate) => candidate.rootId === rootId);
  const kind = kbIdOf(raw.kind) ?? kbIdOf(raw.resource?.kind) ?? kbIdOf(root?.resource?.kind);
  if (kind === undefined) return null;
  const groupId = kbIdOf(raw.groupId)
    ?? kbIdOf(raw.resource?.groupId)
    ?? kbIdOf(root?.resource?.groupId)
    // `citation.mjs` requires `groupId` on *every* payload; `-2` is the provider's own
    // spelling of "no group space" and the documented sentinel for a drive citation.
    ?? (kind === 'drive-root' ? '-2' : undefined);
  const dirId = kbIdOf(raw.dirId) ?? kbIdOf(raw.resource?.dirId) ?? kbIdOf(root?.resource?.dirId);
  const parentId = kbIdOf(raw.parentId);
  const rootUsn = kbIdOf(raw.rootUsn);
  // A body hit carries its revision as `revision` (the index's stored form), while a
  // provider hit carries `fileMd5`/`version`. Both name the same facts, and a citation
  // cannot be minted without one of them, so both spellings are read here.
  const md5 = kbTextOf(raw.fileMd5, 128) ?? kbTextOf(raw.revision?.md5, 128);
  const version = raw.version ?? raw.revision?.version;
  return Object.freeze({
    documentId,
    rootId,
    kind,
    ...(kbTextOf(grant?.grantId, 200) === undefined ? {} : { grantId: kbTextOf(grant?.grantId, 200) }),
    ...(groupId === undefined ? {} : { groupId }),
    ...(dirId === undefined ? {} : { dirId }),
    ...(parentId === undefined ? {} : { parentId }),
    ...(rootUsn === undefined ? {} : { rootUsn }),
    ...(md5 !== undefined && KB_MD5.test(md5) ? { md5 } : {}),
    ...(version === undefined || version === null || version === '' ? {} : { version }),
  });
}

/**
 * The revision a citation pins: always the parser version, plus whichever version
 * facts the hit actually carries. A hit with neither `md5` nor `version` is refused by
 * the minter (`CITATION_INVALID_PAYLOAD`) rather than signed into an unverifiable
 * token — an unversioned citation cannot be re-proved against fresh metadata.
 */
function revisionForMint(address) {
  const revision = { parserVersion: KB_CITATION_PARSER_VERSION };
  if (address.md5 !== undefined) revision.md5 = address.md5;
  if (address.version !== undefined) revision.version = address.version;
  return revision;
}

/**
 * The resource reference `knowledge.read` takes for one remembered address.
 *
 * The kinds are the ones each service arm accepts (`group-file`, `group-disk-file`,
 * `drive-file`); passing the *root* kind would make the arm refuse a document the
 * search had just returned.
 */
function referenceOfAddress(address) {
  if (address.kind === 'drive-root') {
    return {
      kind: 'drive-file',
      id: address.documentId,
      ...(address.parentId === undefined ? {} : { parentId: address.parentId }),
    };
  }
  if (address.kind === 'group-disk') {
    return {
      kind: 'group-disk-file',
      id: address.documentId,
      ...(address.groupId === undefined ? {} : { groupId: address.groupId }),
      ...(address.dirId === undefined ? {} : { dirId: address.dirId }),
      diskType: 2,
    };
  }
  return {
    kind: 'group-file',
    id: address.documentId,
    ...(address.groupId === undefined ? {} : { groupId: address.groupId }),
    ...(address.dirId === undefined ? {} : { dirId: address.dirId }),
  };
}

/** The text of a leased artifact, or `''` when the file carries no readable text. */
async function textOfArtifact(artifact, maxChars) {
  const path = kbTextOf(artifact?.path, 4_096);
  if (path === undefined) return '';
  const extension = extname(path).slice(1).toLowerCase();
  if (!KB_TEXT_ARTIFACT_EXTENSIONS.includes(extension)) return '';
  const requested = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : KB_READ_FETCH_MAX_CHARS;
  const bytes = Math.min(Math.max(requested * 4, 64 * 1024), KB_ARTIFACT_MAX_BYTES);
  let handle;
  try {
    handle = await openFile(path, 'r');
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    // A NUL byte in the first page is the signature of a binary file that merely
    // *claims* a text extension; returning it would put noise in a prompt.
    return text.includes('\u0000') ? '' : text;
  } catch {
    return '';
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}

/**
 * One `knowledge.read` envelope as the body shape `createKbRead` consumes.
 *
 * `knowledge.read` answers with fresh *metadata* plus a leased, hash-checked local
 * artifact — never with a text body — so the mapping is stated once here: the head
 * comes from the metadata and the text from the artifact when the artifact is text.
 * No text is not an error to invent; `tools-impl` turns an empty body into the named
 * `KB_READ_EMPTY` refusal, which is the truth about a PDF this package cannot parse.
 */
async function bodyFromEnvelope(envelope, maxChars) {
  const data = isObjectLike(envelope?.data) ? envelope.data : {};
  const metadata = isObjectLike(data.metadata) ? data.metadata : {};
  const body = {};
  const title = kbTextOf(metadata.fileName) ?? kbTextOf(metadata.name);
  if (title !== undefined) body.title = title;
  const path = kbTextOf(data.parentPath, 1_024)
    ?? kbTextOf(metadata.parentPath, 1_024)
    ?? kbTextOf(metadata.filePath, 1_024);
  if (path !== undefined) body.path = path;
  const revision = {};
  const md5 = kbTextOf(metadata.fileMd5, 128);
  if (md5 !== undefined && KB_MD5.test(md5)) revision.md5 = md5;
  if (metadata.version !== undefined && metadata.version !== null) revision.version = metadata.version;
  if (Object.keys(revision).length > 0) {
    revision.parserVersion = KB_CITATION_PARSER_VERSION;
    body.revision = revision;
  }
  // `data.text` is honoured first so a Host that learns to extract text in-process
  // does not have to change this function; today only the artifact path produces it.
  const text = typeof data.text === 'string' ? data.text : await textOfArtifact(data.artifact, maxChars);
  if (text) body.text = text;
  return body;
}

/**
 * The one root-crawl caller every explicit crawl in this package goes through.
 *
 * `kb_index` (through `installKbTools`), the `/kb index` command and the full sync
 * (`kbIndexFull` and the weekly timer) all fill an index the same way, and the crawl's
 * arguments are the one thing that must not be spelled twice: `mode:'full'` and
 * `force:true` are the same instruction in two spellings, `paths` and `rootIds` narrow
 * two different axes, and a second copy of this forwarding is how one surface would
 * start crawling something another surface refuses.
 *
 * Nothing here runs at load: it only builds the caller.
 *
 * @param {object} options
 * @param {object} [options.ctx] the Cordis context (`ingestGrantedRoots` reads it for
 *   the published transport)
 * @param {object} options.service the cloud facade
 * @param {object} [options.config] plugin config
 * @param {object} [options.env] environment fallback
 * @param {string|null} [options.dataDir] the plugin data directory
 * @param {() => number} [options.now] injected clock
 * @returns {(input: {rootIds?: string[], selection?: string[], chunk?: number,
 *   paths?: string[], mode?: 'incremental'|'full', force?: boolean}) => Promise<object>}
 */
export function createKbRootIndexer({
  ctx = null,
  service,
  config = null,
  env = process.env,
  dataDir = null,
  now = Date.now,
} = {}) {
  return async function runIndex({ rootIds, selection, chunk, paths, mode, force } = {}) {
    return ingestGrantedRoots({
      ctx,
      service,
      config,
      env,
      dataDir,
      now,
      ...(Array.isArray(rootIds) ? { rootIds } : {}),
      ...(Array.isArray(selection) && selection.length > 0 ? { selection } : {}),
      ...(Number.isSafeInteger(chunk) ? { chunk } : {}),
      // `paths` is the file-level narrowing and `rootIds` the space-level one: both are
      // forwarded, because `kb_index` may legitimately send both and the crawl resolves
      // the paths *inside* the union rather than dropping one of the two.
      ...(Array.isArray(paths) && paths.length > 0 ? { paths } : {}),
      ...(mode === 'full' ? { mode: 'full' } : {}),
      ...(force === true ? { force: true } : {}),
    });
  };
}

/**
 * Install `kb_search` / `kb_read` on a Cordis context — the three layers, wired.
 *
 * Until this existed the plugin had *every* knowledge capability except a way for a
 * model to reach it: `ctx.tools.register` had no caller, `createKbSearch`'s injected
 * `readLatest` had no producer, and `mintKnowledgeCitation` was tree-shaken out of the
 * build. This function is that one wiring point, exported so the Host install and a
 * unit test cannot drift apart.
 *
 * @param {object} options
 * @param {object} options.ctx the Cordis context (`tools`, optionally `agents`, `on`)
 * @param {object} options.service the cloud facade (`knowledge`, `grants`, `account`)
 * @param {object} [options.config] plugin config (`citationSecret`, download limits)
 * @param {object} [options.env] environment fallback for the citation secret
 * @param {object} [options.logger] host logger; every refusal is logged by code only
 * @param {() => number} [options.now] injected clock
 * @param {string|null} [options.dataDir] the plugin data directory; the local index
 *   lives under `<dataDir>/kb-index/`. Omitted, the local pass answers the named
 *   `KB_INDEX_UNAVAILABLE` and the tool still serves its metadata hits
 * @param {{ stateOf: (session: object) => object }|null} [options.projectionHandle]
 *   the registered `/kb` projection; without it the switch reads *closed*
 * @param {(input: object) => Promise<object>} [options.readLatest] a caller that owns
 *   the `documentId → latest body` resolver; omitted means the service-backed one
 * @param {(input: object) => Promise<object>} [options.indexer] the one root-crawl
 *   caller (see {@link createKbRootIndexer}). Omitted, this install builds its own;
 *   the Host passes the instance it also uses for the full sync, so the `kb_index`
 *   tool and the full crawl cannot drift apart in the arguments they forward.
 * @returns {object} `{ registered, names, definitions, gate, readLatest, mintStatus, dispose }`
 */
export function installKbTools({
  ctx,
  service,
  config = null,
  env = process.env,
  logger = null,
  now = Date.now,
  dataDir = null,
  projectionHandle = null,
  readLatest: readLatestOverride,
  indexer: indexerOverride,
} = {}) {
  const log = isObjectLike(logger) ? logger : null;
  const settings = readConfig(config);
  const warn = (message, detail) => {
    try {
      log?.warn?.(message, detail);
    } catch {
      // A logging sink must never decide whether a tool is registered.
    }
  };
  const unavailable = (reason) => Object.freeze({
    registered: false,
    reason,
    names: Object.freeze([]),
    definitions: Object.freeze([]),
    dispose: () => undefined,
  });

  /**
   * The operation used when the cloud client is absent: it throws a **named** error
   * instead of letting the tool disappear. The model then reads
   * `ecpan-cloud-transport-unavailable`, which says what is missing, rather than
   * `UNKNOWN_TOOL`, which says nothing.
   */
  const cloudClientDownOperation = (operation) => async () => {
    const error = new Error(
      `The cloud client is not connected; kb_${operation} needs the Ecpan connector (ecpanClient).`,
    );
    error.code = 'ecpan-cloud-transport-unavailable';
    error.name = 'CloudError';
    error.reason = 'ecpan-client-not-connected';
    throw error;
  };

  // Injected or looked up (see `serviceOf`): a Host whose context does not expose
  // `tools` as a property still publishes the registry through `ctx.get('tools')`,
  // and reading only the property is how the model ended up with no knowledge tools
  // at all while every test double said otherwise.
  const tools = serviceOf(ctx, 'tools');
  if (!tools || typeof tools.register !== 'function') {
    // Not an error: a CLI context or a bare test double has no tool registry, and the
    // rest of the plugin must still load (the rule the open route follows too).
    return unavailable('tools-unavailable');
  }

  // Bound at the seam, never detached: `service.account` is a class method and a
  // bare reference would lose its `this` (a drive read would then fail as
  // "actor unresolved" instead of reading as the signed-in account).
  const searchOperation = typeof service?.knowledge?.search === 'function'
    ? (call, input) => service.knowledge.search(call, input)
    : cloudClientDownOperation('search');
  const readOperation = typeof service?.knowledge?.read === 'function'
    ? (call, input) => service.knowledge.read(call, input)
    : cloudClientDownOperation('read');
  const accountOperation = typeof service?.account === 'function'
    ? (options) => service.account(options)
    : null;
  if (searchOperation === null || readOperation === null) {
    // **仍然注册**，但调用时具名失败。
    //
    // 2026-12-17 实测教训：云空间客户端没连上时 `service` 不存在，原实现直接
    // `return unavailable('knowledge-unavailable')`——结果是模型看到的不是"工具报错"，
    // 而是**工具凭空消失**，排查时完全看不出是这个插件少了个前置连接。
    //
    // 现在的契约：入口先给（模型能发现它、能读到描述），调用时说清楚缺什么。
    // 这与"插件不因可选兄弟缺失而不加载"是同一条原则的两层。
    warn('[ecpan-cloud] the cloud client is not connected; kb_search/kb_read stay registered and will fail with ecpan-cloud-transport-unavailable until it is');
  }

  if (settings.citationDownloadHosts === null) {
    // The same statement the open route makes: without an exact host allowlist the
    // service refuses every download, so a body read is *closed*, not open.
    warn('[ecpan-cloud] no citation download host allowlist configured; every kb_read body fetch will be refused',
      'ECPAN_CITATION_DOWNLOAD_HOSTS');
  }

  /** The switch, as the Session projection reports it; anything unreadable is closed. */
  function switchOf(session) {
    if (!isObjectLike(projectionHandle) || typeof projectionHandle.stateOf !== 'function') return false;
    return readKbEnabled({ session, projectionHandle });
  }

  /**
   * The `/kb spaces` scope of one Session, as `tools-impl` takes it.
   *
   * `undefined` means "no narrowing" — the documented behaviour for an empty scope.
   * A projection that cannot be read answers `undefined` too, and that is *not* a
   * widening in practice: the same unreadable projection already reads as a closed
   * switch, so the gate refuses the call before this value is ever consulted. What
   * this function must never do is turn "the scope is unreadable" into a fabricated
   * selection, because a fabricated scope is a search the user did not ask for.
   */
  function selectionOf(session) {
    if (!isObjectLike(projectionHandle) || typeof projectionHandle.stateOf !== 'function') return undefined;
    try {
      const state = readKbEnabled({ session, projectionHandle });
      const spaces = Array.isArray(state.spaces) ? state.spaces : [];
      return spaces.length > 0 ? spaces : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The scope of the Session a tool call runs for.
   *
   * `createKbSearch`/`createKbIndex` hand over their frozen call context, and the one
   * field this needs is `session` — the Agent's own Session, never an id the model
   * supplied.
   */
  function selectionForContext(context) {
    return selectionOf(isObjectLike(context) ? context.session : undefined);
  }

  function callFor(grant, reason) {
    return callContextFor(grant, reason);
  }

  function downloadOptions() {
    return {
      allowedHosts: settings.citationDownloadHosts ?? [],
      ...(settings.citationMaxBytes === null ? {} : { maxBytes: settings.citationMaxBytes }),
    };
  }

  /**
   * The signed-in subject a personal-drive read must be stated as.
   *
   * `evaluateCloudAccess` requires `actor === cloudSubject` for the personal space, and
   * the connection derives that subject from the identity the connector verified — so
   * it is read from the live account, never from config (a config editor could
   * otherwise read files as somebody else).
   */
  async function runtimeSubject(providerId) {
    if (accountOperation === null) return null;
    try {
      const account = await accountOperation({ providerId });
      const subject = account?.cloudSubject;
      return typeof subject === 'string' && subject ? subject : null;
    } catch {
      return null;
    }
  }

  /* ------------------------------- R5: one mint per hit, for the card only */

  const minted = { minted: 0, skipped: Object.create(null) };

  /** Remember one named mint refusal; the search itself still succeeds. */
  function noteSkipped(code) {
    const named = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code) ? code : 'KB_MINT_FAILED';
    minted.skipped[named] = (minted.skipped[named] ?? 0) + 1;
  }

  /** A key the deployment really chose, or `null` with the refusal recorded. */
  function citationKey() {
    try {
      return requireCitationSecret({ config: settings, env });
    } catch (error) {
      noteSkipped(error?.code);
      return null;
    }
  }

  /**
   * Attach a `citationId` to one hit — for the card, never for the model.
   *
   * `src/kb/tools-impl.mjs` keeps `citationId` in the hit and `kbModelView` strips it
   * from `render()`, so putting it here is what makes the UI's precise reference work
   * while the model keeps only a `documentId`. A mint refusal degrades *this hit* (no
   * token, so the card renders plain text) and never the search: a key-less deployment
   * still answers, it just cannot sign.
   */
  function withCitation(raw, address, grant, key) {
    if (key === null) return raw;
    let citationId;
    try {
      citationId = mintKnowledgeCitation({
        hit: {
          documentId: address.documentId,
          revision: revisionForMint(address),
          rootId: address.rootId,
          kind: address.kind,
          ...(address.groupId === undefined ? {} : { groupId: address.groupId }),
          ...(address.dirId === undefined ? {} : { dirId: address.dirId }),
          ...(address.parentId === undefined ? {} : { parentId: address.parentId }),
          ...(address.rootUsn === undefined ? {} : { rootUsn: address.rootUsn }),
        },
        secret: key.secret,
        secretSource: key.source,
        context: {
          providerId: grant.providerId,
          accountEpoch: grant.accountEpoch,
          grantId: grant.grantId,
        },
        now,
      }).citationId;
    } catch (error) {
      noteSkipped(error?.code);
      return raw;
    }
    minted.minted += 1;
    return { ...raw, citationId };
  }

  /* ---------------------------- R13: what this process handed to a reader */

  /** `documentId → address`, bounded FIFO: what this process handed out. */
  const addresses = new Map();

  function remember(address) {
    if (addresses.has(address.documentId)) addresses.delete(address.documentId);
    addresses.set(address.documentId, address);
    while (addresses.size > KB_DOCUMENT_ADDRESS_LIMIT) {
      const oldest = addresses.keys().next().value;
      if (oldest === undefined) break;
      addresses.delete(oldest);
    }
  }

  /**
   * `kb_read`'s `documentId` + `mode:"latest"` resolver.
   *
   * A citation is revision-level and may be old by design; `mode:'latest'` means
   * "re-locate the current version", so this reads *without* a citation and lets the
   * service re-run its own Grant / epoch / ancestry / revision checks. A document this
   * process never handed out is not one this Host can authorize — that is
   * `KB_READ_LATEST_UNAVAILABLE`, named, never a best effort.
   */
  async function readLatestDefault({ documentId, rootId, maxChars } = {}) {
    const id = kbIdOf(documentId);
    // Local mirror first. A document the walk already extracted has its text on disk,
    // and the provider read is the slow path that could also come back empty: the
    // field case (an .xlsx with 215 indexed chunks) answered "该引用没有可返回的正文",
    // so the model downloaded the workbook and opened it with Python instead.
    if (id !== undefined) {
      const local = await localBodyOf(id, KB_READ_FETCH_MAX_CHARS);
      if (local !== undefined) return local;
    }
    const address = id === undefined ? undefined : addresses.get(id);
    if (address === undefined) {
      throw new KbToolImplError(KB_READ_LATEST_UNAVAILABLE, 'document-not-in-address-register');
    }
    const requestedRoot = kbIdOf(rootId);
    if (requestedRoot !== undefined && requestedRoot !== address.rootId) {
      throw new KbToolImplError('SCOPE_NOT_GRANTED', 'document-root-mismatch');
    }
    const grant = knowledgeGrantOf(service, address.grantId);
    if (grant === null || grant.enabled !== true) {
      throw new KbToolImplError('SCOPE_NOT_GRANTED', 'document-grant-unavailable');
    }
    const actor = address.kind === 'drive-root' ? await runtimeSubject(grant.providerId) : null;
    if (address.kind === 'drive-root' && actor === null) {
      throw new KbToolImplError('SCOPE_NOT_GRANTED', 'document-actor-unresolved');
    }
    const envelope = await readOperation(callFor(grant, KB_READ_REASON), {
      providerId: grant.providerId,
      rootId: address.rootId,
      resource: referenceOfAddress(address),
      ...(actor === null ? {} : { actor }),
      // `rootUsn` is not a resource-reference field (`contract/resource-ref.mjs`
      // rejects it), and a citation is exactly what this read does not present, so
      // the drive address has to travel beside the reference — without it the
      // vendored `drive.info` refuses a personal-drive read.
      ...(address.rootUsn === undefined ? {} : { rootUsn: address.rootUsn }),
      download: downloadOptions(),
    });
    return bodyFromEnvelope(envelope, KB_READ_FETCH_MAX_CHARS);
  }

  /**
   * The stored body of `documentId` from whichever local index holds it.
   *
   * `undefined` means "not indexed here", which is the caller's cue to fall back to the
   * provider. A read that throws is also absent, not fatal: the provider path still runs.
   */
  async function localBodyOf(documentId, maxChars) {
    for (const grant of knowledgeGrantsOf(service)) {
      for (const root of knowledgeRootsFromGrant(grant)) {
        if (root.resource?.kind !== 'group-disk') continue;
        let opened;
        try {
          opened = await indexServiceFor({ grant, root });
        } catch {
          continue;
        }
        if (typeof opened.bodyFor !== 'function') continue;
        let body;
        try {
          body = opened.bodyFor(documentId, maxChars);
        } catch {
          continue;
        }
        if (body === undefined) continue;
        return body;
      }
    }
    return undefined;
  }

  const readLatest = typeof readLatestOverride === 'function' ? readLatestOverride : readLatestDefault;

  /* ---------------------------------------------------------- the two bodies */

  /**
   * Fan one `kb_search` out over the Grants this Host may read.
   *
   * `knowledge.search` resolves exactly one Grant (its roots are the Grant's), so a
   * Host whose reader may see two spaces must ask twice. The merge below is the same
   * fold `service.#combineKnowledge` performs for one Grant: items concatenated, scan
   * counts summed, and `complete` only ever *downgraded* — a failed root or an
   * unknown-completeness space never reads as `true`.
   */
  async function searchKnowledge({ query, rootIds, selection, maxDepth, maxItemsPerRoot }) {
    const grants = knowledgeGrantsOf(service);
    const requested = Array.isArray(rootIds) ? new Set(rootIds) : null;
    // The session scope is a **hard** narrowing that the model cannot widen: it is
    // applied to the Grant roots before the model's own `rootIds` request is even
    // looked at, so "search everything" is impossible while a scope is set.
    const scoped = Array.isArray(selection) && selection.length > 0 ? new Set(selection) : null;
    const covered = new Set();
    const hits = [];
    const roots = [];
    const failures = [];
    const key = citationKey();
    let scannedCount = 0;
    let anyUnknown = false;
    let anyIncomplete = false;
    let answered = 0;
    let firstError;

    for (const grant of grants) {
      const available = knowledgeRootsFromGrant(grant)
        .filter((root) => scoped === null || scoped.has(root.rootId));
      for (const root of available) covered.add(root.rootId);
      const selected = requested === null
        ? available
        : available.filter((root) => requested.has(root.rootId));
      if (selected.length === 0) continue;
      // A Grant may declare more roots than one scan accepts, and a caller cannot
      // raise the service ceiling from here.
      const callRootIds = selected.slice(0, KB_MAX_ROOTS).map((root) => root.rootId);
      try {
        const envelope = await searchOperation(callFor(grant, KB_SEARCH_REASON), {
          providerId: grant.providerId,
          rootIds: callRootIds,
          query,
          // The pass that owns the walk owns the clamp (`tools-impl` forwards these,
          // it does not apply them), so the service ceiling is applied exactly here.
          ...(Number.isSafeInteger(maxDepth) ? { maxDepth: Math.min(maxDepth, KB_MAX_DEPTH) } : {}),
          ...(Number.isSafeInteger(maxItemsPerRoot)
            ? { maxItemsPerRoot: Math.min(maxItemsPerRoot, KB_MAX_ITEMS_PER_ROOT) }
            : {}),
        });
        answered += 1;
        const items = Array.isArray(envelope?.data?.items) ? envelope.data.items : [];
        for (const raw of items) {
          const address = addressOfHit(raw, grant);
          if (address === null) {
            hits.push(raw);
            continue;
          }
          remember(address);
          hits.push(withCitation(raw, address, grant, key));
        }
        for (const rootId of callRootIds) if (!roots.includes(rootId)) roots.push(rootId);
        if (Number.isSafeInteger(envelope?.coverage?.scannedCount)) {
          scannedCount += envelope.coverage.scannedCount;
        }
        if (envelope?.coverage?.complete === false) anyIncomplete = true;
        else if (envelope?.coverage?.complete === 'unknown') anyUnknown = true;
      } catch (error) {
        // One failing space must not hide the others' hits (the service makes the
        // same call for its own roots); the failure is reported as a coverage fact.
        anyIncomplete = true;
        failures.push(typeof error?.code === 'string' ? error.code : 'UPSTREAM_REJECTED');
        firstError ??= error;
      }
    }

    // A scope that no enabled Grant covers means **nothing was searched**. Returning an
    // empty hit list would read as "the corpus has no answer", and falling back to every
    // authorized root would silently widen a permission the user narrowed on purpose.
    // Both are wrong, so the call refuses by name.
    if (scoped !== null && covered.size === 0) {
      // The details name **only** the roots the user selected and the Grants no longer
      // cover. That set is derived from the session scope, never from the Grant store,
      // so the refusal cannot disclose a space the caller was never allowed to know:
      // every id here was already written into this Session's log by a validated
      // `/kb spaces`, and the model may legitimately explain "this space is gone".
      throw new KbToolImplError(KB_SELECTION_UNAVAILABLE, 'selection-not-authorized', {
        unavailableRoots: Object.freeze([...scoped].filter((rootId) => !covered.has(rootId))),
      });
    }
    if (answered === 0 && firstError !== undefined) throw firstError;
    const complete = anyIncomplete ? false : (anyUnknown ? 'unknown' : true);
    return {
      hits,
      roots,
      coverage: {
        complete,
        scannedCount,
        ...(failures.length === 0 ? {} : { failures }),
      },
    };
  }

  /* ------------------ the local full-text pass, wired to the index (R15b) */

  /**
   * One open index service per space: opened by the first search that needs it and
   * closed by `dispose`. Keyed by the space key the service itself derives, so two
   * Grants that authorize the same space share one index and one SQLite handle.
   */
  const indexServices = new Map();

  /**
   * The named "no local index" refusal.
   *
   * `createKbSearch` catches exactly this and reports narrowed recall, so an empty
   * result can never claim that a corpus was consulted — the "green but never ran"
   * shape this wiring exists to remove. It is thrown when the Host has no data
   * directory, when no granted space has been indexed yet, or when an index cannot
   * be opened; never for "the corpus says no" (that is `[]` from a real search).
   */
  function indexUnavailable(reason) {
    const error = new Error('The local knowledge index is not available on this Host.');
    error.name = 'KbIndexServiceError';
    error.code = 'KB_INDEX_UNAVAILABLE';
    error.reason = reason;
    return error;
  }

  /**
   * `src/kb/index-service.mjs` is loaded on demand, not at plugin load.
   *
   * It imports `node:sqlite`; a Host whose Sessions never ask a knowledge question
   * must not pay for that (the same reason `KB_CITATION_PARSER_VERSION` is repeated
   * instead of imported above). The first `kb_search` is what loads it — and even
   * then only to *open* an index that already exists.
   */
  async function localIndexModule() {
    if (typeof dataDir !== 'string' || dataDir.trim() === '') throw indexUnavailable('data-dir-unknown');
    return import('./kb/index-service.mjs');
  }

  /**
   * The index service of one granted root, constructed lazily and cached by key.
   *
   * Construction alone opens nothing: the space key needs the four isolation axes,
   * and a missing one is `KB_INDEX_SPACE_KEY_INCOMPLETE` rather than a default (a
   * default would merge two accounts' corpora into one file).
   */
  async function indexServiceFor({ grant, root }) {
    const account = accountOperation === null ? null : await accountOperation({ providerId: grant.providerId });
    const cloudSubject = typeof account?.cloudSubject === 'string' && account.cloudSubject !== ''
      ? account.cloudSubject
      : undefined;
    const module = await localIndexModule();
    const opened = await module.openKnowledgeIndexForRoot({
      root,
      dataDir,
      space: { providerId: grant.providerId, cloudSubject, accountEpoch: grant.accountEpoch },
      now,
    });
    const existing = indexServices.get(opened.spaceKey);
    if (existing !== undefined) {
      // Two Grants over one space: the second service is construction-only, so
      // closing it costs nothing and keeps one handle per space.
      opened.close();
      return existing;
    }
    indexServices.set(opened.spaceKey, opened);
    return opened;
  }

  /**
   * The local full-text pass.
   *
   * Only cloud-disk group spaces are indexed (the crawl and the extractor are that
   * plane's), and only the roots this Host's Grants authorize — a requested
   * `rootIds` narrows that set but can never widen it. A space that has never been
   * crawled is *skipped*, and if no space could be consulted at all the pass throws
   * {@link indexUnavailable}: one missing space narrows recall, no space at all is
   * not a search. `ingestKnowledgeRootOnce` below is what fills the index; this
   * function never starts a crawl (a search must not fire hundreds of requests).
   *
   * ## A body hit must become readable
   * The local pass is the only producer of hits for a document the provider's *name*
   * search does not return — which is exactly the corpus this whole index exists for.
   * `kb_read({documentId, mode:'latest'})` is answered from the `addresses` register,
   * and only `searchKnowledge`'s metadata loop used to write to it, so a body-only
   * hit was findable and then permanently unopenable (`KB_READ_LATEST_UNAVAILABLE`).
   * The address is remembered here for the same reason it is remembered there: the
   * Host may only read a document it has itself handed out, and the index hit carries
   * the address (root, space, folder) the crawl stored it under.
   *
   * @param {{rootIds?: string[], selection?: string[], query: string, limit?: number}} input
   * @returns {Promise<object[]>} local hits, `createKbSearch`'s `readIndex` shape
   */
  async function readIndex({ rootIds, selection, query, limit = KB_INDEX_DEFAULT_LIMIT } = {}) {
    const requested = Array.isArray(rootIds) && rootIds.length > 0
      ? new Set(rootIds.map((rootId) => String(rootId)))
      : null;
    // The local mirror is narrowed by the same session scope as the metadata pass:
    // an index row for a space the user unchecked must not resurface as a body hit.
    const scoped = Array.isArray(selection) && selection.length > 0
      ? new Set(selection.map((rootId) => String(rootId)))
      : null;
    const effective = scoped === null
      ? requested
      : requested === null
        ? scoped
        : new Set([...requested].filter((rootId) => scoped.has(rootId)));
    const hits = [];
    let answered = 0;
    let firstError = null;
    // The same minter the metadata pass uses, read lazily: a body-only answer still
    // has to be citable (without a `citationId` the Client card has no open route and
    // `kb_read(citationId)` cannot name the document), but a pass that produced no
    // address-able hit must not record a mint-skip of its own.
    let key;
    let keyRead = false;
    const mintKey = () => {
      if (!keyRead) {
        keyRead = true;
        key = citationKey();
      }
      return key;
    };
    for (const grant of knowledgeGrantsOf(service)) {
      for (const root of knowledgeRootsFromGrant(grant)) {
        if (root.resource?.kind !== 'group-disk') continue;
        if (effective !== null && !effective.has(root.rootId)) continue;
        let opened;
        try {
          opened = await indexServiceFor({ grant, root });
        } catch (error) {
          firstError ??= error;
          continue;
        }
        try {
          const found = await opened.search({
            query,
            limit,
            ...(effective === null ? {} : { rootIds: [...effective] }),
          });
          answered += 1;
          for (const hit of found) {
            // Registration, not decoration: without this row `kb_read` refuses the
            // hit it just showed the model. A hit whose address cannot be built is
            // still returned (searching works without reading), exactly as an
            // unaddressable metadata hit is.
            const address = addressOfHit(hit, grant);
            if (address !== null) remember(address);
            const cited = address === null ? hit : withCitation(hit, address, grant, mintKey());
            // A short body preview rides along with the hit: most questions are answered
            // from a few hundred characters, and every omitted `kb_read` is a whole model
            // step (~20 s each in the field) that no longer has to happen. A hit that
            // already carries a **query-located** snippet (`index-service.mjs`) keeps it:
            // the head preview is the fallback for a body the locator could not resolve,
            // not a replacement for a window that actually contains the match.
            if (typeof cited.snippet === 'string' && cited.snippet !== '') {
              hits.push(cited);
              continue;
            }
            const preview = typeof opened.bodyFor === 'function'
              ? (() => { try { return opened.bodyFor(cited.documentId, KB_SEARCH_PREVIEW_CHARS); } catch { return undefined; } })()
              : undefined;
            if (preview !== undefined && typeof preview.text === 'string' && preview.text !== '') {
              hits.push({ ...cited, snippet: preview.text, snippetTruncated: preview.truncated === true });
            } else {
              hits.push(cited);
            }
          }
        } catch (error) {
          firstError ??= error;
        }
      }
    }
    if (answered === 0) throw firstError ?? indexUnavailable('no-indexed-root');
    return hits;
  }

  /** The citation path: decode → parserVersion → local verdict → fetch. */
  async function readKnowledge({ citationId, payload }) {
    const grant = knowledgeGrantOf(service, payload?.grantId);
    if (grant === null) throw new KbToolImplError('SCOPE_NOT_GRANTED', 'citation-grant-unavailable');
    const actor = String(payload?.kind ?? '').startsWith('drive-')
      ? await runtimeSubject(grant.providerId)
      : null;
    const envelope = await readOperation(callFor(grant, KB_READ_REASON), {
      providerId: grant.providerId,
      rootId: payload?.rootId,
      citationId,
      ...(actor === null ? {} : { actor }),
      download: downloadOptions(),
    });
    return bodyFromEnvelope(envelope, KB_READ_FETCH_MAX_CHARS);
  }

  /**
   * The cheap authorization re-check `createKbRead` runs before any fetch.
   *
   * It answers only what the Host's own stores can answer (Grant present, enabled, this
   * provider, this account epoch, this scope, this root). The authoritative half — live
   * epoch, ancestor chain, fresh revision, provider addressing — is the service's
   * four-step re-verification inside `knowledge.read`, which a caller cannot skip;
   * re-implementing it here would be a second authorizer to keep in agreement, so it is
   * deliberately not attempted.
   */
  function citationVerdict({ payload } = {}) {
    if (!isObjectLike(payload)) return { ok: false, code: 'CITATION_MALFORMED' };
    const grant = knowledgeGrantOf(service, payload.grantId);
    if (grant === null) return { ok: false, code: 'GRANT_NOT_FOUND' };
    if (grant.enabled !== true) return { ok: false, code: 'GRANT_DISABLED' };
    if (String(grant.providerId) !== String(payload.providerId)) {
      return { ok: false, code: 'GRANT_PROVIDER_MISMATCH' };
    }
    if (grant.accountEpoch !== undefined && grant.accountEpoch !== null
      && String(grant.accountEpoch) !== String(payload.accountEpoch)) {
      return { ok: false, code: 'ACCOUNT_MISMATCH' };
    }
    if (!Array.isArray(grant.scopes) || !grant.scopes.includes('knowledge.read')) {
      return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    }
    const root = knowledgeRootsFromGrant(grant).find((candidate) => candidate.rootId === payload.rootId);
    if (root === undefined) return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    // The root's `dirId` is the start of an authorized subtree while a hit's `dirId` is
    // the folder it was found in, so only the group axis is compared here — the subtree
    // proof belongs to the service that fetches the bytes.
    if (root.resource?.groupId !== undefined && payload.groupId !== undefined && payload.groupId !== null
      && String(root.resource.groupId) !== String(payload.groupId)) {
      return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    }
    return { ok: true };
  }

  /** `decodeCitation` with the Host's key, as `createKbRead` expects to call it. */
  function decode({ token, now: clock, secret }) {
    const key = typeof secret === 'string' && secret
      ? secret
      : settings.citationSecret ?? (isObjectLike(env) ? env.ECPAN_CITATION_SECRET : undefined);
    if (typeof key !== 'string' || key.length === 0) {
      // A citation cannot exist without a key, so "no key" is a decode refusal carrying
      // the citation layer's own code instead of a TypeError from inside it.
      return { ok: false, code: 'CITATION_SECRET_TOO_WEAK', reason: 'citation-secret-absent' };
    }
    return decodeCitation({ token, secret: key, now: clock ?? now });
  }

  // The one crawl entry point this install owns. `installKbTools` normally builds it
  // here, but the Host also needs it for the full sync (`kbIndexFull` + the weekly
  // timer), and two separately written call sites would be two places for the crawl's
  // arguments to drift apart. `indexer` lets the install hand in the instance it
  // already built; a direct caller (a test, a composed Host) keeps the local one.
  const runIndex = typeof indexer === 'function'
    ? indexer
    : createKbRootIndexer({
      ctx, service, config: settings, env, dataDir, now,
    });

  const indexBody = createKbIndex({ runIndex, rootsFor: selectionForContext, now });

  // 本会话"最近一次检索词"的唯一存放处：`kb_search` 写完，`kb_read` 拿它当自动锚点
  // （`kb_read({ query })` 在真机上模型从不传，见 tools-impl.mjs 的 createSearchAnchorLog）。
  // 存的是 Session 对象（WeakMap），所以会话结束即释放，不需要清理逻辑。
  const searchAnchors = createSearchAnchorLog();

  const searchBody = createKbSearch({
    searchKnowledge,
    readIndex,
    authorizedGroupIds: () => authorizedGroupIdsOf(knowledgeGrantsOf(service)),
    rootsFor: selectionForContext,
    recordSearch: searchAnchors.record,
    now,
  });
  const readBody = createKbRead({
    readKnowledge,
    decode,
    verdict: citationVerdict,
    readLatest,
    recentQueryOf: searchAnchors.recentQueryOf,
    now,
  });

  /* ------------------------------------------------ R12: the registrations */

  const definitions = createKbToolDefinitions({
    search: searchBody,
    read: readBody,
    index: indexBody,
    // A definition may only carry a static hint (the kernel projects it per
    // registration), and `rootsHint` swallows a throwing probe.
    describeRoots: () => knowledgeGrantsOf(service)
      .flatMap((grant) => knowledgeRootsFromGrant(grant).map((root) => root.rootId)),
    isEnabledForSession: switchOf,
  });

  const toolDisposers = [];
  const names = [];
  try {
    for (const definition of definitions) {
      const disposeTool = tools.register(definition);
      if (typeof disposeTool !== 'function') {
        throw new TypeError(`tools.register(${definition.name}) must return a disposer`);
      }
      toolDisposers.push(disposeTool);
      names.push(definition.name);
    }
  } catch (error) {
    // A half-registered pair is a schema the model can call but the switch never
    // gated: undo what landed and report the failure once, by code.
    for (const disposeTool of toolDisposers.reverse()) {
      try {
        disposeTool();
      } catch {
        // The registration failure is the one worth reporting.
      }
    }
    warn('[ecpan-cloud] the knowledge tools were NOT registered', error?.code ?? error?.message);
    return unavailable('tools-registration-failed');
  }

  /* ------------------------------- the three-layer gate, on the four sources */

  const agentService = serviceOf(ctx, 'agents');
  const agentRegistry = agentService !== null && typeof agentService.list === 'function'
    ? agentService
    : undefined;

  const gate = createKbToolGate({
    readEnabled: switchOf,
    registries: { agents: agentRegistry },
  });

  const unsubscribers = [];
  const listen = (eventName, listener) => {
    if (typeof ctx.on !== 'function') return;
    try {
      // `global: true` is load-bearing: an Agent's events are dispatched with that
      // Agent's own scope carrier, so a listener on this plugin's fiber would never see
      // them (the same reason `state.mjs` registers its `session/event` feed globally).
      const unsubscribe = ctx.on(eventName, listener, { global: true });
      if (typeof unsubscribe === 'function') unsubscribers.push(unsubscribe);
    } catch (error) {
      warn(`[ecpan-cloud] could not listen for ${eventName}`, error?.code ?? error?.message);
    }
  };

  listen('agent/created', (payload) => {
    try {
      gate.applyTo(payload?.agent);
    } catch (error) {
      // `agent/created` is dispatched serially: a throw here would fail the Agent's
      // creation, and a knowledge switch is not worth a Session that never opens.
      warn('[ecpan-cloud] the KB gate could not be applied to a new Agent', error?.code ?? error?.message);
    }
  });
  listen('agent/disposed', (payload) => {
    try {
      gate.forget(payload?.agent);
    } catch (error) {
      warn('[ecpan-cloud] the KB gate could not release a disposed Agent', error?.code ?? error?.message);
    }
  });
  listen('session/event', (session, event) => {
    try {
      gate.onSessionEvent(session, event);
    } catch (error) {
      warn('[ecpan-cloud] the KB gate could not follow a Session event', error?.code ?? error?.message);
    }
  });

  // Agents that already existed when this plugin loaded: waiting for the next
  // `agent/created` would leave every running Session unrestricted.
  try {
    if (isObjectLike(agentRegistry) || Array.isArray(agentRegistry)) {
      syncExistingAgents({ gate, agents: agentRegistry });
    }
  } catch (error) {
    warn('[ecpan-cloud] the KB gate could not cover the existing Agents', error?.code ?? error?.message);
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const unsubscribe of unsubscribers.reverse()) {
      try {
        unsubscribe();
      } catch {
        // A closed Host has already dropped its event table.
      }
    }
    try {
      gate.disposeAll();
    } catch {
      // Disposing a gate twice is not a reason to skip closing the stores.
    }
    // The index handles are this install's own resources: a reload that left a
    // SQLite file open would keep a lock on the next install's index.
    for (const opened of indexServices.values()) {
      try {
        opened.close();
      } catch {
        // A handle that is already gone needs no second failure.
      }
    }
    indexServices.clear();
    for (const disposeTool of toolDisposers.reverse()) {
      try {
        disposeTool();
      } catch {
        // ditto
      }
    }
  };

  return Object.freeze({
    registered: true,
    names: Object.freeze(names),
    definitions,
    gate,
    readLatest,
    /** Per-code mint accounting, so a missing `citationId` is never a mystery. */
    mintStatus: () => Object.freeze({
      minted: minted.minted,
      skipped: Object.freeze({ ...minted.skipped }),
    }),
    dispose,
  });
}

/**
 * The Grant root an explicit crawl may run under.
 *
 * Authorization is the Grant's, never the argument's: a caller may name a root id
 * (`group-disk-<groupId>[-<dirId>]`), a bare group id (`750780`), or an object
 * carrying either, and the crawl uses the matching **Grant root** — so a directory-
 * scoped Grant stays directory-scoped no matter what the caller typed. A root no
 * enabled Grant covers is `KB_INGEST_ROOT_NOT_GRANTED`; nothing is guessed from the
 * signed-in account.
 *
 * ## One stated `dirId` is honoured, and only one
 * A root may also name a `resource.dirId`: that is how `kb_index({ paths })` starts a
 * crawl *at the folder a document lives in* instead of re-walking the space. It is
 * not a widening of the Grant and not a caller-controlled address:
 *
 * - the id is never a tool argument — it is the `dirId` the local index stored for a
 *   document **this same root** already indexed, so the walker's own listing produced
 *   it inside this Grant's subtree;
 * - `rootId` is not derived from it (`rootId` stays the Grant root, which is what the
 *   space key, the read and the write are all keyed on), so the same index file is
 *   read and written either way;
 * - every file the narrowed walk then tries to read still goes through
 *   `knowledge.read` under the Grant, which re-verifies the ancestry on the provider
 *   side.
 *
 * A stated `dirId` on a *no-root-match* path is ignored (it can only narrow a root
 * that was found), and an absent one leaves the Grant root exactly as it was.
 *
 * @returns {{grant: object, root: {rootId: string, resource: object}, groupId: string|undefined}}
 */
function grantedRootFor(service, root, module) {
  if (root === undefined || root === null) {
    throw new module.KbIndexServiceError('KB_INGEST_CRAWLER_UNAVAILABLE', 'missing-root');
  }
  const bare = typeof root === 'string' || typeof root === 'number';
  const text = bare ? String(root) : '';
  // A bare string may be either spelling: a numeric group id, or a full root id
  // (`group-disk-<groupId>[-<dirId>]`). The first is a group, the second a stated root.
  const bareGroup = bare && /^[0-9]{1,32}$/u.test(text) ? text : undefined;
  const statedRootId = bare
    ? (bareGroup === undefined ? (text === '' ? undefined : text) : undefined)
    : (isObjectLike(root) ? kbIdOf(root.rootId) : undefined);
  const statedGroupId = isObjectLike(root)
    ? (kbIdOf(root.resource?.groupId) ?? kbIdOf(root.groupId) ?? (typeof root.resource?.id === 'string' ? kbIdOf(root.resource.id) : undefined))
    : undefined;
  const fromRootId = typeof statedRootId === 'string' ? /^group-disk-([0-9]{1,32})(?:-|$)/u.exec(statedRootId)?.[1] : undefined;
  // Every documented spelling has to reach `wantedGroup`: an object's groupId, a group
  // parsed out of a full root id, and the bare numeric group id itself. Missing the
  // third one made `{ root: '750780' }` answer KB_INGEST_ROOT_NOT_GRANTED while the
  // equivalent `{ root: { groupId: '750780' } }` was accepted.
  const wantedGroup = statedGroupId ?? fromRootId ?? bareGroup;

  for (const grant of knowledgeGrantsOf(service)) {
    for (const entry of knowledgeRootsFromGrant(grant)) {
      if (entry.resource?.kind !== 'group-disk') continue;
      const groupId = kbIdOf(entry.resource.groupId);
      const matchesRoot = typeof statedRootId === 'string' && entry.rootId === statedRootId;
      const matchesGroup = wantedGroup !== undefined && groupId === wantedGroup;
      if (matchesRoot || (statedRootId === undefined && matchesGroup)) {
        const statedDirId = isObjectLike(root) ? kbIdOf(root.resource?.dirId ?? root.dirId) : undefined;
        return {
          grant,
          root: statedDirId === undefined
            ? entry
            : Object.freeze({
              ...entry,
              resource: Object.freeze({
                ...(isObjectLike(entry.resource) ? entry.resource : {}),
                dirId: statedDirId,
              }),
            }),
          groupId,
        };
      }
    }
  }
  throw new module.KbIndexServiceError('KB_INGEST_ROOT_NOT_GRANTED', 'root-not-in-any-grant');
}

/**
 * A stable upper-snake code for a refusal, or `UNKNOWN`.
 *
 * The crawl's own errors carry `code` (`KB_INGEST_*`, `KB_INDEX_*`, the service's
 * `CloudError` codes); anything else is reported by class name so a command answer
 * never becomes an empty "failed".
 */
function errorCodeOf(error) {
  if (typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.code)) return error.code;
  const name = typeof error?.name === 'string' ? error.name : '';
  if (/^[A-Z][A-Za-z0-9]{1,63}$/u.test(name)) return name;
  return 'UNKNOWN';
}

/** Bytes as a short human string: a command's answer is read at a glance. */
function formatBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * One `/kb index` answer, stated in the terms the crawl itself reported.
 *
 * The numbers are `src/kb/ingest.mjs`'s own: `documents` counts documents accounted
 * for (freshly indexed **and** already unchanged), so "本次处理 N 个文档，其中未变 M"
 * is the honest reading of a resumable pass rather than a download count. A
 * truncated pass says so and says what to do about it: silently reporting a partial
 * corpus as done is the failure this line exists to prevent.
 */
function formatIndexSummary(results) {
  const lines = [];
  let continues = false;
  for (const entry of results) {
    const result = entry.result;
    if (result.truncated === true) continues = true;
    const parts = [
      `本次处理 ${result.documents} 个文档`,
      `其中未变 ${result.skipped?.unchanged ?? 0}`,
      `共见 ${result.filesSeen} 个文件`,
      `读 ${formatBytes(result.bytesRead)}`,
    ];
    if (result.truncated === true) parts.push(`未扫完（${result.stopReason ?? 'truncated'}）`);
    if (Array.isArray(result.failures) && result.failures.length > 0) {
      // The codes, not the count: "失败 3" leaves the operator guessing whether the
      // transport is down or three attachments are PDFs.
      const codes = [...new Set(result.failures.map((failure) => failure.code))];
      parts.push(`失败 ${result.failures.length}（${codes.join('/')}）`);
    }
    lines.push(`${entry.rootId}：${parts.join('，')}`);
  }
  if (continues) lines.push('还有未入库的文件：再执行一次 /kb index 继续。');
  return lines.join('\n');
}

/** Whether any granted root is on the plane this package can crawl at all. */
function hasIndexableRoot(service) {
  return knowledgeGrantsOf(service).some((grant) => knowledgeRootsFromGrant(grant)
    .some((root) => root.resource?.kind === 'group-disk'));
}

/**
 * 本 Host 能不能把二进制附件变成正文；能就给出三条挂钩，不能就返回 `null`。
 *
 * 三条挂钩是 `ingestKnowledgeRoot` 的三个注入点，缺一不可：
 * - `extract`：文本走内置纯 JS，其余交给外部 Python 桥；
 * - `admit`：**读之前**的判定。没有它，docx 会在下载前就被当成"不是文本"跳过；
 * - `readLimitOf`：读入上限。用文本的 2 MiB 去读一个 docx，解出来只会是损坏的 zip。
 *
 * 探测只做一次并缓存（桥的扩展名表只在包内容变化时才变），否则每份文件都要起一个解释器
 * 只为问同一句话。找不到解释器时返回 `null`，调用方保持原行为（二进制文件如实计入
 * `skipped.unsupported`），而不是把它们变成 1226 条失败。
 */
let extractionPlanCache = null;
/** 最近一次探测的结论，给诊断文件看（只含状态与错误码，不含任何语料）。 */
let lastProbe = null;

async function buildExtractionPlan({ env = process.env, dataDir = null } = {}) {
  const pythonPath = resolvePythonPath({ env });
  if (typeof pythonPath !== 'string' || pythonPath === '') return null;
  if (extractionPlanCache === null || extractionPlanCache.pythonPath !== pythonPath) {
    extractionPlanCache = {
      pythonPath,
      probe: createExtensionProbe({ pythonPath, onFailure: (failure) => { lastProbe = failure; } }),
      extensions: null,
    };
  }
  if (extractionPlanCache.extensions === null) {
    const probed = await extractionPlanCache.probe();
    // 探测只作参考：空表不等于这台机器没有能力（子进程环境差异踩过两次），准入用随包
    // 常量。探测成功时用它的结果，因为它能发现"某个模块被删掉了"。
    extractionPlanCache.extensions = probed.length > 0 ? probed : PACKAGED_EXTRACTOR_EXTENSIONS;
    extractionPlanCache.source = probed.length > 0 ? 'probe' : 'packaged';
  }
  const extensions = extractionPlanCache.extensions ?? [];
  if (extensions.length === 0) return null;
  // 桥必须真实存在：探测为空（拿不到清单）时上面已经退回随包常量，但如果连桥文件都
  // 找不到，启用它只会把整类文件变成"提取器失败"。这里显式挡住。
  if (!existsSync(defaultBridgePath())) return null;
  const external = createExternalExtractor({
    pythonPath,
    extensions,
    // 临时目录落在数据目录下：宿主进程的 TEMP 不保证可写，而这里已经被证明可写。
    ...(typeof dataDir === 'string' && dataDir.trim() !== ''
      ? { tempRoot: join(dataDir.trim(), 'tmp') }
      : {}),
  });
  if (external === null) return null;
  const externalSet = new Set(extensions);
  return Object.freeze({
    extract: async (input) => (isIndexableName(input?.name) ? extractText(input) : external(input)),
    admit: (item) => {
      if (isIndexableName(item?.name)) return true;
      const extension = extensionOf(item?.name);
      return typeof extension === 'string' && externalSet.has(extension.toLowerCase());
    },
    readLimitOf: (item) => (isIndexableName(item?.name)
      ? KB_EXTRACT_LIMITS.maxTextBytes
      : EXTERNAL_EXTRACT_LIMITS.maxInputBytes),
  });
}

/**
 * The result shape of a root that was never crawled: all zeros and one stable code.
 *
 * `truncated: false` is true — the run did not stop early, it never started — so
 * `continues` stays false and the failure is visible in `failures` rather than as a
 * promise of more work.
 */
function uncrawledRootResult(code) {
  return Object.freeze({
    documents: 0,
    filesSeen: 0,
    bytesRead: 0,
    skipped: Object.freeze({ unsupported: 0, tooLarge: 0, unchanged: 0 }),
    truncated: false,
    stopReason: null,
    failures: Object.freeze([Object.freeze({ code })]),
  });
}

/**
 * Resolve `kb_index({ paths })` paths against the local index of each granted root.
 *
 * Returns one crawl per `(rootId, dirId)` group ({@link planPathIngest}'s output),
 * each carrying the file names to re-read and a root whose `resource.dirId` is the
 * directory to start from. The paths are looked up with the index that already
 * exists — this never creates one, because a path the index does not know is a
 * refusal (`KB_INDEX_PATH_UNKNOWN`), not a reason to build a corpus.
 */
async function planRequestedPathCrawls({
  service,
  config = null,
  dataDir = null,
  now = Date.now,
  targets,
  paths,
}) {
  const module = await import('./kb/index-service.mjs');
  const settings = readConfig(config);
  const directory = typeof dataDir === 'string' && dataDir.trim() ? dataDir.trim() : settings.dataDir;
  if (typeof directory !== 'string' || directory === '') {
    throw new module.KbIndexServiceError('KB_INDEX_SERVICE_INVALID_ARGUMENT', 'invalid-data-dir');
  }

  const resolved = [];
  let firstError = null;
  for (const { grant, root } of targets) {
    try {
      const account = typeof service?.account === 'function'
        ? await service.account({ providerId: grant.providerId })
        : null;
      const cloudSubject = typeof account?.cloudSubject === 'string' && account.cloudSubject !== ''
        ? account.cloudSubject
        : undefined;
      // Construction only: `documentsAtPaths` refuses (`KB_INDEX_UNAVAILABLE`) rather
      // than creating the file, so nothing is born here that a search could mistake
      // for "built but empty".
      const opened = await module.openKnowledgeIndexForRoot({
        root,
        dataDir: directory,
        space: {
          providerId: grant.providerId,
          cloudSubject,
          accountEpoch: grant.accountEpoch,
        },
        now,
      });
      let documents;
      try {
        documents = opened.documentsAtPaths(paths);
      } finally {
        opened.close();
      }
      for (const document of documents) resolved.push({ rootId: root.rootId, ...document });
    } catch (error) {
      // One root's index being unavailable must not hide another root's answer: the
      // aggregation below decides whether "nothing resolved" is a bad path or a bad
      // space.
      firstError ??= error;
    }
  }

  const plan = module.planPathIngest({ paths, resolved });
  if (plan.unknown.length > 0) {
    // A root that never opened is not "your paths are wrong": when nothing could be
    // looked up at all and a root failed, that failure is the fact worth reporting.
    if (resolved.length === 0 && firstError !== null) throw firstError;
    throw kbIndexPathsUnknown(plan.unknown);
  }

  const crawls = [];
  for (const entry of plan.plans) {
    const target = entry.rootId === undefined
      ? targets[0]
      : targets.find((candidate) => candidate.root.rootId === entry.rootId);
    if (target === undefined) continue;
    const base = target.root;
    crawls.push({
      // `rootId` stays the Grant root — that is what the space key, the read and the
      // write are keyed on — while `dirId` only aims the walk at one folder.
      root: entry.dirId === undefined
        ? base
        : Object.freeze({
          ...base,
          resource: Object.freeze({
            ...(isObjectLike(base.resource) ? base.resource : {}),
            dirId: entry.dirId,
          }),
        }),
      onlyFileNames: new Set(entry.onlyFileNames),
    });
  }
  return crawls;
}

/**
 * Run one bounded crawl over the granted cloud-disk roots the caller named.
 *
 * This is the single producer both trigger surfaces share (`kb_index` and
 * `/kb index`), so a model and a human act on exactly the same authorization rules:
 *
 * - only roots a Grant already covers are crawled, and a requested `rootIds` may
 *   **narrow** that set but never widen it; a request that matches nothing is a
 *   refusal, never a silent fallback to "crawl everything";
 * - an IM `group-space` root is skipped by design — the crawler and the extractor
 *   are the cloud-disk plane's, and pretending otherwise would index nothing while
 *   reporting success;
 * - one failing root does not cancel the others (the same rule
 *   `searchKnowledge` follows), but every root failing **does** throw, so a caller
 *   cannot mistake "the provider is down" for "nothing new to index".
 *
 * A root that fails while another succeeds is reported **as a crawl result that
 * crawled nothing and says why** (`documents: 0`, one `failures[]` entry carrying the
 * stable code), because that is the shape every consumer of this function reads:
 * `createKbIndex` reduces `failures` to codes and sums the counts, and the `/kb index`
 * text prints them. A second `{ error }` shape would have meant two readers agreeing
 * about one result, which is how a silent zero gets in.
 *
 * ## Two narrowings that are not the same knob
 * `rootIds` narrows *which spaces* may be walked. `paths` narrows *which files*:
 * each path resolves to `(rootId, dirId, title)` through the index that already
 * exists, and the crawl then runs once per directory with `onlyFileNames` set — one
 * page request per folder instead of a full walk. Both may be given, and neither is
 * silently dropped: `paths` decides the documents, `rootIds` still decides the spaces
 * the resolution may look in. `force` re-reads a document the resume probe would call
 * unchanged, which is the only repair path for an index whose stored copy (not its
 * provider revision) is wrong.
 *
 * Exported so a real host, `/kb index` and a test double all share exactly one
 * wiring path: the path-resolution branch below is the only place a `paths`
 * argument can become provider requests, and a second implementation of it in a
 * test would prove nothing about the one that ships.
 *
 * @param {object} options
 * @param {object} options.service the cloud facade
 * @param {string[]} [options.rootIds] roots to crawl; omitted means every granted one
 * @param {number} [options.chunk] documents this run may add (`kb_index`'s bound)
 * @param {string[]} [options.paths] stored display paths to re-index; when given, only
 *   those documents are re-read (grouped by directory) and unresolvable ones are the
 *   named refusal `KB_INDEX_PATH_UNKNOWN`
 * @param {'incremental'|'full'} [options.mode] the run's mode; `'full'` is **backfill**:
 *   re-read only the documents whose readable body is still missing, so repeated calls
 *   advance through a corpus bigger than one run's budget instead of re-reading the
 *   same prefix. It is *not* `force` (see the note on `forced`/`backfilling` below).
 * @param {boolean} [options.force] re-read **every** document, unconditionally — the
 *   rebuild/debug spelling; it wins over `mode:'full'` when both are given.
 * @returns {Promise<{results: readonly {rootId: string, result: object}[]}>}
 */
export async function ingestGrantedRoots({
  ctx = null,
  service,
  config = null,
  env = process.env,
  dataDir = null,
  now = Date.now,
  rootIds,
  selection,
  chunk,
  paths,
  mode,
  force,
} = {}) {
  const requested = Array.isArray(rootIds) && rootIds.length > 0
    ? new Set(rootIds.map((rootId) => String(rootId)))
    : null;
  // The crawl obeys the session scope for the same reason search does: a crawl is the
  // expensive half of the same permission, and indexing a space the user unchecked
  // would put its text into a local index that search must then keep filtering out.
  const scoped = Array.isArray(selection) && selection.length > 0
    ? new Set(selection.map((rootId) => String(rootId)))
    : null;
  const targets = [];
  for (const grant of knowledgeGrantsOf(service)) {
    for (const root of knowledgeRootsFromGrant(grant)) {
      if (root.resource?.kind !== 'group-disk') continue;
      if (requested !== null && !requested.has(root.rootId)) continue;
      if (scoped !== null && !scoped.has(root.rootId)) continue;
      targets.push({ grant, root });
    }
  }
  if (targets.length === 0) {
    // Two different facts, two different answers: "there is no cloud-disk root here"
    // is a deployment shape, "you named a root you are not granted" is a refusal.
    throw new KbToolImplError(
      hasIndexableRoot(service) ? 'SCOPE_NOT_GRANTED' : 'KB_INDEX_ROOT_UNAVAILABLE',
      hasIndexableRoot(service) ? 'requested-roots-not-granted' : 'no-group-disk-root-granted',
    );
  }

  const requestedPaths = [];
  for (const entry of Array.isArray(paths) ? paths : []) {
    const path = typeof entry === 'string' ? entry.trim() : '';
    if (path !== '' && !requestedPaths.includes(path)) requestedPaths.push(path);
  }

  const results = [];
  let firstError = null;
  // `force` and `mode:'full'` are **not** the same instruction any more, and the
  // difference is the whole point of the fix:
  //
  // - `force: true` — re-read everything, unconditionally (a rebuild; debugging);
  // - `mode:'full'` — **backfill**: re-read only the documents whose readable body is
  //   still missing, count the rest as `unchanged`. Spelling it as `force` made every
  //   call re-read the same prefix up to the byte ceiling, so `unchanged` stayed 0 and
  //   the index could never finish (measured: `documents 1799 / bodies 543`, forever).
  //
  // Every surface that crawls comes through here — `kb_index`, `/kb index` and
  // `kbIndexFull` — so this is the one place the meaning is decided.
  const forced = force === true;
  const backfilling = !forced && mode === 'full';
  const crawl = async (root, onlyFileNames) => {
    try {
      const result = await ingestKnowledgeRootOnce({
        ctx,
        service,
        root,
        ...(typeof dataDir === 'string' && dataDir.trim() ? { dataDir } : {}),
        config,
        env,
        now,
        ...(Number.isSafeInteger(chunk) ? { chunk } : {}),
        ...(onlyFileNames === undefined ? {} : { onlyFileNames }),
        ...(forced ? { force: true } : {}),
        ...(backfilling ? { backfill: true } : {}),
      });
      results.push(Object.freeze({ rootId: root.rootId, result }));
    } catch (error) {
      firstError ??= error;
      results.push(Object.freeze({ rootId: root.rootId, result: uncrawledRootResult(errorCodeOf(error)) }));
    }
  };

  if (requestedPaths.length > 0) {
    // Resolved *before* any crawl: an unknown path is a refusal, and a refusal that
    // has already downloaded half a space is not a refusal.
    const crawls = await planRequestedPathCrawls({
      service,
      config,
      dataDir,
      now,
      targets,
      paths: requestedPaths,
    });
    for (const entry of crawls) {
      await crawl(entry.root, entry.onlyFileNames);
    }
  } else {
    for (const { root } of targets) {
      await crawl(root, undefined);
    }
  }

  if (results.length === 0) {
    // Unreachable by construction (every target either crawls or records its failure),
    // and refused rather than returned anyway: `{ results: [] }` reads downstream as
    // "checked, nothing to index", which is the silent zero this file exists to avoid.
    throw new KbToolImplError('KB_INDEX_ROOT_UNAVAILABLE', 'nothing-crawled');
  }
  if (results.every((entry) => entry.result.documents === 0
    && entry.result.filesSeen === 0
    && entry.result.failures.length > 0) && firstError !== null) {
    // Every root failed: a result of zeros and codes would let a caller report
    // "checked, nothing to index" for a provider that never answered.
    throw firstError;
  }
  // 失败分布落盘。
  //
  // 为什么写在这里而不是工具层：`kb_index` 的结果会被 `tools-impl.mjs` 收敛成稳定码，
  // 而**插件行重载不会重新 import 依赖模块**——实测两次都是 `index.mjs` 已经是新的、
  // `tools-impl.mjs` 还是旧的，于是"补了 failureReasons 却没出现"。这个模块会随重载
  // 重新加载，所以把诊断放在这里才拿得到。
  //
  // 只写**去重后的**（文件名, 阶段, 码, 原因），每个组合一条，最多 40 条；不含正文、
  // 不含地址、不含签名。
  if (typeof dataDir === 'string' && dataDir.trim() !== '') {
    try {
      const seen = new Set();
      const rows = [];
      for (const entry of results) {
        for (const failure of entry.result.failures) {
          const key = `${failure?.name ?? ''}|${failure?.stage ?? ''}|${failure?.code ?? ''}|${failure?.reason ?? ''}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (rows.length >= 40) break;
          rows.push({
            name: typeof failure?.name === 'string' ? failure.name : '',
            stage: typeof failure?.stage === 'string' ? failure.stage : '',
            code: typeof failure?.code === 'string' ? failure.code : '',
            reason: typeof failure?.reason === 'string' ? failure.reason : null,
          });
        }
      }
      const { writeFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      await writeFile(join(dataDir, 'kb-ingest-failures.json'), JSON.stringify({
        at: new Date(now()).toISOString(),
        totals: results.map((entry) => ({
          rootId: entry.rootId,
          documents: entry.result.documents,
          filesSeen: entry.result.filesSeen,
          skipped: entry.result.skipped,
          failures: entry.result.failures.length,
        })),
        distinct: rows,
      }, null, 2), 'utf8');
    } catch { /* 诊断失败不能影响抓取结果 */ }
  }
  return Object.freeze({ results: Object.freeze(results) });
}

/**
 * One **explicit** crawl of one group space into its local index.
 *
 * ## Why this is not called from `apply`
 * Filling the index means walking a whole space and downloading every text file in
 * it — measured in hundreds of provider requests. A plugin that did that at load
 * (or on the first search) would be spending the user's account, quota and time
 * without ever being asked, and the failure mode is invisible: a slow Host that
 * looks like a broken one. So the crawl is an explicit act (`ingestKnowledgeRootOnce`
 * is exported for an operator command, a scheduled warm-up or a Host action), while
 * `kb_search` only ever *opens* an index that already exists.
 *
 * ## What it returns
 * `src/kb/ingest.mjs`'s own result, verbatim: `{ documents, filesSeen, bytesRead,
 * skipped, truncated, stopReason, failures }`. Nothing is re-shaped here — the
 * counts a caller sees are the counts the pipeline reported.
 *
 * The index handle is closed before this resolves: the file lives under
 * `<dataDir>/kb-index/`, so the lazily-opened handle of the next `kb_search` reads
 * exactly what this crawl wrote, with nothing held open in between.
 *
 * @param {object} options
 * @param {object} [options.ctx] the Cordis context the caller owns (accepted so a
 *   Host can hand its own context through; this function does not read it)
 * @param {object} options.service the cloud facade (`knowledge`, `grants`, `account`, `transport`)
 * @param {string|number|object} options.root the granted group space: a root id, a
 *   group id, `{ groupId, startParentId }`, or a Grant root `{ rootId, resource }`
 * @param {string} [options.dataDir] defaults to the configured data directory
 * @param {{maxFiles?: number, maxBytes?: number, maxDepth?: number}} [options.limits]
 * @param {Set<string>} [options.onlyFileNames] read only these file display names
 *   inside the crawled root; omitted means every file (`kb_index({ paths })` narrows
 *   through this after resolving each path to a directory)
 * @param {boolean} [options.force] skip the resume probe and force the write through
 *   the store's no-op path (an unconditional re-read)
 * @param {boolean} [options.backfill] re-read only the documents whose readable body is
 *   still missing; a document that has one is counted `unchanged` and not re-read
 *   (`mode:"full"`, and what `kbIndexFull` means)
 * @param {number} [options.chunk] documents this run may add **beyond what the index
 *   already holds** (`src/kb/index-service.mjs` derives the budget's baseline from
 *   `progress().documents`). This is what makes repeated calls walk forward instead
 *   of re-counting the same unchanged prefix forever.
 * @param {object} [options.config] plugin config (`citationDownloadHosts`, `citationMaxBytes`)
 * @param {object} [options.env] environment fallback for the config
 * @param {() => number} [options.now] injected clock
 * @param {AbortSignal} [options.signal] cancels the crawl; an abort throws
 * @param {(body: object) => Promise<object>} [options.fetchGroupList] the page transport, when the caller has one
 * @param {Function} [options.readFile] the byte reader, when the caller has one
 * @param {string|number} [options.createdByUsn] the space creator's USN, when known
 * @returns {Promise<object>} the ingest result (see above)
 */
export async function ingestKnowledgeRootOnce({
  ctx = null,
  service,
  root,
  dataDir,
  limits,
  chunk,
  onlyFileNames,
  force,
  backfill,
  config = null,
  env = process.env,
  now = Date.now,
  signal,
  fetchGroupList: fetchGroupListOverride,
  readFile: readFileOverride,
  createdByUsn,
} = {}) {
  // Loaded here (not at plugin load) for the same reason `readIndex` loads it on
  // demand: `node:sqlite` is only needed by a process that really indexes something.
  const module = await import('./kb/index-service.mjs');
  const settings = readConfig(config);
  const directory = typeof dataDir === 'string' && dataDir.trim() ? dataDir.trim() : settings.dataDir;
  if (typeof directory !== 'string' || directory === '') {
    throw new module.KbIndexServiceError('KB_INDEX_SERVICE_INVALID_ARGUMENT', 'invalid-data-dir');
  }
  const target = grantedRootFor(service, root, module);
  const account = typeof service?.account === 'function'
    ? await service.account({ providerId: target.grant.providerId })
    : null;
  const cloudSubject = typeof account?.cloudSubject === 'string' && account.cloudSubject !== ''
    ? account.cloudSubject
    : undefined;

  // The page transport: what the caller injected, else the cloud-disk listing the
  // service itself uses (`groupDisk.list`). A transport that does not publish that
  // domain is a named refusal, not a silent zero-file crawl.
  let pageTransport = typeof fetchGroupListOverride === 'function' ? fetchGroupListOverride : null;
  if (pageTransport === null) {
    let listOperation = null;
    try {
      listOperation = typeof service?.transport?.fn === 'function' ? service.transport.fn('groupDisk.list') : null;
      if (typeof listOperation !== 'function') {
        // `service.transport` 有两种合法形态：`TransportRegistry`（有 `fn(name)`）与**状态
        // 投影/已发布域对象**（只有 `{ available }` 或 `{ groupDisk: { list } }`，没有 `fn`）。
        // 只认前一种就是原先 `kb_index` 恒报 `missing-fetch-group-list` 的真凶——域一直是好的。
        const published = typeof ctx?.get === 'function' ? ctx.get('ecpanCloudTransport') : undefined;
        const publishedList = published?.groupDisk?.list;
        listOperation = typeof publishedList === 'function' ? (input) => publishedList(input) : null;
      }
    } catch (error) {
      // 这条错误码本身不告诉你哪根线没接（`KB_INGEST_CRAWLER_UNAVAILABLE` 对四种原因
      // 共用）。排障时把**本次判定的形状**写到数据目录里，只含类型与键名、不含任何语料
      // 或地址；写成一个小文件并覆盖，不随调用增长。
      try {
        const transport = typeof ctx?.get === 'function' ? ctx.get('ecpanCloudTransport') : undefined;
        const { writeFile } = await import('node:fs/promises');
        const { join } = await import('node:path');
        await writeFile(join(directory, 'kb-crawler-diagnostic.json'), JSON.stringify({
          at: new Date(now()).toISOString(),
          code: typeof error?.code === 'string' ? error.code : 'unknown',
          reason: typeof error?.reason === 'string' ? error.reason : null,
          serviceHasTransport: typeof service?.transport === 'object' && service?.transport !== null,
          transportServiceType: transport === undefined ? 'undefined' : typeof transport,
          transportKeys: typeof transport === 'object' && transport !== null ? Object.keys(transport) : null,
          groupDiskListType: typeof transport?.groupDisk?.list,
        }, null, 2), 'utf8');
      } catch { /* a diagnostic must never replace the real refusal */ }
      throw new module.KbIndexServiceError(
        'KB_INGEST_CRAWLER_UNAVAILABLE',
        typeof error?.code === 'string' ? error.code : 'group-disk-transport-unavailable',
      );
    }
    if (typeof listOperation !== 'function') {
      // 走到这里说明 `fn` 没有抛错却给了个非函数：把两侧形状都记下来，
      // 否则只看得到 `missing-fetch-group-list` 却不知道 registry 长什么样。
      try {
        const transport = typeof ctx?.get === 'function' ? ctx.get('ecpanCloudTransport') : undefined;
        const { writeFile } = await import('node:fs/promises');
        const { join } = await import('node:path');
        await writeFile(join(directory, 'kb-crawler-diagnostic.json'), JSON.stringify({
          at: new Date(now()).toISOString(),
          code: 'KB_INGEST_CRAWLER_UNAVAILABLE',
          reason: 'missing-fetch-group-list',
          listOperationType: typeof listOperation,
          serviceTransportFnType: typeof service?.transport?.fn,
          transportServiceType: transport === undefined ? 'undefined' : typeof transport,
          transportKeys: typeof transport === 'object' && transport !== null ? Object.keys(transport) : null,
          groupDiskType: typeof transport?.groupDisk,
          groupDiskListType: typeof transport?.groupDisk?.list,
        }, null, 2), 'utf8');
      } catch { /* a diagnostic must never replace the real refusal */ }
      throw new module.KbIndexServiceError('KB_INGEST_CRAWLER_UNAVAILABLE', 'missing-fetch-group-list');
    }
    pageTransport = (body) => listOperation({ providerId: target.grant.providerId, body });
  }

  // The byte reader: `knowledge.read` re-runs its own Grant/epoch/ancestry checks for
  // every file, and hands back a leased artifact path (never the bytes of a 100 MB
  // attachment in memory). `dirId` is the directory the file was listed in, which is
  // what the cloud-disk arm needs to locate it again.
  const download = {
    allowedHosts: settings.citationDownloadHosts ?? [],
    ...(settings.citationMaxBytes === null ? {} : { maxBytes: settings.citationMaxBytes }),
  };
  const readOperation = typeof service?.knowledge?.read === 'function'
    ? (call, input) => service.knowledge.read(call, input)
    : null;
  const readFile = typeof readFileOverride === 'function' ? readFileOverride : async ({ appFileId, dirId }) => {
    if (readOperation === null) {
      throw new module.KbIndexServiceError('KB_INGEST_CRAWLER_UNAVAILABLE', 'missing-knowledge-read');
    }
    const envelope = await readOperation(callContextFor(target.grant, KB_READ_REASON), {
      providerId: target.grant.providerId,
      rootId: target.root.rootId,
      resource: {
        kind: 'group-disk-file',
        id: appFileId,
        ...(target.groupId === undefined ? {} : { groupId: target.groupId }),
        ...(dirId === undefined ? {} : { dirId }),
        diskType: 2,
      },
      download,
    });
    const data = isObjectLike(envelope?.data) ? envelope.data : {};
    const metadata = isObjectLike(data.metadata) ? data.metadata : {};
    const artifactPath = typeof data.artifact?.path === 'string' ? data.artifact.path : undefined;
    return {
      ...(typeof metadata.fileName === 'string' ? { name: metadata.fileName } : {}),
      ...(artifactPath === undefined ? {} : { path: artifactPath }),
      ...(typeof metadata.mimeType === 'string' ? { mimeType: metadata.mimeType } : {}),
      ...(typeof metadata.fileMd5 === 'string' ? { fileMd5: metadata.fileMd5 } : {}),
      ...(metadata.version === undefined || metadata.version === null ? {} : { version: metadata.version }),
    };
  };

  const extraction = await buildExtractionPlan({ env, dataDir: directory });
  const opened = await module.openKnowledgeIndexForRoot({
    root: target.root,
    dataDir: directory,
    space: {
      providerId: target.grant.providerId,
      cloudSubject,
      accountEpoch: target.grant.accountEpoch,
    },
    fetchGroupList: pageTransport,
    ...(createdByUsn === undefined ? {} : { createdByUsn }),
    readFile,
    ...(extraction === null ? {} : extraction),
    ...(limits === undefined ? {} : { limits }),
    now,
    ...(signal === undefined ? {} : { signal }),
  });
  // 爬虫的四种拒绝共用一个错误码，排障时必须知道是哪一条。这里在**调用前**记一份形状：
  // 只含类型与键名，不含语料、地址或文件名；单个小文件，覆盖写。
  try {
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    await writeFile(join(directory, 'kb-crawler-diagnostic.json'), JSON.stringify({
      at: new Date(now()).toISOString(),
      rootId: target.root.rootId ?? null,
      kind: target.kind === undefined ? 'undefined' : target.kind,
      groupId: target.groupId === undefined ? 'undefined' : String(target.groupId),
      fetchGroupListType: typeof pageTransport,
      readFileType: typeof readFile,
      createdByUsn: createdByUsn === undefined ? 'undefined' : 'provided',
      // 二进制正文提取到底有没有启用、卡在哪一步。这是"为什么 unsupported 没下降"的
      // 唯一答案来源：python 找不到 / 桥探测为空 / 都正常。
      extractionPlan: extraction === null ? 'none' : 'active',
      extractionExtensions: extraction === null ? 0 : extractionPlanCache?.extensions?.length ?? 0,
      extractionSource: extractionPlanCache?.source ?? 'none',
      probeFailure: lastProbe === null ? null : `${lastProbe.code}${lastProbe.killed ? '/killed' : ''}`,
      pythonPath: (() => {
        const resolved = resolvePythonPath({ env });
        return typeof resolved === 'string' ? 'found' : 'missing';
      })(),
      envHasDshHome: typeof env?.DSH_HOME === 'string' && env.DSH_HOME !== '',
      envHasDshPython: typeof env?.DSH_PYTHON === 'string' && env.DSH_PYTHON !== '',
    }, null, 2), 'utf8');
  } catch { /* a diagnostic must never replace the real call */ }
  try {
    // `chunk` is handed to `ingest()` (not to the constructor) because that is where
    // the index handle already exists and its `progress()` can be read: the budget's
    // baseline is "what is already in this index", and the service owns that fact.
    // `onlyFileNames` / `force` travel on the same call, for the same reason: they
    // are options of one *run*, not of the space.
    return await opened.ingest({
      ...(Number.isSafeInteger(chunk) ? { chunk } : {}),
      ...(onlyFileNames === undefined ? {} : { onlyFileNames }),
      ...(force === true ? { force: true } : {}),
      ...(backfill === true ? { backfill: true } : {}),
    });
  } finally {
    opened.close();
  }
}

/**
 * The `/kb index [根…]` processor `installKbCommand` dispatches to.
 *
 * Exported, and separate from the install, for one reason: the human surface has to
 * be testable against a granted space. It was not, and the gap hid two defects that
 * a unit-level reading of the wiring could not see —
 *
 * 1. the verb was matched against the whole argument text, so `/kb index <根>` never
 *    reached any processor at all and answered the usage line instead;
 * 2. the processor re-split `rawInput`, which still began with the verb, so a bare
 *    `/kb index` asked for a root literally named `index` and a Host that really had
 *    a granted space answered `SCOPE_NOT_GRANTED` — a refusal that reads as "you are
 *    not allowed" when the truth was "the command parsed itself wrong".
 *
 * `argument` is the text **after** the verb (`state.mjs` splits it), so an empty
 * string means "no narrowing — every granted cloud-disk root", which is what a bare
 * `/kb index` should do.
 *
 * @param {object} options
 * @param {object} options.service the cloud facade
 * @param {object} [options.config] plugin config
 * @param {object} [options.env] environment fallback
 * @param {string|null} [options.dataDir] the plugin data directory
 * @param {() => number} [options.now] injected clock
 * @param {(input: object) => string[]|undefined} [options.selectionFor]
 *   resolves the Session's `/kb spaces` scope for this invocation. The crawl is an
 *   explicit, expensive act; when the knowledge base is narrowed to a few spaces,
 *   `/kb index` must fill *that* scope rather than every authorized root.
 * @returns {(input: {argument?: string}) => Promise<{kind: 'success'|'error', text: string}>}
 */
export function createKbIndexCommand({
  ctx = null,
  service,
  config = null,
  env = process.env,
  dataDir = null,
  now = Date.now,
  selectionFor,
} = {}) {
  if (!isObjectLike(service)) {
    throw new TypeError('createKbIndexCommand requires the cloud facade');
  }
  return async function kbIndexCommand({ invocation, argument } = {}) {
    const text = typeof argument === 'string' ? argument.trim() : '';
    // Extra words narrow the crawl to those roots, exactly as `kb_index`'s `rootIds`
    // does; nothing narrows to "all granted roots". A root the Grants do not cover is
    // refused by `ingestGrantedRoots` rather than silently widened.
    const rootIds = text ? text.split(/\s+/u).filter(Boolean) : undefined;
    let selection;
    if (typeof selectionFor === 'function') {
      try {
        const resolved = selectionFor({ invocation, argument, rootIds });
        if (Array.isArray(resolved) && resolved.length > 0) selection = resolved.map(String);
      } catch {
        // An unreadable scope is not a reason to crawl *more*: the crawl proceeds with
        // the words the user typed and the Grant as the only bound (the behaviour
        // before scopes existed), never with an invented one.
        selection = undefined;
      }
    }
    try {
      const outcome = await ingestGrantedRoots({
        ctx,
        service,
        config,
        env,
        dataDir,
        now,
        ...(rootIds === undefined ? {} : { rootIds }),
        ...(selection === undefined ? {} : { selection }),
        chunk: KB_INDEX_COMMAND_CHUNK,
      });
      return { kind: 'success', text: formatIndexSummary(outcome.results) };
    } catch (error) {
      // A failed crawl settles as an error, so the projection keeps the previous
      // `/kb on|off` value instead of folding this as "the user turned it off".
      return { kind: 'error', text: `索引失败：${errorCodeOf(error)}` };
    }
  };
}

/**
 * Install the service on a Cordis context.
 *
 * Exported so a real host and a test double share exactly one wiring path: there is
 * no "production wiring" and "test wiring" that could drift apart.
 *
 * @param {object} ctx a Cordis-like context
 * @param {object} [options]
 * @param {object} [options.config] plugin config (`dataDir`, `citationSecret`,
 *   `citationDownloadHosts`, `kbWeeklySync`, `watchConnection`, `verifyIdentity`)
 * @param {object} [options.env] environment fallback (`ECPAN_KB_WEEKLY_SYNC`, …)
 * @param {object} [options.timers] the host timing facility (`setInterval` /
 *   `clearInterval`) the weekly full sync is scheduled on; defaults to the globals
 * @param {object} [options.kb] knowledge settings (`projectionHandle`, `spaceTitles`,
 *   `extractDeps` — the latter is a probe-like `{ ensure, status }`; one supplied here
 *   wins over the built-in `kb/extract-deps.mjs` probe, so a composed Host or a test
 *   keeps its own unit)
 * @param {boolean} [options.remote] `false` skips the Remote mount (the plain Host
 *   facade is published instead)
 */
export async function installEcpanCloud(ctx, options = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('installEcpanCloud requires a Cordis-like context with provide()');
  }
  const existing = typeof ctx.get === 'function' ? ctx.get('ecpanCloud') : undefined;
  if (existing) {
    // A second load (HMR, or a duplicate patch row) must not open a second set of
    // stores on the same files: one provider, one writer.
    return Object.freeze({ service: existing, created: false });
  }

  const config = readConfig(options.config);
  const env = options.env ?? process.env;
  const dataDir = config.dataDir ?? defaultCloudDataDir(env);
  const logger = options.logger ?? (typeof ctx.logger === 'function' ? ctx.logger('ecpan-cloud') : ctx.logger) ?? null;
  const now = options.now ?? (() => Date.now());

  const epochStore = new AccountEpochStore({ dataDir, now });
  const configStore = new CloudConfigStore({ dataDir });
  const grantStore = new CloudGrantStore({ dataDir, now });
  const auditLog = new CloudAuditLog({ dataDir, now });

  const ready = Promise.all([
    epochStore.load(),
    configStore.load(),
    grantStore.load(),
    auditLog.load(),
  ]);
  // A damaged store must fail every call, not become an unhandled rejection that
  // takes the host down at startup (`cloud-host.mjs:126-134`).
  ready.catch(() => undefined);

  // Resolve the shared client **per use**, never once here.
  //
  // 这里曾经是 `const client = ctx.get('ecpanClient')`：连接器把 `ecpanClient` 提供给
  // 服务容器是在本插件 apply 之后几百毫秒（冷启动时还要等它自己的 adapter 连上），所以
  // 那一次读取拿到的永远是 `undefined`，之后每一次云调用都报
  // `ecpan-cloud-unavailable / ecpan-client-absent`——服务明明已经在，消费者却记死了
  // "它不存在"。传一个解析器让 `CloudConnection` 每次按对象身份重取即可。
  const resolveClient = () => (typeof ctx.get === 'function' ? ctx.get('ecpanClient') : undefined);
  const connection = new CloudConnection({
    client: resolveClient,
    epochStore,
    verifyIdentity: config.verifyIdentity,
    logger,
  });
  if (!connection.available) {
    // 记一行就够，但措辞必须说清"之后还会重新解析"，否则运维会把它读成永久不可用。
    logger?.warn?.('[ecpan-cloud] ctx.ecpanClient is not published yet; the connector provides it shortly after apply and every call re-resolves it',
      connection.unavailabilityReason);
  }

  const transportProvider = options.transportProvider ?? createEcpanCloudTransportProvider({
    connection,
    logger,
    ...(options.transportOptions ?? {}),
  });
  const publishedTransport = transportProvider.service ?? transportProvider;
  ctx.provide('ecpanCloudTransport', publishedTransport);
  const transport = new TransportRegistry(() => (typeof ctx.get === 'function'
    ? ctx.get('ecpanCloudTransport')
    : undefined));

  const service = createEcpanCloudService({
    connection,
    configStore,
    grantStore,
    auditLog,
    transport,
    ready,
    now,
    logger,
    verifyIdentity: config.verifyIdentity,
    env,
    // One key, two consumers: the service mints/verifies citation tokens with it and
    // the open route verifies the same tokens with it. Passing the configured value
    // here (rather than relying on the env fallback alone) is what keeps a deployment
    // that sets `citationSecret` in its plugin config from minting tokens no route can
    // verify. `null` still means "no key", and both sides then fail closed.
    citationSecret: config.citationSecret ?? undefined,
  });
  // Make the first management status complete (including offline stored
  // providers). A damaged store still remains in the rejected `ready` promise and
  // fails subsequent calls; it must not reject plugin activation itself.
  await ready.catch(() => undefined);

  // ------------------------------------------------ the `/kb` switch (R1)
  // `kbStatus` and the `kb_*` tools must read the *same* Session fold, and that fold
  // only exists once a projection unit is registered. Until now `createKbProjection`
  // had no production caller, so the Remote answered `unready: true` forever and the
  // client pill could never leave "unknown" — the switch was dead in a real Host.
  //
  // Registration is optional on purpose: a Host without `sessionProjections` (a CLI
  // context, a unit test) still loads, and `kbStatus` then answers the documented
  // degraded reading instead of throwing. `register()` returns an awaitable handle
  // (`{ stateOf, readerFor, dispose }`), never a bare object, so it is awaited.
  let kbProjection = null;
  try {
    // The injected property first (that form carries the calling fiber), then the
    // uninjected service lookup: `ecpan-cloud` declares no hard injection, so in a
    // real Host the property read is the one that may fail and the lookup is what
    // still finds the registry. Both reads are guarded separately for that reason.
    let projections;
    try {
      projections = ctx.sessionProjections;
    } catch {
      // Not injected on this context; fall through to the lookup.
    }
    if (!isObjectLike(projections) && typeof ctx.get === 'function') {
      projections = ctx.get('sessionProjections');
    }
    if (isObjectLike(projections) && typeof projections.register === 'function') {
      const registration = projections.register(createKbProjection());
      const handle = typeof registration?.then === 'function' ? await registration : registration;
      if (isObjectLike(handle) && typeof handle.stateOf === 'function') {
        kbProjection = handle;
      } else if (isObjectLike(handle) && typeof handle.dispose === 'function') {
        // Something registered but is not the handle this package reads: release it
        // rather than leak a unit nobody can use.
        await handle.dispose();
      }
    }
  } catch (error) {
    // A projection that cannot register must not take cloud reads down with it; the
    // switch reports itself unready and every other domain keeps working.
    logger?.warn?.('[ecpan-cloud] the KB projection could not be registered; kbStatus will report unready',
      error?.code ?? 'kb-projection-failed');
  }

  // -------------------------------------------- the knowledge-base system prompt
  // `src/kb/prompt.mjs` had **no production caller** until this block: the rules were
  // written, reviewed and unit-tested, but nothing ever registered them, so a model never
  // learned that the corpus is reachable through `kb_search`/`kb_read`. The field evidence
  // is blunt — one question spent 119.8 s on `Get-ChildItem D:\\pi -Recurse` looking for
  // documents the index already held, and the whole turn took 22.5 minutes.
  try {
    const systemPrompt = serviceOf(ctx, 'systemPrompt');
    if (isObjectLike(systemPrompt) && typeof systemPrompt.section === 'function') {
      // Per-session: the section renders only where the switch is on, and reads the same
      // projection the tools gate on, so the prompt cannot advertise a closed corpus.
      const sectionText = createKbSectionText({
        isEnabledForSession: (session) => (isObjectLike(kbProjection)
          ? readKbEnabled({ session, projectionHandle: kbProjection })
          : false),
      });
      ctx.effect(() => systemPrompt.section({
        name: 'ecpan:kb',
        // Between the web-search tool section (2000) and web-fetch (2100): these rules
        // describe how to use the kb_* tools, so they belong with the other tool docs.
        order: 2_050,
        retirement: '知识库已关闭：本会话不再提供 kb_* 工具，其检索规则也不再适用。',
        text: (context) => sectionText({ session: context?.session ?? context?.agent?.session }),
      }), 'ecpan-cloud: kb prompt section');
    }
  } catch (error) {
    // A Host without a system-prompt service still loads; the tools keep working.
    logger?.warn?.('[ecpan-cloud] the knowledge-base prompt section could not be registered',
      error?.code ?? 'kb-prompt-failed');
  }

  // ---------------------------------------- the picker's space names (R1, read face)
  // `kbStatus.authorizedRoots[].title` needs the space **name**, which lives on the
  // space-list plane, not in a Grant. Caching it here (rather than looking it up inside
  // every status read) is what keeps the pill's read local; `./kb/space-titles.mjs`
  // owns the bounded-refresh/never-throw rules.
  const spaceTitles = createSpaceTitleCache({
    listSpaces: async () => {
      const providerId = knowledgeProviderIdOf(service);
      if (providerId === undefined) return [];
      const management = createEcpanCloudManagement(service);
      return management.groupDisksList(providerId);
    },
  });

  // --------------------- the document-extraction dependencies (install-time probe)
  // 用户的意见是「装插件的时候检查依赖全不全，不全就提示去装」。这里就是那一处检查：
  // 依赖清单来自 `scripts/extract/*.py` 的 import（`kb/extract-deps.mjs` 推导），一次
  // `python -c` 批量问完，结果既落日志（稳定码 `kb-extract-deps-missing`）也进
  // `kbStatus.extractDeps`（面板据以显示「解析能力缺失」）。
  //
  // 三个"不做"：不发网络请求、不跑 pip、不在 install 的路径上起进程。实测 Windows 上
  // 一次 `execFile` 的 spawn 同步开销约 30 ms，放在 install 里就是实打实的启动变慢，所以
  // 探测在 install **返回后的第一个 tick** 才启动（见下面的 `extractDepsKick`）。
  // `ensure()` 是单飞缓存：面板读数最多等 `EXTRACT_DEPS_WAIT_MS`，等到了就用，没等到就
  // 如实回答 `ok: null`（不拿"没问题"冒充未测量）。
  const kbOptions = isObjectLike(options.kb) ? options.kb : {};
  const extractDeps = isObjectLike(kbOptions.extractDeps) && typeof kbOptions.extractDeps.ensure === 'function'
    ? kbOptions.extractDeps
    : createExtractDepsProbe({
      // 复用已有的解释器定位顺序（DSH_PYTHON > DSH_HOME 下的运行时），不另写一份。
      pythonPath: () => resolvePythonPath({ env }),
      env,
      logger,
    });

  // ------------------------------------------------ the `/kb` command (R1)
  // `installKbCommand` had **no production caller** until this line: the projection
  // was registered (so `kbStatus` and the gate read a real fold) but nothing ever
  // wrote a `command/run` for it, so the pill's click and every typed `/kb on` would
  // have hit an unknown command. A switch nothing can move is not a switch.
  //
  // The `index` verb is wired here rather than inside `state.mjs` because starting a
  // crawl needs the cloud facade, the data directory and the same authorization
  // rules the tools use; the command handler therefore delegates to the one
  // `ingestGrantedRoots` the `kb_index` tool also calls.
  let kbCommand = null;
  if (isObjectLike(kbProjection)) {
    try {
      // Resolved here rather than read off `ctx` inside the installer: this export
      // declares no `inject`, so `ctx.commands` is absent in a real Host and
      // `ctx.get('commands')` is the only way to reach the registry.
      const commandRegistry = serviceOf(ctx, 'commands');
      const sessionService = serviceOf(ctx, 'sessions');
      kbCommand = await installKbCommand({
        ctx,
        ...(commandRegistry === null ? {} : { commands: commandRegistry }),
        projectionHandle: kbProjection,
        ...(sessionService !== null && typeof sessionService.flush === 'function'
          ? { flush: (session) => sessionService.flush(session) }
          : {}),
        // `/kb spaces` may only narrow to roots a live Grant actually covers. The
        // check runs *inside* the command, so a rejected selection settles as an
        // error and the projection keeps the previous scope — never half-applied.
        authorizeRoots: async ({ rootIds }) => {
          const authorized = new Set();
          for (const grant of knowledgeGrantsOf(service)) {
            for (const root of knowledgeRootsFromGrant(grant)) authorized.add(root.rootId);
          }
          return { rejected: rootIds.filter((rootId) => !authorized.has(rootId)) };
        },
        // The processor is built by its own exported factory so a test can drive the
        // human surface against a Host that really has a granted space — the shape
        // this wiring had while both defects above were invisible.
        index: createKbIndexCommand({
          ctx,
          service,
          config,
          env,
          dataDir,
          now,
          // The crawl follows the same `/kb spaces` scope as a search: one fold, one
          // answer. Read through `readKbEnabled` so an unreadable Session degrades to
          // the pre-scope behaviour instead of an invented selection.
          selectionFor: ({ invocation }) => {
            try {
              const session = invocation?.agent?.session ?? invocation?.session;
              if (!isObjectLike(session) || !isObjectLike(kbProjection)
                || typeof kbProjection.stateOf !== 'function') return undefined;
              const state = readKbEnabled({ session, projectionHandle: kbProjection });
              return state.spaces.length > 0 ? state.spaces : undefined;
            } catch {
              return undefined;
            }
          },
        }),
      });
    } catch (error) {
      logger?.warn?.('[ecpan-cloud] the /kb command could not be registered',
        error?.code ?? 'kb-command-failed');
    }
  }

  let unwatch = () => undefined;
  if (config.watchConnection) {
    try {
      unwatch = connection.watch({
        onReconnect: ({ providerId }) => {
          logger?.info?.(`[ecpan-cloud] the shared connection for ${providerId} was replaced; cached handle dropped`);
          // Space names are read under the account behind that connection; a replaced
          // connection may be a different account, so the names must not outlive it.
          spaceTitles.clear();
        },
      });
    } catch (error) {
      // Watching is an optimisation: a missing subscription must not stop reads.
      logger?.warn?.('[ecpan-cloud] could not watch the shared connection', error?.code ?? 'watch-failed');
    }
  }

  // ------------------------------------------- the one open route (R3)
  // `kb/open.mjs` owns every security decision; this call is what makes the route
  // reachable at all. It fails closed: no citation key, no route. A Host without a
  // WebServer is not an error either — the rest of the plugin must still load.
  let openRoute = null;
  try {
    openRoute = registerKbOpenRoute({
      ctx,
      service,
      config,
      env,
      logger,
      secret: config.citationSecret ?? undefined,
      download: {
        allowedHosts: config.citationDownloadHosts ?? undefined,
        maxBytes: config.citationMaxBytes ?? undefined,
      },
      now,
    });
  } catch (error) {
    logger?.warn?.('[ecpan-cloud] the KB open route could not be registered',
      error?.code ?? 'kb-open-route-failed');
  }

  // ----------------------------------------- the two tools and their gate (R12)
  // Every knowledge capability existed before this call and none of it was
  // reachable: `ctx.tools.register` had no caller, so the model was offered no
  // `kb_search` / `kb_read` schema at all. This is the one place the switch, the
  // search body, the read body and the citation mint are joined, and the disposer
  // it returns is folded into this install's `close()` below.
  let kbTools = null;
  // The one crawl caller: `kb_index`, `/kb index` and the full sync share this
  // instance, so a full run and an incremental run can never disagree about what they
  // forward to `ingestGrantedRoots`.
  const rootIndexer = createKbRootIndexer({
    ctx, service, config, env, dataDir, now,
  });
  try {
    kbTools = installKbTools({
      ctx,
      service,
      config,
      env,
      logger,
      now,
      // The local index lives in the same plugin data directory as the stores, so a
      // Host that configured one automatically gets body search; one that did not
      // keeps the named `KB_INDEX_UNAVAILABLE` instead of a silent empty result.
      dataDir,
      projectionHandle: kbOptions.projectionHandle ?? kbProjection ?? null,
      ...(typeof kbOptions.readLatest === 'function' ? { readLatest: kbOptions.readLatest } : {}),
      indexer: rootIndexer,
    });
    if (kbTools.registered !== true) {
      logger?.warn?.('[ecpan-cloud] the knowledge tools are not live', kbTools.reason);
    }
  } catch (error) {
    // A tool registry that refuses these definitions must not take the cloud facade
    // down with it: the rest of the plugin (reads, grants, the open route) still works.
    logger?.warn?.('[ecpan-cloud] the KB tools could not be installed',
      error?.code ?? 'kb-tools-failed');
  }

  // --------------------------------------- the full crawl and its weekly schedule
  // Two surfaces over one runner: the panel's "full sync" button (`kbIndexFull`) and
  // the automatic weekly pass. Sharing one runner is what makes the button and the
  // timer single-flight **with each other** — a manual run that is already going makes
  // the timer's pass stand down (and vice versa) instead of crawling the same space
  // twice.
  const fullSync = createKbFullSync({ index: rootIndexer });
  let weeklySync = null;
  try {
    weeklySync = startKbWeeklySync({
      run: () => fullSync.runFullIndex(),
      // `config.kbWeeklySync === false` (or `ECPAN_KB_WEEKLY_SYNC=off`) turns the timer
      // off. Registration is inert: nothing runs, and nothing is fetched, until the
      // first period elapses.
      enabled: kbWeeklySyncEnabled({ config, env }),
      intervalMs: KB_WEEKLY_SYNC_MS,
      logger,
      ...(isObjectLike(options.timers) ? { timers: options.timers } : {}),
    });
    if (weeklySync.enabled !== true) {
      logger?.info?.('[ecpan-cloud] the weekly knowledge-base full sync is disabled', KB_WEEKLY_SYNC_CODE);
    }
  } catch (error) {
    // A Host without a usable timer must still install; the full sync stays reachable
    // through `kbIndexFull`, it just is not automatic.
    logger?.warn?.('[ecpan-cloud] the weekly knowledge-base full sync could not be scheduled',
      error?.code ?? KB_WEEKLY_SYNC_CODE);
  }

  let closed = false;
  /**
   * 解析依赖探测的启动定时器。
   *
   * 为什么不在 install 里直接 `ensure()`：`execFile` 的 spawn 是同步开销（Windows 实测
   * 约 30 ms），而 install 是插件启动路径，用户的观感就是"插件变慢"。放到
   * `setTimeout(…, 0)` 里，install 返回后才真正起进程；`unref()` 保证一个正在退出的宿主
   * 不会被这次探测拖住。
   */
  let extractDepsKick = null;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (extractDepsKick !== null) clearTimeout(extractDepsKick);
    // One ordered list of independent teardowns instead of a `finally` pyramid: every
    // release must run even when an earlier one throws, and the first failure is still
    // reported to the caller (a closed Host that swallowed a teardown error would look
    // reloaded while one of its registrations was still live).
    let firstError = null;
    const release = async (step) => {
      try {
        await step();
      } catch (error) {
        firstError ??= error;
      }
    };
    // The weekly timer goes first: a tick that starts while the stores are closing
    // would crawl into an index whose handle is about to be released.
    await release(() => weeklySync?.dispose?.());
    await release(() => unwatch());
    // The tools go before the route and the projection: a schema that outlives its
    // gate would be reachable for one step after the switch stopped being enforced.
    await release(() => kbTools?.dispose?.());
    await release(() => openRoute?.dispose?.());
    // The command goes before the projection it reads: a handler that outlived its
    // fold would answer `/kb index` by crawling under a switch no one can read any more.
    await release(() => kbCommand?.dispose?.());
    await release(async () => {
      if (isObjectLike(kbProjection) && typeof kbProjection.dispose === 'function') {
        await kbProjection.dispose();
      }
    });
    await release(() => service.close());
    await release(() => transportProvider.close?.());
    if (firstError !== null) throw firstError;
  };
  if (typeof ctx.effect === 'function') {
    // Cordis calls the callback to obtain the disposer; passing `close` itself
    // would close the stores at startup.
    ctx.effect(() => close, 'ecpan-cloud: close stores and subscriptions');
  }
  let publishedService = service;
  let remoteMounted = false;
  if (options.remote !== false) {
    try {
      // The handle this install just registered is what makes `kbStatus` a health
      // reading instead of `unready`. An explicit `options.kb.projectionHandle`
      // still wins, so a caller that owns the projection (a test, a composed Host)
      // keeps its own unit.
      const controller = await provideEcpanCloudRemote(ctx, service, {
        kb: {
          ...kbOptions,
          projectionHandle: kbOptions.projectionHandle ?? kbProjection ?? undefined,
          // The picker's titles: a cache, never a hard dependency (`kb/space-titles.mjs`).
          spaceTitles: kbOptions.spaceTitles ?? spaceTitles,
          // 解析能力：`kbStatus.extractDeps` 的读数（缺依赖时面板要能说"为什么搜不到"）。
          extractDeps,
          // The panel's "full sync" button: the same single-flight runner the weekly
          // timer uses, so a click and the timer can never crawl at the same time.
          runFullIndex: (input) => fullSync.runFullIndex(input),
        },
      });
      if (controller) {
        publishedService = controller;
        remoteMounted = true;
      }
    } catch (error) {
      // Remote is only the management UI transport. A missing protocol peer or a
      // non-Cordis test context must not remove the existing Host cloud facade.
      logger?.warn?.('[ecpan-cloud] Remote registration failed; using the plain Host service', error?.code ?? 'remote-unavailable');
    }
  }
  if (!remoteMounted) ctx.provide('ecpanCloud', service);

  // 安装时探测解析依赖——但在 install **返回之后**才真正起那个子进程（见
  // `extractDepsKick` 的注释）。装好插件、面板打开时读数通常已经就位；就算没有，
  // `kbStatus` 那次读会 join 同一个单飞探测并最多等 `EXTRACT_DEPS_WAIT_MS`。
  extractDepsKick = setTimeout(() => {
    extractDepsKick = null;
    extractDeps.ensure().catch(() => undefined);
  }, 0);
  if (typeof extractDepsKick?.unref === 'function') extractDepsKick.unref();

  return Object.freeze({
    service,
    created: true,
    stores: Object.freeze({ epochStore, configStore, grantStore, auditLog }),
    connection,
    transportProvider,
    ready,
    close,
    dataDir,
    remoteMounted,
    publishedService,
    // The three registrations this install owns, exposed for inspection (and for a
    // Host that wants to know whether the switch, the tools and the open route are
    // live): a `kbTools.registered === false` with its `reason` is the honest
    // "the model has no knowledge tool" reading.
    kbProjection,
    kbTools,
    // The `/kb` command registration: `null` when this Host has no command surface
    // (or no projection to read), which is the honest "the pill cannot switch
    // anything here" reading rather than a silent no-op.
    kbCommand,
    openRoute,
    // The full crawl behind `kbIndexFull` and the weekly timer, plus the schedule
    // itself (`null` when the timer could not be registered). Exposed for the same
    // reason as the registrations above: "the index never refreshes by itself" has to
    // be an inspectable reading, not a silence.
    fullSync,
    weeklySync,
    // The document-extraction dependency reading behind `kbStatus.extractDeps`,
    // exposed so a Host or a test can ask "can this machine turn docx/xlsx/pdf into
    // text?" without re-running a probe. `snapshot()` reports `null` before the first
    // measurement — never "everything is installed".
    extractDeps,
  });
}

/**
 * Cordis entry point.
 *
 * The install result is an **inspection object**, not a disposer: Cordis reads
 * `apply`'s return value as an effect and fails the whole row with
 * `Invalid effect` when it is not a function (`ctx.effect` must hand back a
 * teardown). Teardown is already registered inside the install, so this returns
 * nothing. Verified against cordis 4.2.0: returning an object leaves the plugin
 * in state 3 (failed), returning `undefined` leaves it active.
 */
export async function apply(ctx, config) {
  await installEcpanCloud(ctx, { config });
}

export {
  CloudError,
  legacyCloudDataDir,
  defaultCloudDataDir,
  AccountEpochStore,
  CloudAuditLog,
  CloudConfigStore,
  CloudConnection,
  CloudGrantStore,
  TransportRegistry,
  EcpanCloudTransportProvider,
  createEcpanCloudTransportProvider,
  createEcpanCloudService,
  provideEcpanCloudRemote,
};

export { ECPAN_CLOUD_REMOTE_METHODS, createEcpanCloudManagement } from './remote.mjs';

export {
  CLOUD_AUDIT_FIELDS,
  HASHED_RESOURCE_KEYS,
  createCloudAuditEntry,
  redactAuditResourceId,
} from './cloud/audit.mjs';
export {
  CLOUD_CONFIG_FILENAME,
  DEFAULT_CLOUD_CONFIG,
  evaluateCloudAccess,
  normalizeCloudConfig,
} from './cloud/config.mjs';
export {
  CLOUD_GRANTS_FILENAME,
  GRANT_IDENTITY_KEYS,
  GRANT_PATCH_KEYS,
  NEEDS_ACCOUNT_CONFIRMATION,
  cloudResourceEquals,
  evaluateServiceGrant,
  normalizeCloudResource,
  normalizeServiceGrant,
} from './cloud/grants.mjs';
export {
  ACCOUNT_EPOCH_FILENAME,
} from './cloud/account-epoch.mjs';
export {
  KNOWLEDGE_LIMITS,
  ScanBudget,
  knowledgeRootId,
  knowledgeRootsFromGrant,
  scanKnowledgeRoot,
} from './cloud/knowledge.mjs';
export { attributeGrantsFromAudit, buildMigrationReport } from './cloud/migration.mjs';
export { validateScopeResources } from './cloud/scope-resources.mjs';
export { TRANSPORT_OPERATIONS, TransportRegistry as Transport } from './cloud/transport.mjs';
export { DEFAULT_ECPAN_CDP_ORIGIN } from './cloud/transport-provider.mjs';
export {
  CONTRACT_VERSION,
  CALL_KINDS,
  SCOPES,
  createCallContext,
  createCloudEnvelope,
  createCoverage,
  createResourceRef,
} from './contract/index.mjs';
