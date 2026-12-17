import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { translator } from './locales.mjs';
import { SourcesPanel } from './sources-panel.mjs';
import {
  CLOUD_DOMAIN_OPTIONS,
  CLOUD_SCOPE_OPTIONS,
  NEEDS_ACCOUNT_CONFIRMATION,
  SCOPE_RESOURCE_RULES,
  cloudErrorKey,
  cloudGrantTiming,
  createCloudGrantDraft,
  emptyCloudSnapshot,
  errorCode,
  fromDateTimeLocal,
  isCloudRevisionConflict,
  normalizeCloudConfig,
  normalizeCloudSnapshot,
  normalizeEcpanGroupId,
  normalizeEcpanSpaceId,
  resourceKindLabel,
  scopeLabel,
  unwrapRemote,
  validateCloudGrantInput,
} from './model.mjs';

const h = React.createElement;

const styles = `
.ecpan-cloud,.ecpan-cloud *{box-sizing:border-box}
.ecpan-cloud{display:grid;gap:14px;width:100%;max-width:960px;min-width:0;color:var(--dsw-alias-label-primary);font:inherit}
.ecpan-cloud__section{display:grid;gap:12px;min-width:0;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}
.ecpan-cloud__heading{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;min-width:0}
.ecpan-cloud__heading>div{min-width:0}
.ecpan-cloud__title{margin:0;font-size:16px;line-height:1.45;font-weight:650}
.ecpan-cloud__subtitle{margin:0;font-size:14px;line-height:1.45;font-weight:650}
.ecpan-cloud__copy,.ecpan-cloud__help{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55;overflow-wrap:anywhere}
.ecpan-cloud__help{color:var(--dsw-alias-label-secondary)}
.ecpan-cloud__badge{display:inline-flex;align-items:center;min-height:24px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:12px;white-space:nowrap}
.ecpan-cloud__badge[data-tone=success]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ecpan-cloud__badge[data-tone=warning]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.ecpan-cloud__button{min-height:32px;padding:6px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.ecpan-cloud__button[data-kind=primary]{border-color:var(--dsw-alias-brand-primary)}
.ecpan-cloud__button[data-kind=danger]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ecpan-cloud__button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.ecpan-cloud__button:focus-visible,.ecpan-cloud__input:focus,.ecpan-cloud__select:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ecpan-cloud__button:disabled,.ecpan-cloud__input:disabled,.ecpan-cloud__select:disabled{opacity:.5;cursor:not-allowed}
.ecpan-cloud__actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.ecpan-cloud__input,.ecpan-cloud__select{width:100%;min-width:0;margin:0;padding:7px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.45}
.ecpan-cloud__field{display:grid;gap:6px;min-width:0;margin:0}
.ecpan-cloud__label{font-size:13px;font-weight:600}
.ecpan-cloud__switch{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.ecpan-cloud__switch-copy{display:grid;gap:3px;min-width:0}
.ecpan-cloud__switch-copy strong{font-size:13px}
.ecpan-cloud__switch-copy small{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.ecpan-cloud__switch input{width:18px;height:18px;flex:0 0 auto}
.ecpan-cloud__grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;min-width:0}
.ecpan-cloud__meta{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:0}
.ecpan-cloud__meta>div{min-width:0}
.ecpan-cloud__meta dt{color:var(--dsw-alias-label-secondary);font-size:12px}
.ecpan-cloud__meta dd{margin:3px 0 0;font-size:13px;overflow-wrap:anywhere}
.ecpan-cloud__message{margin:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.ecpan-cloud__message[data-tone=error]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ecpan-cloud__message[data-tone=warning]{border-color:var(--dsw-alias-state-warn-primary)}
.ecpan-cloud__message[data-tone=success]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ecpan-cloud__chips{display:flex;gap:7px;flex-wrap:wrap;min-height:38px;padding:7px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-module-platform)}
.ecpan-cloud__chip{display:inline-flex;align-items:center;gap:6px;padding:4px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-1);font-size:12px}
.ecpan-cloud__chip button{border:0;background:transparent;color:inherit;cursor:pointer;padding:0 3px}
.ecpan-cloud__search{display:flex;min-width:0}
.ecpan-cloud__search .ecpan-cloud__input{flex:1 1 auto;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.ecpan-cloud__hits{display:grid;gap:4px;margin:0;padding:0;list-style:none}
.ecpan-cloud__hits button{display:flex;justify-content:space-between;gap:8px;width:100%;padding:7px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:inherit;text-align:left;cursor:pointer}
.ecpan-cloud__hits button[data-active=true]{background:var(--dsw-alias-bg-layer-2)}
.ecpan-cloud__editor{display:grid;gap:14px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}
.ecpan-cloud__scopes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;border:0;padding:0;margin:0}
.ecpan-cloud__scope{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 7px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px}
.ecpan-cloud__scope code,.ecpan-cloud__scope small{grid-column:2;overflow-wrap:anywhere}
.ecpan-cloud__scope small{color:var(--dsw-alias-label-secondary);font-size:11px}
.ecpan-cloud__resources{display:grid;gap:10px}
.ecpan-cloud__resource{display:grid;gap:10px;margin:0;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px}
.ecpan-cloud__resource legend{padding:0 5px;font-size:12px;font-weight:650}
.ecpan-cloud__resource-fields{display:grid;gap:10px}
.ecpan-cloud__check{display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.5}
.ecpan-cloud__list{display:grid;gap:12px;margin:0;padding:0;list-style:none}
.ecpan-cloud__grant{display:grid;gap:12px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;min-width:0}
.ecpan-cloud__grant-title{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.ecpan-cloud__grant-title>code{font-weight:650;overflow-wrap:anywhere}
.ecpan-cloud__scope-tags{display:flex;gap:6px;flex-wrap:wrap}
.ecpan-cloud__scope-tag{display:inline-grid;gap:2px;padding:5px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-1);font-size:12px}
.ecpan-cloud__resource-list{margin:0;padding-left:18px;font-size:12px;line-height:1.6;overflow-wrap:anywhere}
.ecpan-cloud__confirm{display:grid;gap:10px;padding:10px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:7px}
.ecpan-cloud__confirm p{margin:0;font-size:13px;line-height:1.55}
.ecpan-cloud code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.94em}
.ecpan-cloud pre{white-space:pre-wrap;overflow-wrap:anywhere}
@media(max-width:640px){.ecpan-cloud__grid,.ecpan-cloud__meta,.ecpan-cloud__scopes{grid-template-columns:minmax(0,1fr)}.ecpan-cloud__actions .ecpan-cloud__button{flex:1 1 auto}}
`;

function Button({ children, kind = 'secondary', ...props }) {
  return h('button', { ...props, type: props.type ?? 'button', className: 'ecpan-cloud__button', 'data-kind': kind }, children);
}

function Feedback({ feedback, testId }) {
  if (!feedback) return null;
  return h('p', {
    className: 'ecpan-cloud__message',
    'data-tone': feedback.tone ?? 'info',
    'data-testid': testId,
    role: feedback.tone === 'error' || feedback.tone === 'warning' ? 'alert' : 'status',
    'aria-live': 'polite',
  }, feedback.message);
}

function SwitchRow({ label, description, checked, disabled, onChange, testId }) {
  return h('label', { className: 'ecpan-cloud__switch' },
    h('span', { className: 'ecpan-cloud__switch-copy' }, h('strong', null, label), h('small', null, description)),
    h('input', {
      type: 'checkbox', role: 'switch', checked: checked === true, disabled,
      'aria-label': label, 'data-testid': testId,
      onChange: (event) => onChange(event.target.checked),
    }));
}

function rememberGroups(setLabels, list) {
  setLabels((current) => {
    const next = new Map(current);
    for (const item of list) {
      if (item?.userId) next.set(String(item.userId), item.base ?? item.label ?? item.name ?? item.userId);
    }
    return next;
  });
}

