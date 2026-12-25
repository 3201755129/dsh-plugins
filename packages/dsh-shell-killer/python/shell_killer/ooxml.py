from __future__ import annotations

import re
from typing import Iterable, Iterator

from docx.oxml.ns import qn
from docx.table import Table
from docx.text.paragraph import Paragraph

from .model import Span


_SKIP_ANCESTORS = {
    "del",
    "moveFrom",
    "drawing",
    "pict",
    "object",
    "txbxContent",
}


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _on(el) -> bool:
    if el is None:
        return False
    val = el.get(qn("w:val"))
    return val is None or val.lower() not in {"0", "false", "off"}


def _has_ancestor(el, names: set[str], stop) -> bool:
    cur = el.getparent()
    while cur is not None and cur is not stop:
        if local_name(cur.tag) in names:
            return True
        cur = cur.getparent()
    return False


def _run_props(r) -> tuple[bool, bool, bool, bool]:
    """Return italic, superscript, subscript, hidden for a w:r."""

    rpr = r.find(qn("w:rPr"))
    if rpr is None:
        return False, False, False, False
    # ``w:iCs`` only applies to complex-script characters. Source shells often
    # carry a residual ``<w:iCs/>`` on visibly upright Latin runs; promoting it
    # to italic produced spurious ``$R'{\i ...}'`` label markup. The visible
    # italic flag for the text we read is the script-neutral ``w:i``.
    italic = _on(rpr.find(qn("w:i")))
    vert = rpr.find(qn("w:vertAlign"))
    val = vert.get(qn("w:val")) if vert is not None else None
    hidden = _on(rpr.find(qn("w:vanish"))) or _on(rpr.find(qn("w:specVanish")))
    return italic, val == "superscript", val == "subscript", hidden


def _append_span(spans: list[Span], text: str, props: tuple[bool, bool, bool]) -> None:
    if not text:
        return
    italic, sup, sub = props
    if spans and (spans[-1].italic, spans[-1].superscript, spans[-1].subscript) == props:
        spans[-1] = Span(spans[-1].text + text, italic, sup, sub)
    else:
        spans.append(Span(text, italic, sup, sub))


def paragraph_lines(p) -> list[list[Span]]:
    """Return explicitly separated visible lines of a w:p with run formatting.

    Only displayed field results are read: w:instrText is never included.
    Deleted/moved-away text and hidden runs are excluded. A manual line break
    (not a page/column break) starts a new logical line.
    """

    lines: list[list[Span]] = [[]]
    for el in p.iter():
        name = local_name(el.tag)
        if name not in {"t", "tab", "br", "cr"}:
            continue
        r = el.getparent()
        while r is not None and local_name(r.tag) != "r":
            r = r.getparent()
        if r is None:
            continue
        if _has_ancestor(el, _SKIP_ANCESTORS, p):
            continue
        italic, sup, sub, hidden = _run_props(r)
        if hidden:
            continue
        if name == "t":
            _append_span(lines[-1], el.text or "", (italic, sup, sub))
        elif name == "tab":
            _append_span(lines[-1], " ", (italic, sup, sub))
        elif name == "cr":
            lines.append([])
        elif name == "br":
            kind = el.get(qn("w:type"))
            if kind in (None, "textWrapping"):
                lines.append([])
    return lines


def paragraph_text(p) -> str:
    return "\n".join("".join(s.text for s in line) for line in paragraph_lines(p))


def paragraph_has_visual(p) -> bool:
    return any(local_name(el.tag) in {"drawing", "pict", "object"} for el in p.iter())


def paragraph_has_page_break(p) -> bool:
    for el in p.iter():
        if local_name(el.tag) == "br" and el.get(qn("w:type")) == "page":
            return True
    return False


