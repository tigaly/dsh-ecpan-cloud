"""Word (.docx) / PowerPoint (.pptx) plain-text extraction for the knowledge base.

Why this is an out-of-process Python step
-----------------------------------------
The plugin bundle under ``src/`` has to stay dependency-free at runtime:
``scripts/check.mjs`` asserts ``manifest.dependencies === undefined``. That rules
out an npm OOXML parser (mammoth, docx4js, ...), and hand-rolling a ZIP + XML
reader inside the bundle is a poor trade. Binary formats are therefore delegated
to the bundled Python interpreter, where ``python-docx`` and ``python-pptx`` are
already installed. The Node side only spawns
``python scripts/extract-document.py <path>`` and reads the child's stdout; this
module is one backend discovered by that bridge, and the bridge routes a file
here when its lowercase extension is listed in ``EXTENSIONS``.

Nothing in here prints to stdout or writes a temporary file: ``extract(path)``
returns the text and raises on failure, so the bridge owns all I/O policy
(timeout, process kill, size cap) and this module owns only format knowledge.

Why table text has to be included
---------------------------------
``Document.paragraphs`` walks the top-level body only, so every table is
invisible to it. In real 制度/规范 documents the substance usually lives inside
tables; extracting just the paragraphs yields a file that is nearly all heading
and no content, which indexes to nothing searchable. So the .docx walker recurses
over the body XML in document order (``w:p``, ``w:tbl``, and the
``w:sdt`` / ``w:ins`` / ``w:customXml`` / ``w:smartTag`` wrappers that can hold
either) and visits every ``w:tc``, including tables nested inside cells. The
.pptx walker does the same for table shapes and for shapes inside groups, and
keeps slides in slide order with a ``--- Slide N ---`` marker so a hit can be
located in the deck. One line per paragraph / per table row keeps paragraph
breaks while staying readable as plain text.

Truncation is deliberate, not a failure
--------------------------------------
A single attachment must never be able to fill the index, so output is capped at
2 MiB of UTF-8. On reaching the cap extraction stops early, keeps the prefix, and
appends one final ``[truncated]`` line. That marker is a status for the caller —
"readable, but larger than the budget" — and is strictly different from a
failure, which raises. The cap is counted in UTF-8 bytes with the marker's own
bytes reserved up front, so the returned string is never bulkier than 2 MiB and
never ends on a half-written multi-byte character. The chunk that crosses the cap
is cut in place, so the last content line may be partial: keeping that fragment
uses the whole budget, whereas dropping it would throw away up to a full line of
indexed text purely for neatness.

Contract with the bridge
------------------------
    extract(path: str) -> str   # plain text; raises on failure; never prints
    EXTENSIONS = ("docx", "pptx")
"""

from __future__ import annotations

import os

__all__ = ['extract', 'EXTENSIONS']

#: Lowercase extensions this backend claims. The bridge dispatches on exactly
#: this tuple; legacy binary .doc/.ppt are NOT handled here (no OOXML parts).
EXTENSIONS = ('docx', 'pptx')

#: 2 MiB of UTF-8 text per file. See the module docstring: exceeding it is a
#: deliberate truncation, not an error.
MAX_TEXT_BYTES = 2 * 1024 * 1024

_TRUNC_MARK = '[truncated]'
#: Body budget: keeps room for the "\n[truncated]" tail so the total stays
#: within MAX_TEXT_BYTES.
_BODY_BUDGET = MAX_TEXT_BYTES - (len(_TRUNC_MARK) + 1)


# --------------------------------------------------------------------------- #
# Byte-budgeted text sink
# --------------------------------------------------------------------------- #

