import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

function absolutePath(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty absolute path`);
  const normalized = value.trim();
  if (!isAbsolute(normalized)) throw new TypeError(`${name} must be an absolute path`);
  return resolve(normalized);
}

/** The home DSH itself uses, resolved the same way the legacy runtime did. */
export function harnessHome(env = process.env) {
  const configured = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim()
    ? absolutePath(env.DSH_HOME, 'DSH_HOME')
    : join(homedir(), '.dsh');
  return configured;
}

/**
 * The legacy cloud directory, kept name-for-name so the P4 cutover can point this
 * plugin at the very same files (zero-migration, `audit/cloud.md` §8.5 R9).
 */
export function legacyCloudDataDir(env = process.env) {
  return join(harnessHome(env), 'integrations', 'dsh-ecpan', 'cloud');
}

/**
 * The default data directory of this plugin.
 *
 * It is deliberately NOT the legacy directory. During the P3/P4 coexistence
 * window the old `dsh-im` cloud host still owns
 * `integrations/dsh-ecpan/cloud`; the atomic writers in this package only
 * serialise *within one process* (`grants.mjs` `#queue`, `audit.mjs` `#queue`), so
 * two hosts on one `grants.json` would interleave and lose writes. The flip to
 * the legacy directory is a one-line env change after P4 removes the old runtime
 * — at which point every legacy Grant loads as
 * `enabled:false` + `needs-account-confirmation` anyway (§8.1.1 migration option B).
 */
export function defaultCloudDataDir(env = process.env) {
  const override = env?.ECPAN_CLOUD_DATA_DIR;
  if (override !== undefined && override !== null && String(override).trim()) {
    return absolutePath(String(override), 'ECPAN_CLOUD_DATA_DIR');
  }
  return join(harnessHome(env), 'integrations', 'dsh-ecpan', 'cloud-next');
}
