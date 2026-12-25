from __future__ import annotations

import copy
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from docx import Document
from docx.table import Table
from docx.text.paragraph import Paragraph

from . import ooxml
from .model import FigureSpec, Issue, Span, Tfl
from .transform import (
    escape_title,
    figure_comment,
    label_assignment,
    line_text,
    trim_line,
    transform_note,
)


_SOURCE_RE = re.compile(
    r"^(?:(?:数据)?来源|Data\s+Sources?|Program\s+Sources?|Source)\s*[:：]",
    re.IGNORECASE,
)
_PROGRAM_RE = re.compile(
    r"^(?:(?:编程注释|模板注释)|Programming\s+Notes?|Program\s+Notes?)\s*[:：]",
    re.IGNORECASE,
)
_REFERENCE_RE = re.compile(
    r"^(?:参(?:照|考)\s*(?:表|图|列表)|Refer\s+to\s+(?:Table|Figure|Listing)\b)",
    re.IGNORECASE,
)
_REFERENCE_PREFIX_RE = re.compile(
    r"^(?:参(?:照|考)\s*|Refer\s+to\s+)",
    re.IGNORECASE,
)
_NOTE_LEAD_RE = re.compile(
    r"^(?:缩写|缩略语|Abbreviations?\s*[:：]|注释|注\s*[:：]|Notes?\s*[:：])",
    re.IGNORECASE,
)
_GROUP_PREFIX_RE = re.compile(r"^\s*(?:指标|Parameter)\s*[:：]\s*", re.IGNORECASE)
_TITLE_SPACES_RE = re.compile(r"[\s\u3000]+")
_PLACEHOLDER_RE = re.compile(r"^[xX]+(?:[.\-][xX]+)*(?:\s*\(.*\))?$")
_DATE_PLACEHOLDER_RE = re.compile(r"^[yY]{4}-[mM]{2}-[dD]{2}$")
_NUMBER_RE = re.compile(r"^[<>≤≥]?\s*-?\d+(?:\.\d+)?\s*[%]?$")
_FALLBACK_NON_TITLE_RE = re.compile(
    r"^(?:缩写|缩略语|注释|注\s*[:：]|来源|数据来源|模板注释|编程注释|备注|说明\s*[:：]"
    r"|Data\s+Sources?|Program\s+Notes?|Programming\s+Notes?|Source\b|此节模板"
    r"|[-•·*]|\[|（\d+）|\(\d+\))",
    re.IGNORECASE,
)


def _compact_text(text: str) -> str:
    return _TITLE_SPACES_RE.sub(" ", text.replace("\u00a0", " ")).strip()


def _reference_target(reference: str) -> str:
    """Return the referenced TFL title, dropping the Chinese/English marker."""

    text = reference.strip()
    match = _REFERENCE_PREFIX_RE.match(text)
    return text[match.end():].strip() if match else text


def _plain_lines(lines: list[list[Span]]) -> str:
    return "\n".join("".join(s.text for s in line) for line in lines)


def _label_spans(lines: list[list[Span]]) -> list[Span]:
    """Flatten multi-line header text; a source line break becomes ``@``.

    ``K_TFL_LABEL`` uses ``@`` to carry an explicit line break inside a
    column heading. Ordinary spaces already present in the source text stay
    spaces; only separate logical lines are joined with ``@``.
    """

    out: list[Span] = []
    for line in lines:
        part = trim_line(line)
        if not part:
            continue
        if out:
            out.append(Span("@"))
        out.extend(part)
    return out


def _is_program_footnote_boundary(text: str) -> bool:
    t = text.strip()
    return bool(_SOURCE_RE.match(t) or _PROGRAM_RE.match(t))


def _placeholder_like(text: str) -> bool:
    t = text.replace("\u00a0", " ").strip()
    if not t:
        return False
    return bool(
        _PLACEHOLDER_RE.fullmatch(t)
        or _DATE_PLACEHOLDER_RE.fullmatch(t)
        or _NUMBER_RE.fullmatch(t)
    )


def _row_has_data_placeholder(table: Table, row_index: int, ncols: int) -> bool:
    row = ooxml.row_tc_map(table, row_index)
    # A real data row normally has placeholders in at least one non-stub
    # column. Restricting to columns 1..n avoids "N=XX" in header cells.
    seen: set[int] = set()
    for c in range(1, ncols):
        tc = row.get(c)
        if tc is None or id(tc) in seen:
            continue
        seen.add(id(tc))
        if _placeholder_like(ooxml.cell_text(tc)):
            return True
    return False


@dataclass
class TableShape:
    column_count: int
    grouped: bool
    group_text: str | None
    labels: list[list[Span]]
    header_row: int | None


def _effective_column_count(table: Table) -> int:
    """Grid columns actually covered by rows, ignoring an unused grid tail."""

    widest = 0
    for r in range(len(table._tbl.tr_lst)):
        row_map = ooxml.row_tc_map(table, r)
        if row_map:
            widest = max(widest, max(row_map) + 1)
    return widest or ooxml.grid_column_count(table)


def _label_cell(table: Table, row_map: dict, row_index: int, col: int):
    """Resolve a vertically merged header continuation to its origin cell."""

    tc = row_map.get(col)
    if tc is None:
        return None
    cur = tc
    cur_row = row_index
    while cur_row > 0 and ooxml.tc_vmerge_state(cur) == "continue":
        upper = ooxml.row_tc_map(table, cur_row - 1).get(col)
        if upper is None or upper is cur:
            break
        cur = upper
        cur_row -= 1
    return cur if ooxml.cell_text(cur).strip() else tc


