/**
 * Plain-text extraction: the one step between "the cloud handed us bytes" and
 * "the local index can store a body".
 *
 * ## Why a whitelist and nothing else
 * A cloud-disk group space holds every kind of attachment: PDFs, Word documents,
 * spreadsheets, images, archives. Turning any of those into text needs a parser
 * library per format, and this package is deliberately **dependency-free at
 * runtime** (`scripts/check.mjs` asserts `dependencies === undefined`). A
 * best-effort "guess the format" path would therefore be worse than useless: a
 * PDF read as UTF-8 produces a body full of binary noise, which the index would
 * then happily store and answer searches from — a hit that cites a document whose
 * text does not exist. So admission is a fixed extension whitelist and every
 * other kind is a *named* refusal, not a silent or a garbage success.
 *
 * The whitelist is by extension only. `mimeType` is accepted (the caller has it)
 * but can never widen admission: a provider that labels a `.docx` as `text/plain`
 * would otherwise steer binary content into the text path, and the decision would
 * stop being a property of the code. It is also never used to *narrow* — the
 * extension is the contract, so one file kind has exactly one outcome.
 *
 * ## Why decoding cannot throw
 * "Invalid bytes" is the normal case here, not an exception: a `.csv` exported
 * from a legacy system, a truncated `.log`, a file whose last multi-byte
 * character was cut by the 2 MiB ceiling. `TextDecoder` with `fatal: false` turns
 * every one of those into U+FFFD and keeps going, which means one bad file can
 * never abort an ingest of five hundred. Throwing here would also be the wrong
 * *contract*: a scan reports per-file outcomes, it does not fail as a whole
 * because one attachment is odd.
 *
 * ## The two ceilings, and why the size one truncates instead of refusing
 * A single text file is capped at 2 MiB. That is a *memory and index-size* bound,
 * not a safety verdict: the first 2 MiB of a 20 MiB log still contains the words
 * a search is looking for, so the file is indexed with `truncated: true` rather
 * than rejected. Refusing would trade a searchable document for nothing, and the
 * caller can always see the flag.
 *
 * ## BOMs
 * A UTF-8 BOM is stripped (it is not content and would otherwise be one more
 * character in front of the first token). UTF-16 with a BOM is decoded as UTF-16
 * rather than as UTF-8: Windows editors write `UTF-16 LE` for "Unicode text" by
 * default, and reading those bytes as UTF-8 yields a screenful of U+FFFD — the
 * document would be indexed, searchable by nothing, and the failure would look
 * like "the index cannot see Chinese", which is the exact trap this whole
 * subsystem exists to avoid.
 *
 * ## Binary detection
 * A UTF-8 text file never contains a NUL byte, so one NUL in a whitelisted
 * extension means the extension lied (a `.txt` that is really a binary blob, a
 * zip renamed on upload). After the UTF-16 case has been settled by its BOM, a
 * single NUL is treated as `binary-content` and refused. Text truncated at
 * mid-character is *not* binary: it decodes to U+FFFD and stays visible.
 */

/** Extensions whose bytes are already text; order is the documented/asserted list. */
export const TEXT_EXTENSIONS = Object.freeze([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'json', 'yaml', 'yml', 'xml',
  'html', 'htm', 'sql', 'ini', 'conf', 'properties',
]);

const TEXT_EXTENSION_SET = new Set(TEXT_EXTENSIONS);

/** Per-file text ceiling. Bytes beyond this are dropped and reported, never refused. */
export const KB_EXTRACT_LIMITS = Object.freeze({ maxTextBytes: 2 * 1024 * 1024 });

/** The one code an extraction refusal carries; `reason` distinguishes the cause. */
export const KB_EXTRACT_UNSUPPORTED_KIND = 'KB_EXTRACT_UNSUPPORTED_KIND';

export const KB_EXTRACT_ERROR_CODES = Object.freeze([KB_EXTRACT_UNSUPPORTED_KIND]);

