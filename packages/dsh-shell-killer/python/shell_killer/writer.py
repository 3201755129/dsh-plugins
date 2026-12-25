from __future__ import annotations

import copy
import tempfile
import zipfile
from pathlib import Path

from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from lxml import etree


GREEN = "00B050"
FONT = "宋体"


def _set(rpr, name: str, val: str | None = None) -> etree._Element:
    el = OxmlElement("w:" + name)
    if val is not None:
        el.set(qn("w:val"), val)
    rpr.append(el)
    return el


def _run_props(rpr) -> None:
    # Explicit fonts on all scripts; no theme attributes are copied.
    rf = OxmlElement("w:rFonts")
    for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
        rf.set(qn("w:" + attr), FONT)
    rf.set(qn("w:hint"), "eastAsia")
    rpr.append(rf)
    _set(rpr, "i")
    _set(rpr, "iCs")
    _set(rpr, "sz", "20")
    _set(rpr, "szCs", "20")
    _set(rpr, "color", GREEN)


def make_paragraph(text: str):
    """Create a w:p with one green italic 10 pt SimSun run."""

    p = OxmlElement("w:p")
    ppr = OxmlElement("w:pPr")
    spacing = OxmlElement("w:spacing")
    spacing.set(qn("w:before"), "0")
    spacing.set(qn("w:after"), "0")
    spacing.set(qn("w:line"), "240")
    spacing.set(qn("w:lineRule"), "auto")
    ppr.append(spacing)
    ind = OxmlElement("w:ind")
    ind.set(qn("w:firstLine"), "0")
    ind.set(qn("w:firstLineChars"), "0")
    ppr.append(ind)
    jc = OxmlElement("w:jc")
    jc.set(qn("w:val"), "left")
    ppr.append(jc)
    ppr_mark = OxmlElement("w:rPr")
    _run_props(ppr_mark)
    ppr.append(ppr_mark)
    p.append(ppr)
    r = OxmlElement("w:r")
    rpr = OxmlElement("w:rPr")
    _run_props(rpr)
    r.append(rpr)
    # A literal newline in a generated macro paragraph (currently the
    # ``$R'\par '`` line separators in k_tfl_note) is a soft line break in
    # Word: keep it in the same w:p so it remains one macro statement, but
    # emit w:br rather than a newline character inside w:t.
    for i, part in enumerate(text.split("\n")):
        if i:
            r.append(OxmlElement("w:br"))
        if part:
            t = OxmlElement("w:t")
            t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
            t.text = part
            r.append(t)
    p.append(r)
    return p


def insert_annotations(doc, items) -> None:
    """Insert macro paragraphs after each item's recorded anchor element."""

    # Work from bottom to top so element references stay valid even though
    # each insertion is local to one anchor.
    for t in sorted(items, key=lambda x: x.anchor_block, reverse=True):
        if not t.macros:
            continue
        anchor = t.anchor_element
        if anchor is None:
            continue
        # A manual page break can be the last run of the last footnote
        # paragraph (seen in a real shell). Inserting after it would put the
        # green block on the next page. Move that trailing break to its own
        # paragraph after the annotation, leaving the original text intact.
        trailing_break_runs: list = []
        if etree.QName(anchor).localname == "p":
            trailing_break_runs = _detach_trailing_page_break(anchor)
        cur = anchor
        for line in t.macros:
            p = make_paragraph(line)
            cur.addnext(p)
            cur = p
        if trailing_break_runs:
            bp = OxmlElement("w:p")
            for r in trailing_break_runs:
                bp.append(r)
            cur.addnext(bp)


def _run_is_trailing_page_break(r) -> bool:
    """A run containing a page break and no displayed characters."""

    children = [c for c in r if etree.QName(c).localname != "rPr"]
    if not children:
        return False
    has_break = False
    for c in children:
        name = etree.QName(c).localname
        if name == "br" and c.get(qn("w:type")) == "page":
            has_break = True
        elif name in {"lastRenderedPageBreak"}:
            continue
        else:
            return False
    return has_break


def _element_is_trailing_page_break(el) -> bool:
    """A run, or a tracked-insertion wrapper, holding only a page break.

    Some shells store the trailing page break as a tracked insertion
    (``w:ins/w:r/w:br``). Move that wrapper as a unit so the revision
    metadata is preserved while the green block still stays on the same page.
    """

    name = etree.QName(el).localname
    if name == "r":
        return _run_is_trailing_page_break(el)
    if name not in {"ins", "moveTo"}:
        return False
    names = [etree.QName(x).localname for x in el.iter()]
    return "br" in names and not any(
        x in names for x in {"t", "tab", "cr", "drawing", "pict", "object"}
    )


def _detach_trailing_page_break(anchor):
    removed = []
    children = list(anchor)
    for child in reversed(children):
        name = etree.QName(child).localname
        if name == "bookmarkEnd" or name == "proofErr":
            continue
        if _element_is_trailing_page_break(child):
            removed.append(child)
            anchor.remove(child)
        else:
            break
    removed.reverse()
    return removed


def save_annotated(doc, source: str | Path, output: str | Path, items) -> None:
    """Save a copy, preserving every original package part except document.xml.

    python-docx's ordinary save re-serialises headers, styles, numbering and
    other parts. For this tool the original shell is a controlled artefact, so
    only word/document.xml is rewritten; all other ZIP entries are copied
    byte-for-byte.
    """

    source = Path(source)
    output = Path(output)
    if source.resolve() == output.resolve():
        raise ValueError("输出路径不能与输入相同，原稿必须保留。")
    insert_annotations(doc, items)
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(suffix=".docx", dir=str(output.parent))
    try:
        import os

        os.close(fd)
        xml = etree.tostring(
            doc.element, encoding="UTF-8", xml_declaration=True, standalone=True
        )
        with zipfile.ZipFile(source, "r") as zin, zipfile.ZipFile(
            tmp_name, "w", allowZip64=True
        ) as zout:
            names = set(zin.namelist())
            if "word/document.xml" not in names:
                raise ValueError("输入不是有效的 Word 文档：缺少 word/document.xml")
            for info in zin.infolist():
                data = xml if info.filename == "word/document.xml" else zin.read(info.filename)
                zout.writestr(info, data)
        # Validate the zip before replacing the destination.
        with zipfile.ZipFile(tmp_name) as z:
            bad = z.testzip()
            if bad:
                raise ValueError(f"生成的 docx 包损坏：{bad}")
            if z.read("word/document.xml") != xml:
                raise ValueError("写回后的 document.xml 校验失败")
        os.replace(tmp_name, output)
    finally:
        if Path(tmp_name).exists():
            Path(tmp_name).unlink()
