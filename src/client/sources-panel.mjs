import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { errorCode, normalizeEcpanSpaceId, unwrapRemote } from './model.mjs';
import { baseStyles } from './theme.mjs';

const h = React.createElement;

/**
 * 「知识库来源」面板 —— 用户在云空间页上唯一真正要做的决定。
 *
 * 为什么存在这一层：用户要回答的是"把哪个空间接进来当知识库"，而不是
 * "callerId + scope + 资源坐标 + 登录批次"怎么填。Grant 已经是 Host 侧的实现细节
 * （`sourcesList/sourcesAdd/sourcesRemove` 三个方法把它收在后台），所以这一屏只出现
 * 用户能判断的东西：空间名字、目录、是否生效，以及"移除"。Grant 相关的原始概念一个
 * 都不出现在文案里——它们只在页面底部默认折叠的「高级 / 排障」里被看到，不要求用户
 * 理解。
 *
 * 数据形状（Host 契约，见 `client/remote-contribution.mjs`）：
 * - `sourcesList(providerId)` → `[{ sourceId, spaceId, dirId, enabled, grantId }]`，
 *   `enabled` 的含义是"此刻对这个账号生效"，不是"文件里写着启用"；
 * - `sourcesAdd(providerId, { spaceId, dirId? })` → 一次完成"白名单 + 后台授权 + 启用"；
 *   面板固定传空间根（`{ spaceId }`，不写 `dirId`），目录选择不在本期范围；
 * - `sourcesRemove(providerId, sourceId)` → 撤掉该来源；
 * - `groupDisksList(providerId)` → `[{ spaceId, name }]`，只用于把 id 解成名字。
 *
 * `remote` 传的是 ecpanCloud 命名空间本身（与 `panel.mjs` 里 `cloud` 同一对象）：
 * 本组件不读 `remote.ecpanCloud`，避免在 Cordis 服务代理上触发未声明属性。
 *
 * 这个文件**不**整份写配置：`onTurnOnKnowledge` 由调用方实现，调用方负责合并并写回
 * 完整配置；本组件只发一个"请把知识库总开关打开"的请求。
 */

const UNAVAILABLE_CODES = new Set(['ECPAN-CLOUD-UNAVAILABLE', 'ECPAN-CLIENT-ABSENT']);
const METHOD_MISSING = 'ECPAN_CLOUD_REMOTE_METHOD_MISSING';
const SPACE_ID = /^[0-9]{1,32}$/u;

/**
 * 上游是否处于"客户端不可用"这一态。
 *
 * 这个判断决定两件事：列表区是否显示"云空间客户端不可用"的具名提示，以及添加按钮
 * 是否禁用。`ecpan-client-absent` 在 Host 侧有时出现在 `reason` 而不是 `code` 上
 * （`cloud/connection.mjs`），所以两个位置都要看。
 */
function isUnavailable(error) {
  const code = errorCode(error);
  if (UNAVAILABLE_CODES.has(code)) return true;
  const reason = String(error?.reason ?? error?.details?.reason ?? '').toLowerCase();
  return reason === 'ecpan-client-absent' || reason === 'ecpan-cloud-unavailable';
}

function codeOf(error) {
  return errorCode(error) || 'UNKNOWN';
}

/** The panel's own rules; everything shared with the other cards lives in `theme.mjs`. */
const styles = `${baseStyles}
.ecpan-sources__meta{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
`;

function Button({ children, kind = 'secondary', ...props }) {
  return h('button', {
    ...props,
    type: props.type ?? 'button',
    className: 'ecpan-cloud__button',
    'data-kind': kind,
  }, children);
}

function Notice({ tone = 'info', testId, role, children }) {
  return h('p', {
    className: 'ecpan-cloud__message',
    'data-tone': tone,
    'data-testid': testId,
    role: role ?? (tone === 'error' || tone === 'warning' ? 'alert' : 'status'),
    'aria-live': 'polite',
  }, children);
}

/**
 * 「添加来源」表单：按名字选一个空间，确认即可。
 *
 * 用户永远不需要知道那个数字 id，所以这里没有"空间 ID"输入框——页面上的「云盘群组
 * 空间」白名单编辑器（第二个入口）已经删掉。列表读不出来时给出具名错误与「重新读取」，
 * 而不是退回到一个用户看不懂的手输框。
 */
