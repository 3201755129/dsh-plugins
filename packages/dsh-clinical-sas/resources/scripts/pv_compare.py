#!/usr/bin/env python
"""pv_compare.py - three-layer P/V (production vs validation) dataset comparison.

L1  row counts (total + per key group)
L2  business keys: uniqueness, key-set equality, file order vs key order
L3  value-by-value comparison (type, missing, numeric tolerance, char exact/strip)

Exit code: 0 = no difference, 1 = difference, 2 = usage/read error.
Console output stays ASCII; the detailed report file is UTF-8 Markdown.

Examples
  python scripts\\pv_compare.py --p out\\p\\adlb.sas7bdat --v out\\v\\adlb.sas7bdat --keys USUBJID,PARAMN --out out\\pv_adlb
  python scripts\\pv_compare.py --p a.xlsx --v b.xlsx --keys USUBJID --sheet Sheet1 --strip-char
"""

import argparse
import os
import sys
from datetime import datetime

import pandas as pd


def load_table(path, sheet=None, encoding="utf-8"):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".sas7bdat":
        df = pd.read_sas(path, format="sas7bdat", encoding=encoding)
    elif ext in (".xpt", ".xport"):
        df = pd.read_sas(path, format="xport", encoding=encoding)
    elif ext in (".csv", ".txt"):
        df = pd.read_csv(path, encoding=encoding, dtype=str)
    elif ext in (".xlsx", ".xlsm"):
        df = pd.read_excel(path, sheet_name=sheet if sheet else 0, dtype=object)
    elif ext == ".parquet":
        df = pd.read_parquet(path)
    else:
        raise ValueError("unsupported file type: " + ext)
    df.columns = [str(c).upper() for c in df.columns]
    for c in df.columns:
        if df[c].dtype == object:
            def _dec(v):
                if isinstance(v, (bytes, bytearray)):
                    return v.decode(encoding, "replace")
                return v
            df[c] = df[c].map(_dec)
    return df


def is_num(s):
    return pd.api.types.is_numeric_dtype(s)