const UTF8_BOM = Object.freeze([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Object.freeze([0xff, 0xfe]);
const UTF16BE_BOM = Object.freeze([0xfe, 0xff]);

/**
 * The last path segment, for both separator conventions.
 *
 * A provider breadcrumb mixes `/` and `\` (one side is Windows, one is POSIX), so
 * both are separators here; anything else would make the extension of a Windows
 * path be the whole path.
 *
 * @param {string} name
 * @returns {string}
 */
function basenameOf(name) {
  const slash = name.lastIndexOf('/');
  const backslash = name.lastIndexOf('\\');
  const cut = slash > backslash ? slash : backslash;
  return cut === -1 ? name : name.slice(cut + 1);
}

/**
 * The lower-case extension of a file name, `''` when it has none.
 *
 * A leading dot is not an extension: `.gitignore` has no extension, while
 * `.env.local` is `local`. Names are the only input, so this is total: a
 * non-string answers `''` instead of throwing.
 *
 * @param {string} name
 * @returns {string}
 */
export function extensionOf(name) {
  if (typeof name !== 'string') return '';
  const base = basenameOf(name);
  const dot = base.lastIndexOf('.');
  // `dot <= 0` covers both "no dot" and a dotfile whose only dot is the first
  // character; `dot === base.length - 1` (a trailing dot) leaves an empty
  // extension, which is also "none".
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Would this file name be admitted to the text path?
 *
 * Exported because the ingest layer asks this **before** it downloads anything:
 * a PDF never has to be fetched just to be refused, and the refusal is the same
 * predicate {@link extractText} uses, so the two can never disagree.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isIndexableName(name) {
  return TEXT_EXTENSION_SET.has(extensionOf(name));
}

/**
 * Accept the caller's bytes in any of the shapes a Node API returns them.
 *
 * `readFile` implementations differ: a `Buffer` from `fs`, a `Uint8Array` from a
 * decoder, an `ArrayBuffer` from `fetch`/`Response.arrayBuffer()`, or a
 * `DataView`. All four become one view without copying, because the same 2 MiB
 * text file copied once per step is a real cost in a 500-file scan.
 *
 * @param {Buffer|Uint8Array|ArrayBuffer|DataView} bytes
 * @returns {Uint8Array}
 */
export function toByteView(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError(
    'extractText requires bytes as a Buffer, a Uint8Array, an ArrayBuffer or a DataView.',
  );
}

function startsWith(view, prefix) {
  if (view.byteLength < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (view[index] !== prefix[index]) return false;
  }
  return true;
}

/**
 * Strip one leading BOM character.
 *
 * `TextDecoder` already drops the BOM it recognized, so this is the second half
 * of the same rule for decoders/platforms that leave it in place. A BOM in the
 * middle of a document is left alone: it is content there.
 *
 * @param {string} text
 * @returns {string}
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Decode a body to text, or answer `null` when the bytes are not text at all.
 *
 * Order matters and is the whole point of this function:
 * 1. a UTF-16 BOM settles the encoding (and legitimizes its NUL bytes);
 * 2. otherwise a single NUL byte means binary — refuse;
 * 3. otherwise decode as UTF-8 with replacement characters.
 *
 * @param {Uint8Array} view
 * @returns {string|null}
 */
function decodeText(view) {
  if (startsWith(view, UTF16LE_BOM)) {
    return stripBom(new TextDecoder('utf-16le', { fatal: false }).decode(view));
  }
  if (startsWith(view, UTF16BE_BOM)) {
    return stripBom(new TextDecoder('utf-16be', { fatal: false }).decode(view));
  }
  if (view.indexOf(0) !== -1) return null;
  // `ignoreBOM: false` is the default and asks the decoder to consume a UTF-8 BOM
  // rather than emit it as U+FEFF; `stripBom` below is the belt to that braces.
  return stripBom(new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(view));
}

/**
 * Extract the searchable text of one file.
 *
 * Total for any bytes: invalid UTF-8 becomes U+FFFD, a file over the ceiling is
 * truncated and flagged, and a kind that is not text is a *named* refusal. Only a
 * programming error (a missing name, bytes that are not bytes) throws.
 *
 * @param {object} input
 * @param {string} input.name the file name; its extension is the admission rule
 * @param {string} [input.mimeType] advisory only: it can never admit a file
 * @param {Buffer|Uint8Array|ArrayBuffer|DataView} input.bytes
 * @returns {{ok: true, text: string, truncated: boolean}
 *   | {ok: false, code: 'KB_EXTRACT_UNSUPPORTED_KIND', reason: string}}
 */
export function extractText({ name, bytes } = {}) {
  if (typeof name !== 'string' || name === '') {
    throw new TypeError('extractText requires a non-empty file name.');
  }
  const view = toByteView(bytes);

  const extension = extensionOf(name);
  if (!TEXT_EXTENSION_SET.has(extension)) {
    return Object.freeze({
      ok: false,
      code: KB_EXTRACT_UNSUPPORTED_KIND,
      reason: extension === '' ? 'extension:none' : `extension:${extension}`,
    });
  }

  const { maxTextBytes } = KB_EXTRACT_LIMITS;
  const truncated = view.byteLength > maxTextBytes;
  const body = truncated ? view.subarray(0, maxTextBytes) : view;

  const text = decodeText(body);
  if (text === null) {
    return Object.freeze({
      ok: false,
      code: KB_EXTRACT_UNSUPPORTED_KIND,
      reason: 'binary-content',
    });
  }

  return Object.freeze({ ok: true, text, truncated });
}
