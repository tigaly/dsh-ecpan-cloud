import React, { useEffect, useRef, useState } from 'react';
import { translator } from './locales.mjs';

const h = React.createElement;

/**
 * 「索引维护」卡片：知识库索引的**手工全量重建**。
 *
 * 为什么这一页需要它：增量索引只读"这次新看到或变过的文档"，回填可读正文这类
 * 只在抓取时发生的工作，靠增量永远补不齐——`kb_index({ mode:'full' })` 就是为此
 * 存在的。所以这里给一个显式按钮，按的是一次**全量**重建，而不是常见的"刷新"。
 *
 * 四条边界是这个组件存在的全部理由：
 *
 * 1. **按钮只是一次调用**：`remote.ecpanCloud.kbIndexFull({})`。卡片不自己算增量、
 *    不自己挑文档、不自己写索引——它没有第二条写路径，所以"按钮做了什么"和
 *    "Host 收到了什么"永远一致。
 * 2. **旧 Host 必须降级而不是崩**：`kbIndexFull` 是新增的 Remote 方法，老 Host 上
 *    读到它可能是 `undefined`，也可能在 Cordis 的 service 代理上直接**抛错**
 *    （未声明的嵌套属性会抛，而不是返回 undefined）。因此"有没有这个方法"由
 *    {@link hasKbFullSync} 统一判定，判定为假时按钮禁用 + 一行说明；点了也不会
 *    抛异常，更不会把整页渲染成白屏。
 * 3. **失败只说稳定错误码**：provider 的原文可能带着地址、目录名甚至 token 片段；
 *    这里只把 `error.code` 收敛成一个大写常量显示（{@link fullSyncErrorCode}），
 *    没有码时就报 {@link KB_INDEX_FAILED}。宁可少说，也不把不可控文本放到用户面前。
 * 4. **不谎报"完成"**：Host 侧对并发与单次上限有定义——已在跑时回 `{ busy: true }`，
 *    一次运行装不下时回 `continues: true`。两种都不是"全量已完成"，所以各自有
 *    自己的提示，而不是被当成成功把两个数字摆上去。
 *
 * 样式**没有新规则**：卡片、标题、按钮、提示全部复用 `theme.mjs` 共享样式表里的
 * `.ecpan-cloud__*` 类（`__section` / `__heading` / `__title` / `__actions` /
 * `__button` / `__help` / `__message`），所以索引维护卡与账号卡、开关卡的边框和
 * 间距不可能各长各的。也正因如此这里不写 `<b>/<strong>`、不写字面色值、不写
 * `font-weight`：字重上限 500 是用户定的口径，共享样式表已经满足它。
 */

/**
 * 「这个方法没有」的稳定码。
 *
 * 它既是降级提示背后的原因码，也是渲染与点击之间方法消失时的替代码——两种情形
 * 对用户是同一件事：这个 Host 没有手工全量同步。
 */
export const KB_INDEX_UNAVAILABLE = 'KB_INDEX_UNAVAILABLE';

/** 失败但拿不到任何稳定码时的兜底码（绝不用 provider 原文代替）。 */
export const KB_INDEX_FAILED = 'KB_INDEX_FAILED';

/** 稳定码的形状：单行、字母开头、只含字母数字下划线连字符、长度有界。 */
const STABLE_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

/**
 * 这个 Remote 命名空间能不能手工全量同步。
 *
 * 判定写成 try/catch 而不是 `typeof cloud?.kbIndexFull === 'function'`：Cordis 的
 * service 代理对**未声明**的嵌套属性是抛错而不是返回 undefined（`panel.mjs` 读
 * `remote.ecpanCloud` 时已经踩过同一个坑）。一个老 Host 不该让整页渲染失败。
 *
 * @param {object} [cloud] `remote.ecpanCloud` 命名空间
 * @returns {boolean}
 */
export function hasKbFullSync(cloud) {
  try {
    return typeof cloud?.kbIndexFull === 'function';
  } catch {
    return false;
  }
}

