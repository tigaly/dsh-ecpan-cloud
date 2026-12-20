import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translator } from './locales.mjs';
import { SourcesPanel } from './sources-panel.mjs';
import { KbFullSyncCard } from './kb-full-sync.mjs';
import { baseStyles } from './theme.mjs';
import {
  CLOUD_DOMAIN_OPTIONS,
  CLOUD_SCOPE_OPTIONS,
  NEEDS_ACCOUNT_CONFIRMATION,
  SCOPE_RESOURCE_RULES,
  cloudErrorKey,
  cloudGrantTiming,
  createCloudGrantDraft,
  emptyCloudSnapshot,
  fromDateTimeLocal,
  isCloudRevisionConflict,
  normalizeCloudConfig,
  normalizeCloudSnapshot,
  resourceKindLabel,
  scopeLabel,
  unwrapRemote,
  validateCloudGrantInput,
} from './model.mjs';

const h = React.createElement;

/**
 * What only this component still needs on top of the shared sheet (`theme.mjs`):
 * the Grant editor's field sets and the read-only enable row. Everything a user
 * sees on the page — card, heading, help text, button, badge, input, message,
 * disclosure — comes from the shared sheet so the account card, the sources card
 * and this area cannot drift apart.
 */
const styles = `${baseStyles}
.ecpan-cloud__switch{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.ecpan-cloud__switch-copy{display:grid;gap:3px;min-width:0}
.ecpan-cloud__switch-copy strong{font-size:13px}
.ecpan-cloud__switch-copy small{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.ecpan-cloud__switch input{width:18px;height:18px;flex:0 0 auto}
.ecpan-cloud__editor{display:grid;gap:14px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}
.ecpan-cloud__scopes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;border:0;padding:0;margin:0}
.ecpan-cloud__scope{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 7px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px}
.ecpan-cloud__scope code,.ecpan-cloud__scope small{grid-column:2;overflow-wrap:anywhere}
.ecpan-cloud__scope small{color:var(--dsw-alias-label-secondary);font-size:11px}
.ecpan-cloud__resources{display:grid;gap:10px}
.ecpan-cloud__resource{display:grid;gap:10px;margin:0;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px}
.ecpan-cloud__resource legend{padding:0 5px;font-size:12px;font-weight:500}
.ecpan-cloud__resource-fields{display:grid;gap:10px}
.ecpan-cloud__check{display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.5}
.ecpan-cloud__grant-title{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.ecpan-cloud__grant-title>code{font-weight:400;overflow-wrap:anywhere}
.ecpan-cloud__scope-tags{display:flex;gap:6px;flex-wrap:wrap}
.ecpan-cloud__scope-tag{display:inline-grid;gap:2px;padding:5px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-1);font-size:12px}
.ecpan-cloud__resource-list{margin:0;padding-left:18px;font-size:12px;line-height:1.6;overflow-wrap:anywhere}
@media(max-width:640px){.ecpan-cloud__scopes{grid-template-columns:minmax(0,1fr)}}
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

/**
 * 「文档解析能力缺失」提示。
 *
 * docx / pptx / xlsx / pdf / 图片的正文由外部 Python + openpyxl / python-docx /
 * python-pptx / pypdf / Pillow 解析；缺包时这些文件**永远不会**进索引，而用户能观察到的
 * 只有"有些文件搜不到内容"——这条提示把那个沉默的降级说出来，并给出可以直接粘贴的安装
 * 命令（Host 探测后写在 `status().extractDeps` 上；云空间页是 root-scope 面板，没有
 * Session，喂不了 `kbStatus(agent)`）。
 *
 * **只有 `ok === false` 才渲染**：`ok === null` 是"还没测完"、`ok === true` 是"齐全"、
 * 字段缺失是旧 Host——三种都不该让用户以为自己的环境坏了。文案与命令都来自 Host/字典，
 * 组件里不写死一句话。
 *
 * @param {object} props
 * @param {{ok: boolean|null, missing: string[], installHint: string}|undefined} props.extractDeps
 * @param {(key: string, variables?: object) => string} props.t
 * @returns {object|null} the hint, or `null` when there is nothing to say
 */
export function ExtractDepsHint({ extractDeps, t }) {
  const reading = extractDeps !== null && typeof extractDeps === 'object' ? extractDeps : null;
  if (reading === null || reading.ok !== false) return null;
  const missing = Array.isArray(reading.missing)
    ? reading.missing.filter((name) => typeof name === 'string' && name !== '')
    : [];
  const installHint = typeof reading.installHint === 'string' ? reading.installHint.trim() : '';
  return h('section', {
    className: 'ecpan-cloud__section', 'data-testid': 'extract-deps-hint', 'aria-live': 'polite',
  },
  h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
    h('h3', { className: 'ecpan-cloud__title' }, t('extractDepsTitle')),
    h('p', { className: 'ecpan-cloud__help' },
      t(missing.length > 0 ? 'extractDepsBody' : 'extractDepsBodyNoList', { modules: missing.join(', ') })))),
  installHint === '' ? null : h('div', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note' },
    h('p', null, t('extractDepsInstall')),
    h('pre', { 'data-testid': 'extract-deps-command' }, h('code', null, installHint))));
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

/**
 * 四个内容域开关的展示顺序：知识库在最前。
 *
 * 它是这一页唯一会被「知识库来源」用到的域；其余三个是给其他插件的精确授权用的。
 * 顺序只影响这一屏，`CLOUD_DOMAIN_OPTIONS`（配置模型）不动。
 */
const DOMAIN_SWITCH_ORDER = Object.freeze(['knowledge', 'drive', 'groups', 'collaboration']);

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
    className: 'ecpan-cloud__row', 'data-grant-id': grant.grantId, 'data-enabled': grant.enabled,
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

/**
 * A Grant that needs a person to look at it: a legacy row with no account owner,
 * or one bound to another provider / account / login epoch. It is the same
 * condition `GrantRow` renders badges for, lifted out so the collapsed summary
 * can say "N need attention" without rendering the rows.
 */
export function grantNeedsAttention(grant, account) {
  if (grant.migrationState === NEEDS_ACCOUNT_CONFIRMATION || grant.cloudSubject === null) return true;
  if (!account?.ready) return false;
  return grant.providerId !== account.providerId
    || grant.cloudSubject !== account.cloudSubject
    || grant.accountEpoch !== account.accountEpoch;
}

export function EcpanCloudPanel({ t: suppliedT, locale = 'zh', remote, mounted: remoteMounted = true, children }) {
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
  // 第一次快照到手之后，刷新期间不再卸载下面的卡片（否则用户正开着的添加表单和排障
  // 折叠会在一次"刷新状态"里凭空消失）。首次加载与切换账号时它为 false：那时还没有
  // 可展示的数据，宁可晚一点出现，也不先画一个"还没有授权"的假空态。
  const [loaded, setLoaded] = useState(false);
  const mounted = useRef(true);
  const sequence = useRef(0);
  const savedConfigKey = JSON.stringify(snapshot.config);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; sequence.current += 1; };
  }, []);

  // 草稿只在**快照真的变了**时重置：用户拨动开关只改草稿，不改快照，所以不会被这里
  // 抹掉；保存成功、刷新、切换账号或来源增删改动了快照，草稿才跟着回到已保存的值。
  useEffect(() => {
    setConfigDraft(normalizeCloudConfig(snapshot.config, snapshot.providerId));
    setConfirmConfig(false);
  }, [savedConfigKey, snapshot.providerId]);

  const applySnapshot = useCallback((value, selected) => {
    const next = normalizeCloudSnapshot(value, selected);
    if (!mounted.current) return next;
    setSnapshot(next);
    setLoaded(true);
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
    setLoaded(false);
    void load(selected);
  }, [load]);

  const refreshSnapshot = useCallback(async (selected = providerId) => {
    if (!cloud || !selected) return null;
    const value = await unwrapRemote(cloud.settingsGet(selected));
    return applySnapshot(value, selected);
  }, [cloud, providerId, applySnapshot]);

  // 来源增删会改 Host 上的空间白名单；不刷新快照，下一次写配置就会用旧值把它覆盖掉
  // （`settingsSet` 是整份替换）。
  const syncAfterSourcesChange = useCallback(async () => {
    try {
      await refreshSnapshot(providerId);
    } catch {
      // 快照刷新失败不改变来源操作的结果，也不该把错误抛给来源面板。
    }
  }, [refreshSnapshot, providerId]);

  /**
   * 「一并开启」：由 SourcesPanel 触发，只把 `enabled` 与 `domains.knowledge` 打开。
   *
   * 写入的是**合并后的完整配置**：`settingsSet` 是整份替换，任何一个漏掉的字段都会
   * 静默关掉用户其它开关（`groupDisks` 尤其危险——它是来源自己写进白名单的空间）。
   * 因此以当前草稿为底，而不是只发两个字段。来源增删之后调用方已经先刷新过快照，
   * 草稿也随快照重置，所以这里拿到的就是最新的那一份。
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

  const writeDisabled = !snapshot.account.ready || busy !== null || phase !== 'ready';
  const configDirty = JSON.stringify(configDraft) !== savedConfigKey;
  // 任何一次"从关到开"都要先确认：保存即扩大本插件可读取的云内容范围。
  const enabling = configDraft.enabled && !snapshot.config.enabled
    || CLOUD_DOMAIN_OPTIONS.some(({ id }) => configDraft.domains[id] && !snapshot.config.domains[id]);
  const anyDomainEnabled = configDraft.enabled || Object.values(configDraft.domains).some(Boolean);
  // 开关卡下面那行说明只在该说实话的时候说实话：只有"这次保存会新开一个范围"才是警告；
  // 已经开着且没改动时，列一下当前开着什么就够了。
  const enabledItems = [
    configDraft.enabled ? t('enabled') : null,
    ...DOMAIN_SWITCH_ORDER.filter((id) => configDraft.domains[id])
      .map((id) => t(CLOUD_DOMAIN_OPTIONS.find((option) => option.id === id).labelKey)),
  ].filter(Boolean).join('、');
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

  const account = snapshot.account;
  const accountName = account.displayName || account.cloudSubject;
  const accountError = account.error;
  // 折叠区默认收起，但"有授权需要人处理"不能只藏在里面：摘要行上直接标出来。
  const attention = snapshot.grants.filter((grant) => grantNeedsAttention(grant, account)).length;
  return h('div', { className: 'ecpan-cloud', 'data-testid': 'ecpan-cloud-panel', 'aria-busy': busy !== null },
    h('style', null, styles),
    phase === 'unavailable' ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'error', role: 'alert', 'data-testid': 'remote-missing' },
      h('strong', null, t('remoteMissingTitle')), h('p', null, t('remoteMissingBody'))) : null,
    phase !== 'unavailable' ? h('section', { className: 'ecpan-cloud__section', 'aria-labelledby': 'ecpan-cloud-account', 'data-testid': 'account-card' },
      h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
        h('h3', { className: 'ecpan-cloud__title', id: 'ecpan-cloud-account' }, t('accountTitle')),
        h('p', { className: 'ecpan-cloud__help' }, t('accountDescription'))),
      h('div', { className: 'ecpan-cloud__actions' },
        h('span', { className: 'ecpan-cloud__badge', 'data-tone': account.ready ? 'success' : 'warning', 'data-testid': 'account-ready' },
          t(account.ready ? 'accountReady' : 'accountNotReady')),
        h(Button, { onClick: () => void load(providerId), disabled: phase === 'loading' || busy !== null, 'data-testid': 'refresh-cloud' },
          phase === 'loading' ? t('refreshing') : t('refresh')))),
      // 只有一个账号时不渲染下拉：一个只有一项的 select 只是噪音；账号标识在「技术信息」里。
      providers.length > 1 ? h('label', { className: 'ecpan-cloud__field' }, h('span', { className: 'ecpan-cloud__label' }, t('providerLabel')),
        h('select', {
          className: 'ecpan-cloud__select', value: providerId, disabled: busy !== null,
          'data-testid': 'provider-select', onChange: (event) => changeProvider(event.target.value),
        }, providers.map((provider) => h('option', { key: provider.providerId, value: provider.providerId }, provider.providerId)))) : null,
      providers.length === 0 && phase !== 'loading' ? h('p', { className: 'ecpan-cloud__message', 'data-tone': 'warning', 'data-testid': 'no-providers' }, t('noProviders')) : null,
      h('dl', { className: 'ecpan-cloud__meta' },
        h('div', null, h('dt', null, t('accountName')), h('dd', { 'data-testid': 'account-name' }, accountName || t('unidentified'))),
        h('div', null, h('dt', null, t('accountMobile')), h('dd', null, account.mobile || t('notProvided'))),
        h('div', null, h('dt', null, t('writeAccess')), h('dd', null,
          phase !== 'ready' ? t('writeLoading') : !account.ready ? t('writeRevokeOnly') : busy !== null ? t('writeBusy') : t('writeReady')))),
      h('details', { className: 'ecpan-cloud__inline' },
        h('summary', null, h('span', { className: 'ecpan-cloud__chevron', 'aria-hidden': true }), t('technicalInfo')),
        h('div', { className: 'ecpan-cloud__inline-body' },
          h('p', { className: 'ecpan-cloud__help' }, `${t('providerId')}: `, h('code', null, providerId || '—')),
          h('p', { className: 'ecpan-cloud__help' }, `${t('currentEpoch')}: `, h('code', null, String(account.accountEpoch ?? '—'))),
          h('p', { className: 'ecpan-cloud__help' }, `${t('cloudSubject')}: `, h('code', null, account.cloudSubject ?? t('unidentified'))),
          status?.contractVersion ? h('p', { className: 'ecpan-cloud__help' }, `contractVersion: ${status.contractVersion}`) : null)),
      !account.ready && phase === 'ready' ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'warning', role: 'note', 'data-testid': 'account-not-ready' },
        t('notReadyHelp'), accountError ? h('p', null, t('accountError', { code: accountError.code, reason: accountError.reason ? ` / ${accountError.reason}` : '' })) : null) : null,
      phase === 'error' ? h('div', { className: 'ecpan-cloud__message', 'data-tone': 'error', role: 'alert', 'data-testid': 'cloud-load-error' },
        h('p', null, `${t('loadFailed')} ${t(cloudErrorKey(loadError))}`),
        h(Button, { onClick: () => void load(providerId), 'data-testid': 'retry-cloud' }, t('retry'))) : null) : null,
    // 用户面的「知识库来源」是这一页真正要做的决定——"把哪个空间接进来当知识库"。
    // 账号、开关、授权记录都是它的后台接线：账号卡只回答"连的是谁"，授权记录收在折叠里。
    // 刷新期间（phase 不是 ready、但快照已经到手过）不卸载这三块：卸载再挂载会让用户
    // 正开着的添加表单和排障折叠在一次"刷新状态"里凭空消失。来源面板按 providerId 做
    // key，切换账号时仍会整体换掉；授权行的动作在非 ready 时本来就全部禁用。
    // 「解析能力缺失」贴在知识库卡片之上：它解释的正是"为什么这份索引里搜不到那些文档"，
    // 而且不受 providerId/phase 门控——依赖是**这台机器**的事实，不是某个账号的。
    h(ExtractDepsHint, { extractDeps: status?.extractDeps, t }),
    providerId && (phase === 'ready' || loaded) ? h(SourcesPanel, {
      key: providerId,
      remote: cloud,
      providerId,
      config: snapshot.config,
      t,
      onTurnOnKnowledge: turnOnKnowledge,
      onSourcesChanged: syncAfterSourcesChange,
    }) : null,
    // 「索引维护」跟着「知识库来源」：两者说的是同一件事的两半——来源决定读哪里，
    // 这一张决定什么时候把已授权文档整份重读一遍。它**不**受 providerId / phase 门控：
    // 卡片只问"这个 Host 有没有 kbIndexFull"，所以旧 Host 上它必须照常出现并禁用，
    // 而不是跟着上面的条件一起消失（一个凭空不见的按钮等于没人告诉你它不存在）。
    h(KbFullSyncCard, { cloud, t }),
    // 「云内容开关」是这一页**唯一**的全局开关，也是用户唯一能"关掉云访问"的路径，
    // 所以它必须留在正常视野里，不能像授权记录那样收进折叠。授权群与云盘群组空间
    // 两个分区已从这里拿掉：前者只在策略面板里授权，后者就是上面的「知识库来源」。
    providerId && (phase === 'ready' || loaded) ? h('form', {
      className: 'ecpan-cloud__section', onSubmit: saveConfig, 'aria-labelledby': 'ecpan-cloud-config',
      'data-testid': 'config-form',
    },
    h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
      h('h3', { className: 'ecpan-cloud__title', id: 'ecpan-cloud-config' }, t('configTitle')),
      h('p', { className: 'ecpan-cloud__help' }, t('configDescription')))),
    h(SwitchRow, {
      label: t('enabled'), description: t('enabledDescription'), checked: configDraft.enabled,
      disabled: writeDisabled, onChange: (enabled) => updateConfig({ enabled }), testId: 'config-enabled',
    }),
    DOMAIN_SWITCH_ORDER.map((id) => {
      const domain = CLOUD_DOMAIN_OPTIONS.find((option) => option.id === id);
      return h(SwitchRow, {
        key: domain.id, label: t(domain.labelKey), description: t(domain.descriptionKey),
        checked: configDraft.domains[domain.id], disabled: writeDisabled, testId: `config-domain-${domain.id}`,
        onChange: (enabled) => updateConfig({ domains: { ...configDraft.domains, [domain.id]: enabled } }),
      });
    }),
    h('p', {
      className: enabling ? 'ecpan-cloud__message' : 'ecpan-cloud__help',
      'data-tone': enabling ? 'warning' : undefined, role: 'note',
    }, !anyDomainEnabled ? t('allOff') : enabling ? t('expandWarning') : t('enabledSummary', { items: enabledItems })),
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
    // 页面可以在来源与排障之间插入别的块（云空间页把策略面板放在这里）。
    children,
    providerId && (phase === 'ready' || loaded) ? h('details', { className: 'ecpan-cloud__details', 'data-testid': 'grants-advanced' },
      h('summary', null,
        h('span', { className: 'ecpan-cloud__chevron', 'aria-hidden': true }),
        h('span', { className: 'ecpan-cloud__details-title' }, t('advancedTitle')),
        h('span', { className: 'ecpan-cloud__details-hint' },
          phase === 'loading' ? t('writeLoading') : t('advancedSummary', { count: snapshot.grants.length })),
        attention > 0 ? h('span', { className: 'ecpan-cloud__badge', 'data-tone': 'warning', 'data-testid': 'grants-attention' },
          t('advancedAttention', { count: attention })) : null),
      h('div', { className: 'ecpan-cloud__details-body' },
        h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
          h('h3', { className: 'ecpan-cloud__title' }, t('grantTitle')),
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
          h('details', { className: 'ecpan-cloud__inline' }, h('summary', null, h('span', { className: 'ecpan-cloud__chevron', 'aria-hidden': true }), t('developerExample')),
            h('div', { className: 'ecpan-cloud__inline-body' },
              h('p', { className: 'ecpan-cloud__help' }, `${t('currentProvider')}: `, h('code', null, providerId)),
              h('pre', null, h('code', null, "export const inject = ['ecpanCloud'];")),
              h('p', { className: 'ecpan-cloud__help' }, t('devInject')), h('p', { className: 'ecpan-cloud__help' }, t('devCall')))))
          : h('ul', { className: 'ecpan-cloud__list' }, snapshot.grants.map((grant) => h(GrantRow, {
            key: `${grant.grantId}:${grant.revision}`, grant, account, busy, phase, t, locale,
            onEdit: () => setEditor({ mode: 'edit', grant, key: `${grant.grantId}:${grant.revision}` }),
            onToggle: () => toggleGrant(grant), onConfirm: (allowMapping) => confirmGrant(grant, allowMapping),
          }))))) : null);
}