def document_blocks(doc) -> list[Paragraph | Table]:
    """Top-level body blocks in order, including block content controls."""

    result: list[Paragraph | Table] = []

    def walk(parent) -> None:
        for child in parent.iterchildren():
            name = local_name(child.tag)
            if name == "p":
                result.append(Paragraph(child, doc._body))
            elif name == "tbl":
                result.append(Table(child, doc._body))
            elif name == "sdt":
                content = child.find(qn("w:sdtContent"))
                if content is not None:
                    walk(content)
            elif name == "customXml":
                content = child.find(qn("w:customXmlPr"))
                # Custom XML usually wraps normal p/tbl children; recurse.
                if content is not None:
                    walk(child)

    walk(doc.element.body)
    return result


_HEADING_STYLE = re.compile(r"^(?:heading\s*\d+|t\d+|标题\s*\d+)$", re.IGNORECASE)


def paragraph_style_name(p: Paragraph) -> str:
    try:
        return p.style.name or ""
    except Exception:
        return ""


def style_lower(p: Paragraph) -> str:
    return paragraph_style_name(p).strip().lower()


def is_toc(p: Paragraph) -> bool:
    return style_lower(p).startswith("toc")


def is_heading(p: Paragraph) -> bool:
    name = style_lower(p)
    return bool(_HEADING_STYLE.fullmatch(name)) or name.startswith("heading")


_TFL_CN = re.compile(r"^(表|图|列表)(?=$|[\s\u3000\.．:：0-9])")
_TFL_EN = re.compile(r"^(?:Table|Figure|Listing)(?=$|[\s\.\-:0-9])", re.IGNORECASE)


def kind_from_title(text: str) -> str | None:
    t = text.strip()
    if t.startswith("列表") or t.lower().startswith("listing"):
        return "listing"
    if t.startswith("表") or t.lower().startswith("table"):
        return "table"
    if t.startswith("图") or t.lower().startswith("figure"):
        return "figure"
    return None


def looks_like_tfl_title(text: str) -> bool:
    t = text.strip()
    return bool(_TFL_CN.match(t) or _TFL_EN.match(t))


def tc_grid_span(tc) -> int:
    tcpr = tc.tcPr
    if tcpr is None:
        return 1
    gs = tcpr.find(qn("w:gridSpan"))
    if gs is None:
        return 1
    try:
        return max(1, int(gs.get(qn("w:val"), "1")))
    except ValueError:
        return 1


def tc_vmerge_state(tc) -> str | None:
    """Return ``restart`` / ``continue`` for a vertical-merge cell, else None."""

    tcpr = tc.tcPr
    if tcpr is None:
        return None
    vm = tcpr.find(qn("w:vMerge"))
    if vm is None:
        return None
    return "restart" if vm.get(qn("w:val")) == "restart" else "continue"


def grid_column_count(table: Table) -> int:
    try:
        cols = len(table.columns)
        if cols:
            return cols
    except Exception:
        pass
    tblgrid = table._tbl.find(qn("w:tblGrid"))
    if tblgrid is not None:
        return len(tblgrid.findall(qn("w:gridCol")))
    return 0


def row_tc_map(table: Table, row_index: int) -> dict[int, object]:
    """Map grid-column indexes to actual w:tc elements in a row."""

    tr = table._tbl.tr_lst[row_index]
    start = 0
    trpr = tr.find(qn("w:trPr"))
    if trpr is not None:
        gb = trpr.find(qn("w:gridBefore"))
        if gb is not None:
            try:
                start = int(gb.get(qn("w:val"), "0"))
            except ValueError:
                start = 0
    result: dict[int, object] = {}
    c = start
    for tc in tr.tc_lst:
        span = tc_grid_span(tc)
        for k in range(span):
            result[c + k] = tc
        c += span
    return result


def cell_lines(tc) -> list[list[Span]]:
    """All explicitly separated lines in a cell, in order."""

    lines: list[list[Span]] = []
    for p in tc.iterchildren():
        if local_name(p.tag) != "p":
            continue
        lines.extend(paragraph_lines(p))
    return lines


def cell_text(tc) -> str:
    return "\n".join("".join(s.text for s in line) for line in cell_lines(tc))


def normalize_visible(text: str) -> str:
    return text.replace("\u00a0", " ").replace("\t", " ")
