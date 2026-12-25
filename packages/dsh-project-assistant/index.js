/**
 * dsh-project-assistant — Host adapter (S1 + S2 + S3).
 *
 * The core is plain Node ESM under ./lib/core and has no DSH imports. This
 * file maps the human `/assistant ...` command to AssistantService, wires the
 * first-request brief fold into `agent/pre-step`, reads the current session
 * directory from the real host service, and supplies close jobs with a
 * read-only session reader + one-shot LLM adapter. The explicit human
 * `/assistant close` path remains; a Host scheduler additionally runs the
 * same incremental job automatically for standard+auto projects (periodic
 * checkpoint catch-up, with wake/idle/archive only as extra kicks). No model
 * tool can approve, reject, apply or trigger close/SOP.
 *
 * S5 registers exactly one read-only Worker tool: project_assistant_lookup.
 * D-042 additionally registers a monotonic `ctx.tools.guard`: ordinary local
 * `write`/`edit`/`apply_patch` calls cannot target a registered project's
 * decisions.md, handoff.md, todo.md or docs/SOP/**. This is a tool-pipeline
 * path policy (not an OS boundary); human `/assistant approve` writes files
 * directly through the Host command path and is intentionally unaffected.
 * Worker still cannot approve, reject, apply, trigger close/SOP drafting, or
 * read pending/audit secrets. The tool/guard wiring is optional-injected so
 * hosts without a tools service keep the command/brief paths active.
 */
import { AssistantService } from './lib/core/assistant.js'
import { AssistantError } from './lib/core/errors.js'
import { attachBriefInjection, createBriefInjector } from './lib/adapters/dsh-brief.js'
import { createDshLlmAdapter } from './lib/adapters/dsh-llm.js'
import { serviceOf } from './lib/adapters/ctx-service.js'
import { attachReviewRoutes } from './lib/adapters/review-routes.js'
import { attachAutoConsolidation } from './lib/adapters/dsh-auto.js'
import { renderLookupResult } from './lib/core/lookup.js'
import { createProjectAuthorityGuard } from './lib/core/authority-guard.js'

export const name = 'project-assistant'
// `agents` is included because pre-step listeners are agent-scoped events (the
// built-in dsh-agent-instructions / dsh-latest-reminder listeners declare it too).
export const inject = ['agents', 'commands', 'workingDirectory']

async function invocationCwd(ctx, invocation) {
  const workingDirectory = serviceOf(ctx, 'workingDirectory')
  if (workingDirectory !== undefined && workingDirectory !== null) {
    if (typeof workingDirectory.ensure === 'function' && invocation.agent !== undefined) {
      try {
        const ensured = await workingDirectory.ensure(invocation.agent, invocation.signal)
        if (typeof ensured === 'string' && ensured !== '') return ensured
      } catch { /* fall through to get()/process.cwd() */ }
    }
    if (typeof workingDirectory.get === 'function' && invocation.agent?.session !== undefined) {
      try {
        const committed = workingDirectory.get(invocation.agent.session)
        if (typeof committed === 'string' && committed !== '') return committed
      } catch { /* fall through */ }
    }
  }
  return process.cwd()
}

async function preStepCwd(ctx, agent, signal) {
  const workingDirectory = serviceOf(ctx, 'workingDirectory')
  if (workingDirectory !== undefined && workingDirectory !== null) {
    // First try the committed directory without I/O; fall back to ensure()
    // only if the committed value is unavailable.
    if (typeof workingDirectory.get === 'function' && agent?.session !== undefined) {
      try {
        const committed = workingDirectory.get(agent.session)
        if (typeof committed === 'string' && committed !== '') return committed
      } catch { /* fall through */ }
    }
    if (typeof workingDirectory.ensure === 'function' && agent !== undefined) {
      try {
        const ensured = await workingDirectory.ensure(agent, signal)
        if (typeof ensured === 'string' && ensured !== '') return ensured
      } catch { /* fall through */ }
    }
  }
  return agent?.session?.header?.cwd ?? null
}

async function toolCwd(ctx, agent, signal) {
  return (await preStepCwd(ctx, agent, signal)) ?? process.cwd()
}

