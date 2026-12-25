/**
 * Small, conservative exclude-pattern matcher.
 *
 * Supported: `*` within one path segment, `?` one non-slash character, `**`
 * across segments, and a trailing `/**` for an anchored directory subtree.
 * A pattern without `/` matches any path segment (like a basename rule), so
 * `*.log` excludes logs at any depth. No negations; no brace expansion.
 */

export function normalizePattern(pattern) {
  let value = String(pattern ?? '').trim().replaceAll('\\', '/')
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/^\/+/, '').replace(/\/+$/, '')
  return value
}

function escapeRegex(character) {
  return /[.+^${}()|[\]\\]/.test(character) ? `\\${character}` : character
}

function segmentRegex(pattern) {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const character = pattern[i]
    if (character === '*') {
      if (pattern[i + 1] === '*') {
        i += 1
        out += '.*'
      } else {
        out += '[^/]*'
      }
    } else if (character === '?') {
      out += '[^/]'
    } else {
      out += escapeRegex(character)
    }
  }
  return new RegExp(`^${out}$`)
}

/**
 * @param {string} relPosix normalized relative path, POSIX separators
 * @param {string} rawPattern
 */
export function matchesExclude(relPosix, rawPattern) {
  const rel = normalizePattern(relPosix)
  const pattern = normalizePattern(rawPattern)
  if (pattern === '' || rel === '') return false

  // Anchored subtree: `.git/**`, `docs/_assistant/**`, `out/**`.
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3)
    if (!base.includes('/')) {
      // `out/**` is anchored at root; `**/out/**` would be needed for any depth.
      if (rel === base || rel.startsWith(`${base}/`)) return true
      return false
    }
    return rel === base || rel.startsWith(`${base}/`)
  }

  // No slash: a basename rule. Test every segment so a directory pattern also
  // excludes everything beneath it (the scanner checks directories first).
  if (!pattern.includes('/')) {
    const regex = segmentRegex(pattern)
    return rel.split('/').some((segment) => regex.test(segment))
  }

  return segmentRegex(pattern).test(rel)
}

/**
 * True when the path is excluded by any pattern or is inside the state dir.
 * The state dir is always excluded regardless of user patterns.
 */
export function isExcluded(relPosix, patterns, stateDir) {
  const rel = normalizePattern(relPosix).replace(/\/+$/, '')
  const state = normalizePattern(stateDir).replace(/\/+$/, '')
  if (state !== '' && (rel === state || rel.startsWith(`${state}/`))) return true
  if (Array.isArray(patterns)) {
    for (const pattern of patterns) {
      if (matchesExclude(rel, pattern)) return true
    }
  }
  return false
}
