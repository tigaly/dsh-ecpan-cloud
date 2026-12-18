"""Plain-text extraction for Excel workbooks (``.xlsx`` / ``.xlsm``).

This file is one of the per-format extractors that the bridge
(``scripts/extract-document.py``) discovers by filename: it exposes
``extract(path) -> str`` plus the lower-case extensions it owns. Nothing is ever
printed -- the bridge treats our stdout as the document text -- and a broken
workbook raises instead of returning a half-truth the indexer would trust.

Why an out-of-process Python extractor at all
---------------------------------------------
The plugin ships with zero runtime npm dependencies (``scripts/check.mjs:42``
asserts ``manifest.dependencies === undefined``), so an in-process JS workbook
parser such as exceljs or sheetjs cannot be added. The bundled Python
distribution already carries openpyxl 3.1.5, so binary Office formats are
parsed out of process and only plain text crosses back into Node.

Why ``data_only=True``
----------------------
The knowledge base should index what the reader of the spreadsheet sees. With
``data_only=True`` openpyxl returns the *cached* result Excel/WPS stored next to
a formula cell. Without it the index would fill up with ``=SUM(B2:B9)`` -- the
formula source, which nobody searches for. openpyxl never recalculates anything:
a workbook saved without a cached value simply reads as an empty cell, which is
skipped here and never raises. (``scripts/extract/sheet.py``'s self-test proves
both halves: a cached ``21`` is extracted, a formula without a cache is not.)

Why every sheet, not just the active one
----------------------------------------
Real workbooks spread their content over several sheets (cover, 台账, 明细,
数据 ...). Indexing only ``wb.active`` silently drops most of such a document,
so every worksheet is rendered in workbook order -- hidden ones included, since
their text is still part of the file -- as one ``=== Sheet: <name> ===`` block.
A merged range stores its value only in the top-left cell of that range, so
reading raw cell values yields exactly that left-top value once and leaves the
covered area empty: no duplicated headers, no lost title. The renderer
therefore must not "fill" a merged range.

Read-only streaming and the output cap
--------------------------------------
``read_only=True`` streams rows straight out of the sheet XML instead of
materialising a cell object graph, so a 100k-row sheet does not blow up memory.
Text is accumulated into a 2 MiB budget (the same cap as the other extractors);
once the budget is full the reader stops, appends ``[truncated]`` and returns
normally. An oversized workbook must still index its first pages instead of
failing the whole knowledge-base build.
"""

from __future__ import annotations


import datetime
import os
import re
import shutil
import sys
import tempfile
import zipfile
from typing import Sequence

EXTENSIONS = ("xlsx", "xlsm")

#: Hard cap on the returned text, in UTF-8 bytes. Text is capped, not the file:
#: a 200 KiB spreadsheet dominated by formatting may still expand to megabytes
#: of cells, and the indexer's per-document allowance applies to text.
TEXT_LIMIT_BYTES = 2 * 1024 * 1024
TRUNCATION_MARKER = "\n[truncated]"
#: Room reserved so the marker itself cannot push the result past the cap.
_BODY_LIMIT_BYTES = TEXT_LIMIT_BYTES - len(TRUNCATION_MARKER.encode("utf-8"))

_WHITESPACE = re.compile(r"\s+")
_SHEET_HEADER = "\n=== Sheet: %s ===\n"


def extract(path: str) -> str:
    """Return the visible text of every sheet in ``path`` as plain text.

    Raises whatever the underlying reader raises for a missing, corrupt or
    password-protected workbook: the bridge reports the failure per document.
    Overflow of the 2 MiB text budget is *not* a failure here -- it truncates.
    """
    # Imported lazily so that merely importing this module (the bridge only
    # reads EXTENSIONS from it) never requires the parser to be importable.
    import openpyxl

    workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        budget = _Budget(_BODY_LIMIT_BYTES)
        for worksheet in workbook.worksheets:
            _render_sheet(worksheet, budget)
            if budget.truncated:
                break
        return budget.finish()
    finally:
        # read_only workbooks hold the zip archive open; close it even when a
        # sheet halfway through is unreadable.
        workbook.close()


def _render_sheet(worksheet: object, budget: "_Budget") -> None:
    """Append one sheet block to ``budget``; stop as soon as the budget fills."""
    # Third-party writers frequently declare a bogus <dimension> (a full
    # A1:XFD1048576 range for ten rows, say). openpyxl pads every yielded row to
    # that declared width, which costs seconds of pure None-iteration on such
    # files -- measured 7.5 s vs 0.12 s for 5000 one-column rows declaring 16384
    # columns. Text extraction needs no coordinates, so drop the declared size
    # and let each row carry only its own cells. Measured output is unchanged.
    reset = getattr(worksheet, "reset_dimensions", None)
    if reset is not None:
        reset()
    if not budget.write(_SHEET_HEADER % _squash(str(worksheet.title))):
        return
    wrote_row = False
    gap_pending = False
    for row in worksheet.iter_rows(values_only=True):
        line = _row_text(row)
        if not line:
            # A run of blank rows collapses into at most one blank line, and
            # leading/trailing blanks emit nothing at all.
            gap_pending = gap_pending or wrote_row
            continue
        if gap_pending:
            if not budget.write("\n"):
                return
            gap_pending = False
        if not budget.write(line + "\n"):
            return
        wrote_row = True