def analyze_table(table: Table) -> TableShape:
    """Read column count, group band and leaf header labels from a shell table."""

    declared_cols = _effective_column_count(table)
    nrows = len(table._tbl.tr_lst)

    # Header rows are the rows before the first row that contains placeholder
    # data (xx, xx.xx, yyyy-mm-dd, a number) in a non-stub column.
    data_start = nrows
    for r in range(1, nrows):
        if _row_has_data_placeholder(table, r, declared_cols):
            data_start = r
            break

    # A few body rows can widen the last cell (for example a 6-column header
    # with a trailing span=2 note cell). The logical column count is the
    # width of the header rows, not the widest body row.
    header_widths = []
    for r in range(max(0, data_start)):
        row_map = ooxml.row_tc_map(table, r)
        if row_map:
            header_widths.append(max(row_map) + 1)
    ncols = max(header_widths) if header_widths and max(header_widths) > 0 else declared_cols
    labels: list[list[Span]] = [[] for _ in range(ncols)]

    first_row = ooxml.row_tc_map(table, 0) if nrows else {}
    first_tcs = {id(x): x for x in first_row.values()}
    first_text = ""
    if first_row:
        first_text = _compact_text(ooxml.cell_text(first_row.get(0)))
    grouped = False
    if nrows and len(first_tcs) == 1:
        only = next(iter(first_tcs.values()))
        if ooxml.tc_grid_span(only) == ncols and first_text:
            grouped = True
    if first_text and _GROUP_PREFIX_RE.match(first_text):
        grouped = True

    chosen_row: int | None = None
    best_score = -1
    for r in range(max(0, data_start)):
        row = ooxml.row_tc_map(table, r)
        tcs = [row.get(c) for c in range(ncols)]
        if any(tc is None or ooxml.tc_grid_span(tc) != 1 for tc in tcs):
            continue
        score = sum(bool(ooxml.cell_text(tc).strip()) for tc in tcs if tc is not None)
        if score > best_score or (score == best_score and chosen_row is None):
            best_score = score
            chosen_row = r
            if score == ncols:
                # Deeper full-width leaf row wins over an earlier group row.
                pass
    # Re-scan so that equal full-width rows prefer the deepest one.
    if best_score == ncols:
        for r in range(max(0, data_start)):
            row = ooxml.row_tc_map(table, r)
            tcs = [row.get(c) for c in range(ncols)]
            if any(tc is None or ooxml.tc_grid_span(tc) != 1 for tc in tcs):
                continue
            score = sum(bool(ooxml.cell_text(tc).strip()) for tc in tcs if tc is not None)
            if score == ncols:
                chosen_row = r

    column_count = ncols
    if chosen_row is not None:
        row = ooxml.row_tc_map(table, chosen_row)
        for c in range(ncols):
            tc = _label_cell(table, row, chosen_row, c)
            labels[c] = _label_spans(ooxml.cell_lines(tc)) if tc is not None else []
    else:
        # Some shells widen columns with inconsistent w:gridSpan values from
        # row to row (for example [1,1,2,2,2] in the header but [1,2,2,2,1]
        # in a body row). There is then no row with one cell per grid column,
        # but the header still defines logical columns. Use the row with the
        # most distinct non-empty cells (deeper row wins on a tie) as the
        # header partition instead of repeating its merged cells per grid
        # column.
        best_fallback_score = 0
        fallback_tcs = None
        fallback_row = None
        for r in range(max(0, data_start)):
            row = ooxml.row_tc_map(table, r)
            tcs = []
            for c in range(ncols):
                tc = row.get(c)
                if tc is None:
                    tcs = []
                    break
                if not tcs or tcs[-1][1] is not tc:
                    tcs.append((c, tc))
            if len(tcs) < 2:
                continue
            score = sum(bool(ooxml.cell_text(tc).strip()) for _, tc in tcs)
            if score > 0 and score >= best_fallback_score:
                best_fallback_score = score
                fallback_tcs = tcs
                chosen_row = r
                fallback_row = r
        if fallback_tcs is not None:
            row = ooxml.row_tc_map(table, fallback_row)
            labels = [
                _label_spans(ooxml.cell_lines(_label_cell(table, row, fallback_row, c)))
                for c, _ in fallback_tcs
            ]
            column_count = len(fallback_tcs)
        else:
            # Last-resort degenerate table: use the first non-empty cell above
            # data for each grid column.
            for c in range(ncols):
                for r in range(max(0, data_start)):
                    row = ooxml.row_tc_map(table, r)
                    tc = row.get(c)
                    if tc is not None and ooxml.cell_text(tc).strip():
                        labels[c] = _label_spans(ooxml.cell_lines(tc))
                        break

    return TableShape(
        column_count=column_count,
        grouped=grouped,
        group_text=first_text if grouped else None,
        labels=labels,
        header_row=chosen_row,
    )


_EN_DATE_TIME_RE = re.compile(r"\b(?:date|time)\b", re.IGNORECASE)
_CN_DURATION_RE = re.compile(
    r"(?:日期|时间)\s*[（(]\s*(?:天|周|个月|月|年|小时|分钟|秒|days?|weeks?|months?|years?|hours?|minutes?|seconds?)\s*[）)]",
    re.IGNORECASE,
)
_EN_DURATION_RE = re.compile(
    r"\b(?:date|time)\b[^()]*[（(]\s*(?:days?|weeks?|months?|years?|hours?|minutes?|seconds?)\s*[）)]",
    re.IGNORECASE,
)
_EN_STUDY_DAY_SUFFIX_RE = re.compile(r"\s*\(\s*Study\s+Day\s*\)\s*$", re.IGNORECASE)