function AuthorizedGroupPicker({ value, onChange, disabled, search, resolve, t }) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState([]);
  const [labels, setLabels] = useState(() => new Map());
  const [note, setNote] = useState(null);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const sequence = useRef(0);
  const timer = useRef(null);
  const composing = useRef(false);
  const alive = useRef(true);
  const listId = useId();
  const idKey = value.join(',');
  const canSearch = typeof search === 'function';

  useEffect(() => () => {
    alive.current = false;
    clearTimeout(timer.current);
    sequence.current += 1;
  }, []);

  useEffect(() => {
    if (typeof resolve !== 'function') return undefined;
    const missing = value.filter((id) => !labels.has(id));
    if (missing.length === 0) return undefined;
    let cancelled = false;
    Promise.resolve(resolve(missing)).then((list) => {
      if (!cancelled && Array.isArray(list)) rememberGroups(setLabels, list);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [idKey, resolve]);

  const choose = (hit) => {
    try {
      const id = normalizeEcpanGroupId(hit?.userId);
      if (value.includes(id)) {
        setNote({ tone: 'warning', message: t('duplicateGroup') });
        return false;
      }
      onChange([...value, id]);
      const label = hit?.base ?? hit?.label ?? hit?.name;
      if (label) rememberGroups(setLabels, [{ userId: id, base: label }]);
      clearTimeout(timer.current);
      sequence.current += 1;
      setSearching(false);
      setNote(null);
      setQuery('');
      setHits([]);
      setActiveIndex(-1);
      return true;
    } catch {
      setNote({ tone: 'error', message: t('errorInvalidGrant') });
      return false;
    }
  };

  const runSearch = (raw, immediate = false) => {
    clearTimeout(timer.current);
    const keyword = String(raw ?? '').trim();
    const ticket = ++sequence.current;
    setHits([]);
    setActiveIndex(-1);
    setNote(null);
    if (!keyword || composing.current) {
      setSearching(false);
      return;
    }
    if (!canSearch) {
      setSearching(false);
      setNote({ tone: 'error', message: t('groupSearchUnavailable') });
      return;
    }
    setSearching(true);
    timer.current = setTimeout(async () => {
      try {
        const found = await search(keyword);
        if (!alive.current || ticket !== sequence.current) return;
        const list = Array.isArray(found) ? found.filter((item) => item?.userId).slice(0, 20) : [];
        setHits(list);
        setActiveIndex(list.length > 0 ? 0 : -1);
        rememberGroups(setLabels, list);
        setNote(list.length === 0 ? { tone: 'warning', message: t('noGroupHits') } : null);
      } catch (error) {
        if (!alive.current || ticket !== sequence.current) return;
        setHits([]);
        setActiveIndex(-1);
        setNote({ tone: 'error', message: t(cloudErrorKey(error)) || t('groupSearchFailed') });
      } finally {
        if (alive.current && ticket === sequence.current) setSearching(false);
      }
    }, immediate ? 0 : 300);
  };

  const available = hits.filter((hit) => !value.includes(String(hit.userId)));
  return h('div', null,
    h('div', { className: 'ecpan-cloud__chips', 'aria-label': t('groupsTitle') },
      value.length === 0 ? h('span', { className: 'ecpan-cloud__help', 'data-testid': 'groups-empty' }, t('groupsEmpty'))
        : value.map((id) => {
          const label = labels.get(id);
          return h('span', { className: 'ecpan-cloud__chip', key: id, title: label ? `${label} · ${id}` : id },
            h('span', null, label ? `${label} · ` : '', h('code', null, id)),
            h('button', {
              type: 'button', disabled, onClick: () => onChange(value.filter((candidate) => candidate !== id)),
              'aria-label': t('removeGroup', { label: label ?? id }), 'data-testid': `group-remove-${id}`,
            }, '×'));
        })),
    h('div', { className: 'ecpan-cloud__search' },
      h('input', {
        className: 'ecpan-cloud__input', value: query, disabled,
        placeholder: t('groupSearchPlaceholder'), autoComplete: 'off', spellCheck: false, maxLength: 512,
        role: 'combobox', 'aria-label': t('groupSearchLabel'), 'aria-expanded': available.length > 0,
        'aria-controls': listId, 'aria-autocomplete': 'list',
        'aria-busy': searching || undefined,
        'aria-activedescendant': available[activeIndex] ? `${listId}-${available[activeIndex].userId}` : undefined,
        'data-testid': 'group-query',
        onChange: (event) => {
          setQuery(event.target.value);
          runSearch(event.target.value);
        },
        onCompositionStart: () => {
          composing.current = true;
          clearTimeout(timer.current);
          sequence.current += 1;
          setSearching(false);
          setHits([]);
          setActiveIndex(-1);
          setNote(null);
        },
        onCompositionEnd: (event) => {
          composing.current = false;
          const value = event.target?.value ?? query;
          setQuery(value);
          runSearch(value);
        },
        onKeyDown: (event) => {
          if (event.key === 'ArrowDown' && available.length > 0) {
            event.preventDefault(); setActiveIndex((current) => (current + 1) % available.length);
          } else if (event.key === 'ArrowUp' && available.length > 0) {
            event.preventDefault(); setActiveIndex((current) => (current - 1 + available.length) % available.length);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (event.nativeEvent?.isComposing || event.isComposing) return;
            if (available.length > 0) {
              const hit = available[Math.max(0, activeIndex)];
              choose(hit);
            } else if (query.trim()) runSearch(query, true);
          } else if (event.key === 'Escape') {
            clearTimeout(timer.current);
            sequence.current += 1;
            setSearching(false);
            setHits([]);
            setActiveIndex(-1);
          }
        },
      })),
    available.length > 0 ? h('ul', { className: 'ecpan-cloud__hits', id: listId, role: 'listbox', 'aria-label': t('groupsTitle') },
      available.map((hit, index) => h('li', { key: hit.userId }, h('button', {
        id: `${listId}-${hit.userId}`, type: 'button', role: 'option', 'aria-selected': index === activeIndex,
        'data-active': index === activeIndex || undefined, 'data-testid': `group-hit-${hit.userId}`,
        onClick: () => choose(hit), onMouseEnter: () => setActiveIndex(index),
      }, h('span', null, hit.base ?? hit.label ?? hit.name ?? hit.userId), h('code', null, hit.userId),
      hit.deptName ? h('small', null, hit.deptName) : null)))) : null,
    hits.length > 0 && available.length === 0 ? h(Feedback, { feedback: { tone: 'success', message: t('allHitsAdded') } }) : null,
    h('p', { className: 'ecpan-cloud__help' }, t('groupsHelp')),
    h(Feedback, { feedback: note, testId: 'group-feedback' }));
}

function ResourceEditor({ resource, index, disabled, onChange, onRemove, removeDisabled, t }) {
  const changeKind = (kind) => {
    if (kind === 'group-space') onChange({ kind, groupId: '', dirId: '0' });
    // A cloud-disk group space (diskType 2) addresses a numeric `groupId`, and its
    // space root is spelled by *omitting* `dirId` — `model.mjs` refuses `''`/`null`,
    // and `grants.mjs` on the Host distinguishes the root by the absent key. Seeding
    // `dirId: ''` here would create a draft the Host answers with RESOURCE_NOT_GRANTED.
    else if (kind === 'group-disk') onChange({ kind, groupId: '', diskType: 2 });
    else if (kind === 'conversation') onChange({ kind, conversationId: '' });
    else if (kind === 'delivery-target') onChange({ kind, targetId: '' });
    else onChange({ kind: 'drive-root', parentId: '', recursive: false });
  };
  // `diskType` is a fixed literal 2 that the user must not be able to type or pick,
  // so every field edit re-asserts it instead of trusting the seeded draft.
  const changeGroupDisk = (patch) => onChange({ ...resource, kind: 'group-disk', diskType: 2, ...patch });
  const changeDirId = (value) => {
    // Clearing the box means "the space root", so the key is removed rather than
    // written as an empty string (see `normalizeCloudResource` in model.mjs).
    const next = { ...resource, kind: 'group-disk', diskType: 2 };
    if (value === '') delete next.dirId;
    else next.dirId = value;
    onChange(next);
  };
  const input = (labelKey, field, placeholderKey, testId) => h('label', { className: 'ecpan-cloud__field' },
    h('span', { className: 'ecpan-cloud__label' }, t(labelKey)),
    h('input', {
      className: 'ecpan-cloud__input', value: resource[field] ?? '', required: true, maxLength: 512,
      autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, placeholder: t(placeholderKey),
      'data-testid': testId, onChange: (event) => onChange({ ...resource, [field]: event.target.value }),
    }));
  return h('fieldset', { className: 'ecpan-cloud__resource', disabled },
    h('legend', null, t('resourceLegend', { index: index + 1 })),
    h('div', { className: 'ecpan-cloud__heading' },
      h('label', { className: 'ecpan-cloud__field' }, h('span', { className: 'ecpan-cloud__label' }, t('resourceType')),
        h('select', {
          className: 'ecpan-cloud__select', value: resource.kind, 'data-testid': `grant-resource-${index}-kind`,
          'aria-label': `${t('resourceLegend', { index: index + 1 })} ${t('resourceType')}`,
          onChange: (event) => changeKind(event.target.value),
        }, h('option', { value: 'drive-root' }, `${t('resourceDrive')} (drive-root)`),
        h('option', { value: 'group-space' }, `${t('resourceGroup')} (group-space)`),
        h('option', { value: 'group-disk' }, `${t('resourceGroupDisk')} (group-disk)`),
        h('option', { value: 'conversation' }, `${t('resourceConversation')} (conversation)`),
        h('option', { value: 'delivery-target' }, `${t('resourceDelivery')} (delivery-target)`))),
      h(Button, {
        kind: 'danger', onClick: onRemove, disabled: removeDisabled,
        'aria-label': t('removeResource', { index: index + 1 }), 'data-testid': `grant-resource-${index}-remove`,
      }, t('removeResource', { index: index + 1 }))),
    resource.kind === 'drive-root' ? h('div', { className: 'ecpan-cloud__resource-fields' },
      input('parentId', 'parentId', 'parentIdPlaceholder', `grant-resource-${index}-parent`),
      h('label', { className: 'ecpan-cloud__check' }, h('input', {
        type: 'checkbox', checked: resource.recursive === true, 'data-testid': `grant-resource-${index}-recursive`,
        onChange: (event) => onChange({ ...resource, recursive: event.target.checked }),
      }), h('span', null, t('recursive')), h('small', null, t('recursiveHelp'))))
      : resource.kind === 'group-space' ? h('div', { className: 'ecpan-cloud__resource-fields' },
        input('groupId', 'groupId', 'groupIdPlaceholder', `grant-resource-${index}-group`),
        input('dirId', 'dirId', 'dirIdPlaceholder', `grant-resource-${index}-dir`))
        : resource.kind === 'group-disk' ? h('div', { className: 'ecpan-cloud__resource-fields' },
          h('label', { className: 'ecpan-cloud__field' },
            h('span', { className: 'ecpan-cloud__label' }, t('groupDiskGroupId')),
            h('input', {
              className: 'ecpan-cloud__input', value: resource.groupId ?? '', required: true, maxLength: 32,
              inputMode: 'numeric', pattern: '[0-9]{1,32}',
              autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false,
              placeholder: t('groupDiskGroupIdPlaceholder'),
              'data-testid': `grant-resource-${index}-group-disk-group`,
              onChange: (event) => changeGroupDisk({ groupId: event.target.value }),
            })),
          h('label', { className: 'ecpan-cloud__field' },
            h('span', { className: 'ecpan-cloud__label' }, t('groupDiskDirId')),
            h('input', {
              className: 'ecpan-cloud__input', value: resource.dirId ?? '', required: false, maxLength: 512,
              autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false,
              placeholder: t('groupDiskDirIdHint'),
              'data-testid': `grant-resource-${index}-group-disk-dir`,
              onChange: (event) => changeDirId(event.target.value),
            })),
          h('p', { className: 'ecpan-cloud__help' }, t('groupDiskTypeHelp')))
        : resource.kind === 'conversation' ? h('div', { className: 'ecpan-cloud__resource-fields' },
          input('conversationId', 'conversationId', 'conversationIdPlaceholder', `grant-resource-${index}-conversation`),
          h('p', { className: 'ecpan-cloud__help' }, t('conversationHelp')))
          : h('div', { className: 'ecpan-cloud__resource-fields' },
            input('targetId', 'targetId', 'targetIdPlaceholder', `grant-resource-${index}-target`),
            h('p', { className: 'ecpan-cloud__help' }, t('targetHelp'))));
}

/**
 * 云盘「群组空间」id 白名单编辑。
 *
 * 为什么手填而不是像 IM 群那样搜索选择：`groupsSearch` 走的是 IM 通道，返回的是 IM 群；
 * 云盘群组空间是**另一个命名空间**（`cloud/config.mjs` 的 group-disk 分支明确不读
 * `groups.authorizedGroupIds`）。拿 IM 的搜索结果去填这里就是直接串数据，所以这里只收
 * 手输的纯数字 id，`g123` 会被 `normalizeEcpanSpaceId` 拒掉。
 *
 * 这个控件本身就是补的缺口：面板此前能在 Grant 里选 `group-disk` 资源，却没有任何地方
 * 授权那个空间，于是 `evaluateCloudAccess` 永远答 `GROUP_NOT_AUTHORIZED`——Grant 可以
 * 建得完全正确，一个字节也读不到。
 *
 * 手输之所以必须配一个「从列表选择」入口：云盘群组空间没有按名字搜索的接口（IM 群有，
 * 因为走的是另一个通道），所以除了枚举列表没有别的办法知道那个数字。真实使用里没人
 * 记得住 750780 这类 id，只有手输框等于这个功能不可用。手输框保留为兜底：列表读不出来
 * （无 transport、上游拒绝）时，知道 id 的人仍然可以授权。
 */
function SpaceIdList({ value, onChange, disabled, load, providerId, t }) {
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState(null);
  const [picker, setPicker] = useState(null);
  const [picking, setPicking] = useState(false);
  const inputId = useId();
  const alive = useRef(true);

  useEffect(() => () => { alive.current = false; }, []);

  const add = () => {
    let id;
    try {
      id = normalizeEcpanSpaceId(draft);
    } catch {
      setNote({ tone: 'error', message: t('groupDisksInvalid') });
      return;
    }
    if (value.includes(id)) {
      setNote({ tone: 'warning', message: t('groupDisksDuplicate') });
      return;
    }
    onChange([...value, id]);
    setDraft('');
    setNote(null);
  };

  const choose = (space) => {
    let id;
    try {
      id = normalizeEcpanSpaceId(space?.spaceId);
    } catch {
      setNote({ tone: 'error', message: t('groupDisksInvalid') });
      return;
    }
    if (value.includes(id)) {
      setNote({ tone: 'warning', message: t('groupDisksDuplicate') });
      return;
    }
    onChange([...value, id]);
    setNote(null);
  };

  const openPicker = async () => {
    setPicking(true);
    setPicker({ phase: 'loading', items: [] });
    setNote(null);
    try {
      const items = await load(providerId);
      if (!alive.current) return;
      setPicker({ phase: 'ready', items: Array.isArray(items) ? items : [] });
    } catch (error) {
      if (!alive.current) return;
      // 只留下稳定 code：上游原文可能带账号/空间细节，而面板恢复操作并不需要它。
      // 这里也不把它塞进 note（note 是给用户动作的反馈），失败是列表自己的状态。
      setPicker({ phase: 'error', items: [], code: errorCode(error) || 'UNKNOWN' });
    } finally {
      if (alive.current) setPicking(false);
    }
  };

  return h('div', null,
    h('div', { className: 'ecpan-cloud__chips', 'aria-label': t('groupDisksTitle'), 'data-testid': 'group-disks' },
      value.length === 0
        ? h('span', { className: 'ecpan-cloud__help', 'data-testid': 'group-disks-empty' }, t('groupDisksEmpty'))
        : value.map((id) => h('span', { className: 'ecpan-cloud__chip', key: id, title: id },
          h('span', null, h('code', null, id)),
          h('button', {
            type: 'button', disabled, onClick: () => onChange(value.filter((candidate) => candidate !== id)),
            'aria-label': t('removeSpace', { id }), 'data-testid': `group-disk-remove-${id}`,
          }, '×')))),
    h('div', { className: 'ecpan-cloud__search' },
      h('label', { className: 'ecpan-cloud__label', htmlFor: inputId }, t('groupDisksInputLabel')),
      h('input', {
        id: inputId, className: 'ecpan-cloud__input', value: draft, disabled, maxLength: 32,
        inputMode: 'numeric', autoComplete: 'off', spellCheck: false,
        placeholder: t('groupDisksPlaceholder'), 'data-testid': 'group-disk-input',
        onChange: (event) => { setDraft(event.target.value); setNote(null); },
        onKeyDown: (event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          add();
        },
      }),
      h(Button, { onClick: add, disabled, 'data-testid': 'group-disk-add' }, t('groupDisksAdd'))),
    h('div', { className: 'ecpan-cloud__actions' },
      h(Button, {
        onClick: () => void openPicker(), disabled: disabled || picking,
        'aria-busy': picking || undefined, 'data-testid': 'group-disk-pick',
      }, t('groupDiskPickerOpen')),
      h('span', { className: 'ecpan-cloud__help' }, t('groupDiskPickerHelp'))),
    picker === null ? null : picker.phase === 'loading'
      ? h('p', { className: 'ecpan-cloud__help', role: 'status', 'data-testid': 'group-disk-picker-loading' },
        t('groupDiskPickerLoading'))
      : picker.phase === 'error'
        ? h('p', {
          className: 'ecpan-cloud__help', 'data-tone': 'error', role: 'alert',
          'data-testid': 'group-disk-picker-error',
        }, t('groupDiskPickerFailed', { code: picker.code }))
        : picker.items.length === 0
          ? h('p', { className: 'ecpan-cloud__help', 'data-testid': 'group-disk-picker-empty' },
            t('groupDiskPickerEmpty'))
          : h('ul', { className: 'ecpan-cloud__hits', 'aria-label': t('groupDiskPickerTitle') },
            picker.items.map((space) => h('li', { key: space.spaceId },
              h('button', {
                type: 'button', disabled, 'data-testid': `group-disk-option-${space.spaceId}`,
                onClick: () => choose(space),
              }, h('span', null, `${space.name} · `, h('code', null, space.spaceId)))))),
    note ? h('p', {
      className: 'ecpan-cloud__help', 'data-tone': note.tone,
      role: note.tone === 'error' ? 'alert' : undefined, 'data-testid': 'group-disk-note',
    }, note.message) : null);
}

function GrantEditor({ mode, grant, busy, writeDisabled, onCancel, onSave, onRefresh, t }) {
  const editing = mode === 'edit';
  const timing = editing ? cloudGrantTiming(grant) : 'current';
  const [draft, setDraft] = useState(() => createCloudGrantDraft(grant));
  const [error, setError] = useState(null);
  const update = (patch) => { setDraft((current) => ({ ...current, ...patch })); setError(null); };
  const submit = async (event) => {
    event.preventDefault();
    setError(null);
    try {
      const value = validateCloudGrantInput({
        callerId: draft.callerId,
        scopes: draft.scopes,
        resources: draft.resources,
        expiresAt: draft.expiryMode === 'permanent' ? null : fromDateTimeLocal(draft.expiryInput),
        enabled: editing && timing !== 'expired' && timing !== 'invalid' ? grant.enabled : false,
      });
      await onSave(value);
    } catch (caught) {
      setError({ conflict: isCloudRevisionConflict(caught), message: t(cloudErrorKey(caught)) });
    }
  };
  return h('form', { className: 'ecpan-cloud__editor', onSubmit: submit, 'aria-label': t(editing ? 'editGrant' : 'newGrant'), 'data-testid': 'grant-editor' },
    h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
      h('h4', { className: 'ecpan-cloud__subtitle' }, t(editing ? 'editGrant' : 'newGrant')),
      h('p', { className: 'ecpan-cloud__help' }, t(editing ? 'editGrantDescription' : 'newGrantDescription', { revision: grant?.revision }))),
    editing ? h('span', { className: 'ecpan-cloud__badge' }, t('revision', { revision: grant.revision })) : null),
    h('label', { className: 'ecpan-cloud__field' }, h('span', { className: 'ecpan-cloud__label' }, t('callerId')),
      h('input', {
        className: 'ecpan-cloud__input', value: draft.callerId, readOnly: editing, disabled: busy || writeDisabled,
        required: true, maxLength: 512, autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false,
        placeholder: t('callerIdPlaceholder'), 'data-testid': 'grant-caller',
        onChange: (event) => update({ callerId: event.target.value }),
      }), editing ? h('small', { className: 'ecpan-cloud__help' }, t('callerIdImmutable')) : null),
    h('fieldset', { className: 'ecpan-cloud__scopes', disabled: busy || writeDisabled },
      h('legend', { className: 'ecpan-cloud__label' }, t('scopesLegend')),
      CLOUD_SCOPE_OPTIONS.map((option) => h('label', { key: option.value, className: 'ecpan-cloud__scope' },
        h('input', {
          type: 'checkbox', checked: draft.scopes.includes(option.value), 'data-testid': `grant-scope-${option.value}`,
          onChange: (event) => update({ scopes: event.target.checked
            ? [...draft.scopes, option.value] : draft.scopes.filter((scope) => scope !== option.value) }),
        }), h('span', null, t(option.labelKey)), h('code', null, option.value),
        h('small', null, t('scopeAccessible', {
          kinds: SCOPE_RESOURCE_RULES[option.value]?.kinds.map((kind) => resourceKindText(kind, t)).join(' / ') ?? '—',
        })))),
      draft.scopes.includes('wps.write') ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note' }, t('wpsWarning')) : null,
      draft.legacyScopes.length > 0 ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note' },
        t('legacyScopesWarning', { scopes: draft.legacyScopes.join(', ') })) : null),
    h('section', { className: 'ecpan-cloud__resources', 'aria-label': t('resourcesTitle') },
      h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
        h('h4', { className: 'ecpan-cloud__subtitle' }, t('resourcesTitle')),
        h('p', { className: 'ecpan-cloud__help' }, t('resourcesDescription'))),
      h(Button, {
        onClick: () => update({ resources: [...draft.resources, { kind: 'drive-root', parentId: '', recursive: false }] }),
        disabled: busy || writeDisabled, 'data-testid': 'grant-resource-add',
      }, t('addResource'))),
      draft.resources.map((resource, index) => h(ResourceEditor, {
        key: index, resource, index, disabled: busy || writeDisabled, t,
        onChange: (next) => update({ resources: draft.resources.map((current, position) => position === index ? next : current) }),
        onRemove: () => update({ resources: draft.resources.filter((_, position) => position !== index) }),
        removeDisabled: busy || writeDisabled || draft.resources.length === 1,
      })),
      draft.resources.length === 0 ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'error', role: 'alert' }, t('atLeastResource')) : null,
      draft.legacyResources.length > 0 ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note' },
        t('legacyResourcesWarning', { kinds: draft.legacyResources.map((resource) => resourceKindText(resource.kind, t)).join(', ') })) : null),
    h('div', { className: 'ecpan-cloud__grid' },
      h('label', { className: 'ecpan-cloud__field' }, h('span', { className: 'ecpan-cloud__label' }, t('expiry')),
        h('select', {
          className: 'ecpan-cloud__select', value: draft.expiryMode, disabled: busy || writeDisabled,
          'data-testid': 'grant-expiry-mode', onChange: (event) => update({ expiryMode: event.target.value }),
        }, h('option', { value: 'permanent' }, t('expiryPermanent')), h('option', { value: 'date' }, t('expiryDate')))),
      draft.expiryMode === 'date' ? h('label', { className: 'ecpan-cloud__field' },
        h('span', { className: 'ecpan-cloud__label' }, t('expiresAt')),
        h('input', {
          className: 'ecpan-cloud__input', type: 'datetime-local', value: draft.expiryInput, required: true,
          disabled: busy || writeDisabled, 'data-testid': 'grant-expiry',
          onChange: (event) => update({ expiryInput: event.target.value }),
        })) : h('p', { className: 'ecpan-cloud__help' }, t('permanentHelp'))),
    h(SwitchRow, {
      label: t('enableGrant'),
      description: !editing ? t('enableNewDescription') : timing === 'expired' || timing === 'invalid'
        ? t('enableExpiredDescription') : t('enableEditDescription'),
      checked: editing ? grant.enabled : false, disabled: true, onChange: () => undefined, testId: 'grant-enabled-readonly',
    }),
    error ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'error', role: 'alert', 'data-testid': 'grant-editor-error' },
      h('p', null, error.message), error.conflict ? h(Button, { onClick: onRefresh, disabled: busy, 'data-testid': 'grant-editor-refresh' }, t('refreshLatest')) : null) : null,
    h('div', { className: 'ecpan-cloud__actions' },
      h(Button, { onClick: onCancel, disabled: busy, 'data-testid': 'grant-cancel' }, t('cancel')),
      h(Button, { type: 'submit', kind: 'primary', disabled: busy || writeDisabled, 'data-testid': 'grant-submit' },
        busy ? t('savingGrant') : t(editing ? 'saveGrant' : 'createGrant'))));
}

