import { ERROR_CODES } from '../../contract/src/index.js';
import { wpsEditorPath, TARGET_KINDS } from './targets.js';
import {
  deepFreeze,
  fail,
  invalid,
  requireId,
  requireInteger,
  requireObject,
  requireText,
  sleepWithAbort,
  throwIfAborted,
} from './utils.js';

const IDENTITY_EXPRESSION = `(() => ({
  path: location.pathname,
  title: document.title,
  officeType: window.officeType ?? null
}))()`;

function locator(input, officeType) {
  requireObject(input, 'WPS locator');
  if (officeType !== 'w' && officeType !== 's') throw invalid('officeType must be w or s.');
  const title = requireText(input.title, 'title', { maximum: 1024 });
  const appFileId = requireId(input.appFileId, 'appFileId');
  if (/[\\/?#]/.test(appFileId)) throw invalid('appFileId must be one opaque path segment.');
  return Object.freeze({ title, appFileId, officeType, path: wpsEditorPath(officeType, appFileId) });
}

function commonPrelude(target) {
  return `
    const expected = ${JSON.stringify({ path: target.path, title: target.title, officeType: target.officeType })};
    if (location.pathname !== expected.path || document.title !== expected.title || window.officeType !== expected.officeType) {
      return { error: 'STALE_RESOURCE', attempted: false };
    }
    const api = window.WPSOpenApi;
    if (!api || typeof api.ready !== 'function') return { error: 'WPS_NOT_READY', attempted: false };
    await api.ready();
    const app = api.Application;
    if (!app) return { error: 'WPS_NOT_READY', attempted: false };
  `;
}

function worksheetExpression() {
  return `
    const getSheet = (name) => {
      if (name === null) return app.ActiveSheet;
      const sheets = app.ActiveWorkbook.Worksheets;
      if (!sheets) return null;
      if (typeof sheets.Item === 'function') return sheets.Item(name);
      if (typeof sheets === 'function') return sheets(name);
      return null;
    };
  `;
}

function pageFailure(code, attempted = false) {
  const options = { providerCode: attempted ? 'WPS_WRITE_OUTCOME_UNKNOWN' : code };
  if (attempted || code === 'OUTCOME_UNKNOWN') {
    return fail(ERROR_CODES.OUTCOME_UNKNOWN, 'The WPS write outcome is unknown; reconcile by reading and downloading.', options);
  }
  if (code === 'REVISION_CHANGED') {
    return fail(ERROR_CODES.REVISION_CHANGED, 'The WPS Range or document changed before the write.', options);
  }
  if (code === 'STALE_RESOURCE') {
    return fail(ERROR_CODES.STALE_RESOURCE, 'The WPS editor context no longer matches the requested document.', options);
  }
  if (code === 'WPS_READ_ONLY') {
    return fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'The WPS document is read-only.', options);
  }
  return fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'The WPS editor API is not ready or does not support the operation.', options);
}

function cellValue(value, name) {
  if (value === null) return value;
  if (typeof value === 'string') return requireText(value, name, { allowEmpty: true, maximum: 1_000_000 });
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw invalid(`${name} must be a finite number, string, boolean, or null.`);
}

function rangeAddress(value, { singleCell = false } = {}) {
  const address = requireText(value, 'range', { maximum: 128 });
  const cell = String.raw`\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6}`;
  const pattern = new RegExp(singleCell ? `^${cell}$` : `^${cell}(?::${cell})?$`);
  if (!pattern.test(address)) throw invalid(singleCell ? 'range must be one A1-style cell.' : 'range must be an A1-style cell or rectangular region.');
  return address;
}

function saveAcknowledgement(raw) {
  const value = raw && typeof raw === 'object' ? raw : { result: raw };
  const result = typeof value.result === 'string' ? value.result : null;
  const acknowledged = {
    received: true,
    accepted: result === 'ok' || result === 'nochange',
    result,
  };
  for (const key of ['version', 'size', 'revision']) {
    const item = value[key];
    if (typeof item === 'number' && Number.isFinite(item)) acknowledged[key] = item;
    else if (typeof item === 'string' && item.length <= 128) acknowledged[key] = item;
  }
  return deepFreeze(acknowledged);
}

export class WpsEditorAdapter {
  #pool;
  #drive;
  #contextTimeoutMs;
  #pollIntervalMs;
  #sleep;
  #now;
  #targetOptions;