# Event-class listings sort by the domain's decoded preferred term right after
# the subject. If the shell has no decoded term column, fall back to the
# reported term column. Values are the visible shell headings; the comments
# name the SDTM variable the heading represents.
_EVENT_TERM_LABELS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "AE": (
        ("PT", "Preferred Term", "AEDECOD"),
        ("不良事件名称", "AE Term", "不良事件报告名称", "AETERM"),
    ),
    "CE": (
        ("PT", "Preferred Term", "CEDECOD"),
        ("临床事件名称", "CE名称", "CE Term", "Clinical Event Term", "Clinical Event Name", "CETERM"),
    ),
    "CM": (
        ("PN", "CMDECOD", "Preferred Name"),
        ("药物通用名", "药物名称", "药物/药品名称", "Medication Name", "Drug Name", "CMTRT"),
    ),
    "PR": (
        ("PT", "PRDECOD", "Preferred Term"),
        ("手术名称", "治疗名称", "Procedure Name", "Surgical Name", "疾病/医疗事件名称", "PRTRT"),
    ),
    "MH": (
        ("PT", "MHDECOD", "Preferred Term"),
        ("疾病名称", "疾病/医疗事件名称", "Medical History Term", "MHTERM"),
    ),
}
_EVENT_TITLE_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("AE", re.compile(r"不良事件|(?<![A-Za-z])(?:AE|TEAE|SAE)(?![A-Za-z])", re.IGNORECASE)),
    ("CE", re.compile(r"临床事件|(?<![A-Za-z])CE(?![A-Za-z])", re.IGNORECASE)),
    ("PR", re.compile(r"手术|非药物治疗|(?<![A-Za-z])procedure|surgical|operation", re.IGNORECASE)),
    ("CM", re.compile(r"用药|(?<![A-Za-z])medications?\b|concomitant|prior drug", re.IGNORECASE)),
    ("MH", re.compile(r"病史|疾病清单|疾病史|家族史|medical history|family history|disease history", re.IGNORECASE)),
)
# Column-name fingerprints are a fallback when the title alone is not explicit
# (for example a title that only says "清单"). They also make the public
# infer_list_by(labels) usable without a title.
_EVENT_LABEL_FINGERPRINTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("AE", ("不良事件名称", "AE Term", "不良事件报告名称", "AETERM")),
    ("CE", ("临床事件名称", "Clinical Event Term", "Clinical Event Name", "CETERM")),
    ("CM", ("药物通用名", "药物名称", "药物/药品名称", "Medication Name", "Drug Name")),
    ("PR", ("手术名称", "治疗名称", "Procedure Name", "Surgical Name", "手术日期", "治疗日期")),
    ("MH", ("疾病名称", "疾病/医疗事件名称", "Medical History Term", "MHTERM")),
)


def _label_key(text: str) -> str:
    return re.sub(r"[\s@]+", "", text).casefold()


_LIST_ITEM_LABEL_RE = re.compile(r"^[\u4e00-\u9fff]{0,3}(?:项目|检查项|检测项|部位|指标)$")


def _list_item_label(texts: list[str]) -> str | None:
    """Return the visible item/parameter column (项目/检查项/部位/指标/检测项).

    Only short whole-label headings qualify.  A descriptive column such as
    “伴发事件主要疗效指标处理策略” is not an item/parameter column.
    """

    for text in texts:
        if _LIST_ITEM_LABEL_RE.fullmatch(_label_key(text)):
            return text
    return None


def _is_cn_date_time(text: str) -> bool:
    if "日期" not in text and "时间" not in text:
        return False
    # “用药时间(天)”“用药暴露时间 (天)” are durations, not dates.
    return not _CN_DURATION_RE.search(text)


def _is_en_date_time(text: str) -> bool:
    if "birth" in text.lower() or _EN_DURATION_RE.search(text):
        return False
    return bool(_EN_DATE_TIME_RE.search(text))


def _event_domain(title: str, texts: list[str]) -> str | None:
    for domain, pattern in _EVENT_TITLE_RULES:
        if pattern.search(title):
            return domain
    keys = {_label_key(t) for t in texts}
    for domain, hints in _EVENT_LABEL_FINGERPRINTS:
        if any(_label_key(h) in keys for h in hints):
            return domain
    return None


def _event_term_label(domain: str, texts: list[str]) -> str | None:
    decoded, reported = _EVENT_TERM_LABELS[domain]
    keys = [_label_key(t) for t in texts]
    for candidate in decoded + reported:
        target = _label_key(candidate)
        for i, key in enumerate(keys):
            if key == target:
                return texts[i]
    return None


def _allergen_label(title: str, texts: list[str]) -> str | None:
    low = title.casefold()
    if "过敏史" not in title and "allergy history" not in low:
        return None
    for text in texts:
        if "过敏原" in text or "allerg" in text.casefold():
            return text
    return None


def _by_display_text(text: str) -> str:
    """English BY name: drop the @ line-break marker and (Study Day) suffix."""

    shown = _compact_text(text.replace("@", " "))
    return _compact_text(_EN_STUDY_DAY_SUFFIX_RE.sub("", shown))