function formatTime(value, locale) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/**
 * `resourceKindLabel` lives in `model.mjs` and predates `group-disk`; it answers
 * "Unknown resource" for it. Rendering that for a kind a Grant genuinely carries is
 * the same user-visible defect as not rendering the kind at all, so the panel owns
 * the one extra label it needs instead of falling back to an "unknown" string.
 */
export function resourceKindText(kind, t) {
  return kind === 'group-disk' ? t('resourceGroupDisk') : resourceKindLabel(kind, t);
}

export function resourceSummary(resource, t) {
  if (resource.kind === 'drive-root') return t('resourceDriveSummary', {
    id: resource.parentId ?? '—', recursive: t(resource.recursive === true ? 'yes' : 'no'),
  });
  if (resource.kind === 'group-space') return t('resourceGroupSummary', { group: resource.groupId ?? '—', dir: resource.dirId ?? '—' });
  if (resource.kind === 'group-disk') {
    // A directory id is the provider's 32-hex `appFileId`: the rows stay scannable by
    // showing its first 8 characters. An absent `dirId` is the space root, not "—".
    const dir = typeof resource.dirId === 'string' && resource.dirId ? resource.dirId.slice(0, 8) : '';
    return dir
      ? t('resourceGroupDiskSummaryDir', { group: resource.groupId ?? '—', dir })
      : t('resourceGroupDiskSummary', { group: resource.groupId ?? '—' });
  }
  if (resource.kind === 'conversation') return t('resourceConversationSummary', { id: resource.conversationId ?? '—' });
  if (resource.kind === 'delivery-target') return t('resourceDeliverySummary', { id: resource.targetId ?? '—' });
  return resourceKindText(resource.kind, t);
}