function createLookupTool({ ctx, service }) {
  return {
    name: 'project_assistant_lookup',
    description: '只读查询当前已注册项目的生效规则/决定、生效 SOP、handoff 状态/下一步、未完成待办与概览。返回带来源路径的摘要；不返回 pending 提案/候选/审计秘密；不能审批、修改或触发整理。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '主题或关键词；空字符串返回生效材料概览（决定/SOP/待办/状态）。' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['status', 'decision', 'sop', 'handoff', 'todo'] },
          description: '可选，过滤返回类别；默认全部。',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : String(value ?? '') }],
    },
    async execute(args, exec) {
      const query = typeof args?.query === 'string' ? args.query : ''
      const kinds = Array.isArray(args?.kinds) ? args.kinds : null
      const cwd = await toolCwd(ctx, exec?.agent, exec?.signal)
      const result = service.lookup({ cwd, query, kinds })
      return { text: renderLookupResult(result) }
    },
    isConcurrencySafe: () => true,
  }
}

/**
 * @param {object} ctx Cordis host context (passed in by the loader)
 * @param {{ registryFile?: string, defaults?: Record<string, unknown> }} [config]
 */
export function apply(ctx, config = {}) {
  const service = new AssistantService({
    registryFile: config.registryFile,
    pluginDefaults: config.defaults ?? {},
  })
  const llm = createDshLlmAdapter({ ctx })
  const readSession = async (sessionId) => {
    const sessionQuery = serviceOf(ctx, 'sessionQuery')
    if (!sessionQuery || typeof sessionQuery.readSession !== 'function') {
      throw new AssistantError('EVIDENCE_READER_UNAVAILABLE', '当前宿主未提供 sessionQuery.readSession，无法读取会话增量。')
    }
    return sessionQuery.readSession(sessionId)
  }
  ctx.effect(() => ctx.commands.register({
    name: 'assistant',
    description: '项目助理（S1+S2+S3+S4+S5 + standard 自动收尾整理）：init/status/map/brief/close/proposals/show/approve/reject；S5 增加 sop 草案、sop update 更新草案与审批、audit 基础漂移审计、questions/resolve、跨会话自动 SOP 建议候选；standard 且 auto=true 的项目由 Host 按空闲/检查点自动整理（仅写待审提案，strict 仅显式）；Worker 仅有一个只读 lookup 工具，无审批/写入工具；普通文件工具的已登记项目权威路径写保护（D-042）。',
    input: { hint: 'init | status | map | brief [refresh] | close | proposals [status] | show <id> | approve <id> [确认文本] | reject <id> <原因> | sop <主题> | sop update <SOP-ID> <变更要求> | sop list | audit | questions [status] | resolve <id> <回答> | help' },
    async handler(invocation) {
      const cwd = await invocationCwd(ctx, invocation)
      const briefInjector = createBriefInjector({ ctx, agent: invocation.agent })
      const closeDeps = {
        sessionId: invocation.agent?.id,
        readSession,
        llm,
        signal: invocation.signal,
      }
      return service.handleCommand(invocation.rawInput, {
        cwd, actor: 'human_command', briefInjector, closeDeps,
        commandId: invocation.commandId ?? null,
        sessionId: invocation.agent?.id ?? null,
      })
    },
  }))

  // First model request of a fresh (non-subagent) session: fold one sourced
  // brief into the step's messages. Failures are swallowed inside the adapter
  // and never block the Worker request.
  const autoScheduler = attachAutoConsolidation({ ctx, service, llm, readSession })
  attachBriefInjection({
    ctx, service,
    getCwd: (agent, signal) => preStepCwd(ctx, agent, signal),
    onPreStep: () => autoScheduler.kick('agent_pre_step'),
  })
  attachReviewRoutes({ ctx, service })
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (toolCtx) => {
      const tools = serviceOf(toolCtx, 'tools')
      if (!tools || typeof tools.register !== 'function') return
      toolCtx.effect(() => tools.register(createLookupTool({ ctx, service })), 'project-assistant: read-only lookup tool')
      if (typeof tools.guard === 'function') {
        const guard = createProjectAuthorityGuard({
          registry: service.registry,
          workingDirectory: serviceOf(toolCtx, 'workingDirectory'),
        })
        toolCtx.effect(() => tools.guard(guard), 'project-assistant: D-042 authority write guard')
      }
    })
  }
}