def infer_list_by(labels: list[list[Span]], title: str = "") -> tuple[str, list[str]]:
    """Apply the confirmed list ordering convention.

    筛选号 is followed by a visible 项目/检查项/部位/指标/检测项 column when
    present (laboratory and examination listings), then the event term for
    event-class listings or 过敏原 for allergy history. A CRF-order column,
    every real date/time column in source order, and finally the visit
    variable follow. Dates precede the visit variable; a listing with an
    item column uses AVISITN, otherwise VISITNUM. Birth dates describe a
    participant attribute rather than an event order, so they are excluded.
    Event-class listings (AE/CE/CM/MH/PR) put the decoded term (PT/PN) or,
    when uncoded, the reported term right after the subject. Returns
    (macro value, notes).
    """

    texts = [_compact_text(line_text(spans)) for spans in labels]
    display_texts = [_by_display_text(t) for t in texts]
    out: list[str] = []
    notes: list[str] = []

    def add(value: str) -> None:
        if value and value not in out:
            out.append(value)

    if "筛选号" in texts:
        add("筛选号")
    elif any(t.casefold() == "subject id" for t in display_texts):
        add("Subject ID")
    else:
        notes.append("列表未找到“筛选号”列，BY 仅按其他可识别列。")

    item_label = _list_item_label(texts)
    if item_label is not None:
        add(item_label)

    allergen = _allergen_label(title, texts)
    if allergen is not None:
        add(allergen)
    else:
        domain = _event_domain(title, texts)
        if domain is not None:
            term = _event_term_label(domain, texts)
            if term is not None:
                add(term)

    # Project / CRF ordering role: keep the visible label when present.
    for t in texts:
        if "项目" in t and "crf" in t.lower():
            add(t)
            break

    # All visible date/time columns are ordering roles (start, occurrence,
    # assessment, end, follow-up, ...). Include day-precision headings such
    # as 研究结束日期(日), 检查日期(日), 确诊时间(日) and explanatory suffixes
    # such as 严重不良事件发生日期(日)（达到SAE标准的时间）. A birth date is a
    # person attribute, not an event order; durations like 用药时间(天) are
    # excluded by _is_cn_date_time.
    for t in texts:
        normalized = t.replace("@", "").strip()
        if "出生" in normalized:
            continue
        if _is_cn_date_time(normalized):
            add(t)

    # English shells: every real Date/Time column in source order, analogous
    # to the 0.1.5 Chinese rule. Drop the display-only "(Study Day)" suffix
    # and the @ line-break marker from the emitted BY variable name. Exclude
    # birth dates and non-date words such as "Timepoint" / "(day)" durations.
    for shown in display_texts:
        if _is_en_date_time(shown):
            add(shown)

    # Visit variable comes after the date/time columns (--DTC/--STDTC/--ENDTC
    # before the visit number).  Item-based laboratory/examination listings
    # sort on the analysis visit AVISITN; other visit listings retain the
    # previously confirmed VISITNUM name.
    has_visit = any("访视" in t or "visit" in t.lower() for t in display_texts)
    if has_visit:
        add("AVISITN" if item_label is not None else "VISITNUM")
    return " ".join(out), notes


def _extract_paragraph_text(block: Paragraph) -> str:
    return ooxml.normalize_visible(ooxml.paragraph_text(block._p)).strip()


def _figure_descriptions(paragraphs: list[str]) -> dict[str, str]:
    text = "\n".join(paragraphs)
    result: dict[str, str] = {}
    mx = re.search(r"[Xx]\s*轴名称\s*[:：]\s*([^\n，,。]+)", text)
    my = re.search(r"[Yy]\s*轴名称\s*[:：]\s*([^\n，,。]+)", text)
    if mx:
        result["x_description"] = f"横坐标原始值（X轴：{mx.group(1).strip()}）"
    if my:
        result["y_description"] = f"纵坐标原始值（Y轴：{my.group(1).strip()}）"
    return result


def infer_figure_spec(block_texts: list[str], title: str) -> FigureSpec:
    """Conservatively infer optional K_F columns from the shell prose.

    This cannot see fine chart semantics in every shell. A JSON override can
    replace this inference; every inferred figure is also marked for review.
    """

    all_text = "\n".join([title] + block_texts)
    spec = FigureSpec(source="inferred")
    desc = _figure_descriptions(block_texts)
    for k, v in desc.items():
        setattr(spec, k, v)

    # Multiple series in one chart.
    series_hit = bool(
        re.search(
            r"(?:放在一张图|同一张图).{0,35}(?:区分|不同颜色|不同形状|不同标识|线区分)",
            all_text,
        )
        or re.search(
            r"用.{0,2}不同.{0,8}(?:颜色|形状|标识|线型).{0,25}(?:区分|标识)",
            all_text,
        )
    )
    if series_hit:
        spec.series = True
        if "剂量组" in all_text:
            spec.series_description = "图内系列：剂量组（不同颜色/标识的线区分）"
            spec.series_n_description = "剂量组的排序值"
        elif "受试者" in all_text:
            spec.series_description = "图内系列：受试者（不同颜色/形状区分）"
            spec.series_n_description = "受试者的排序值"
        else:
            spec.series_description = "图内系列分组（不同颜色/形状/线型区分）"
            spec.series_n_description = "图内系列排序"

    # Separate chart per group/facet.
    facet_hit = bool(
        re.search(r"每个.{0,10}一张图", all_text)
        or "分面" in all_text
        or ("个体" in title and ("每张图" in all_text or "随机号" in all_text))
    )
    if facet_hit:
        spec.facet = True
        if re.search(r"每个(?:组别|剂量组|治疗组).{0,5}一张图", all_text):
            spec.facet_description = "分面：组别（每个组别一张图）"
            spec.facet_n_description = "组别的排序值"
        elif "个体" in title and "随机号" in all_text:
            spec.facet_description = "分面：参与者随机号（每个参与者单独一张图/分面）"
            spec.facet_n_description = "参与者随机号的排序值"
        else:
            spec.facet_description = "分面：每个分组单独一张图"
            spec.facet_n_description = "分面排序"

    return spec


