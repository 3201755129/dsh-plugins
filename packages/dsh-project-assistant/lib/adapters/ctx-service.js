/**
 * Read an optional Cordis service without throwing when it was not declared in
 * the plugin's `inject` list. Cordis contexts may throw on direct property
 * access for non-injected services ("cannot get property ... without inject"),
 * so try the direct property, then the context's generic get() entry.
 */
export function serviceOf(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  try {
    const direct = ctx[name]
    if (direct !== undefined && direct !== null) return direct
  } catch { /* non-injected access may throw; fall back to get() */ }
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    } catch { /* optional service unavailable */ }
  }
  return undefined
}
