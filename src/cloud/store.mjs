import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CloudError } from '../contract/index.mjs';

/**
 * One atomic JSON document behind a serialised mutation queue.
 *
 * Three properties are copied verbatim from the legacy stores because they are
 * load-bearing (`audit/cloud.md` §7.4 "迁移不要重写这两个 Store"):
 *
 * 1. atomic replace — temp file + rename, `0o600`, so a torn write can never be
 *    read back as a valid document;
 * 2. one mutation queue — every read-modify-write is serialised, so two awaits in
 *    the same process cannot interleave;
 * 3. corruption is fatal — a damaged file throws instead of silently becoming an
 *    empty one (that difference is what makes "no grants" distinguishable from
 *    "grants unreadable").
 *
 * It is NOT a cross-process lock. That limitation is why this plugin defaults to
 * its own directory while the legacy runtime is still installed (`paths.mjs`).
 */
export class AtomicJsonStore {
  constructor({ dataDir, filename, corruptCode, label } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('dataDir must be a non-empty path');
    if (typeof filename !== 'string' || !filename.trim()) throw new TypeError('filename must be a non-empty name');
    if (typeof corruptCode !== 'string' || !corruptCode) throw new TypeError('corruptCode is required');
    this.path = join(dataDir, filename);
    this.corruptCode = corruptCode;
    this.label = label ?? filename;
    this.document = null;
    this.queue = Promise.resolve();
    this.accepting = true;
    this.closePromise = null;
  }

  emptyDocument() {
    throw new Error('emptyDocument() must be implemented');
  }

  /**
   * Read and parse the file.
   *
   * `undefined` means "no file yet"; a file whose content is literally `null`
   * parses to `null` and is therefore still reported as *present but invalid*, not
   * as a fresh install.
   */
  async readDocument() {
    this.assertAccepting();
    let raw;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new CloudError(this.corruptCode, `${this.label} is not valid JSON.`, { providerCode: 'PARSE' });
    }
  }

  async persist(document) {
    this.assertAccepting();
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, {
        encoding: 'utf8', flag: 'wx', mode: 0o600,
      });
      await rename(temporary, this.path);
    } catch (error) {
      try {
        await unlink(temporary);
      } catch (cleanupError) {
        if (cleanupError?.code !== 'ENOENT') throw new AggregateError([error, cleanupError]);
      }
      throw error;
    }
  }

  /**
   * Read-modify-write one document under the queue.
   *
   * The mutator returns `{ value, write }`. `write: false` keeps the in-memory
   * document and skips the file write — used by the account-epoch store, where a
   * same-account reconnect must *not* rewrite the file (and must not let two
   * concurrent observations interleave their read of the baseline).
   */
  async mutateIf(mutator) {
    this.assertAccepting();
    let value;
    const operation = this.queue.then(async () => {
      const draft = structuredClone(this.document ?? this.emptyDocument());
      const outcome = await mutator(draft);
      value = outcome?.value;
      if (outcome?.write !== false) {
        await this.persist(draft);
        this.document = draft;
      }
    });
    this.queue = operation.then(() => undefined, () => undefined);
    await operation;
    return value;
  }

  /** Convenience wrapper for a mutator that always writes. */
  async mutate(mutator) {
    return this.mutateIf(async (document) => ({ write: true, value: await mutator(document) }));
  }

  async flush() {
    await this.queue;
  }

  async close() {
    if (!this.closePromise) {
      this.accepting = false;
      this.closePromise = this.queue.then(() => undefined);
    }
    await this.closePromise;
  }

  assertAccepting() {
    if (!this.accepting) {
      throw new CloudError('ecpan-cloud-store-closed', `${this.label} store is closed.`);
    }
  }
}