def load_spec(path: str | None) -> dict[str, Any]:
    if not path:
        return {}
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def _override_figure_spec(base: FigureSpec, override: dict[str, Any]) -> FigureSpec:
    data = {
        "x_char": False,
        "y_char": False,
        "facet": False,
        "series": False,
        "marker_count": 0,
        "highlow": False,
    }
    # Start from the inferred values, then replace any supplied field.
    for key in (
        "x_char", "y_char", "facet", "series", "marker_count", "highlow",
        "column_override", "column_comment",
    ):
        data[key] = getattr(base, key)
    data.update({k: v for k, v in override.items() if k in data or k.endswith("_description") or k.endswith("_descriptions")})
    data["source"] = "override"
    return FigureSpec(**data)


def _block_has_visual(block: Paragraph | Table) -> bool:
    return isinstance(block, Paragraph) and ooxml.paragraph_has_visual(block._p)


def _tc_paragraphs(tc):
    return [x for x in tc.iterchildren() if ooxml.local_name(x.tag) == "p"]


def _reference_in_cell(tc) -> str | None:
    for p in _tc_paragraphs(tc):
        for line in ooxml.paragraph_lines(p):
            txt = _compact_text("".join(s.text for s in line))
            if txt:
                return txt if _REFERENCE_RE.match(txt) else None
    return None


def _notes_in_cell(tc) -> tuple[list[list[Span]], bool]:
    """Read footnotes stored in a merged table cell.

    Both a one-cell 'reference' placeholder and the trailing merged note row
    of a regular data table keep their footnotes inside a table. Return the
    note lines and whether a 来源/编程注释 boundary was reached, so callers do
    not treat paragraphs of a programming note after the table as footnotes.
    """

    out: list[list[Span]] = []
    started = False
    for p in _tc_paragraphs(tc):
        for line in ooxml.paragraph_lines(p):
            txt = _compact_text("".join(s.text for s in line))
            if not started:
                if not txt:
                    continue
                if _REFERENCE_RE.match(txt):
                    started = True
                    continue
                started = True
            if _is_program_footnote_boundary(txt):
                return out, True
            if txt:
                out.append(copy.deepcopy(line))
    return out, False


def _trailing_note_cell(table: Table):
    """Return the final merged note row of a regular table, if present."""

    trs = table._tbl.tr_lst
    if not trs:
        return None
    tr = trs[-1]
    if len(tr.tc_lst) != 1:
        return None
    tc = tr.tc_lst[0]
    ncols = _effective_column_count(table)
    if ncols < 1 or ooxml.tc_grid_span(tc) != ncols:
        return None
    for p in _tc_paragraphs(tc):
        for line in ooxml.paragraph_lines(p):
            txt = _compact_text("".join(s.text for s in line))
            if not txt:
                continue
            return tc if _NOTE_LEAD_RE.match(txt) else None
    return None


def _last_meaningful(blocks: list[Paragraph | Table], start: int, end: int) -> int:
    for i in range(end - 1, start - 1, -1):
        b = blocks[i]
        if isinstance(b, Table):
            return i
        if ooxml.paragraph_text(b._p).strip() or _block_has_visual(b):
            return i
    return start


def _table_has_text(table: Table) -> bool:
    """True when any cell has visible text (ignores empty layout/spacer tables)."""

    return any(
        ooxml.cell_text(tc).strip()
        for tc in table._tbl.iter()
        if ooxml.local_name(tc.tag) == "tc"
    )


def _fallback_title_candidates(
    blocks: list[Paragraph | Table],
) -> list[tuple[int, str, str]]:
    """Detect unlabelled TFL titles used by the template-library shells.

    These shells place a short title paragraph immediately before a table or
    a figure image instead of prefixing it with 表/图/列表.  We only use this
    fallback when the standard recognition finds no candidates at all, so
    existing shells with standard titles keep their exact behaviour.

    A table/image that immediately follows another table/image is treated as
    a continuation of the same TFL (some shells split the visual in two);
    it does not create a duplicate item.
    """

    found: list[tuple[int, str, str]] = []
    for i, block in enumerate(blocks):
        is_table = isinstance(block, Table)
        is_visual = _block_has_visual(block)
        if not (is_table or is_visual):
            continue
        if is_table and not _table_has_text(block):
            continue

        title_idx: int | None = None
        j = i - 1
        while j >= 0:
            prev = blocks[j]
            if isinstance(prev, Table):
                # A second table with no intervening title continues the
                # previous TFL's visual; do not start a new item.
                break
            if isinstance(prev, Paragraph):
                if _block_has_visual(prev):
                    break
                text = _compact_text(_extract_paragraph_text(prev))
                if text:
                    title_idx = j
                    break
            j -= 1
        if title_idx is None:
            continue

        title = _compact_text(_extract_paragraph_text(blocks[title_idx]))
        if not title or _FALLBACK_NON_TITLE_RE.match(title):
            continue
        # Footnotes/notes are sentences (often ending in ; 。) and much longer
        # than a TFL title; avoid treating a stray note as a title.
        if len(title) > 120 or re.search(r"[；;。]", title):
            continue
        if any(idx == title_idx for idx, _, _ in found):
            continue
        found.append((title_idx, "figure" if is_visual else "table", title))
    return sorted(found, key=lambda x: x[0])