class _TextSink:
    """Accumulates lines while enforcing a UTF-8 byte budget.

    Chunks are appended only while they fit. The chunk that crosses the budget is
    cut at a UTF-8 character boundary, the sink flips to truncated, and every
    later write is a no-op — so a 500 MB document costs no more than the budget.
    Consecutive blank lines are collapsed to a single one, which keeps paragraph
    structure without spending the budget on runs of empty paragraphs.
    """

    __slots__ = ('_parts', '_size', '_limit', '_last_blank', 'truncated')

    def __init__(self, limit_bytes: int) -> None:
        if limit_bytes < 1:
            raise ValueError('limit_bytes must be positive')
        self._parts: list[str] = []
        self._size = 0
        self._limit = limit_bytes
        self._last_blank = True  # suppress a leading blank line
        self.truncated = False

    def write_line(self, line: str) -> None:
        """Append one logical line (the newline separator is added here)."""
        if self.truncated:
            return
        blank = not line.strip()
        if blank:
            if self._last_blank:
                return
            line = ''
        self._append(line + '\n')
        if not self.truncated:
            self._last_blank = blank

    def _append(self, chunk: str) -> None:
        encoded = chunk.encode('utf-8')
        remaining = self._limit - self._size
        if len(encoded) <= remaining:
            self._parts.append(chunk)
            self._size += len(encoded)
            return
        # Never emit a partial multi-byte sequence: `chunk` came from `str`, so its
        # encoding is valid UTF-8 and the only possible error is the one this cut
        # created, which 'ignore' drops (a trailing lead byte plus its orphans).
        piece = encoded[:remaining].decode('utf-8', 'ignore')
        if piece:
            self._parts.append(piece)
            self._size += len(piece.encode('utf-8'))
        self.truncated = True

    def value(self) -> str:
        body = ''.join(self._parts)
        if not self.truncated:
            return body
        if body and not body.endswith('\n'):
            body += '\n'
        return body + _TRUNC_MARK


def _fill(sink: _TextSink, lines) -> str:
    """Drain a line iterator into the sink, stopping as soon as it truncates."""
    for line in lines:
        sink.write_line(line)
        if sink.truncated:
            break
    return sink.value()


# --------------------------------------------------------------------------- #
# Backend discovery (lazy so a missing library only breaks its own format)
# --------------------------------------------------------------------------- #

def _docx_api():
    try:
        from docx import Document
        from docx.table import Table
        from docx.text.paragraph import Paragraph
    except ImportError as exc:  # pragma: no cover - environment problem
        raise RuntimeError('python-docx is required to extract .docx files') from exc
    return Document, Table, Paragraph


def _pptx_api():
    try:
        from pptx import Presentation
    except ImportError as exc:  # pragma: no cover - environment problem
        raise RuntimeError('python-pptx is required to extract .pptx files') from exc
    return Presentation


# --------------------------------------------------------------------------- #
# .docx
# --------------------------------------------------------------------------- #

#: Block-level wrappers that can contain paragraphs and tables. Recursing into
#: them keeps document order for text inside content controls, tracked changes
#: and custom XML, instead of silently dropping it.
_DOCX_CONTAINERS = frozenset({
    'sdt', 'sdtContent', 'customXml', 'ins', 'smartTag', 'moveTo', 'AlternateContent',
})


def _local_name(tag) -> str:
    if not isinstance(tag, str):
        return ''
    return tag.rsplit('}', 1)[-1]


def _iter_docx_blocks(element, parent):
    """Yield one line per paragraph / per table row, in document order."""
    _Document, Table, Paragraph = _docx_api()
    for child in element.iterchildren():
        local = _local_name(child.tag)
        if local == 'p':
            yield Paragraph(child, parent).text
        elif local == 'tbl':
            yield from _iter_docx_table_lines(Table(child, parent))
        elif local in _DOCX_CONTAINERS:
            yield from _iter_docx_blocks(child, parent)


def _iter_docx_table_lines(table):
    """One line per row: cells joined by ' | ', merged cells not repeated."""
    for row in table.rows:
        cells: list[str] = []
        previous_tc = None
        for cell in row.cells:
            tc = cell._tc
            if tc is previous_tc:
                # Horizontally merged (w:gridSpan) cell handed back twice; its
                # text was already emitted for this row.
                continue
            previous_tc = tc
            text = '\n'.join(_iter_docx_blocks(tc, cell))
            cells.append(text.strip('\n'))
        yield ' | '.join(cells)