function AddSourceForm({
  spaces, selected, query, busy, error, namesPhase, namesCode, t,
  onQuery, onSelect, onConfirm, onCancel,
}) {
  const keyword = query.trim().toLowerCase();
  const queryId = useId();
  const visible = keyword === '' ? spaces : spaces.filter((space) => (
    space.name.toLowerCase().includes(keyword) || space.spaceId.includes(keyword)
  ));
  const ready = Boolean(selected);
  return h('div', { className: 'ecpan-cloud__form', 'data-testid': 'sources-add-form' },
    h('div', null,
      h('h4', { className: 'ecpan-cloud__subtitle' }, t('sourcesAddTitle')),
      h('p', { className: 'ecpan-cloud__help' }, t('sourcesAddHelp'))),
    namesPhase === 'error' && namesCode ? h(Notice, { tone: 'error', testId: 'sources-names-error' },
      t('sourcesAddNamesFailed', { code: namesCode })) : null,
    namesPhase === 'loading' ? h(Notice, { tone: 'info', testId: 'sources-add-loading' },
      t('sourcesAddLoading')) : null,
    namesPhase !== 'error' && namesPhase !== 'loading' && spaces.length === 0
      ? h(Notice, { tone: 'warning', testId: 'sources-add-empty' }, t('sourcesAddNoSpaces'))
      : namesPhase === 'ready' || spaces.length > 0 ? h('div', { className: 'ecpan-cloud__field' },
        h('label', { className: 'ecpan-cloud__label', htmlFor: queryId }, t('sourcesAddSearchLabel')),
        h('input', {
          id: queryId, className: 'ecpan-cloud__input', value: query, type: 'search',
          autoComplete: 'off', spellCheck: false, maxLength: 200, placeholder: t('sourcesAddSearch'),
          'data-testid': 'sources-add-query',
          onChange: (event) => onQuery(event.target.value),
        })) : null,
    visible.length > 0
      ? h('ul', { className: 'ecpan-cloud__options', 'aria-label': t('sourcesAddTitle') },
        visible.map((space) => h('li', { key: space.spaceId },
          h('button', {
            type: 'button', 'data-selected': selected === space.spaceId || undefined,
            'aria-pressed': selected === space.spaceId, 'data-testid': `sources-option-${space.spaceId}`,
            onClick: () => onSelect(space.spaceId),
          }, h('span', null, space.name), h('code', null, space.spaceId)))))
      : spaces.length > 0 && keyword !== ''
        ? h(Notice, { tone: 'info', testId: 'sources-add-nohits' }, t('sourcesAddNoHits'))
        : null,
    error ? h(Notice, { tone: 'error', testId: 'sources-add-error' },
      t('sourcesAddFailed', { code: error })) : null,
    h('div', { className: 'ecpan-cloud__actions' },
      h(Button, { onClick: onCancel, disabled: busy, 'data-testid': 'sources-add-cancel' }, t('sourcesAddCancel')),
      h(Button, {
        kind: 'primary', onClick: onConfirm, disabled: busy || !ready, 'data-testid': 'sources-add-confirm',
      }, busy ? t('sourcesAdding') : t('sourcesAddConfirm'))));
}

