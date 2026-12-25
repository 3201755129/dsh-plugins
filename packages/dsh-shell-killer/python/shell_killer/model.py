from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class Span:
    """Visible text with the formatting that the macro text must preserve."""

    text: str
    italic: bool = False
    superscript: bool = False
    subscript: bool = False


@dataclass
class Issue:
    code: str
    message: str
    severity: str = "warning"

    def to_dict(self) -> dict[str, str]:
        return {"severity": self.severity, "code": self.code, "message": self.message}


@dataclass
class FigureSpec:
    """Columns needed by the K_F plotting dataset for one figure.

    Only the optional dimensions are stored. K_F_X and K_F_Y are always
    present. The prose fields feed the required figure line comment.
    """

    x_char: bool = False
    y_char: bool = False
    facet: bool = False
    series: bool = False
    marker_count: int = 0
    highlow: bool = False
    x_description: str = "横坐标原始值"
    xc_description: str = "横坐标显示值"
    y_description: str = "纵坐标原始值"
    yc_description: str = "纵坐标显示值"
    low_description: str = "纵坐标下界值（low）"
    high_description: str = "纵坐标上界值（high）"
    facet_description: str = "分多张图显示的分组"
    facet_n_description: str = "分多张图显示的分组排序"
    series_description: str = "同一张图内的系列分组"
    series_n_description: str = "同一张图内的系列排序"
    marker_descriptions: list[str] = field(default_factory=list)
    # Table-like figure (forest plots): explicit display column names replace
    # the K_F_* schema.  The entry lists only the non-Z columns; Z_TITLE and
    # Z_NOTE are appended by Tfl.columns / figure_cols.
    column_override: list[str] | None = None
    column_comment: str | None = None
    source: str = "default"


@dataclass
class Tfl:
    index: int
    kind: str
    title: str
    title_block: int
    block_end: int
    anchor_block: int
    note_blocks: list[int] = field(default_factory=list)
    note_lines: list[list[Span]] = field(default_factory=list)
    table_block: int | None = None
    reference: str | None = None
    reference_target: str | None = None
    grouped: bool = False
    group_text: str | None = None
    column_count: int | None = None
    labels: list[list[Span]] = field(default_factory=list)
    by: str = ""
    label_alignment: str | None = None
    figure: FigureSpec | None = None
    macros: list[str] = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)

    # Runtime-only objects. They are deliberately excluded from reports.
    anchor_element: Any = field(default=None, repr=False, compare=False)
    table_element: Any = field(default=None, repr=False, compare=False)

    @property
    def columns(self) -> list[str]:
        if self.kind == "figure":
            spec = self.figure or FigureSpec()
            if spec.column_override:
                return list(spec.column_override) + ["Z_TITLE", "Z_NOTE"]
            cols = ["K_F_X"]
            if spec.x_char:
                cols.append("K_F_XC")
            cols.append("K_F_Y")
            if spec.y_char:
                cols.append("K_F_YC")
            if spec.highlow:
                cols.extend(["K_F_L", "K_F_H"])
            if spec.facet:
                cols.extend(["K_F_G", "K_F_GN"])
            if spec.series:
                cols.extend(["K_F_S", "K_F_SN"])
            cols.extend(f"K_F_M{i}" for i in range(1, spec.marker_count + 1))
            cols.extend(["Z_TITLE", "Z_NOTE"])
            return cols

        n = self.column_count or 0
        cols = [f"COL{i}" for i in range(1, n + 1)]
        if self.kind == "table" and self.grouped:
            cols.extend(["Z_GROUP", "Z_GROUPN"])
        cols.extend(["Z_TITLE", "Z_NOTE"])
        return cols

    def add_issue(self, code: str, message: str, severity: str = "warning") -> None:
        self.issues.append(Issue(code=code, message=message, severity=severity))

    def to_report(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "index": self.index,
            "kind": self.kind,
            "title": self.title,
            "title_block": self.title_block,
            "block_end": self.block_end,
            "anchor_block": self.anchor_block,
            "note_blocks": self.note_blocks,
            "table_block": self.table_block,
            "reference": self.reference,
            "reference_target": self.reference_target,
            "grouped": self.grouped,
            "group_text": self.group_text,
            "column_count": self.column_count,
            "columns": self.columns,
            "by": self.by,
            "label_alignment": self.label_alignment,
            "macros": self.macros,
            "issues": [x.to_dict() for x in self.issues],
        }
        if self.figure is not None:
            data["figure"] = {
                "x_char": self.figure.x_char,
                "y_char": self.figure.y_char,
                "facet": self.figure.facet,
                "series": self.figure.series,
                "marker_count": self.figure.marker_count,
                "highlow": self.figure.highlow,
                "source": self.figure.source,
            }
            if self.figure.column_override is not None:
                data["figure"]["column_override"] = self.figure.column_override
            if self.figure.column_comment is not None:
                data["figure"]["column_comment"] = self.figure.column_comment
        return data
