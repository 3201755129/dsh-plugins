/** RFC 4180 field escaping: quote on comma, quote, CR or LF and double embedded quotes. */
const CSV_NEEDS_QUOTES = /[",\r\n]/

export function csvField(value: string): string {
  return CSV_NEEDS_QUOTES.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

const FORMULA_LEAD = /^[=+\-@\t\r\n]/u
const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u
/** Keep plain numbers intact, but prefix formula-shaped text so spreadsheets do not evaluate it. */
function neutralizeFormula(value: string): string {
  if (value === '' || !FORMULA_LEAD.test(value)) return value
  if (PLAIN_NUMBER.test(value) && Number.isFinite(Number(value))) return value
  return `'${value}`
}

/** Build a UTF-8 CSV body with a trailing newline; empty input yields an empty string. */
export function toCsv(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return ''
  return `${rows.map((row) => row.map((value) => csvField(neutralizeFormula(value))).join(',')).join('\n')}\n`
}