@dataclass
class Extraction:
    document: Any
    blocks: list[Paragraph | Table]
    items: list[Tfl] = field(default_factory=list)
    document_issues: list[Issue] = field(default_factory=list)
    label_alignment: dict[str, Any] = field(default_factory=dict)

    def summary(self) -> dict[str, int]:
        counts = {"table": 0, "listing": 0, "figure": 0}
        for t in self.items:
            counts[t.kind] = counts.get(t.kind, 0) + 1
        return {
            **counts,
            "total": len(self.items),
            "errors": sum(1 for t in self.items for i in t.issues if i.severity == "error")
            + sum(1 for i in self.document_issues if i.severity == "error"),
            "warnings": sum(1 for t in self.items for i in t.issues if i.severity == "warning")
            + sum(1 for i in self.document_issues if i.severity == "warning"),
        }

    def report(self) -> dict[str, Any]:
        return {
            "summary": self.summary(),
            "document_issues": [i.to_dict() for i in self.document_issues],
            "label_alignment": self.label_alignment,
            "items": [t.to_report() for t in self.items],
        }


_ALIGNMENT_ALIASES = {
    "left": "left",
    "ql": "left",
    "左对齐": "left",
    "center": "center",
    "centre": "center",
    "qc": "center",
    "居中对齐": "center",
    "居中": "center",
}


def normalize_label_alignment(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"纵标目对齐方式必须是 left 或 center，收到 {value!r}")
    normalized = _ALIGNMENT_ALIASES.get(value.strip().casefold())
    if normalized is None:
        raise ValueError(f"纵标目对齐方式必须是 left（左对齐）或 center（居中对齐），收到 {value!r}")
    return normalized


