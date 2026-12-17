import { CloudError } from '../contract/index.mjs';
import { AtomicJsonStore } from './store.mjs';

export const ACCOUNT_EPOCH_FILENAME = 'account-epoch.json';
export const ACCOUNT_EPOCH_DOCUMENT_VERSION = 1;

const IDENTIFIER_UNSAFE = /\b[a-z][a-z\d+.-]*:\/\/|\/\/|^(?:[a-z]:[\\/]|\\\\|\/)|\b(?:bearer\s+|token=|signature=)/iu;

function accountError(code, message, options) {
  return new CloudError(code, message, options);
}

function accountIdentifier(value, field) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > 512 || normalized.includes('*')
    || /\s|[\u0000-\u001f\u007f]/u.test(normalized) || IDENTIFIER_UNSAFE.test(normalized)) {
    throw accountError('INVALID_ARGUMENT', `${field} must be a structured, URL-free account identifier`);
  }
  return normalized;
}

/**
 * The persisted **account epoch**, and the only place it is produced.
 *
 * ## Why two fields, not one
 * The legacy `dsh-im` runtime had one integer doing three incompatible jobs
 * (`ecpan-runtime.mjs:35-43,716-717`): "which account", "was the authorization
 * epoch reset", "is this connection fresh". It bumped on *every* connect, so a
 * single reconnect disabled every stored Grant (R1 in `audit/cloud.md` §8.1).
 * `audit/cloud.md` §8.1.1 proves the split is structural, not stylistic:
 *
 * - requirement 1 (`grants.mjs:397-398`): the value MUST change on a new login;
 * - requirement 2 (the R1 fix): the value MUST NOT change on a same-account
 *   reconnect.
 *
 * One number cannot satisfy both, so:
 *
 * - {@link AccountEpochStore#observe} owns `accountEpoch` + `epochAccountId`,
 *   persisted here, globally monotonic, **+1 only when the signed-in account
 *   differs from the persisted baseline** (`MIGRATION.md` §6 ①);
 * - `connectionGeneration` is in memory only, +1 per connect, and never enters a
 *   Grant or the audit log (`MIGRATION.md` §6 ②).
 *
 * ## Why the baseline is not keyed by account
 * Keying the epoch by `cloudSubject` would hand back A's original epoch when the
 * user goes A → B → A, reviving every Grant issued to A. `audit/cloud.md` §8.1.1
 * "自我修正" rules that out explicitly; the epoch therefore lives as a single
 * global pair and only ever increases.
 *
 * ## Why `epochAccountId` cannot be omitted
 * Without the persisted baseline, a process that starts after someone switched
 * accounts while it was down cannot tell "same account" from "different account"
 * — it would have to guess, and either guess re-opens the R1 avalanche or grants
 * access it should refuse (D9).
 */
export class AccountEpochStore extends AtomicJsonStore {
  constructor(options = {}) {
    if (typeof options === 'string') options = { dataDir: options };
    if (!options || typeof options !== 'object') throw new TypeError('AccountEpochStore options must be an object');
    super({
      dataDir: options.dataDir,
      filename: ACCOUNT_EPOCH_FILENAME,
      corruptCode: 'ecpan-cloud-epoch-store-corrupt',
      label: 'account-epoch.json',
    });
    this.now = options.now ?? (() => Date.now());
    if (typeof this.now !== 'function') throw new TypeError('now must be a function');
    /** Per-process connection freshness. Never persisted, never authorized on. */
    this.connectionGeneration = 0;
  }

  emptyDocument() {
    return {
      version: ACCOUNT_EPOCH_DOCUMENT_VERSION,
      accountEpoch: 0,
      epochAccountId: null,
      updatedAt: null,
    };
  }

  async load() {
    const parsed = await this.readDocument();
    if (parsed === undefined) {
      this.document = this.emptyDocument();
      return this;
    }
    this.document = this.#normalizeDocument(parsed);
    return this;
  }