  constructor({
    pool,
    drive,
    contextTimeoutMs = 30_000,
    pollIntervalMs = 50,
    sleep = sleepWithAbort,
    now = Date.now,
    targetOptions = {},
  } = {}) {
    if (!pool || !drive) throw new TypeError('pool and drive are required.');
    this.#pool = pool;
    this.#drive = drive;
    this.#contextTimeoutMs = requireInteger(contextTimeoutMs, 'contextTimeoutMs', { min: 0, max: 300_000 });
    this.#pollIntervalMs = requireInteger(pollIntervalMs, 'pollIntervalMs', { min: 0, max: 60_000 });
    this.#sleep = sleep;
    this.#now = now;
    this.#targetOptions = targetOptions;
  }

  async #withEditor(input, officeType, callback) {
    const target = locator(input, officeType);
    const targetOptions = this.#targetOptions.wps ?? {};
    return this.#pool.withTarget({
      ...targetOptions,
      kind: TARGET_KINDS.WPS,
      key: `wps:${target.officeType}:${target.appFileId}:${target.title}`,
      title: target.title,
    }, async (session) => {
      await session.enableRuntime(this.#contextTimeoutMs > 0 ? { timeoutMs: this.#contextTimeoutMs } : {});
      const deadline = this.#now() + this.#contextTimeoutMs;
      while (true) {
        const matches = [];
        for (const context of session.contexts()) {
          if (!context?.auxData?.isDefault || !Number.isSafeInteger(context.id)) continue;
          let identity;
          try {
            identity = await session.evaluate(IDENTITY_EXPRESSION, { contextId: context.id });
          } catch {
            // A frame can disappear between contexts() and evaluate. It is not
            // reused; a later poll discovers the replacement default context.
            continue;
          }
          if (identity?.path === target.path
            && identity?.title === target.title
            && identity?.officeType === target.officeType) {
            matches.push(context.id);
          }
        }
        if (matches.length === 1) return callback(session, matches[0], target);
        if (matches.length > 1) {
          throw fail(ERROR_CODES.TARGET_AMBIGUOUS, 'More than one WPS iframe matches the requested document.', {
            providerCode: 'WPS_CONTEXT_AMBIGUOUS',
          });
        }
        if (this.#now() >= deadline) {
          throw fail(ERROR_CODES.TARGET_NOT_FOUND, 'The requested WPS editor iframe was not found.', {
            providerCode: 'WPS_CONTEXT_NOT_FOUND',
          });
        }
        await this.#sleep(this.#pollIntervalMs);
      }
    });
  }

  async #evaluate(session, contextId, expression, { write = false } = {}) {
    let result;
    try {
      result = await session.evaluate(expression, { contextId });
    } catch (error) {
      if (write) throw pageFailure('OUTCOME_UNKNOWN', true);
      throw error;
    }
    if (result?.error) throw pageFailure(result.error, result.attempted === true);
    if (!result || result.ok !== true) {
      if (write) throw pageFailure('OUTCOME_UNKNOWN', true);
      throw pageFailure('WPS_INVALID_RESPONSE');
    }
    return result;
  }

  async readWord(input) {
    return this.#withEditor(input, 'w', async (session, contextId) => {
      const expression = `(async () => {
        ${commonPrelude(locator(input, 'w'))}
        const doc = app.ActiveDocument;
        const readOnly = await doc.ReadOnly;
        const text = await doc.Content.Text;
        const contentEnd = await doc.Content.End;
        if (typeof text !== 'string' || !Number.isSafeInteger(contentEnd)) return { error: 'WPS_INVALID_RESPONSE' };
        return { ok: true, readOnly, text, contentEnd };
      })()`;
      const result = await this.#evaluate(session, contextId, expression);
      return deepFreeze({
        appFileId: result.appFileId ?? input.appFileId,
        officeType: 'w',
        representation: 'editor-live',
        readOnly: result.readOnly,
        text: result.text,
        contentEnd: result.contentEnd,
      });
    });
  }

  async appendWord(input) {
    requireObject(input, 'Word append options');
    if (!Object.hasOwn(input, 'expectedText')) throw invalid('expectedText is required to protect concurrent edits.');
    const expectedText = requireText(input.expectedText, 'expectedText', { allowEmpty: true, maximum: 2_000_000 });
    const appendedText = requireText(input.text, 'text', { maximum: 1_000_000 });
    const expectedContentEnd = input.expectedContentEnd === undefined
      ? null
      : requireInteger(input.expectedContentEnd, 'expectedContentEnd', { min: 0 });
    return this.#withEditor(input, 'w', async (session, contextId, target) => {
      const expression = `(async () => {
        ${commonPrelude(target)}
        const doc = app.ActiveDocument;
        const readOnly = await doc.ReadOnly;
        if (readOnly !== false) return { error: 'WPS_READ_ONLY', attempted: false };
        const beforeText = await doc.Content.Text;
        const beforeEnd = await doc.Content.End;
        if (beforeText !== ${JSON.stringify(expectedText)}
          || (${JSON.stringify(expectedContentEnd)} !== null && beforeEnd !== ${JSON.stringify(expectedContentEnd)})) {
          return { error: 'REVISION_CHANGED', attempted: false };
        }
        const position = beforeEnd - 1;
        if (!Number.isSafeInteger(position) || position < 0) return { error: 'REVISION_CHANGED', attempted: false };
        const range = doc.Range(position, position);
        const descriptor = Object.getOwnPropertyDescriptor(range, 'Text');
        if (!descriptor?.set) return { error: 'WPS_UNSUPPORTED', attempted: false };
        const start = await range.Start;
        const end = await range.End;
        const originalRangeText = await range.Text;
        if (start !== position || end !== position || originalRangeText !== '') {
          return { error: 'REVISION_CHANGED', attempted: false };
        }
        range.Text = ${JSON.stringify(appendedText)};
        await app.WhenStacksEmpty();
        const afterText = await doc.Content.Text;
        const afterEnd = await doc.Content.End;
        const expectedAfter = beforeText.slice(0, position) + ${JSON.stringify(appendedText)} + beforeText.slice(position);
        const insertedRangeText = await doc.Range(position, position + ${JSON.stringify(appendedText)}.length).Text;
        if (afterText !== expectedAfter || insertedRangeText !== ${JSON.stringify(appendedText)}) {
          return { error: 'OUTCOME_UNKNOWN', attempted: true };
        }
        return { ok: true, position, text: afterText, contentEnd: afterEnd, readbackVerified: true };
      })()`;
      const result = await this.#evaluate(session, contextId, expression, { write: true });
      return deepFreeze({
        appFileId: target.appFileId,
        officeType: 'w',
        representation: 'editor-live',
        position: result.position,
        text: result.text,
        contentEnd: result.contentEnd,
        readbackVerified: result.readbackVerified,
      });
    });
  }

  async listExcelSheets(input) {
    return this.#withEditor(input, 's', async (session, contextId, target) => {
      const expression = `(async () => {
        ${commonPrelude(target)}
        const book = app.ActiveWorkbook;
        const readOnly = await book.ReadOnly;
        const sheets = book.Worksheets;
        const count = await sheets.Count;
        if (!Number.isSafeInteger(count) || count < 0 || count > 10000) return { error: 'WPS_INVALID_RESPONSE' };
        const items = [];
        for (let index = 1; index <= count; index += 1) {
          const sheet = typeof sheets.Item === 'function' ? sheets.Item(index) : sheets(index);
          items.push({ index, name: await sheet.Name });
        }
        return { ok: true, readOnly, activeSheet: await app.ActiveSheet.Name, items };
      })()`;
      const result = await this.#evaluate(session, contextId, expression);
      return deepFreeze({
        appFileId: target.appFileId,
        officeType: 's',
        representation: 'editor-live',
        readOnly: result.readOnly,
        activeSheet: result.activeSheet,
        items: result.items,
      });
    });
  }

  async readExcel(input) {
    requireObject(input, 'Excel read options');
    const sheet = input.sheet === undefined || input.sheet === null
      ? null
      : requireText(input.sheet, 'sheet', { maximum: 255 });
    const address = rangeAddress(input.range ?? 'A1');
    return this.#withEditor(input, 's', async (session, contextId, target) => {
      const expression = `(async () => {
        ${commonPrelude(target)}
        ${worksheetExpression()}
        const readOnly = await app.ActiveWorkbook.ReadOnly;
        const sheet = getSheet(${JSON.stringify(sheet)});
        if (!sheet) return { error: 'WPS_UNSUPPORTED' };
        const sheetName = await sheet.Name;
        if (${JSON.stringify(sheet)} !== null && sheetName !== ${JSON.stringify(sheet)}) {
          return { error: 'STALE_RESOURCE' };
        }
        const range = sheet.Range(${JSON.stringify(address)});
        const value = await range.Value2;
        return { ok: true, readOnly, sheet: sheetName, range: ${JSON.stringify(address)}, value };
      })()`;
      const result = await this.#evaluate(session, contextId, expression);
      return deepFreeze({
        appFileId: target.appFileId,
        officeType: 's',
        representation: 'editor-live',
        readOnly: result.readOnly,
        sheet: result.sheet,
        range: result.range,
        value: result.value,
      });
    });
  }

  async writeExcelCell(input) {
    requireObject(input, 'Excel write options');
    if (!Object.hasOwn(input, 'expectedValue')) throw invalid('expectedValue is required to protect concurrent edits.');
    const sheet = requireText(input.sheet, 'sheet', { maximum: 255 });
    const address = rangeAddress(input.range, { singleCell: true });
    const expectedValue = cellValue(input.expectedValue, 'expectedValue');
    const value = cellValue(input.value, 'value');
    return this.#withEditor(input, 's', async (session, contextId, target) => {
      const expression = `(async () => {
        ${commonPrelude(target)}
        ${worksheetExpression()}
        const book = app.ActiveWorkbook;
        const readOnly = await book.ReadOnly;
        if (readOnly !== false) return { error: 'WPS_READ_ONLY', attempted: false };
        const sheet = getSheet(${JSON.stringify(sheet)});
        if (!sheet || await sheet.Name !== ${JSON.stringify(sheet)}) return { error: 'STALE_RESOURCE', attempted: false };
        const range = sheet.Range(${JSON.stringify(address)});
        const beforeValue = await range.Value2;
        if (!Object.is(beforeValue, ${JSON.stringify(expectedValue)})) return { error: 'REVISION_CHANGED', attempted: false };
        const descriptor = Object.getOwnPropertyDescriptor(range, 'Value2');
        if (!descriptor?.set) return { error: 'WPS_UNSUPPORTED', attempted: false };
        range.Value2 = ${JSON.stringify(value)};
        await app.WhenStacksEmpty();
        const afterValue = await range.Value2;
        if (!Object.is(afterValue, ${JSON.stringify(value)})) return { error: 'OUTCOME_UNKNOWN', attempted: true };
        return { ok: true, sheet: ${JSON.stringify(sheet)}, range: ${JSON.stringify(address)}, value: afterValue, readbackVerified: true };
      })()`;
      const result = await this.#evaluate(session, contextId, expression, { write: true });
      return deepFreeze({
        appFileId: target.appFileId,
        officeType: 's',
        representation: 'editor-live',
        sheet: result.sheet,
        range: result.range,
        value: result.value,
        readbackVerified: result.readbackVerified,
      });
    });
  }

  async save(input) {
    const officeType = input?.officeType;
    const target = locator(input, officeType);
    return this.#withEditor(input, officeType, async (session, contextId) => {
      const expression = `(async () => {
        ${commonPrelude(target)}
        const readOnly = ${officeType === 'w'
          ? 'await app.ActiveDocument.ReadOnly'
          : 'await app.ActiveWorkbook.ReadOnly'};
        if (readOnly !== false) return { error: 'WPS_READ_ONLY', attempted: false };
        const raw = await api.save({ Caller: '@ecpan/cloud-adapter-ecpan' });
        const value = raw && typeof raw === 'object' ? raw : { result: raw };
        const safe = { result: typeof value.result === 'string' ? value.result : null };
        for (const key of ['version', 'size', 'revision']) {
          if ((typeof value[key] === 'number' && Number.isFinite(value[key]))
            || (typeof value[key] === 'string' && value[key].length <= 128)) safe[key] = value[key];
        }
        return { ok: true, save: safe };
      })()`;
      const result = await this.#evaluate(session, contextId, expression, { write: true });
      return deepFreeze({
        appFileId: target.appFileId,
        officeType,
        acknowledged: saveAcknowledgement(result.save),
        persistence: { status: 'unverified', verified: false },
      });
    });
  }

  /**
   * Poll getfileinfo until expected MD5/size fields match and/or metadata differs
   * from a pre-save baseline. ok/nochange from save() is deliberately not an
   * input to this decision. With download options, core verifies bytes and an
   * optional caller verifier can inspect Office XML.
   */
  async waitForPersistence({
    reference,
    expected,
    changedFrom,
    timeoutMs = 180_000,
    intervalMs = 3_000,
    signal,
    download,
    verifyDownload,
    sleep = this.#sleep,
    now = this.#now,
  } = {}) {
    requireObject(reference, 'file reference');
    if (expected !== undefined) requireObject(expected, 'expected');
    if (changedFrom !== undefined) requireObject(changedFrom, 'changedFrom');
    const hasExpected = expected && (expected.fileMd5 !== undefined || expected.fileSize !== undefined);
    const hasBaseline = changedFrom && (changedFrom.fileMd5 !== undefined || changedFrom.fileSize !== undefined);
    if (!hasExpected && !hasBaseline) {
      throw invalid('expected and/or changedFrom must include fileMd5 or fileSize.');
    }
    const normalizeExpectedMd5 = (value, name) => {
      if (value === undefined) return null;
      if (typeof value !== 'string' || !/^[0-9a-fA-F]{32}$/.test(value)) {
        throw invalid(`${name} must be 32 hexadecimal characters.`);
      }
      return value.toLowerCase();
    };
    const expectedMd5 = normalizeExpectedMd5(expected?.fileMd5, 'expected.fileMd5');
    const baselineMd5 = normalizeExpectedMd5(changedFrom?.fileMd5, 'changedFrom.fileMd5');
    const expectedSize = expected?.fileSize === undefined
      ? null
      : requireInteger(expected.fileSize, 'expected.fileSize', { min: 0 });
    const baselineSize = changedFrom?.fileSize === undefined
      ? null
      : requireInteger(changedFrom.fileSize, 'changedFrom.fileSize', { min: 0 });
    const timeout = requireInteger(timeoutMs, 'timeoutMs', { min: 0, max: 600_000 });
    const interval = requireInteger(intervalMs, 'intervalMs', { min: 0, max: 60_000 });
    if (verifyDownload !== undefined && typeof verifyDownload !== 'function') throw invalid('verifyDownload must be a function.');
    if (verifyDownload && !download) throw invalid('download options are required when verifyDownload is supplied.');
    if (download !== undefined) requireObject(download, 'download');
    const started = now();
    let attempts = 0;
    while (true) {
      throwIfAborted(signal);
      attempts += 1;
      const metadata = await this.#drive.getFileInfo(reference);
      const expectedMatches = !hasExpected || ((expectedMd5 === null || metadata.fileMd5 === expectedMd5)
        && (expectedSize === null || metadata.fileSize === expectedSize));
      const md5Changed = baselineMd5 !== null && metadata.fileMd5 !== null && metadata.fileMd5 !== baselineMd5;
      const sizeChanged = baselineSize !== null && metadata.fileSize !== null && metadata.fileSize !== baselineSize;
      const baselineMatches = !hasBaseline || md5Changed || sizeChanged;
      if (expectedMatches && baselineMatches) {
        if (!download) {
          return deepFreeze({ status: 'metadata-confirmed', verified: true, attempts, metadata });
        }
        const downloadOptions = { ...download };
        if (expectedMd5) downloadOptions.expectedHashes = { ...(downloadOptions.expectedHashes ?? {}), md5: expectedMd5 };
        const downloaded = await this.#drive.downloadFile(reference, downloadOptions);
        if (verifyDownload) {
          const verified = await verifyDownload({ metadata: downloaded.metadata, artifact: downloaded.artifact });
          if (verified !== true) {
            throw fail(ERROR_CODES.REVISION_CHANGED, 'The downloaded Office snapshot did not satisfy the content verifier.', {
              providerCode: 'DOWNLOAD_CONTENT_MISMATCH',
            });
          }
        }
        return deepFreeze({
          status: 'download-verified',
          verified: true,
          attempts,
          metadata: downloaded.metadata,
          artifact: downloaded.artifact,
        });
      }
      const elapsed = now() - started;
      if (elapsed >= timeout) {
        return deepFreeze({ status: 'timeout', verified: false, attempts, metadata });
      }
      await sleep(Math.min(interval, Math.max(0, timeout - elapsed)), signal);
    }
  }
}