/** 一个计数：数字原样（取整、不为负），数组取长度，其余**读不到**。 */
function countOf(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.trunc(raw));
  if (Array.isArray(raw)) return raw.length;
  return null;
}

/**
 * 从一次全量同步的结果里读出两个数。
 *
 * `documents` / `failures` 是 brief 点名要显示的两个量；`failures` 在 `kb_index`
 * 家族里两种形状都出现过（回执里是**稳定码数组**，汇总里是数字），所以两种都认。
 * 读不到就返回 `null`——卡片会显示 `?` 而不是 0：把"不知道"画成"0 份文档"是在
 * 告诉用户一件没有发生过的事。
 *
 * @param {unknown} value Host 的返回体
 * @returns {{ documents: number|null, failures: number|null }}
 */
export function fullSyncCounts(value) {
  const source = isObjectLike(value) ? value : {};
  const totals = isObjectLike(source.totals) ? source.totals : {};
  return {
    documents: countOf(source.documents ?? totals.documents),
    failures: countOf(source.failures ?? totals.failures),
  };
}

/**
 * 这次返回是不是"已有一次全量在跑"（Host 的并发保护）。
 *
 * @param {unknown} value Host 的返回体
 * @returns {boolean}
 */
export function fullSyncBusy(value) {
  return isObjectLike(value) && value.busy === true;
}

/**
 * 这次返回是不是"还没跑完，再来一次会继续"。
 *
 * @param {unknown} value Host 的返回体
 * @returns {boolean}
 */
export function fullSyncContinues(value) {
  return isObjectLike(value) && value.continues === true;
}

/**
 * 收敛出一个可以显示的错误码。
 *
 * @param {unknown} error Remote 拒绝的原因（业务码或异常）
 * @returns {string} 大写稳定码
 */
export function fullSyncErrorCode(error) {
  const raw = error?.code ?? error?.details?.code ?? error?.cause?.code;
  const code = typeof raw === 'string' ? raw.trim() : '';
  return STABLE_CODE.test(code) ? code.toUpperCase() : KB_INDEX_FAILED;
}

/**
 * 取出 Host 的返回值，同时容忍两种接线方式。
 *
 * Client Remote 的常规形状是 `{ ok, value } | { ok: false, error }`（`panel.mjs`
 * 全部走 `unwrapRemote`）。但 `kbIndexFull` 的 Host 签名由另一处并行落地，若它
 * 直接返回结果体，`unwrapRemote` 会把一次**成功**的同步报成
 * `ECPAN_CLOUD_INVALID_REMOTE_RESULT`。这里只按"有没有 `ok` 键"分流：有就按
 * 信封拆，没有就原样当结果——两种接线下按钮的行为都正确，且都不吞错。
 *
 * @param {unknown} result Remote 调用的返回值
 * @returns {unknown} Host 的结果体
 */
export function unwrapFullSync(result) {
  if (isObjectLike(result) && Object.hasOwn(result, 'ok')) {
    if (result.ok === true) return result.value;
    throw result.error ?? Object.assign(new Error('ecpan-cloud: kbIndexFull was refused'), {
      code: KB_INDEX_FAILED,
    });
  }
  return result;
}

/**
 * 构建「索引维护」卡片。
 *
 * @param {object} props
 * @param {object} [props.cloud] `remote.ecpanCloud` 命名空间（只读 `kbIndexFull`）
 * @param {(key: string, variables?: object) => string} [props.t] 翻译函数
 * @param {string} [props.locale] 没有 `t` 时的回落语言
 * @returns {object} 卡片元素
 */