def extract_document(
    path: str | Path,
    spec_path: str | None = None,
    label_alignment: str | None = None,
) -> Extraction:
    path = Path(path)
    doc = Document(path)
    blocks = ooxml.document_blocks(doc)
    overrides = load_spec(spec_path)
    figure_overrides: dict[str, dict[str, Any]] = overrides.get("figures", {}) if isinstance(overrides, dict) else {}
    list_by_overrides: dict[str, str] = overrides.get("listing_by", {}) if isinstance(overrides, dict) else {}
    global_alignment = normalize_label_alignment(
        label_alignment if label_alignment is not None else overrides.get("label_alignment")
    )
    alignment_by = overrides.get("label_alignment_by", {}) if isinstance(overrides, dict) else {}
    if not isinstance(alignment_by, dict):
        raise ValueError("spec 的 label_alignment_by 必须是 {标题或序号: left/center} 的对象")

    # --- pass 1: titles and block boundaries ---
    candidates: list[tuple[int, str, str]] = []
    for i, b in enumerate(blocks):
        if not isinstance(b, Paragraph) or ooxml.is_toc(b):
            continue
        original_text = ooxml.paragraph_text(b._p)
        # Static TOCs often look like "表 1 xxx\t12" without a toc style.
        if "\t" in original_text and re.search(r"\t\s*\d+\s*$", original_text):
            continue
        title = _compact_text(original_text)
        kind = ooxml.kind_from_title(title)
        if kind and ooxml.looks_like_tfl_title(title):
            candidates.append((i, kind, title))

    fallback_used = False
    if not candidates:
        candidates = _fallback_title_candidates(blocks)
        fallback_used = bool(candidates)

    extraction = Extraction(document=doc, blocks=blocks)
    if fallback_used:
        extraction.document_issues.append(
            Issue(
                "title_fallback",
                "未识别到以表/图/列表开头的标准标题；已按紧邻表格或图形的标题段落识别（模板库无编号标题模式）。",
                "info",
            )
        )
    already_marked = [
        i
        for i, b in enumerate(blocks)
        if isinstance(b, Paragraph)
        and re.match(r"^\s*%let\s+k_tfl_name\s*=", ooxml.paragraph_text(b._p), re.IGNORECASE)
    ]
    if already_marked:
        extraction.document_issues.append(
            Issue(
                "already_annotated",
                "输入中已经存在 `%let k_tfl_name=` 段落，疑似为已标注文件；为防止重复插入，已停止。"
                "请从原稿重新生成。",
                "error",
            )
        )
        return extraction
    if not candidates:
        extraction.document_issues.append(Issue("no_tfl", "未在主文档正文识别到表/图/列表标题。", "error"))
        return extraction

    title_set = {i for i, _, _ in candidates}
    for n, (i, kind, title) in enumerate(candidates):
        next_title = candidates[n + 1][0] if n + 1 < len(candidates) else len(blocks)
        block_end = next_title
        for j in range(i + 1, next_title):
            b = blocks[j]
            if isinstance(b, Paragraph) and ooxml.is_heading(b):
                block_end = j
                break

        tfl = Tfl(
            index=n + 1,
            kind=kind,
            title=title,
            title_block=i,
            block_end=block_end,
            anchor_block=i,
        )
        content = range(i + 1, block_end)
        table_indices = [j for j in content if isinstance(blocks[j], Table)]
        content_tables = [j for j in table_indices if _table_has_text(blocks[j])]
        wrapper_table_idx: int | None = None
        wrapper_tc = None

        # Reference-to-another-TFL blocks have no table of their own.
        ref_idx: int | None = None
        for j in content:
            b = blocks[j]
            if isinstance(b, Paragraph):
                txt = _extract_paragraph_text(b)
                if _REFERENCE_RE.match(txt):
                    tfl.reference = _compact_text(txt)
                    tfl.reference_target = _reference_target(tfl.reference)
                    ref_idx = j
                    break

        # Some shells wrap the complete "参照表 ... / 缩略语 / 注释 / 来源"
        # block in a one-cell table. That is a placeholder, not a data table.
        if content_tables and tfl.reference is None:
            candidate_table = blocks[content_tables[0]]
            trs = candidate_table._tbl.tr_lst
            if len(trs) == 1 and len(trs[0].tc_lst) == 1:
                tc = trs[0].tc_lst[0]
                ref_text = _reference_in_cell(tc)
                if ref_text:
                    tfl.reference = ref_text
                    tfl.reference_target = _reference_target(ref_text)
                    wrapper_table_idx = content_tables[0]
                    wrapper_tc = tc
                    ref_idx = wrapper_table_idx

        tfl.table_block = (
            None
            if wrapper_tc is not None
            else (content_tables[0] if content_tables else None)
        )
        tfl.table_element = blocks[tfl.table_block]._element if tfl.table_block is not None else None

        text_after_title = [
            _extract_paragraph_text(b)
            for b in blocks[i + 1 : block_end]
            if isinstance(b, Paragraph) and _extract_paragraph_text(b)
        ]
        if kind == "figure":
            spec_title = title
            spec = infer_figure_spec(text_after_title, title)
            ov = figure_overrides.get(title) or figure_overrides.get(str(tfl.index))
            if ov:
                spec = _override_figure_spec(spec, ov)
            tfl.figure = spec
            if spec.source == "inferred":
                tfl.add_issue(
                    "figure_spec_inferred",
                    "图的 K_F 可选列由 shell 文本规则推断，请复核。",
                )
            else:
                tfl.add_issue(
                    "figure_spec_override",
                    "图的可选列使用了人工给出的规格。",
                    "info",
                )

        # --- note range: after the table/reference/figure visual ---
        # Regular tables often keep 缩写/注释/来源/编程注释 in a final merged
        # row rather than in body paragraphs. Read that cell first; once a
        # boundary is reached inside it, later body paragraphs are outside the
        # note (for example a numbered continuation of 编程注释).
        if wrapper_tc is not None:
            cell_notes, note_closed = _notes_in_cell(wrapper_tc)
            tfl.note_lines.extend(cell_notes)
            if cell_notes:
                tfl.note_blocks.append(wrapper_table_idx)
            note_start = block_end if note_closed else wrapper_table_idx + 1
        elif tfl.table_block is not None:
            note_closed = False
            note_tc = _trailing_note_cell(blocks[tfl.table_block])
            if note_tc is not None:
                cell_notes, note_closed = _notes_in_cell(note_tc)
                tfl.note_lines.extend(cell_notes)
                if cell_notes:
                    tfl.note_blocks.append(tfl.table_block)
            note_start = block_end if note_closed else tfl.table_block + 1
        elif ref_idx is not None:
            note_start = ref_idx + 1
        elif kind == "figure":
            visual_indices = [j for j in content if _block_has_visual(blocks[j])]
            if visual_indices:
                note_start = visual_indices[-1] + 1
            else:
                # Text-only figure: only accept a known footnote lead-in.
                note_start = block_end
                for j in content:
                    b = blocks[j]
                    if isinstance(b, Paragraph) and re.match(
                        r"^(?:缩写|注释|注\s*[:：]|Notes?\s*[:：])",
                        _extract_paragraph_text(b),
                        re.IGNORECASE,
                    ):
                        note_start = j
                        break
        else:
            note_start = i + 1

        for j in range(note_start, block_end):
            b = blocks[j]
            if not isinstance(b, Paragraph):
                continue
            txt = _extract_paragraph_text(b)
            if _is_program_footnote_boundary(txt):
                break
            if not txt or _REFERENCE_RE.match(txt):
                continue
            tfl.note_blocks.append(j)
            tfl.note_lines.extend(copy.deepcopy(ooxml.paragraph_lines(b._p)))
        # Remove empty logical lines introduced by explicit newlines.
        tfl.note_lines = [ln for ln in tfl.note_lines if "".join(s.text for s in ln).strip()]

        # --- insertion anchor: last meaningful block before trailing empties ---
        tfl.anchor_block = _last_meaningful(blocks, i, block_end)
        tfl.anchor_element = blocks[tfl.anchor_block]._element
        if isinstance(blocks[tfl.anchor_block], Paragraph) and ooxml.paragraph_has_page_break(
            blocks[tfl.anchor_block]._p
        ):
            tfl.add_issue("anchor_has_page_break", "插入锚点段落含分页符，新增内容可能落到下一页。")

        # --- table / listing structure ---
        if tfl.table_block is not None and kind in {"table", "listing"}:
            shape = analyze_table(blocks[tfl.table_block])
            tfl.column_count = shape.column_count
            tfl.grouped = shape.grouped if kind == "table" else False
            tfl.group_text = shape.group_text if kind == "table" else None
            tfl.labels = shape.labels
            if shape.header_row is None:
                if all(spans for spans in shape.labels):
                    tfl.add_issue(
                        "header_row_merged_fallback",
                        "表头为跨列合并单元格，已按列回填其文字作标签。",
                        "info",
                    )
                else:
                    tfl.add_issue("header_not_found", "未可靠识别表头行，部分 COL 标签可能为空。")
            if kind == "listing":
                tfl.by, by_notes = infer_list_by(shape.labels, title)
                for note in by_notes:
                    tfl.add_issue("listing_by", note)
                override = list_by_overrides.get(title)
                if override is not None:
                    tfl.by = override
                    tfl.add_issue("listing_by_override", "列表 BY 使用了人工给出的值。")
        elif tfl.table_block is None and tfl.reference is None and kind in {"table", "listing"}:
            tfl.add_issue("missing_table", "该 TFL 标题下没有表格，也没有可识别的“参照…”指向。", "error")

        extraction.items.append(tfl)

    # --- pass 2: resolve reference-only TFLs ---
    by_title = {_compact_text(t.title): t for t in extraction.items}
    resolving: set[int] = set()

    def resolve(t: Tfl) -> None:
        if not t.reference or t.reference_target is None:
            return
        if t.index in resolving:
            t.add_issue("reference_cycle", "参照关系形成循环。", "error")
            return
        resolving.add(t.index)
        target = by_title.get(_compact_text(t.reference_target))
        if target is None:
            t.add_issue("reference_not_found", f"找不到被参照的 TFL：{t.reference_target}", "error")
            resolving.discard(t.index)
            return
        if target is t:
            t.add_issue("reference_self", "该 TFL 参照了自身。", "error")
            resolving.discard(t.index)
            return
        resolve(target)
        t.column_count = target.column_count
        t.grouped = target.grouped
        t.group_text = target.group_text
        t.labels = copy.deepcopy(target.labels)
        t.by = target.by
        # A figure block with its own reviewed override keeps that spec.
        # Otherwise its K_F_* structure follows the referenced figure.
        if target.figure is not None and (t.figure is None or t.figure.source != "override"):
            t.figure = copy.deepcopy(target.figure)
            if target.figure.source == "override":
                t.issues = [
                    issue
                    for issue in t.issues
                    if issue.code not in {"figure_spec_inferred", "figure_spec_override"}
                ]
        t.add_issue("reference_inherited", f"列结构沿用被参照的 {target.title}。", "info")
        resolving.discard(t.index)

    for t in extraction.items:
        resolve(t)

    # --- pass 3: render the macro block for each TFL ---
    # Literal ' and " inside k_tfl_note text are now emitted as Unicode
    # escapes by transform_note. Ampersand is still unhandled, and titles keep
    # the original detection set.
    unhandled_title = set("&\"'")
    unhandled_note = set("&")

    def _special(spans: list[Span], chars: set[str]) -> str:
        return "".join(sorted(set("".join(s.text for s in spans)) & chars))

    for t in extraction.items:
        if t.kind == "figure" and t.figure is not None:
            spec = t.figure
            t.by = " ".join(
                x for x in ("K_F_GN", "K_F_SN", "K_F_X", "K_F_Y") if x in t.columns
            )
        cols_line = f"%let k_tfl_cols={' '.join(t.columns)};"
        if t.kind == "figure" and t.figure is not None:
            cols_line += " " + figure_comment(t.figure)
        lines = [
            f"%let k_tfl_name={escape_title(t.title)};",
            f"%let k_tfl_note={transform_note(t.note_lines)};",
            cols_line,
        ]
        if t.kind in {"listing", "figure"} and t.by:
            lines.append(f"%let K_TFL_BY={t.by};")
        if t.kind in {"table", "listing"}:
            raw_alignment = alignment_by.get(t.title)
            if raw_alignment is None:
                raw_alignment = alignment_by.get(str(t.index), alignment_by.get(t.index))
            if raw_alignment is None:
                raw_alignment = global_alignment
            alignment = normalize_label_alignment(raw_alignment)
            t.label_alignment = alignment
            lines.append(f"%let K_TFL_LABEL={label_assignment(t.labels, alignment)};")
        t.macros = lines
        special_parts: list[str] = []
        found_title = sorted(set(t.title) & unhandled_title)
        if found_title:
            special_parts.append("标题含" + " ".join(found_title))
        for spans in t.note_lines:
            found = _special(spans, unhandled_note)
            if found:
                special_parts.append("脚注含" + " ".join(found))
                break
        for spans in t.labels:
            # Single quotes in labels are deliberately doubled by transform;
            # '=' inside a quoted label compiled cleanly in SAS 9.4.
            found = "".join(sorted(set("".join(s.text for s in spans)) & set("&")))
            if found:
                special_parts.append("表头含" + " ".join(found))
                break
        if special_parts:
            t.add_issue(
                "unhandled_macro_char",
                "；".join(dict.fromkeys(special_parts))
                + "。这些字符不在已确认的转义清单内，请复核宏展开。",
            )
        if t.kind == "figure" and t.figure and t.figure.source == "inferred":
            t.add_issue(
                "figure_needs_review",
                "图的可选列和行尾说明尚未经真实图样复核；可用 --spec 提供 figures 覆盖。",
            )

    label_items = [t for t in extraction.items if t.kind in {"table", "listing"}]
    unspecified = [t.index for t in label_items if t.label_alignment is None]
    values = sorted({t.label_alignment for t in label_items if t.label_alignment is not None})
    extraction.label_alignment = {
        "required": bool(label_items),
        "specified": not unspecified,
        "value": values[0] if len(values) == 1 else ("mixed" if values else None),
        "values": values,
        "items_total": len(label_items),
        "unspecified_items": unspecified,
        "options": ["left", "center"],
        "markup": {"left": "$R'\\ql '", "center": ""},
        "question": (
            "纵标目对齐方式未指定。请先询问用户：左对齐（label_alignment=left，"
            "K_TFL_LABEL 的每个 COLn 标签前加 $R'\\ql '）还是居中对齐"
            "（label_alignment=center，不加对齐控制符）？确认后再运行 annotate。"
        ) if unspecified else None,
    }
    return extraction
