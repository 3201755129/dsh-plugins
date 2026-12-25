/**
 * Small, deterministic sensitive-value scanner for S3. It is deliberately
 * conservative and pattern-based (not a DLP product): credentials, obvious
 * subject identifiers, private key headers and national IDs are detected so
 * they can be redacted from model input and rejected from persisted proposals.
 * Findings never include the matched value.
 */

export const SENSITIVE_PATTERNS = Object.freeze([
  { name: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  {
    name: 'credential_assignment',
    re: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[^\s"',;；，。]{4,}/gi,
  },
  { name: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi },
  { name: 'token_prefix', re: /\b(?:sk|ghp|gho|ghs|ghu)-[A-Za-z0-9_-]{12,}\b/g },
  {
    name: 'subject_identifier',
    re: /(?:受试者|患者|subject|participant|USUBJID|SUBJID)\s*(?:编号|ID|标识)?\s*[:：#=]\s*["']?[A-Za-z0-9_-]{3,}/gi,
  },
  { name: 'national_id', re: /(?<![0-9])[1-9][0-9]{16}[0-9Xx](?![0-9])/g },
])

/** Return unique sensitive pattern names found in text. Never throws. */
export function detectSensitive(text) {
  const value = String(text ?? '')
  const found = new Set()
  for (const pattern of SENSITIVE_PATTERNS) {
    pattern.re.lastIndex = 0
    if (pattern.re.test(value)) found.add(pattern.name)
    pattern.re.lastIndex = 0
  }
  return [...found]
}

/**
 * Replace matched spans with `[REDACTED:<name>]`. Returns the findings names
 * (not the values). Safe for prompts/reports that must not persist secrets.
 */
export function redactSensitive(text) {
  let out = String(text ?? '')
  const findings = new Set()
  for (const pattern of SENSITIVE_PATTERNS) {
    pattern.re.lastIndex = 0
    out = out.replace(pattern.re, () => {
      findings.add(pattern.name)
      return `[REDACTED:${pattern.name}]`
    })
    pattern.re.lastIndex = 0
  }
  return { text: out, findings: [...findings] }
}

export function containsSensitive(text) {
  return detectSensitive(text).length > 0
}