  #normalizeDocument(value) {
    const corrupt = (reason) => accountError('ecpan-cloud-epoch-store-corrupt',
      'the persisted cloud account epoch is damaged or unsupported', { providerCode: reason });
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw corrupt('SHAPE');
    if (value.version !== ACCOUNT_EPOCH_DOCUMENT_VERSION) throw corrupt('VERSION');
    for (const key of Object.keys(value)) {
      if (!['version', 'accountEpoch', 'epochAccountId', 'updatedAt'].includes(key)) throw corrupt('KEY');
    }
    if (!Number.isSafeInteger(value.accountEpoch) || value.accountEpoch < 0) throw corrupt('EPOCH');
    if (value.epochAccountId !== null
      && (typeof value.epochAccountId !== 'string' || !value.epochAccountId.trim())) {
      throw corrupt('BASELINE');
    }
    if (value.updatedAt !== null && (typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)))) {
      throw corrupt('UPDATED_AT');
    }
    return {
      version: ACCOUNT_EPOCH_DOCUMENT_VERSION,
      accountEpoch: value.accountEpoch,
      epochAccountId: value.epochAccountId,
      updatedAt: value.updatedAt,
    };
  }

  get accountEpoch() {
    return this.document?.accountEpoch ?? 0;
  }

  get epochAccountId() {
    return this.document?.epochAccountId ?? null;
  }

  /** Diagnostics only. `connectionGeneration` is not an authorization input. */
  snapshot() {
    return Object.freeze({
      accountEpoch: this.accountEpoch,
      epochAccountId: this.epochAccountId,
      connectionGeneration: this.connectionGeneration,
    });
  }

  /**
   * Register one successful connect for the signed-in account.
   *
   * @param {string} cloudSubject the verified account id, straight from
   *   `ecpanClient.get(botId).identity.accountId` — never a caller-supplied value.
   * @returns {Promise<{accountEpoch:number, epochAccountId:string,
   *   connectionGeneration:number, changed:boolean, reason:string}>}
   */
  async observe(cloudSubject) {
    const subject = accountIdentifier(cloudSubject, 'cloudSubject');
    return this.mutateIf((document) => {
      const previousSubject = document.epochAccountId ?? null;
      const previousEpoch = document.accountEpoch ?? 0;
      let nextEpoch;
      let changed;
      let reason;
      if (previousSubject === null) {
        // First baseline, or a torn file that has an epoch but no owner. A torn
        // file advances instead of assuming "same account": assuming sameness is
        // the unsafe direction.
        changed = true;
        reason = previousEpoch > 0 ? 'baseline-missing' : 'baseline-created';
        nextEpoch = previousEpoch > 0 ? previousEpoch + 1 : 1;
      } else if (previousSubject === subject && previousEpoch >= 1) {
        // R1: a reconnect of the same account keeps its epoch, so stored Grants
        // stay valid.
        changed = false;
        reason = 'account-unchanged';
        nextEpoch = previousEpoch;
      } else if (previousSubject === subject) {
        // A baseline exists but its epoch is 0 (only reachable if a caller wrote
        // the file by hand). No Grant can carry epoch 0, so establish a usable
        // first epoch instead of leaving every call denied.
        changed = true;
        reason = 'baseline-epoch-invalid';
        nextEpoch = 1;
      } else {
        changed = true;
        reason = 'account-changed';
        nextEpoch = previousEpoch + 1;
      }
      // Global monotonicity, independent of the branch above: the value can only
      // move forward, so a restart can never hand back an older epoch.
      nextEpoch = Math.max(nextEpoch, previousEpoch, previousEpoch + (changed ? 1 : 0));

      this.connectionGeneration += 1;
      document.accountEpoch = nextEpoch;
      document.epochAccountId = subject;
      document.updatedAt = new Date(this.now()).toISOString();
      return {
        write: changed,
        value: Object.freeze({
          accountEpoch: nextEpoch,
          epochAccountId: subject,
          connectionGeneration: this.connectionGeneration,
          changed,
          reason,
        }),
      };
    });
  }
}