export function KbFullSyncCard({ cloud, t: suppliedT, locale = 'zh' }) {
  const t = typeof suppliedT === 'function' ? suppliedT : translator(locale);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // 每次渲染都重新判定：一次 `$mount` 之后的 Remote 才带方法时，按钮会自己亮起来，
  // 不需要用户刷新页面。
  const supported = hasKbFullSync(cloud);

  const runFullSync = async () => {
    if (busy) return;
    if (!hasKbFullSync(cloud)) {
      // 渲染与点击之间方法消失了（热重载、Remote 重新挂载）。这不是异常，是同一句
      // 降级提示；按钮此时本来也是禁用的，这条分支只兜住竞态。
      if (mounted.current) {
        setFeedback({ tone: 'warning', code: KB_INDEX_UNAVAILABLE, message: t('kbFullSyncUnsupported') });
      }
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const result = unwrapFullSync(await cloud.kbIndexFull({}));
      if (!mounted.current) return;
      if (fullSyncBusy(result)) {
        // Host 明说"已经有一份在跑"：这不是成功，更不是失败，用户只需要知道别再点。
        setFeedback({ tone: 'warning', code: null, message: t('kbFullSyncRunning') });
        return;
      }
      const counts = fullSyncCounts(result);
      const continues = fullSyncContinues(result);
      setFeedback({
        tone: 'success',
        counts,
        continues,
        // `continues: true` 时**绝不能**用 `kbFullSyncDone`：那句里有"完成/finished"，
        // 而一次被单次上限截断的运行没有完成任何东西。真机上它把「截断在第 541 篇」
        // 显示成「全量同步完成：文档 541 份」，正好是这个缺陷骗人的那一半。
        // 截断时只说这次处理了多少（事实），承诺交给下面那行继续句。
        message: continues
          ? t('kbFullSyncProgress', {
            documents: counts.documents ?? '?',
            failures: counts.failures ?? '?',
          })
          : t('kbFullSyncDone', {
            documents: counts.documents ?? '?',
            failures: counts.failures ?? '?',
          }),
      });
    } catch (error) {
      if (!mounted.current) return;
      const code = fullSyncErrorCode(error);
      setFeedback({ tone: 'error', code, message: t('kbFullSyncFailed', { code }) });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return h('section', {
    className: 'ecpan-cloud__section',
    'aria-labelledby': 'ecpan-cloud-kb-index',
    'data-testid': 'kb-full-sync-card',
  },
  h('div', { className: 'ecpan-cloud__heading' }, h('div', null,
    h('h3', { className: 'ecpan-cloud__title', id: 'ecpan-cloud-kb-index' }, t('kbFullSyncTitle')))),
  h('div', { className: 'ecpan-cloud__actions' },
    h('button', {
      type: 'button',
      className: 'ecpan-cloud__button',
      'data-kind': 'primary',
      'data-testid': 'kb-full-sync-button',
      'aria-busy': busy ? 'true' : 'false',
      // 没有方法时**禁用而不是隐藏**：用户要能看见"这个 Host 不做这件事"，
      // 一个凭空消失的按钮只会让人怀疑自己点错了。
      disabled: !supported || busy,
      onClick: () => { void runFullSync(); },
    }, busy ? t('kbFullSyncBusy') : t('kbFullSyncButton'))),
  // 说明放在按钮**下面**：「可点上面的按钮」这句话必须与屏幕上按钮的位置一致。
  h('p', { className: 'ecpan-cloud__help', 'data-testid': 'kb-full-sync-note' }, t('kbFullSyncDescription')),
  supported ? null : h('p', {
    className: 'ecpan-cloud__message',
    'data-tone': 'warning',
    role: 'note',
    'data-testid': 'kb-full-sync-unsupported',
  }, t('kbFullSyncUnsupported')),
  feedback ? h('p', {
    className: 'ecpan-cloud__message',
    'data-tone': feedback.tone,
    'data-testid': 'kb-full-sync-feedback',
    role: feedback.tone === 'error' ? 'alert' : 'status',
    'aria-live': 'polite',
  }, feedback.message) : null,
  // 只在"这次没跑完"时多说一句：数字照报，但不能让人以为索引已经全量重建完毕。
  feedback?.continues === true ? h('p', {
    className: 'ecpan-cloud__help',
    'data-testid': 'kb-full-sync-continues',
    role: 'note',
  }, t('kbFullSyncContinues')) : null);
}

export default KbFullSyncCard;