def _iter_docx_lines(path: str):
    Document, _Table, _Paragraph = _docx_api()
    document = Document(path)
    # w:document -> w:body: everything that can carry text lives below the body
    # (headers/footers/footnotes live in other parts and are out of scope).
    yield from _iter_docx_blocks(document.element.body, document)


# --------------------------------------------------------------------------- #
# .pptx
# --------------------------------------------------------------------------- #

def _pptx_cell_text(cell) -> str:
    text_frame = getattr(cell, 'text_frame', None)
    if text_frame is not None:
        return text_frame.text or ''
    return getattr(cell, 'text', '') or ''


def _iter_pptx_table_lines(table):
    """One line per table row: cells joined by ' | ' (spanned cells skipped)."""
    for row in table.rows:
        cells: list[str] = []
        previous_tc = None
        for cell in row.cells:
            if getattr(cell, 'is_spanned', False):
                continue  # covered by the merge origin; would duplicate its text
            tc = getattr(cell, '_tc', None)
            if tc is not None and tc is previous_tc:
                continue
            previous_tc = tc
            cells.append(_pptx_cell_text(cell).strip())
        yield ' | '.join(cells)


def _iter_pptx_shape_lines(shapes):
    for shape in shapes:
        # Group shapes hold the real content as children; a group itself has
        # neither a text frame nor a table.
        child_shapes = getattr(shape, 'shapes', None)
        if child_shapes is not None:
            yield from _iter_pptx_shape_lines(child_shapes)
            continue
        if getattr(shape, 'has_text_frame', False):
            text = shape.text_frame.text or ''
            if text.strip():
                yield text
        if getattr(shape, 'has_table', False):
            yield from _iter_pptx_table_lines(shape.table)


def _iter_pptx_lines(path: str):
    Presentation = _pptx_api()
    presentation = Presentation(path)
    for index, slide in enumerate(presentation.slides, start=1):
        # Blank line + marker so the deck's own structure survives as text and a
        # hit can be traced back to a slide number.
        yield ''
        yield f'--- Slide {index} ---'
        yield from _iter_pptx_shape_lines(slide.shapes)


# --------------------------------------------------------------------------- #
# Public entry point
# --------------------------------------------------------------------------- #

def _extension(path: str) -> str:
    return os.path.splitext(path)[1].lstrip('.').lower()


def extract(path: str) -> str:
    """Return the plain text of ``path``; raise if the file cannot be read.

    Dispatch is by extension only — the caller decided the format, and probing
    the bytes here would duplicate the bridge's routing. Truncation at 2 MiB is
    reported with a trailing ``[truncated]`` line, never with an exception.
    """
    extension = _extension(path)
    sink = _TextSink(_BODY_BUDGET)
    if extension == 'docx':
        return _fill(sink, _iter_docx_lines(path))
    if extension == 'pptx':
        return _fill(sink, _iter_pptx_lines(path))
    raise ValueError(
        f'unsupported extension {extension!r}; this backend handles {EXTENSIONS}'
    )


# --------------------------------------------------------------------------- #
# Self-test: build real fixtures, extract them, assert the markers survive
# --------------------------------------------------------------------------- #

def _check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def _selftest_docx(directory: str) -> None:
    from docx import Document

    body_marker = 'MARKER-8f3a1c'
    cell_marker = 'MARKER-2d75e0'
    tail_marker = 'MARKER-tail-c4f19b'

    document = Document()
    document.add_paragraph('信息安全管理制度')
    document.add_paragraph(body_marker)
    table = document.add_table(rows=2, cols=2)
    table.cell(0, 0).text = '岗位'
    table.cell(0, 1).text = '职责'
    table.cell(1, 0).text = '信息科'
    table.cell(1, 1).text = cell_marker
    document.add_paragraph(tail_marker)
    path = os.path.join(directory, 'selftest-docx.docx')
    document.save(path)

    text = extract(path)
    _check(body_marker in text, '.docx body paragraph text was lost')
    _check(cell_marker in text, '.docx table cell text was lost (tables must be read)')
    _check(tail_marker in text, '.docx trailing paragraph text was lost')
    _check(
        text.index(body_marker) < text.index(cell_marker) < text.index(tail_marker),
        '.docx blocks came out of document order',
    )
    _check(
        f'信息科 | {cell_marker}' in text,
        '.docx table row was not rendered as a " | " joined line',
    )