export function SourcesPanel({
  remote, providerId, config, t, onTurnOnKnowledge, onSourcesChanged,
}) {
  // `remote` 既可能是完整的 Client Remote（`{ ecpanCloud }`），也可能已经是
  // `ecpanCloud` 命名空间本身（`panel.mjs` 传的就是后者，避免在 Cordis 服务代理上
  // 反复读取未声明的嵌套属性）。读取包在 try 里：代理对未声明属性可能直接在读取时抛错。
  const cloud = useMemo(() => {
    let namespace = remote;
    try {
      const nested = remote?.ecpanCloud;
      if (nested !== undefined && nested !== null) namespace = nested;
    } catch {
      namespace = remote;
    }
    return namespace;
  }, [remote]);
  const [phase, setPhase] = useState('loading');
  const [sources, setSources] = useState([]);
  const [loadCode, setLoadCode] = useState('');
  // "云空间客户端不可用"是一个跨动作的状态：列表读失败、添加失败、移除失败都可能
  // 落到这里，一旦出现就禁用添加，直到下一次成功的读取把它清掉。
  const [unavailableCode, setUnavailableCode] = useState('');
  const [names, setNames] = useState(() => new Map());
  // 空间名字是**按需**读取的：只有需要显示名字（列表有行）或要打开添加表单时才枚举。
  // 这既省掉一次 108 个空间的枚举，也保证"列表为空"时不会因为读名字失败而多一个错误。
  const [namesPhase, setNamesPhase] = useState('idle');
  const [namesCode, setNamesCode] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');
  const [confirmRemove, setConfirmRemove] = useState('');
  const [removeBusy, setRemoveBusy] = useState('');
  const [removeError, setRemoveError] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [turnOnBusy, setTurnOnBusy] = useState(false);
  const [turnOnError, setTurnOnError] = useState('');
  const alive = useRef(true);
  const sequence = useRef(0);
  const namesTicket = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sequence.current += 1;
    };
  }, []);

  // 只读一次命名空间上的方法：Cordis 服务代理对未声明属性可能在**读取**时就抛错，
  // 所以拉取也包在 try 里，用一个稳定 code 交给 UI，而不是让 TypeError 冒到渲染层。
  const call = useMemo(() => (name, ...args) => {
    let method;
    try {
      method = cloud?.[name];
    } catch {
      method = undefined;
    }
    if (typeof method !== 'function') {
      return Promise.reject(Object.assign(new Error(`${name} is not exposed by this Host`), { code: METHOD_MISSING }));
    }
    // 真实链路上每个 unary 端点返回 RemoteResult（`{ok, value}` / `{ok:false, error}`）；
    // 直接挂载本组件做单元测试或嵌入别的容器时可能拿到裸值，两种都接受。
    return Promise.resolve()
      .then(() => method.call(cloud, ...args))
      .then((result) => (result !== null && typeof result === 'object'
        && (result.ok === true || result.ok === false) ? unwrapRemote(result) : result));
  }, [cloud]);

  const refresh = useCallback(async () => {
    if (!providerId) return;
    const ticket = ++sequence.current;
    setPhase((current) => (current === 'ready' ? current : 'loading'));
    setLoadCode('');
    const list = await Promise.resolve()
      .then(() => call('sourcesList', providerId))
      .then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason }));
    if (!alive.current || ticket !== sequence.current) return;
    if (list.status === 'fulfilled') {
      const rows = (Array.isArray(list.value) ? list.value : [])
        .filter((row) => row !== null && typeof row === 'object'
          && typeof row.sourceId === 'string' && row.sourceId !== '')
        .map((row) => ({
          sourceId: row.sourceId,
          spaceId: String(row.spaceId ?? ''),
          dirId: typeof row.dirId === 'string' && row.dirId !== '' ? row.dirId : null,
          enabled: row.enabled === true,
        }));
      setSources(rows);
      setLoadCode('');
      setUnavailableCode('');
      setPhase('ready');
    } else {
      setSources([]);
      setLoadCode(codeOf(list.reason));
      setUnavailableCode(isUnavailable(list.reason) ? codeOf(list.reason) : '');
      setPhase('error');
    }
  }, [call, providerId]);

  useEffect(() => { void refresh(); }, [refresh]);

  const loadNames = useCallback(async () => {
    if (!providerId) return;
    const ticket = ++namesTicket.current;
    setNamesPhase('loading');
    setNamesCode('');
    try {
      const value = await call('groupDisksList', providerId);
      if (!alive.current || ticket !== namesTicket.current) return;
      const next = new Map();
      for (const item of Array.isArray(value) ? value : []) {
        const spaceId = String(item?.spaceId ?? '');
        if (!SPACE_ID.test(spaceId)) continue;
        const name = typeof item?.name === 'string' ? item.name.trim() : '';
        if (name) next.set(spaceId, name);
      }
      setNames(next);
      setNamesPhase('ready');
    } catch (error) {
      if (!alive.current || ticket !== namesTicket.current) return;
      // 名字解不出来不阻塞列表本身：行照常显示，只是退回"未知空间"。
      setNamesPhase('error');
      setNamesCode(codeOf(error));
      if (isUnavailable(error)) setUnavailableCode(codeOf(error));
    }
  }, [call, providerId]);

  const needNames = addOpen || sources.length > 0;
  useEffect(() => {
    if (needNames && namesPhase === 'idle') void loadNames();
  }, [needNames, namesPhase, loadNames]);

  const nameOf = useCallback((spaceId) => names.get(spaceId) ?? '', [names]);
  // 名字还在读的时候既不假装"未知"，也不露出 id：先显示"读取中"，读不出来才退回
  // "未知空间"。这一格是用户判断"删的是不是这个空间"的唯一依据。
  const displayName = useCallback((row) => {
    const name = nameOf(row.spaceId);
    if (name) return name;
    return namesPhase === 'ready' || namesPhase === 'error'
      ? t('sourcesUnknownSpace') : t('sourcesResolving');
  }, [nameOf, namesPhase, t]);
  const spaceOptions = useMemo(() => [...names.entries()]
    .map(([spaceId, name]) => ({ spaceId, name }))
    .sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN')), [names]);

  const offline = unavailableCode !== ''
    || /ECPAN-CLOUD-UNAVAILABLE|ECPAN-CLIENT-ABSENT/u.test(loadCode);
  const addDisabled = phase !== 'ready' || offline || removeBusy !== '';

  const closeAdd = () => {
    setAddOpen(false);
    setAddError('');
    setSelected('');
    setQuery('');
  };

  const submitAdd = async () => {
    if (addBusy || !selected) return;
    let spaceId = selected;
    let created = true;
    let ok = false;
    setAddBusy(true);
    setAddError('');
    setFeedback(null);
    try {
      // 归一化只是防御：选项来自 `groupDisksList`，Host 已经收敛过形状。
      spaceId = normalizeEcpanSpaceId(selected);
      const result = await call('sourcesAdd', providerId, { spaceId });
      created = result?.created !== false;
      ok = true;
      closeAdd();
      setFeedback({
        tone: 'success',
        message: t(created ? 'sourcesAdded' : 'sourcesAddExisting', {
          name: nameOf(spaceId) || t('sourcesUnknownSpace'),
        }),
      });
    } catch (error) {
      if (alive.current) {
        setAddError(codeOf(error));
        if (isUnavailable(error)) setUnavailableCode(codeOf(error));
      }
    } finally {
      if (alive.current) setAddBusy(false);
    }
    if (!ok) return;
    await refresh();
    if (typeof onSourcesChanged === 'function') {
      try { await onSourcesChanged(); } catch { /* 调用方的刷新失败不影响来源列表 */ }
    }
  };

  const submitRemove = async (row) => {
    if (removeBusy !== '') return;
    setRemoveBusy(row.sourceId);
    setRemoveError(null);
    setFeedback(null);
    let ok = false;
    try {
      await call('sourcesRemove', providerId, row.sourceId);
      ok = true;
      setConfirmRemove('');
      setFeedback({ tone: 'success', message: t('sourcesRemoved', { name: displayName(row) }) });
    } catch (error) {
      if (alive.current) {
        setRemoveError({ sourceId: row.sourceId, code: codeOf(error) });
        if (isUnavailable(error)) setUnavailableCode(codeOf(error));
      }
    } finally {
      if (alive.current) setRemoveBusy('');
    }
    if (!ok) return;
    await refresh();
    // 来源增删会改 Host 上的空间白名单；不刷新快照，下一次写配置就会用旧值把它覆盖掉
    // （`settingsSet` 是整份替换）。
    if (typeof onSourcesChanged === 'function') {
      try { await onSourcesChanged(); } catch { /* 调用方的刷新失败不影响来源列表 */ }
    }
  };

  const turnOn = async () => {
    if (turnOnBusy) return;
    if (typeof onTurnOnKnowledge !== 'function') {
      setTurnOnError(METHOD_MISSING);
      return;
    }
    setTurnOnBusy(true);
    setTurnOnError('');
    setFeedback(null);
    try {
      await onTurnOnKnowledge();
      if (alive.current) setFeedback({ tone: 'success', message: t('sourcesKnowledgeTurnedOn') });
    } catch (error) {
      if (alive.current) setTurnOnError(codeOf(error));
    } finally {
      if (alive.current) setTurnOnBusy(false);
    }
  };

  const knowledgeReady = config?.enabled === true && config?.domains?.knowledge === true;

  return h('section', { className: 'ecpan-sources', 'aria-label': t('sourcesTitle'), 'data-testid': 'sources-panel' },
    h('style', null, styles),
    h('div', { className: 'ecpan-cloud__heading' },
      h('div', null,
        h('h3', { className: 'ecpan-cloud__title' }, t('sourcesTitle')),
        h('p', { className: 'ecpan-cloud__help' }, t('sourcesDescription'))),
      h(Button, {
        kind: 'primary', disabled: addDisabled, 'aria-expanded': addOpen,
        'data-testid': 'sources-add',
        onClick: () => setAddOpen((open) => !open),
      }, t(addOpen ? 'sourcesAddClose' : 'sourcesAddOpen'))),

    !knowledgeReady ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'alert', 'data-testid': 'sources-knowledge-warning' },
      h('p', null, h('strong', null, t('sourcesKnowledgeWarning'))),
      h('p', { className: 'ecpan-cloud__help' }, t('sourcesKnowledgeWarningBody')),
      h('div', { className: 'ecpan-cloud__actions' }, h(Button, {
        kind: 'primary', onClick: () => void turnOn(), disabled: turnOnBusy,
        'data-testid': 'sources-turn-on-knowledge',
      }, turnOnBusy ? t('sourcesKnowledgeTurningOn') : t('sourcesKnowledgeTurnOn'))),
      turnOnError ? h('p', { className: 'ecpan-cloud__help', role: 'alert', 'data-testid': 'sources-turn-on-error' },
        t('sourcesKnowledgeTurnOnFailed', { code: turnOnError })) : null) : null,

    addOpen ? h(AddSourceForm, {
      spaces: spaceOptions, selected, query, busy: addBusy, error: addError,
      namesPhase, namesCode,
      t,
      onQuery: (value) => setQuery(value),
      onSelect: (spaceId) => setSelected(spaceId),
      onConfirm: () => void submitAdd(),
      onCancel: closeAdd,
    }) : null,

    offline && phase === 'ready'
      ? h(Notice, { tone: 'error', testId: 'sources-unavailable' },
        t('sourcesUnavailable', { code: unavailableCode || loadCode }),
        ' ', t('sourcesUnavailableHint')) : null,

    phase === 'loading'
      ? h(Notice, { tone: 'info', testId: 'sources-loading' }, t('sourcesLoading'))
      : phase === 'error'
        ? h(Notice, { tone: 'error', testId: 'sources-load-error' },
          t('sourcesLoadFailed', { code: loadCode }),
          offline ? h('span', null, ' ', t('sourcesUnavailableHint')) : null)
        : sources.length === 0
          ? h(Notice, { tone: 'info', testId: 'sources-empty' }, t('sourcesEmpty'))
          : h('ul', { className: 'ecpan-cloud__list', 'aria-label': t('sourcesTitle') },
            sources.map((row) => {
              const name = displayName(row);
              return h('li', {
                className: 'ecpan-cloud__row', key: row.sourceId,
                'data-source-id': row.sourceId, 'data-testid': `source-row-${row.sourceId}`,
              },
              h('div', { className: 'ecpan-cloud__heading' },
                h('div', { className: 'ecpan-cloud__row-head' },
                  h('span', { className: 'ecpan-cloud__row-name', title: `${name} · ${row.spaceId}` }, name),
                  h('span', {
                    className: 'ecpan-cloud__badge', 'data-tone': row.enabled ? 'success' : 'warning',
                    'data-testid': `source-status-${row.sourceId}`,
                  }, t(row.enabled ? 'sourcesStatusActive' : 'sourcesStatusStale'))),
                confirmRemove === row.sourceId ? null : h('div', { className: 'ecpan-cloud__actions' }, h(Button, {
                  kind: 'danger', onClick: () => setConfirmRemove(row.sourceId),
                  disabled: removeBusy !== '',
                  'aria-label': t('sourcesRemoveLabel', { name }),
                  'data-testid': `sources-remove-${row.sourceId}`,
                }, t('sourcesRemove')))),
              h('p', { className: 'ecpan-sources__meta' },
                row.dirId ? t('sourcesDirectory', { dir: row.dirId }) : t('sourcesDirectoryWhole')),
              removeError && removeError.sourceId === row.sourceId
                ? h(Notice, { tone: 'error', testId: `sources-remove-error-${row.sourceId}` },
                  t('sourcesRemoveFailed', { code: removeError.code })) : null,
              confirmRemove === row.sourceId
                ? h('div', { className: 'ecpan-cloud__confirm', role: 'alert' },
                  h('p', null, t('sourcesRemoveConfirmBody', { name })),
                  h('div', { className: 'ecpan-cloud__actions' },
                    h(Button, {
                      onClick: () => setConfirmRemove(''), disabled: removeBusy === row.sourceId,
                      'data-testid': `sources-remove-cancel-${row.sourceId}`,
                    }, t('sourcesRemoveCancel')),
                    h(Button, {
                      kind: 'danger', onClick: () => void submitRemove(row),
                      disabled: removeBusy === row.sourceId,
                      'data-testid': `sources-remove-confirm-${row.sourceId}`,
                    }, removeBusy === row.sourceId ? t('sourcesRemoving') : t('sourcesRemoveConfirm'))))
                : null);
            })),

    // 表单开着时它自己已经报了同一个 code；这里只在表单收起时补一条，免得同屏出现两条。
    namesPhase === 'error' && phase === 'ready' && !addOpen
      ? h(Notice, { tone: 'warning', testId: 'sources-names-error' },
        t('sourcesNamesFailed', { code: namesCode })) : null,

    phase === 'error' || namesPhase === 'error'
      ? h('div', { className: 'ecpan-cloud__actions' }, h(Button, {
        onClick: () => { void refresh(); void loadNames(); }, 'data-testid': 'sources-retry',
      }, t('sourcesRetry'))) : null,

    feedback ? h(Notice, {
      tone: feedback.tone, testId: 'sources-feedback',
    }, feedback.message) : null);
}