function GrantRow({ grant, account, busy, phase, onEdit, onToggle, onConfirm, t, locale }) {
  const [confirming, setConfirming] = useState(false);
  const [confirmingAccount, setConfirmingAccount] = useState(false);
  const [allowMapping, setAllowMapping] = useState(false);
  const timing = cloudGrantTiming(grant);
  const migrating = grant.migrationState === NEEDS_ACCOUNT_CONFIRMATION || grant.cloudSubject === null;
  const differentProvider = account.ready && grant.providerId !== account.providerId;
  const stale = account.ready && !migrating && (grant.cloudSubject !== account.cloudSubject || grant.accountEpoch !== account.accountEpoch);
  const nextEnabled = !grant.enabled;
  const blockedEnable = migrating || stale || differentProvider || timing === 'expired' || timing === 'invalid';
  const timingKey = timing === 'current' ? null : timing;
  const disabled = busy !== null || phase !== 'ready';
  const writeDisabled = disabled || !account.ready;
  return h('li', {
    className: 'ecpan-cloud__grant', 'data-grant-id': grant.grantId, 'data-enabled': grant.enabled,
    'data-testid': `grant-row-${grant.grantId}`,
  },
  h('div', { className: 'ecpan-cloud__heading' },
    h('div', { className: 'ecpan-cloud__grant-title' }, h('code', { title: grant.callerId }, grant.callerId || '—'),
      h('span', { className: 'ecpan-cloud__badge', 'data-tone': grant.enabled ? 'success' : 'muted' }, t(grant.enabled ? 'statusEnabled' : 'statusDisabled')),
      migrating ? h('span', { className: 'ecpan-cloud__badge', 'data-tone': 'warning' }, t('needsConfirmation')) : null,
      stale ? h('span', { className: 'ecpan-cloud__badge', 'data-tone': 'warning' }, t('staleAccount')) : null,
      timingKey ? h('span', { className: 'ecpan-cloud__badge', 'data-tone': 'warning' }, t(timingKey)) : null),
    h('div', { className: 'ecpan-cloud__actions' },
      h(Button, {
        onClick: onEdit, disabled: writeDisabled || stale || migrating || differentProvider,
        title: stale || differentProvider ? t('staleHelp') : migrating ? t('migrationHelp') : undefined,
        'data-testid': `grant-edit-${grant.grantId}`,
      }, t('edit')),
      h(Button, {
        kind: grant.enabled ? 'danger' : 'secondary', onClick: () => setConfirming(true),
        disabled: disabled || (nextEnabled && (writeDisabled || blockedEnable)),
        title: nextEnabled && blockedEnable ? t(migrating ? 'migrationHelp' : stale || differentProvider ? 'staleHelp' : timing === 'expired' ? 'expiredHelp' : 'errorInvalidGrant') : undefined,
        'data-testid': `grant-toggle-${grant.grantId}`,
      }, t(grant.enabled ? 'disableRevoke' : 'enable')))),
  h('dl', { className: 'ecpan-cloud__meta' },
    h('div', null, h('dt', null, t('provider')), h('dd', null, h('code', null, grant.providerId))),
    h('div', null, h('dt', null, t('revisionLabel')), h('dd', null, h('code', null, String(grant.revision)))),
    h('div', null, h('dt', null, t('grantId')), h('dd', null, h('code', null, grant.grantId))),
    h('div', null, h('dt', null, t('expiryLabel')), h('dd', null,
      grant.expiresAt ? h('time', { dateTime: grant.expiresAt }, formatTime(grant.expiresAt, locale)) : t('permanent'))),
    grant.notBefore ? h('div', null, h('dt', null, t('notBeforeLabel')), h('dd', null,
      h('time', { dateTime: grant.notBefore }, formatTime(grant.notBefore, locale)))) : null,
    stale ? h('div', null, h('dt', null, t('currentEpoch')), h('dd', null,
      t('loginEpoch', { epoch: grant.accountEpoch ?? '—', current: account.accountEpoch ?? '—' }))) : null),
  h('div', null, h('h5', { className: 'ecpan-cloud__label' }, t('allowedOperations')),
    h('div', { className: 'ecpan-cloud__scope-tags' }, grant.scopes.map((scope) => h('span', { className: 'ecpan-cloud__scope-tag', key: scope },
      h('span', null, scopeLabel(scope, t)), h('code', null, scope))))),
  h('div', null, h('h5', { className: 'ecpan-cloud__label' }, t('allowedResources', { count: grant.resources.length })),
    h('ul', { className: 'ecpan-cloud__resource-list' }, grant.resources.map((resource, index) => h('li', { key: `${resource.kind}:${index}` }, resourceSummary(resource, t))))),
  migrating ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note' }, t('migrationHelp')) : null,
  stale || differentProvider ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note' }, t('staleHelp')) : null,
  timing === 'expired' ? h('p', { className: 'ecpan-cloud__help', role: 'note' }, t('expiredHelp')) : null,
  timing === 'pending' ? h('p', { className: 'ecpan-cloud__help', role: 'note' }, t('pendingHelp')) : null,
  confirming ? h('div', { className: 'ecpan-cloud__confirm', role: 'alert' },
    h('p', null, t(nextEnabled ? 'confirmEnableBody' : 'confirmDisableBody', { caller: grant.callerId })),
    h('div', { className: 'ecpan-cloud__actions' },
      h(Button, { onClick: () => setConfirming(false), disabled: busy !== null }, t('cancel')),
      h(Button, {
        kind: nextEnabled ? 'primary' : 'danger', disabled: disabled || (nextEnabled && (writeDisabled || blockedEnable)),
        'data-testid': `grant-confirm-toggle-${grant.grantId}`, onClick: () => void onToggle(),
      }, busy !== null ? t('confirming') : t(nextEnabled ? 'confirmEnable' : 'confirmDisable')))) : null,
  migrating && account.ready ? h('div', { className: 'ecpan-cloud__confirm' },
    h('p', null, t('confirmAccountBody', { account: account.displayName ?? account.cloudSubject ?? account.providerId })),
    grant.providerId !== account.providerId ? h('label', { className: 'ecpan-cloud__check' }, h('input', {
      type: 'checkbox', checked: allowMapping, 'data-testid': `grant-confirm-mapping-${grant.grantId}`,
      onChange: (event) => setAllowMapping(event.target.checked),
    }), h('span', null, t('providerMapping', { from: grant.providerId, to: account.providerId })), h('small', null, t('providerMappingHelp'))) : null,
    h('div', { className: 'ecpan-cloud__actions' }, h(Button, {
      kind: 'primary', disabled: writeDisabled || (grant.providerId !== account.providerId && !allowMapping),
      'data-testid': `grant-confirm-${grant.grantId}`,
      onClick: () => { setConfirmingAccount(true); void Promise.resolve(onConfirm(allowMapping)).finally(() => setConfirmingAccount(false)); },
    }, confirmingAccount ? t('confirmingAccount') : t('confirmAccount')))) : null);
}