def _selftest_pptx(directory: str) -> None:
    from pptx import Presentation
    from pptx.util import Inches

    slide1_marker = 'MARKER-c5e1b4'
    cell_marker = 'MARKER-a3f70d'
    slide3_marker = 'MARKER-6b2d8e'

    presentation = Presentation()
    layouts = presentation.slide_layouts
    blank = layouts[6] if len(layouts) > 6 else layouts[-1]

    first = presentation.slides.add_slide(blank)
    first.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text_frame.text = (
        slide1_marker
    )

    second = presentation.slides.add_slide(blank)
    table_shape = second.shapes.add_table(
        2, 2, Inches(1), Inches(1), Inches(4), Inches(1)
    )
    table = table_shape.table
    table.cell(0, 0).text = '字段'
    table.cell(0, 1).text = '取值'
    table.cell(1, 0).text = '编号'
    table.cell(1, 1).text = cell_marker

    third = presentation.slides.add_slide(blank)
    third.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text_frame.text = (
        slide3_marker
    )

    path = os.path.join(directory, 'selftest-pptx.pptx')
    presentation.save(path)

    text = extract(path)
    for marker, where in (
        (slide1_marker, 'slide 1 text frame'),
        (cell_marker, 'slide 2 table cell'),
        (slide3_marker, 'slide 3 text frame'),
    ):
        _check(marker in text, f'.pptx {where} text was lost')
    _check('--- Slide 2 ---' in text, '.pptx slide marker for slide 2 is missing')
    _check(
        text.index(slide1_marker)
        < text.index('--- Slide 2 ---')
        < text.index(cell_marker)
        < text.index('--- Slide 3 ---')
        < text.index(slide3_marker),
        '.pptx slides came out of slide order',
    )


def _selftest_truncation() -> None:
    budget = 64 - (len(_TRUNC_MARK) + 1)

    sink = _TextSink(budget)
    sink.write_line('保持前缀|')
    sink.write_line('X' * 500)
    text = sink.value()
    _check(text.startswith('保持前缀|'), 'truncation dropped the prefix')
    _check(text.endswith('\n[truncated]'), 'truncation did not end on its own [truncated] line')
    _check(len(text.encode('utf-8')) <= 64, 'truncated output exceeded its byte budget')

    # A budget that lands inside a multi-byte character must not produce a
    # half-encoded code point, and a document under the cap must stay untouched.
    sink = _TextSink(_BODY_BUDGET)
    sink.write_line('á' * MAX_TEXT_BYTES)  # 2 bytes per char: twice the budget
    text = sink.value()
    _check(text.endswith('\n[truncated]'), 'large document was not marked truncated')
    _check(
        len(text.encode('utf-8')) <= MAX_TEXT_BYTES,
        'truncated document exceeded the 2 MiB cap',
    )
    text.encode('utf-8').decode('utf-8')  # raises if a code point was cut in half

    sink = _TextSink(_BODY_BUDGET)
    sink.write_line('小文件')
    _check(sink.value() == '小文件\n', 'a small document must not be marked truncated')


def _main() -> None:
    import shutil
    import tempfile

    # Fixtures are throwaway files, so they go to the isolated N: volume when it
    # is mounted (per the workspace rule for temporary artefacts). extract()
    # itself never writes a file; only this self-test creates anything, and it
    # deletes the directory again.
    isolated_root = 'N:\\' if os.path.isdir('N:\\') else None
    directory = tempfile.mkdtemp(prefix='ecpan-ooxml-selftest-', dir=isolated_root)
    try:
        _selftest_docx(directory)
        _selftest_pptx(directory)
        _selftest_truncation()
    finally:
        shutil.rmtree(directory, ignore_errors=True)
    print('OK')


if __name__ == '__main__':
    _main()