def main():
    ap = argparse.ArgumentParser(description="three-layer P/V comparison")
    ap.add_argument("--p", required=True, help="production dataset path")
    ap.add_argument("--v", required=True, help="validation dataset path")
    ap.add_argument("--keys", required=True, help="comma separated business keys, e.g. USUBJID,PARAMN")
    ap.add_argument("--out", default="", help="output prefix (writes <out>.md)")
    ap.add_argument("--vars", default="", help="optional comma separated variables to compare")
    ap.add_argument("--sheet", default="", help="sheet name for xlsx input")
    ap.add_argument("--encoding", default="utf-8", help="char decoding for SAS/xpt (default utf-8, try gbk)")
    ap.add_argument("--rtol", type=float, default=1e-9, help="relative tolerance for numeric compare")
    ap.add_argument("--atol", type=float, default=1e-12, help="absolute tolerance for numeric compare")
    ap.add_argument("--strip-char", action="store_true", help="strip leading/trailing blanks before char compare")
    ap.add_argument("--examples", type=int, default=5, help="max example rows per section in console/md")
    args = ap.parse_args()

    keys = [k.strip().upper() for k in args.keys.split(",") if k.strip()]
    if not keys:
        print("ERROR: --keys is empty")
        return 2

    try:
        p = load_table(args.p, args.sheet or None, args.encoding)
        v = load_table(args.v, args.sheet or None, args.encoding)
    except Exception as exc:  # noqa: BLE001
        print("ERROR: cannot read input: %s" % exc)
        return 2

    lines = []
    def out(msg=""):
        print(msg)
        lines.append(msg)

    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    out("# P/V comparison report")
    out("")
    out("- generated: %s" % stamp)
    out("- P: `%s` (%d rows x %d cols)" % (args.p, len(p), len(p.columns)))
    out("- V: `%s` (%d rows x %d cols)" % (args.v, len(v), len(v.columns)))
    out("- keys: %s" % ", ".join(keys))
    out("")

    missing_keys = [k for k in keys if k not in p.columns or k not in v.columns]
    if missing_keys:
        out("## STOP - key column missing")
        out("")
        out("missing in P or V: %s" % ", ".join(missing_keys))
        if args.out:
            with open(args.out + ".md", "w", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
        return 1

    # ---------------- L1 row counts ----------------
    out("## L1 observation counts")
    out("")
    l1_diff = 0
    if len(p) != len(v):
        l1_diff += 1
        out("- [DIFF] total rows: P=%d V=%d (%+d)" % (len(p), len(v), len(v) - len(p)))
    else:
        out("- [OK] total rows: %d" % len(p))

    cols_p_only = [c for c in p.columns if c not in v.columns]
    cols_v_only = [c for c in v.columns if c not in p.columns]
    if cols_p_only or cols_v_only:
        l1_diff += 1
        out("- [DIFF] column set: P-only=%s V-only=%s" % (cols_p_only or "-", cols_v_only or "-"))
    else:
        out("- [OK] column set identical (%d columns)" % len(p.columns))

    if len(keys) == 1:
        k = keys[0]
        cp = p[k].value_counts(dropna=False)
        cv = v[k].value_counts(dropna=False)
        union = sorted(set(cp.index.astype(str)) | set(cv.index.astype(str)))
        grp_diff = [x for x in union if int(cp.get(x, 0)) != int(cv.get(x, 0))]
        if grp_diff:
            l1_diff += 1
            out("- [DIFF] per-%s row count differs for %d group(s)" % (k, len(grp_diff)))
            for x in grp_diff[: args.examples]:
                out("  - %s: P=%d V=%d" % (x, int(cp.get(x, 0)), int(cv.get(x, 0))))
        else:
            out("- [OK] per-%s row count identical (%d groups)" % (k, len(union)))
    out("")

    # ---------------- L2 keys ----------------
    out("## L2 order and business keys")
    out("")
    l2_fail = 0

    for name, df in (("P", p), ("V", v)):
        dup = df.duplicated(subset=keys, keep=False)
        ndup = int(dup.sum())
        if ndup:
            l2_fail += 1
            out("- [DIFF] %s: %d row(s) share duplicated keys" % (name, ndup))
            shown = df.loc[dup, keys].head(args.examples)
            for _, r in shown.iterrows():
                out("  - %s" % " | ".join(str(r[k]) for k in keys))
        else:
            out("- [OK] %s: keys unique (%d rows)" % (name, len(df)))

    kp = set(map(tuple, p[keys].astype(str).values))
    kv = set(map(tuple, v[keys].astype(str).values))
    only_p = sorted(kp - kv)
    only_v = sorted(kv - kp)
    if only_p or only_v:
        l2_fail += 1
        out("- [DIFF] key set: P-only=%d V-only=%d" % (len(only_p), len(only_v)))
        for kk in only_p[: args.examples]:
            out("  - only in P: %s" % " | ".join(kk))
        for kk in only_v[: args.examples]:
            out("  - only in V: %s" % " | ".join(kk))
    else:
        out("- [OK] key sets identical (%d keys)" % len(kp))

    for name, df in (("P", p), ("V", v)):
        try:
            ordered = df.sort_values(by=keys, kind="stable")
            same = df[keys].reset_index(drop=True).equals(ordered[keys].reset_index(drop=True))
        except Exception:  # noqa: BLE001
            same = None
        if same is False:
            l2_fail += 1
            out("- [WARN] %s: file order is not the key order (may create false row-by-row diffs)" % name)
        elif same is True:
            out("- [OK] %s: file order follows the keys" % name)
    out("")

    # ---------------- L3 values ----------------
    out("## L3 value-by-value")
    out("")
    l3_status = "skipped"
    if l2_fail:
        out("- [SKIP] L2 did not pass; fix keys/order first (per rule: do not go deeper)")
        out("")
        total_diff = 0
    elif l1_diff:
        out("- [SKIP] L1 did not pass; fix row/column counts first")
        out("")
        total_diff = 0
    else:
        l3_status = "ok"
        cmp_vars = [c for c in p.columns if c not in keys]
        if args.vars:
            wanted = [x.strip().upper() for x in args.vars.split(",") if x.strip()]
            cmp_vars = [c for c in cmp_vars if c in wanted]
        pp = p.sort_values(by=keys, kind="stable").reset_index(drop=True)
        vv = v.sort_values(by=keys, kind="stable").reset_index(drop=True)
        keycols = pp[keys].astype(str).agg(" | ".join, axis=1)
        total_diff = 0
        for c in cmp_vars:
            sp, sv = pp[c], vv[c]
            np_, nv = is_num(sp), is_num(sv)
            if np_ != nv:
                out("- [DIFF] %-12s type differs: P=%s V=%s" % (c, sp.dtype, sv.dtype))
                total_diff += 1
                continue
            if np_:
                both = sp.notna() & sv.notna()
                miss = int((sp.isna() != sv.isna()).sum())
                d = (sp[both] - sv[both]).abs()
                tol = args.atol + args.rtol * sv[both].abs()
                bad = int((d > tol).sum())
                if miss or bad:
                    total_diff += 1
                    out("- [DIFF] %-12s missing-mismatch=%d value-diff=%d max_abs_diff=%s"
                        % (c, miss, bad, ("%.6g" % float(d.max())) if len(d) else "-"))
                    if bad:
                        idx = d[d > tol].index[: args.examples]
                        for i in idx:
                            out("  - %s: P=%s V=%s" % (keycols.iloc[i], float(sp.iloc[i]), float(sv.iloc[i])))
                    if miss:
                        idx = (sp.isna() != sv.isna()).loc[lambda s: s].index[: args.examples]
                        for i in idx:
                            out("  - %s: P=%r V=%r" % (keycols.iloc[i], sp.iloc[i], sv.iloc[i]))
            else:
                a = sp.astype("object").map(lambda x: None if pd.isna(x) else str(x))
                b = sv.astype("object").map(lambda x: None if pd.isna(x) else str(x))
                if args.strip_char:
                    a = a.map(lambda x: None if x is None else x.strip())
                    b = b.map(lambda x: None if x is None else x.strip())
                miss = int(((a.isna()) != (b.isna())).sum())
                neq = int(((a.notna()) & (b.notna()) & (a != b)).sum())
                if miss or neq:
                    total_diff += 1
                    out("- [DIFF] %-12s missing-mismatch=%d string-diff=%d" % (c, miss, neq))
                    idx = ((a.notna()) & (b.notna()) & (a != b)).loc[lambda s: s].index[: args.examples]
                    for i in idx:
                        out("  - %s: P=%r V=%r" % (keycols.iloc[i], a.iloc[i], b.iloc[i]))
                    if miss:
                        idxm = (a.isna() != b.isna()).loc[lambda s: s].index[: args.examples]
                        for i in idxm:
                            out("  - %s: P=%r V=%r" % (keycols.iloc[i], a.iloc[i], b.iloc[i]))
        if total_diff > 0:
            l3_status = "diff"
        if total_diff == 0:
            out("- [OK] all %d compared variable(s) identical within tolerance" % len(cmp_vars))
        out("")

    verdict = "IDENTICAL" if (l1_diff == 0 and l2_fail == 0 and total_diff == 0) else "DIFFERENCES FOUND"
    out("## Verdict")
    out("")
    out("- L1: %s" % ("diff" if l1_diff else "ok"))
    out("- L2: %s" % ("diff" if l2_fail else "ok"))
    out("- L3: %s" % l3_status)
    out("- result: **%s**" % verdict)

    if args.out:
        path = args.out + ".md"
        parent = os.path.dirname(os.path.abspath(path))
        if not os.path.isdir(parent):
            os.makedirs(parent, exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
        print("")
        print("report written: %s" % path)

    return 0 if verdict == "IDENTICAL" else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