export function EcpanCloudPanel({ t: suppliedT, locale = 'zh', remote, mounted: remoteMounted = true }) {
  const fallbackT = useMemo(() => translator(locale), [locale]);
  const t = typeof suppliedT === 'function' ? suppliedT : fallbackT;
  // Cordis Service property access may create a fresh proxy on each render. Keep
  // one namespace reference or the loading effect would retrigger indefinitely.
  // A failed mount must not even read the namespace: its Cordis service proxy
  // rejects an undeclared nested property before optional chaining can help.
  const cloud = useMemo(() => remoteMounted ? remote?.ecpanCloud : undefined, [remote, remoteMounted]);
  const [status, setStatus] = useState(null);
  const [providers, setProviders] = useState([]);
  const [providerId, setProviderId] = useState('');
  const [snapshot, setSnapshot] = useState(() => emptyCloudSnapshot());
  const [configDraft, setConfigDraft] = useState(() => normalizeCloudConfig(null));
  const [phase, setPhase] = useState(cloud ? 'loading' : 'unavailable');
  const [loadError, setLoadError] = useState(null);
  const [failure, setFailure] = useState(null);
  const [configFeedback, setConfigFeedback] = useState(null);
  const [grantFeedback, setGrantFeedback] = useState(null);
  const [confirmConfig, setConfirmConfig] = useState(false);
  const [editor, setEditor] = useState(null);
  const [busy, setBusy] = useState(null);
  const mounted = useRef(true);
  const sequence = useRef(0);
  const savedConfigKey = JSON.stringify(snapshot.config);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; sequence.current += 1; };
  }, []);

  useEffect(() => {
    setConfigDraft(normalizeCloudConfig(snapshot.config, snapshot.providerId));
    setConfirmConfig(false);
  }, [savedConfigKey, snapshot.providerId]);

  const applySnapshot = useCallback((value, selected) => {
    const next = normalizeCloudSnapshot(value, selected);
    if (!mounted.current) return next;
    setSnapshot(next);
    setPhase('ready');
    return next;
  }, []);

  const load = useCallback(async (requested) => {
    if (!cloud) return null;
    const ticket = ++sequence.current;
    setPhase('loading'); setLoadError(null);
    try {
      const hostStatus = await unwrapRemote(cloud.status());
      const list = Array.isArray(hostStatus?.providers) ? hostStatus.providers
        : Array.isArray(hostStatus?.connection?.bots) ? hostStatus.connection.bots : [];
      const selected = requested && list.some((entry) => entry.providerId === requested) ? requested
        : providerId && list.some((entry) => entry.providerId === providerId) ? providerId
          : list.find((entry) => entry.ready)?.providerId ?? list[0]?.providerId ?? '';
      if (!mounted.current || ticket !== sequence.current) return null;
      setStatus(hostStatus); setProviders(list); setProviderId(selected);
      if (!selected) {
        setSnapshot(emptyCloudSnapshot()); setPhase('ready'); return null;
      }
      const value = await unwrapRemote(cloud.settingsGet(selected));
      if (!mounted.current || ticket !== sequence.current) return null;
      return applySnapshot(value, selected);
    } catch (error) {
      if (!mounted.current || ticket !== sequence.current) return null;
      setLoadError(error); setPhase('error');
      return null;
    }
  }, [cloud, providerId, applySnapshot]);

  useEffect(() => { void load(''); }, [cloud]);

  const changeProvider = useCallback((selected) => {
    // GrantEditor owns its draft internally. Merely hiding it during loading and
    // remounting it for the next provider would resurrect the old caller/resource
    // draft with a valid-looking submit button. Close every provider-scoped edit
    // and clear stale feedback before starting the new snapshot load.
    setEditor(null);
    setFailure(null);
    setGrantFeedback(null);
    setConfigFeedback(null);
    setConfirmConfig(false);
    void load(selected);
  }, [load]);

  const refreshSnapshot = useCallback(async (selected = providerId) => {
    if (!cloud || !selected) return null;
    const value = await unwrapRemote(cloud.settingsGet(selected));
    return applySnapshot(value, selected);
  }, [cloud, providerId, applySnapshot]);

  /**
   * 「一并开启」：由 SourcesPanel 触发，只把 `enabled` 与 `domains.knowledge` 打开。
   *
   * 写入的是**合并后的完整配置**：`settingsSet` 是整份替换，任何一个漏掉的字段都会
   * 静默关掉用户其它开关（`groupDisks` 尤其危险——它是来源自己写进白名单的空间）。
   * 因此以当前草稿为底，而不是只发两个字段。
   */
  const turnOnKnowledge = useCallback(async () => {
    if (!cloud || !providerId) {
      throw Object.assign(new Error('ecpanCloud is not mounted'), { code: 'ECPAN_CLOUD_REMOTE_METHOD_MISSING' });
    }
    setBusy('knowledge-on');
    setFailure(null);
    setConfigFeedback(null);
    setConfirmConfig(false);
    try {
      const merged = normalizeCloudConfig({
        ...configDraft,
        enabled: true,
        domains: { ...configDraft.domains, knowledge: true },
      }, providerId);
      const value = await unwrapRemote(cloud.settingsSet(providerId, merged));
      applySnapshot(value, providerId);
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, [cloud, providerId, configDraft, applySnapshot]);

  // 来源增删会改 Host 上的空间白名单；不刷新快照，下一次保存配置表单就会用旧草稿
  // 把那项新授权覆盖掉（`settingsSet` 是整份替换）。
  const syncAfterSourcesChange = useCallback(async () => {
    try {
      await refreshSnapshot(providerId);
    } catch {
      // 快照刷新失败不改变来源操作的结果，也不该把错误抛给来源面板。
    }
  }, [refreshSnapshot, providerId]);

  const writeDisabled = !snapshot.account.ready || busy !== null || phase !== 'ready';
  const configDirty = JSON.stringify(configDraft) !== savedConfigKey;
  const enabling = configDraft.enabled && !snapshot.config.enabled
    || CLOUD_DOMAIN_OPTIONS.some(({ id }) => configDraft.domains[id] && !snapshot.config.domains[id]);
  const anyDomainEnabled = configDraft.enabled || Object.values(configDraft.domains).some(Boolean);
  const updateConfig = (patch) => {
    setConfigDraft((current) => normalizeCloudConfig({ ...current, ...patch }, providerId));
    setConfigFeedback(null); setConfirmConfig(false);
  };

  const persistConfig = async () => {
    if (!cloud || writeDisabled) return;
    setBusy('settings'); setConfigFeedback(null); setFailure(null); setConfirmConfig(false);
    try {
      const value = await unwrapRemote(cloud.settingsSet(providerId, normalizeCloudConfig(configDraft, providerId)));
      applySnapshot(value, providerId);
      if (mounted.current) setConfigFeedback({ tone: 'success', message: t('configSaved') });
    } catch (error) {
      if (mounted.current) setConfigFeedback({ tone: 'error', message: t(cloudErrorKey(error)) });
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const saveConfig = async (event) => {
    event.preventDefault();
    if (writeDisabled || !configDirty) return;
    if (enabling) { setConfirmConfig(true); return; }
    await persistConfig();
  };

  const saveGrant = async (input) => {
    if (!editor || writeDisabled) return;
    setBusy('grant-save'); setFailure(null); setGrantFeedback(null);
    try {
      if (editor.mode === 'edit') {
        const { callerId, ...patch } = input;
        await unwrapRemote(cloud.grantsUpdate(providerId, editor.grant.grantId, patch, editor.grant.revision));
      } else {
        await unwrapRemote(cloud.grantsCreate(providerId, input));
      }
      await refreshSnapshot(providerId);
      if (mounted.current) {
        setEditor(null);
        setGrantFeedback({ tone: 'success', message: t(editor.mode === 'edit' ? 'grantSaved' : 'grantCreated') });
      }
    } catch (error) {
      if (mounted.current) setFailure(error);
      throw error;
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const toggleGrant = async (grant) => {
    const enablingGrant = !grant.enabled;
    setBusy(`grant-toggle:${grant.grantId}`); setFailure(null); setGrantFeedback(null);
    try {
      const updated = enablingGrant
        ? await unwrapRemote(cloud.grantsUpdate(providerId, grant.grantId, { enabled: true }, grant.revision))
        : await unwrapRemote(cloud.grantsRevoke(grant.providerId, grant.grantId, grant.revision));
      await refreshSnapshot(providerId);
      if (mounted.current) setGrantFeedback({ tone: 'success', message: t(enablingGrant ? 'enabledNotice' : 'disabledNotice', {
        caller: grant.callerId, revision: updated?.revision ?? grant.revision + 1,
      }) });
    } catch (error) {
      if (mounted.current) setFailure(error);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const confirmGrant = async (grant, allowProviderMapping) => {
    setBusy(`grant-confirm:${grant.grantId}`); setFailure(null); setGrantFeedback(null);
    try {
      const result = await unwrapRemote(cloud.grantsConfirm(providerId, grant.grantId, grant.revision, allowProviderMapping));
      await refreshSnapshot(providerId);
      if (mounted.current) setGrantFeedback({ tone: 'success', message: t('confirmedNotice', {
        caller: grant.callerId, revision: result?.grant?.revision ?? grant.revision + 1,
      }) });
    } catch (error) {
      if (mounted.current) setFailure(error);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const refreshAfterConflict = async () => {
    setEditor(null); setFailure(null); setGrantFeedback(null);
    await load(providerId);
  };

  const searchGroups = useCallback(async (keyword) => {
    const result = await unwrapRemote(cloud.groupsSearch(providerId, keyword));
    return Array.isArray(result) ? result : result?.items ?? [];
  }, [cloud, providerId]);
  const resolveGroups = useCallback(async (ids) => {
    const result = await unwrapRemote(cloud.groupsResolve(providerId, ids));
    return Array.isArray(result) ? result : result?.items ?? [];
  }, [cloud, providerId]);
  // 云盘群组空间没有名称搜索接口，只能整列表枚举；Host 已把条目收敛成
  // `{ spaceId, name }`（见 `cloud/management.mjs` 的 `listGroupDisks`）。
  const loadGroupDisks = useCallback(async (selected) => {
    if (!cloud || !selected) return [];
    // 老 Host 没有声明这个方法：读属性本身可能抛（Cordis 服务代理会拒绝未声明的嵌套
    // 属性），所以要包起来，并给面板一个稳定 code 去显示，而不是一个 TypeError。
    let call;
    try {
      call = cloud.groupDisksList;
    } catch {
      call = undefined;
    }
    if (typeof call !== 'function') {
      throw Object.assign(new Error('groupDisksList is not exposed by this Host'), {
        code: 'ECPAN_CLOUD_REMOTE_METHOD_MISSING',
      });
    }
    const result = await unwrapRemote(call.call(cloud, selected));
    return Array.isArray(result) ? result : [];
  }, [cloud]);

  const account = snapshot.account;
  const accountName = account.displayName || account.cloudSubject;
  const accountError = account.error;
  return h('section', { className: 'ecpan-cloud', 'aria-label': t('title'), 'aria-busy': busy !== null },
    h('style', null, styles),
    h('div', null, h('h4', { className: 'ecpan-cloud__title' }, t('title')), h('p', { className: 'ecpan-cloud__copy' }, t('description'))),
    phase === 'unavailable' ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'error', role: 'alert', 'data-testid': 'remote-missing' },
      h('strong', null, t('remoteMissingTitle')), h('p', null, t('remoteMissingBody'))) : null,
    phase !== 'unavailable' ? h('section', { className: 'ecpan-cloud__section', 'aria-labelledby': 'ecpan-cloud-account' },
      h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
        h('h4', { className: 'ecpan-cloud__subtitle', id: 'ecpan-cloud-account' }, t('accountTitle')),
        h('p', { className: 'ecpan-cloud__help' }, t('accountDescription'))),
      h('div', { className: 'ecpan-cloud__actions' },
        h('span', { className: 'ecpan-cloud__badge', 'data-tone': account.ready ? 'success' : 'warning', 'data-testid': 'account-ready' },
          t(account.ready ? 'accountReady' : 'accountNotReady')),
        h(Button, { onClick: () => void load(providerId), disabled: phase === 'loading' || busy !== null, 'data-testid': 'refresh-cloud' },
          phase === 'loading' ? t('refreshing') : t('refresh')))),
      h('label', { className: 'ecpan-cloud__field' }, h('span', { className: 'ecpan-cloud__label' }, t('providerLabel')),
        h('select', {
          className: 'ecpan-cloud__select', value: providerId, disabled: busy !== null || providers.length === 0,
          'data-testid': 'provider-select', onChange: (event) => changeProvider(event.target.value),
        }, providers.length === 0 ? h('option', { value: '' }, '—') : providers.map((provider) => h('option', { key: provider.providerId, value: provider.providerId }, provider.providerId)))),
      providers.length === 0 && phase !== 'loading' ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'warning', 'data-testid': 'no-providers' }, t('noProviders')) : null,
      h('dl', { className: 'ecpan-cloud__meta' },
        h('div', null, h('dt', null, t('accountName')), h('dd', { 'data-testid': 'account-name' }, accountName || t('unidentified'))),
        h('div', null, h('dt', null, t('accountMobile')), h('dd', null, account.mobile || t('notProvided'))),
        h('div', null, h('dt', null, t('writeAccess')), h('dd', null,
          phase !== 'ready' ? t('writeLoading') : !account.ready ? t('writeRevokeOnly') : busy !== null ? t('writeBusy') : t('writeReady')))),
      h('details', null, h('summary', null, t('technicalInfo')),
        h('p', { className: 'ecpan-cloud__help' }, `${t('currentEpoch')}: `, h('code', null, String(account.accountEpoch ?? '—'))),
        h('p', { className: 'ecpan-cloud__help' }, `${t('cloudSubject')}: `, h('code', null, account.cloudSubject ?? t('unidentified'))),
        status?.contractVersion ? h('p', { className: 'ecpan-cloud__help' }, `contractVersion: ${status.contractVersion}`) : null),
      !account.ready && phase === 'ready' ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note', 'data-testid': 'account-not-ready' },
        t('notReadyHelp'), accountError ? h('p', null, t('accountError', { code: accountError.code, reason: accountError.reason ? ` / ${accountError.reason}` : '' })) : null) : null,
      phase === 'error' ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'error', role: 'alert', 'data-testid': 'cloud-load-error' },
        h('p', null, `${t('loadFailed')} ${t(cloudErrorKey(loadError))}`),
        h(Button, { onClick: () => void load(providerId), 'data-testid': 'retry-cloud' }, t('retry'))) : null) : null,
    // 用户面的「知识库来源」放在**最上面**（账号卡之后、开关与白名单之前）：这是用户
    // 唯一真正要做的决定——"把哪个空间接进来当知识库"。开关、白名单、Grant 都是它的
    // 后台接线，放下面对普通用户只是噪音。
    phase === 'ready' && providerId ? h(SourcesPanel, {
      key: providerId,
      remote: cloud,
      providerId,
      config: configDraft,
      t,
      onTurnOnKnowledge: turnOnKnowledge,
      onSourcesChanged: syncAfterSourcesChange,
    }) : null,
    phase === 'ready' && providerId ? h('form', { className: 'ecpan-cloud__section', onSubmit: saveConfig, 'aria-label': t('configTitle'), 'data-testid': 'config-form' },
      h('div', null, h('h4', { className: 'ecpan-cloud__subtitle' }, t('configTitle')),
        h('p', { className: 'ecpan-cloud__help' }, t('configDescription')), h('p', { className: 'ecpan-cloud__help' }, t('serviceNote'))),
      h(SwitchRow, { label: t('enabled'), description: t('enabledDescription'), checked: configDraft.enabled,
        disabled: writeDisabled, onChange: (enabled) => updateConfig({ enabled }), testId: 'config-enabled' }),
      CLOUD_DOMAIN_OPTIONS.map((domain) => h(SwitchRow, {
        key: domain.id, label: t(domain.labelKey), description: t(domain.descriptionKey), checked: configDraft.domains[domain.id],
        disabled: writeDisabled, testId: `config-domain-${domain.id}`,
        onChange: (enabled) => updateConfig({ domains: { ...configDraft.domains, [domain.id]: enabled } }),
      })),
      h('section', null, h('h5', { className: 'ecpan-cloud__label' }, t('groupsTitle')), h(AuthorizedGroupPicker, {
        value: configDraft.groups.authorizedGroupIds, disabled: writeDisabled, search: searchGroups, resolve: resolveGroups, t,
        onChange: (authorizedGroupIds) => updateConfig({ groups: { authorizedGroupIds } }),
      })),
      // 云盘群组空间是独立命名空间，必须单独授权；只建 Grant 不够（见 `SpaceIdList` 注释）。
      h('section', null,
        h('h5', { className: 'ecpan-cloud__label' }, t('groupDisksTitle')),
        h('p', { className: 'ecpan-cloud__help' }, t('groupDisksHelp')),
        h(SpaceIdList, {
          value: configDraft.groupDisks.authorizedSpaceIds, disabled: writeDisabled, t,
          providerId, load: loadGroupDisks,
          onChange: (authorizedSpaceIds) => updateConfig({ groupDisks: { authorizedSpaceIds } }),
        })),
      h('p', { className: anyDomainEnabled ? 'ecpan-cloud__message' : 'ecpan-cloud__help', 'data-tone': anyDomainEnabled ? 'warning' : undefined, role: 'note' },
        t(anyDomainEnabled ? 'expandWarning' : 'allOff')),
      confirmConfig ? h('div', { className: 'ecpan-cloud__confirm', role: 'alert', 'data-testid': 'config-confirm' },
        h('strong', null, t('confirmConfigTitle')), h('p', null, t('confirmConfigBody')),
        h('div', { className: 'ecpan-cloud__actions' },
          h(Button, { onClick: () => setConfirmConfig(false), disabled: busy === 'settings' }, t('backEdit')),
          h(Button, { kind: 'primary', onClick: () => void persistConfig(), disabled: busy !== null, 'data-testid': 'config-confirm-save' },
            busy === 'settings' ? t('saving') : t('confirmEnableSave')))) : null,
      h(Feedback, { feedback: configFeedback, testId: 'config-feedback' }),
      h('div', { className: 'ecpan-cloud__actions' }, h(Button, {
        type: 'submit', kind: 'primary', disabled: writeDisabled || !configDirty || confirmConfig, 'data-testid': 'config-save',
      }, busy === 'settings' ? t('saving') : t('saveConfig')))) : null,
    phase === 'ready' && providerId ? h('section', { className: 'ecpan-cloud__section', 'aria-labelledby': 'ecpan-cloud-grants' },
      h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
        h('h4', { className: 'ecpan-cloud__subtitle', id: 'ecpan-cloud-grants' }, t('grantTitle')),
        h('p', { className: 'ecpan-cloud__help' }, t('grantDescription'))),
      h(Button, { kind: 'primary', onClick: () => setEditor({ mode: 'create', key: 'create' }),
        disabled: writeDisabled || Boolean(editor), title: !account.ready ? t('notReadyHelp') : undefined, 'data-testid': 'grant-add' }, t('addGrant'))),
      editor ? h(GrantEditor, {
        key: editor.key, mode: editor.mode, grant: editor.grant, busy: busy === 'grant-save',
        writeDisabled: writeDisabled && busy !== 'grant-save', onCancel: () => setEditor(null), onSave: saveGrant,
        onRefresh: () => void refreshAfterConflict(), t,
      }) : null,
      failure ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'error', role: 'alert', 'data-testid': 'cloud-failure' },
        t(cloudErrorKey(failure)), isCloudRevisionConflict(failure) ? h('div', null,
          h(Button, { onClick: () => void refreshAfterConflict(), disabled: busy !== null, 'data-testid': 'grant-refresh-conflict' }, t('refreshLatest'))) : null) : null,
      h(Feedback, { feedback: grantFeedback, testId: 'grant-feedback' }),
      snapshot.grants.length === 0 ? h('div', null,
        h('strong', { 'data-testid': 'grants-empty' }, t('emptyGrantTitle')), h('p', { className: 'ecpan-cloud__help' }, t('emptyGrantBody')),
        h('details', null, h('summary', null, t('developerExample')),
          h('p', { className: 'ecpan-cloud__help' }, `${t('currentProvider')}: `, h('code', null, providerId)),
          h('pre', null, h('code', null, "export const inject = ['ecpanCloud'];")),
          h('p', { className: 'ecpan-cloud__help' }, t('devInject')), h('p', { className: 'ecpan-cloud__help' }, t('devCall'))))
        : h('ul', { className: 'ecpan-cloud__list' }, snapshot.grants.map((grant) => h(GrantRow, {
          key: `${grant.grantId}:${grant.revision}`, grant, account, busy, phase, t, locale,
          onEdit: () => setEditor({ mode: 'edit', grant, key: `${grant.grantId}:${grant.revision}` }),
          onToggle: () => toggleGrant(grant), onConfirm: (allowMapping) => confirmGrant(grant, allowMapping),
        })))) : null);
}