class _Budget:
    """UTF-8 byte budget for the returned text; overflow truncates, never raises."""

    __slots__ = ("limit", "used", "truncated", "_parts")

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.used = 0
        self.truncated = False
        self._parts: list[str] = []

    def write(self, text: str) -> bool:
        """Append ``text``; return False once the budget has been exhausted."""
        if self.truncated:
            return False
        encoded = text.encode("utf-8", "replace")
        room = self.limit - self.used
        if len(encoded) <= room:
            self._parts.append(text)
            self.used += len(encoded)
            return True
        if room > 0:
            # Cut on a byte boundary and drop a half-written multi-byte char.
            self._parts.append(encoded[:room].decode("utf-8", "ignore"))
            self.used = self.limit
        self.truncated = True
        return False

    def finish(self) -> str:
        text = "".join(self._parts)
        if self.truncated:
            text += TRUNCATION_MARKER
        return text


def _row_text(row: Sequence[object]) -> str:
    """Join the non-empty cells of one row with `` | ``."""
    texts = (_cell_text(value) for value in row)
    return " | ".join(text for text in texts if text)


def _cell_text(value: object) -> str:
    """Render one cell value the way a person reads it, or "" when empty."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float):
        # Excel shows 12 for the stored 12.0; index "12", not "12.0".
        if value.is_integer() and abs(value) < 1e16:
            return str(int(value))
        return str(value)
    if isinstance(value, datetime.datetime):
        return value.isoformat(sep=" ")
    if isinstance(value, (datetime.date, datetime.time, datetime.timedelta)):
        return str(value)
    return _squash(str(value))


def _squash(text: str) -> str:
    """Collapse in-cell tabs/newlines into single spaces so one row stays one line."""
    return _WHITESPACE.sub(" ", text).strip()


# --------------------------------------------------------------------------- #
# Self-test: `python -X utf8 scripts/extract/sheet.py` must print OK on stdout.
# --------------------------------------------------------------------------- #


def _selftest_root() -> str | None:
    """Where the self-test may put its scratch workbook.

    Repo policy: temporary artefacts live on the isolated N: volume. Returning
    None falls back to the OS temp directory only so this self-test stays
    runnable on a host without that volume.
    """
    candidate = os.path.join("N:" + os.sep, "pi-tmp")
    try:
        os.makedirs(candidate, exist_ok=True)
        return candidate
    except OSError:
        return None


def _write_fixture(path: str) -> None:
    """Create a three-sheet workbook that exercises every contract item."""
    import openpyxl

    workbook = openpyxl.Workbook()

    cover = workbook.active
    cover.title = "封面"
    cover["A1"] = "年度台账"
    cover["A3"] = "合并标题-9c1f"
    cover.merge_cells("A3:B3")  # value lives only in the left-top cell
    cover["A5"] = "=1+1"        # saved without a cached value -> reads as empty
    cover["D9"] = "=3*7"        # cached value 21 injected below
    cover["B7"] = 12.0          # integral float: must render as "12"
    cover["B11"] = "尾行-5d0e"

    detail = workbook.create_sheet("明细")
    detail.append(["编号", "名称", "金额"])
    detail.append([1, "MARKER-4b7d21", 99.5])
    # Row 3 is left empty on purpose: the reader synthesises it, and it must
    # collapse into at most one blank line.
    detail["A4"] = 2
    detail["B4"] = "第二行"
    detail["A6"] = "合并单元格-左上角"
    detail.merge_cells("A6:C6")

    notes = workbook.create_sheet("备注")
    notes["A1"] = "第三张表 MARKER-7e2c"
    notes["B2"] = 3

    workbook.save(path)
    workbook.close()
    _inject_cached_value(path, "D9", "3*7", "21")


def _inject_cached_value(path: str, cell: str, formula: str, cached: str) -> None:
    """Store a cached formula result the way Excel does.

    openpyxl can write a formula but never its cached value, so the sheet XML is
    patched directly. Without this fixture the ``data_only=True`` half of the
    contract could not be tested: the reader must return ``21`` for the formula
    cell, never ``3*7``.
    """
    # openpyxl writes `<c r="D9"><f>3*7</f><v></v></c>` (empty cached value),
    # so the optional <v> element has to be consumed too.
    pattern = re.compile(
        r'(<c r="%s"(?:[^>]*)>)(<f[^>]*>%s</f>)(?:<v>[^<]*</v>)?(</c>)'
        % (re.escape(cell), re.escape(formula))
    )
    if not _rewrite_sheet_xml(path, pattern, r"\1\2<v>%s</v>\3" % cached):
        raise AssertionError("self-test fixture: no formula cell %r to patch" % cell)


def _rewrite_sheet_xml(path: str, pattern: "re.Pattern[str]", replacement: str) -> int:
    """Rewrite matching markup in every worksheet part; return the match count."""
    patched = 0
    scratch = path + ".patched"
    with zipfile.ZipFile(path) as source, zipfile.ZipFile(scratch, "w", zipfile.ZIP_DEFLATED) as target:
        for item in source.infolist():
            data = source.read(item.filename)
            if item.filename.startswith("xl/worksheets/sheet") and item.filename.endswith(".xml"):
                xml, count = pattern.subn(replacement, data.decode("utf-8"))
                if count:
                    patched += count
                    data = xml.encode("utf-8")
            target.writestr(item, data)
    os.replace(scratch, path)
    return patched


def _section(text: str, name: str) -> str:
    """Return the body of one ``=== Sheet: <name> ===`` block."""
    head = "=== Sheet: %s ===\n" % name
    if head not in text:
        raise AssertionError("missing sheet section %r in %r" % (name, text[:400]))
    return text.split(head, 1)[1].split("=== Sheet:", 1)[0]


def _selftest() -> None:
    import contextlib
    import io

    with tempfile.TemporaryDirectory(prefix="fx-sheet-selftest-", dir=_selftest_root()) as work:
        book = os.path.join(work, "fixture.xlsx")
        _write_fixture(book)

        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            text = extract(book)
        assert captured.getvalue() == "", "extract() must never print"
        assert EXTENSIONS == ("xlsx", "xlsm")

        # Multi-sheet: every section present, in workbook order, marker from the
        # *second* sheet and text from the *third* sheet both extracted.
        assert (
            text.index("=== Sheet: 封面 ===")
            < text.index("=== Sheet: 明细 ===")
            < text.index("=== Sheet: 备注 ===")
        )
        assert "MARKER-4b7d21" in _section(text, "明细"), _section(text, "明细")
        assert "MARKER-7e2c" in _section(text, "备注"), _section(text, "备注")

        # Merged ranges: the left-top value appears exactly once.
        assert text.count("合并标题-9c1f") == 1
        assert text.count("合并单元格-左上角") == 1

        # data_only: cached value indexed, missing cache indexed as empty.
        assert "\n21\n" in _section(text, "封面"), "cached formula result missing"
        assert "3*7" not in text, "formula source leaked into the text"
        assert "1+1" not in text, "uncached formula leaked into the text"

        # Row rendering: cells joined, integral float without ".0", one blank
        # line at most, no pile of empty lines.
        assert "编号 | 名称 | 金额" in text
        assert "1 | MARKER-4b7d21 | 99.5" in text
        assert "\n12\n" in _section(text, "封面"), "12.0 was not rendered as 12"
        assert "12.0" not in text
        assert "\n\n\n" not in text

        # .xlsm is the same OOXML container, so it must read through the same path.
        macro = os.path.join(work, "fixture.xlsm")
        shutil.copyfile(book, macro)
        assert "MARKER-4b7d21" in extract(macro)

        # Third-party writers often declare a nonsense <dimension> (a whole
        # sheet for a handful of rows). Dropping the declared size before rows
        # are read must not change one character of the extracted text.
        wide = os.path.join(work, "bogus-dimension.xlsx")
        shutil.copyfile(book, wide)
        assert _rewrite_sheet_xml(
            wide, re.compile(r'<dimension ref="[^"]*"\s*/>'), '<dimension ref="A1:XFD1048576"/>'
        ), "self-test fixture: no <dimension> element to patch"
        assert extract(wide) == text, "a bogus <dimension> changed the extracted text"

        # Failure is an exception, not a silently empty document.
        try:
            extract(os.path.join(work, "missing.xlsx"))
        except OSError:
            pass
        else:
            raise AssertionError("missing workbook must raise")
        junk = os.path.join(work, "junk.xlsx")
        with open(junk, "wb") as handle:
            handle.write(b"not a zip archive")
        try:
            extract(junk)
        except Exception:
            pass
        else:
            raise AssertionError("corrupt workbook must raise")

        # Oversized text: truncated to the cap with the marker, no exception.
        big = os.path.join(work, "big.xlsx")
        _write_big_fixture(big)
        big_text = extract(big)
        assert big_text.endswith(TRUNCATION_MARKER), big_text[-60:]
        assert len(big_text.encode("utf-8")) <= TEXT_LIMIT_BYTES

    print("OK")


def _write_big_fixture(path: str, rows: int = 80, chars: int = 32_000) -> None:
    """A sheet whose text sits comfortably over the 2 MiB cap.

    Excel caps one cell at 32767 characters, so the bulk is spread over rows:
    80 rows x 32000 = 2.56 M characters, i.e. more than the 2 MiB text budget.
    openpyxl silently drops the over-long tail of a single cell, so one huge
    cell would never reach the cap.
    """
    import openpyxl

    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.title = "大表"
    sheet["A1"] = "MARKER-BIG-42af"
    for index in range(2, rows + 2):
        sheet.cell(row=index, column=1, value="X" * chars)
    workbook.save(path)
    workbook.close()


if __name__ == "__main__":
    _selftest()
