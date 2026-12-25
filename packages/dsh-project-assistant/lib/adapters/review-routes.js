/**
 * Read-only Host route for the human review dock/modal.
 *
 * Mutations (approve/reject) deliberately do NOT have routes here: the client
 * calls the authenticated human slash-command RPC (`remote.commands.execute`),
 * so a Worker or local page cannot forge an approval through this HTTP surface.
 * These GET routes only read pending proposals and derived auto-scheduling status — either the current session's
 * registered project (`/review`) or all registered projects grouped for the
 * sidebar inbox (`/inbox`). They are fenced to the same trusted-host/origin
 * boundary and never mutate state.
 */
import { serviceOf } from './ctx-service.js'

const ROUTE = '/project-assistant/review'
const INBOX_ROUTE = '/project-assistant/inbox'

function headerValue(headers, name) {
  const value = headers?.[name]
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : undefined
  return typeof value === 'string' ? value : undefined
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function parseAuthority(value, protocol) {
  try { return new URL(`${protocol}//${value}`) } catch { return null }
}

function authorityMatches(hostUrl, entry, protocol) {
  const raw = String(entry).trim()
  if (raw.length === 0) return false
  const entryUrl = parseAuthority(raw, protocol)
  if (entryUrl === null) return false
  return /:\d+$/.test(raw) ? entryUrl.host === hostUrl.host : entryUrl.hostname === hostUrl.hostname
}

function matchesBindAddress(hostUrl, bindHost) {
  if (typeof bindHost !== 'string' || bindHost.length === 0) return false
  const zoneAt = bindHost.indexOf('%')
  const address = zoneAt === -1 ? bindHost : bindHost.slice(0, zoneAt)
  const bindUrl = parseAuthority(address.includes(':') ? `[${address}]` : address, 'http:')
  return bindUrl !== null && bindUrl.hostname === hostUrl.hostname
}

function isSameAuthorityOrigin(origin, host, protocol) {
  let originUrl
  try { originUrl = new URL(origin) } catch { return false }
  const scheme = originUrl.protocol === 'https:' ? 'https:' : originUrl.protocol === 'http:' ? 'http:' : undefined
  if (scheme === undefined) return false
  const hostUrl = parseAuthority(host, scheme)
  return hostUrl !== null && originUrl.host === hostUrl.host
}

function isTrustedRequest(request, trustedHosts, bindHost, protocol = 'http:') {
  const host = headerValue(request?.headers, 'host')
  if (typeof host !== 'string' || host.length === 0) return false
  const hostUrl = parseAuthority(host, protocol)
  if (hostUrl === null) return false
  const trusted = Array.isArray(trustedHosts) ? trustedHosts : []
  if (!isLoopbackHostname(hostUrl.hostname)
    && !trusted.some((entry) => authorityMatches(hostUrl, entry, protocol))
    && !matchesBindAddress(hostUrl, bindHost)) return false
  if (headerValue(request.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = headerValue(request.headers, 'origin')
  if (origin === undefined) return true
  return isSameAuthorityOrigin(origin, host, protocol)
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

async function resolveSessionCwd(ctx, sessionId) {
  try {
    const sessions = serviceOf(ctx, 'sessions')
    const live = sessions?.get?.(sessionId)
    if (typeof live?.header?.cwd === 'string' && live.header.cwd !== '') return live.header.cwd
  } catch { /* fall back to the raw session reader */ }
  try {
    const query = serviceOf(ctx, 'sessionQuery')
    if (query && typeof query.readSession === 'function') {
      const snapshot = await query.readSession(sessionId)
      const cwd = snapshot?.session?.header?.cwd ?? snapshot?.header?.cwd
      if (typeof cwd === 'string' && cwd !== '') return cwd
    }
  } catch { /* unavailable */ }
  return null
}

async function handleReview(request, response, { ctx, service, webCtx }) {
  const startup = webCtx.webStartup
  const protocol = startup?.tls === undefined ? 'http:' : 'https:'
  if (!isTrustedRequest(request, startup?.trustedHosts ?? [], startup?.host, protocol)) {
    sendJson(response, 403, { ok: false, code: 'FORBIDDEN', message: 'forbidden' })
    return
  }
  if (request.method !== 'GET') {
    sendJson(response, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'GET only' })
    return
  }
  let sessionId
  try { sessionId = new URL(request.url ?? '/', 'http://localhost').searchParams.get('sessionId') } catch { sessionId = null }
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > 200) {
    sendJson(response, 400, { ok: false, code: 'SESSION_REQUIRED', message: 'sessionId is required' })
    return
  }
  const cwd = await resolveSessionCwd(ctx, sessionId)
  if (cwd === null) {
    sendJson(response, 404, { ok: false, code: 'SESSION_NOT_FOUND', message: 'session has no current workspace directory' })
    return
  }
  try {
    const data = service.listProposals({ cwd, status: 'pending', withTargetCheck: true })
    let auto = null
    try { auto = typeof service.getAutoInfo === 'function' ? service.getAutoInfo({ cwd }) : null } catch { auto = null }
    sendJson(response, 200, {
      ok: true,
      registered: true,
      project: data.project,
      counts: data.counts,
      total: data.total,
      pending: data.proposals,
      auto,
    })
  } catch (error) {
    if (error?.code === 'PROJECT_NOT_REGISTERED') {
      sendJson(response, 200, { ok: true, registered: false, pending: [], counts: {}, total: 0 })
      return
    }
    sendJson(response, 500, { ok: false, code: error?.code ?? 'REVIEW_FAILED', message: String(error?.message ?? error).slice(0, 300) })
  }
}

async function handleInbox(request, response, { service, webCtx }) {
  const startup = webCtx.webStartup
  const protocol = startup?.tls === undefined ? 'http:' : 'https:'
  if (!isTrustedRequest(request, startup?.trustedHosts ?? [], startup?.host, protocol)) {
    sendJson(response, 403, { ok: false, code: 'FORBIDDEN', message: 'forbidden' })
    return
  }
  if (request.method !== 'GET') {
    sendJson(response, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'GET only' })
    return
  }
  try {
    const data = service.listInbox({ withTargetCheck: true })
    sendJson(response, 200, {
      ok: true,
      total: data.total,
      projectCount: data.projectCount,
      pendingProjectCount: data.pendingProjectCount,
      errorProjectCount: data.errorProjectCount ?? 0,
      projects: data.projects,
    })
  } catch (error) {
    sendJson(response, 500, { ok: false, code: error?.code ?? 'INBOX_FAILED', message: String(error?.message ?? error).slice(0, 300) })
  }
}

/**
 * Register the GET route when the Web host services are present. The rest of
 * the plugin stays active in hosts without webServer/webStartup.
 */
export function attachReviewRoutes({ ctx, service }) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['webServer', 'webStartup'], (webCtx) => {
    webCtx.effect(() => {
      const disposers = [
        webCtx.webServer.register({
          kind: 'exact',
          path: ROUTE,
          handler: (request, response) => handleReview(request, response, { ctx, service, webCtx }),
        }),
        webCtx.webServer.register({
          kind: 'exact',
          path: INBOX_ROUTE,
          handler: (request, response) => handleInbox(request, response, { service, webCtx }),
        }),
      ]
      return () => {
        for (const disposer of disposers) {
          try { if (typeof disposer === 'function') disposer() } catch { /* best effort */ }
        }
      }
    }, 'project-assistant: human review read route')
  })
}
