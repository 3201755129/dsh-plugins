/* global window, document, fetch, encodeURIComponent, setInterval, clearInterval */
/**
 * dsh-project-assistant S4 human review entry (Client half).
 *
 * A small pill below the composer appears only when the current session's
 * registered project has pending proposals. It opens a human-only review
 * dialog: approve/reject cards with the proposed text, target state, backup
 * and audit guarantees. Reads go through the read-only Host route; approval
 * and rejection call the same authenticated human `/assistant` command RPC
 * (remote.commands.execute) — there is no unauthenticated mutation route and
 * no model tool.
 */
window.__ModuleLoader__.load({
  id: '@3201755129/dsh-project-assistant',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useRef, useState } = React
    const NS = 'project-assistant-review'
    const ROUTE = '/project-assistant/review'
    const INBOX_ROUTE = '/project-assistant/inbox'

    const zh = {
      'dock.label': '项目助理有 {count} 处修改待你确认',
      'dock.action': '查看',
      'dock.labelIdle': '项目助理 · 仅手动整理',
      'dock.labelAuto': '项目助理 · 自动整理已开启',
      'dock.actionIdle': '打开',
      'dock.actionAutoIdle': '查看',
      'inbox.trigger': '项目助理待审收件箱：{count} 条待审',
      'inbox.triggerShort': '项目待审',
      'inbox.title': '项目助理 · 待审收件箱',
      'inbox.subtitle': '汇总所有已注册项目的待审提案。跨项目只审阅；批准或拒绝都会先请你确认，且只作用于所选项目。',
      'inbox.empty': '所有已注册项目目前都没有待审提案。standard 模式会在会话空闲后自动整理；strict 模式请到目标项目会话点“立即整理”（仅作用于该会话）。',
      'inbox.noProjects': '还没有登记任何项目。请先在目标项目会话里运行 /assistant init。',
      'inbox.total': '共 {total} 条待审，涉及 {projects} 个项目',
      'inbox.groupCount': '{count} 条待审',
      'inbox.groupError': '该项目读取失败：{message}',
      'inbox.projectRoot': '根目录：{root}',
      'inbox.noSession': '审批需要一个已打开的会话；请先打开任意会话。当前仍可查看收件箱。',
      'inbox.needSession': '无法执行：没有可用会话作为人类命令通道。',
      'inbox.needSessionShort': '先打开任意会话，才能批准或拒绝。',
      'inbox.unknownProject': '缺少有效的项目标识，无法执行。',
      'inbox.openHint': '只显示待审提案；已处理的不再出现。冲突问题仍由 /assistant 处理。',
      'inbox.confirmProject': '项目：{project}｜根目录：{root}',
      'inbox.notice.approved': '已批准「{project}」的提案「{title}」并应用，备份与回读校验已完成。',
      'inbox.notice.approvedCreateSop': '已批准「{project}」的提案「{title}」并新建 SOP，回读校验已完成。',
      'inbox.notice.rejected': '已拒绝「{project}」的提案「{title}」，目标文件未修改。',
      'inbox.notice.scoped': '「{project}」：{message}',
      'inbox.incomplete': '另有 {errors} 个项目读取失败，待审数量不完整。',
      'inbox.triggerWithErrors': '项目助理待审收件箱：至少 {count} 条待审；{errors} 个项目读取失败，数量不完整',
      'inbox.card.rejectAria': '拒绝「{title}」（项目：{project}）',
      'inbox.card.approveAria': '批准并应用「{title}」（项目：{project}）',
      'modal.title': '项目助理 · 待审提案',
      'modal.subtitle': '批准才会写入权威文件；每次批准先校验哈希、备份，再原子写入并回读校验。',
      'modal.refresh': '刷新',
      'modal.close': '关闭',
      'modal.loading': '正在读取待审提案…',
      'modal.empty': '目前没有待审提案。standard 模式会自动整理本会话；也可以点“立即整理”马上处理当前增量。strict 模式不会自动发送会话内容，需要时点“立即整理”并确认。',
      'modal.footer': '只显示 pending 提案；已应用、已拒绝或已失效的提案不再出现。问题仍由 /assistant 处理。',
      'modal.pendingCount': '待审 {count} 条',
      'modal.scrollHint': '（可滚动查看全部）',
      'modal.loadError': '读取待审提案失败：{message}',
      'risk.high': '高',
      'risk.medium': '中',
      'risk.low': '低',
      'card.risk': '风险 {level}',
      'type.appendDecision': '追加决定',
      'type.updateHandoff': '更新交接',
      'type.createSop': '新建 SOP',
      'type.updateSop': '更新 SOP',
      'card.target': '目标：{path}',
      'card.evidence': '证据 {count} 条',
      'card.why': '为什么',
      'card.content': '拟追加内容',
      'card.contentNew': '拟新建 SOP 内容',
      'card.contentReplace': '拟更新 SOP 内容',
      'card.approve': '批准并应用',
      'card.reject': '拒绝…',
      'card.target.ok': '目标文件未变化，可安全批准',
      'card.target.newFile': '将新建目标文件（批准后创建）',
      'card.target.changed': '目标文件已变化：批准会被标为 stale，不会覆盖当前文件',
      'card.target.missing': '目标文件当前不可读或不存在',
      'card.target.unknown': '目标状态未知，请刷新后再批准',
      'card.recheck': '重新校验目标',
      'card.previous': '上次被拒：{reason}',
      'confirm.apply': '将向 {path} 追加内容，并先创建备份。确认批准？',
      'confirm.highRisk': '高风险或含未决冲突：请填写确认说明后再批准写入 {path}。',
      'confirm.createSop': '将新建 {path}（SOP 草案；批准后写入并变为 active）。确认批准？',
      'confirm.highRiskCreateSop': '该 SOP 草案含待确认项或高风险；将新建 {path}。请填写确认说明后批准。',
      'confirm.replaceSop': '将替换 {path}（先备份旧版本并回读校验）。确认批准？',
      'confirm.highRiskReplaceSop': '该 SOP 更新含待确认项或高风险；将替换 {path}（先备份旧版本）。请填写确认说明后批准。',
      'confirm.highRiskPlaceholder': '确认说明（必填）',
      'confirm.highRiskLabel': '确认说明',
      'confirm.approve': '确认批准并应用',
      'confirm.busyApprove': '正在校验并写入…',
      'reject.placeholder': '拒绝原因（必填）',
      'reject.label': '拒绝原因',
      'reject.quick1': '暂不需要',
      'reject.quick2': '不符合现行口径',
      'reject.quick3': '内容不准确，需修改',
      'reject.confirm': '确认拒绝',
      'reject.busy': '正在记录拒绝…',
      'cancel': '取消',
      'saved': '已处理，列表已刷新。',
      'details.label': '技术详情',
      'close.button': '立即整理',
      'close.confirm': '“立即整理”会读取本会话上次检查点之后的增量，并调用已配置模型生成待审提案（可能需要几秒到几十秒，会产生模型费用）。不会修改权威文件。确认开始？',
      'close.start': '开始整理',
      'close.running': '正在整理当前会话… 请稍候，暂时不要关闭。',
      'close.skipped': '没有新的会话增量，本次没有调用模型，也没有新提案。',
      'close.done': '整理完成：新增 {count} 条待审提案。',
      'close.doneQuestions': '整理完成：新增 {proposals} 条待审提案，新建 {questions} 个冲突/澄清问题（冲突问题仍由 /assistant 处理）。',
      'close.doneQuestionsOnly': '整理完成：没有新增待审提案；新建 {questions} 个冲突/澄清问题（冲突问题仍由 /assistant 处理）。',
      'close.doneNone': '整理完成：没有新增待审提案或冲突问题。',
      'close.doneGeneric': '整理完成，待审列表已刷新。',
      'close.partial': '本次只整理了前面的部分（partial）；检查点停在已处理处，稍后会自动续跑，也可再次点击“立即整理”。',
      'close.errTruncated': '模型输出没有完整结束，本次没有生成提案，检查点未推进。可以稍后重试，或在项目配置中提高 consolidation.maxOutputTokens。',
      'close.errNoModel': '当前没有可用的模型路由，无法整理；请先在 DSH 设置模型，或配置 consolidation.model。',
      'close.errRead': '读取当前会话失败，本次没有生成提案。',
      'close.errBusy': '项目正在处理另一项任务，请稍后再试。',
      'notice.notExecuted': '命令没有被执行。',
      'notice.failed': '处理失败，未写入。',
      'notice.rpcFailed': '操作没有送达项目助理：{message}',
      'notice.approved': '已批准并应用，备份与回读校验已完成。',
      'notice.approvedCreateSop': '已批准并新建 SOP，文件已写入并完成回读校验。',
      'notice.rejected': '已拒绝，目标文件未修改。',
      'notice.stale': '目标文件在审阅期间被改动，本次没有写入。请让项目助理重新生成提案后再审阅。',
      'notice.notApprovable': '这份提案状态已变化，没有再次应用；列表已刷新。',
      'notice.needsConfirmation': '这份提案需要确认说明，请填写后再批准。',
      'notice.busy': '项目正在处理另一项任务，请稍后再试。',
      'notice.notFound': '提案已不存在，列表已刷新。',
      'notice.genericError': '操作未完成，未写入。',
      'auto.enabled': '自动整理已开启：会话空闲 ≥ {minutes} 分钟且有未处理增量时自动整理，只生成待审提案，不改权威文件。',
      'auto.strict': 'strict 模式：不会自动把会话内容发送给模型；需要时点“立即整理”并确认。',
      'auto.disabled': 'standard 模式，但自动整理已关闭（consolidation.auto=false）；需要时点“立即整理”。',
      'auto.usage': '自动用量：本小时 {runs}/{runsLimit} 次，今日 {tokens}/{tokensLimit} tokens（本机时间窗口）',
      'auto.lastNone': '尚未整理过。',
      'auto.last': '上次整理：{time}（{trigger} · {status}）{coverage}',
      'auto.coverage': '，覆盖到 seq {seq}',
      'auto.triggerAuto': '自动',
      'auto.triggerManual': '手动',
      'auto.status.succeeded': '成功',
      'auto.status.skipped': '无新增',
      'auto.status.failed': '失败',
      'auto.status.running': '进行中',
      'auto.failed': '上次失败：{code}（{message}）',
      'auto.retryAt': '；自动重试不早于 {time}（检查点未推进）',
      'auto.tick': '调度心跳：{time}',
      'auto.tickNever': '调度器尚未运行。',
      'auto.tickError': '；上次调度异常：{message}',
      'auto.tickErrorDetail': '调度异常：{message}',
      'auto.baseline': '仅自动整理启用后新增的增量会被自动处理。',
    }
    const en = {
      'dock.label': 'Project assistant has {count} proposed change(s) awaiting your confirmation',
      'dock.action': 'Review',
      'dock.labelIdle': 'Project assistant · Manual only',
      'dock.labelAuto': 'Project assistant · Auto-organize on',
      'dock.actionIdle': 'Open',
      'dock.actionAutoIdle': 'Review',
      'inbox.trigger': 'Project assistant review inbox: {count} pending',
      'inbox.triggerShort': 'Project review',
      'inbox.title': 'Project assistant · Review inbox',
      'inbox.subtitle': 'Proposals awaiting review across all registered projects. Review only; approval or rejection always asks you first and applies only to the selected project.',
      'inbox.empty': 'No registered project has proposals awaiting review right now. In standard mode, sessions are organized automatically after they go idle; in strict mode, open the target project session and choose “Organize now” (it affects that session only).',
      'inbox.noProjects': 'No projects are registered yet. Run /assistant init in the target project session first.',
      'inbox.total': '{total} pending in {projects} project(s)',
      'inbox.groupCount': '{count} pending',
      'inbox.groupError': 'Could not read this project: {message}',
      'inbox.projectRoot': 'Root: {root}',
      'inbox.noSession': 'Approval needs an open session; open any session first. The inbox remains readable.',
      'inbox.needSession': 'Cannot act: no session is available as the human-command channel.',
      'inbox.needSessionShort': 'Open any session before approving or rejecting.',
      'inbox.unknownProject': 'Missing a valid project id; cannot act.',
      'inbox.openHint': 'Only proposals awaiting review appear; handled ones leave the list. Conflict questions are still handled through /assistant.',
      'inbox.confirmProject': 'Project: {project} | Root: {root}',
      'inbox.notice.approved': 'Approved and applied the proposal “{title}” in “{project}”; backup and read-back verification completed.',
      'inbox.notice.approvedCreateSop': 'Approved the proposal “{title}” in “{project}”; the new SOP was written and read-back verification completed.',
      'inbox.notice.rejected': 'Rejected the proposal “{title}” in “{project}”; the target file was not modified.',
      'inbox.notice.scoped': '“{project}”: {message}',
      'inbox.incomplete': 'Another {errors} project(s) could not be read, so the pending count is incomplete.',
      'inbox.triggerWithErrors': 'Project assistant review inbox: at least {count} pending; {errors} project(s) could not be read, count incomplete',
      'inbox.card.rejectAria': 'Reject “{title}” (project: {project})',
      'inbox.card.approveAria': 'Approve and apply “{title}” (project: {project})',
      'modal.title': 'Project assistant · Pending proposals',
      'modal.subtitle': 'Only approval writes authoritative files. Each approval re-checks the hash, backs up, then atomically writes and verifies.',
      'modal.refresh': 'Refresh',
      'modal.close': 'Close',
      'modal.loading': 'Loading pending proposals…',
      'modal.empty': 'There are no pending proposals. In standard mode this session is organized automatically; you can also choose “Organize now” to process the current increment immediately. strict mode never sends session content automatically — choose “Organize now” and confirm when needed.',
      'modal.footer': 'Only pending proposals appear here; applied, rejected and stale ones leave the list.',
      'modal.pendingCount': '{count} pending',
      'modal.scrollHint': ' (scroll to see all)',
      'modal.loadError': 'Could not load pending proposals: {message}',
      'risk.high': 'High',
      'risk.medium': 'Medium',
      'risk.low': 'Low',
      'card.risk': 'Risk {level}',
      'type.appendDecision': 'Append decision',
      'type.updateHandoff': 'Update handoff',
      'type.createSop': 'New SOP',
      'type.updateSop': 'Update SOP',
      'card.target': 'Target: {path}',
      'card.evidence': '{count} evidence items',
      'card.why': 'Why',
      'card.content': 'Proposed append',
      'card.contentNew': 'Proposed new SOP content',
      'card.contentReplace': 'Proposed updated SOP content',
      'card.approve': 'Approve & apply',
      'card.reject': 'Reject…',
      'card.target.ok': 'Target unchanged; safe to approve',
      'card.target.newFile': 'New target file will be created on approval',
      'card.target.changed': 'Target changed: approval will be marked stale and will not overwrite the current file',
      'card.target.missing': 'Target file is currently unreadable or missing',
      'card.target.unknown': 'Target state is unknown; refresh before approving',
      'card.recheck': 'Re-check target',
      'card.previous': 'Previously rejected: {reason}',
      'confirm.apply': 'This appends to {path} after creating a backup. Confirm approval?',
      'confirm.highRisk': 'High risk or unresolved conflicts: enter a confirmation note before writing {path}.',
      'confirm.createSop': 'This creates {path} (SOP draft becomes active after approval). Confirm approval?',
      'confirm.highRiskCreateSop': 'This SOP draft has unresolved or high-risk items; it will create {path}. Enter a confirmation note to approve.',
      'confirm.replaceSop': 'This replaces {path} after backing up the old version and verifying read-back. Confirm approval?',
      'confirm.highRiskReplaceSop': 'This SOP update has unresolved or high-risk items; it will replace {path} after a backup. Enter a confirmation note to approve.',
      'confirm.highRiskPlaceholder': 'Confirmation note (required)',
      'confirm.highRiskLabel': 'Confirmation note',
      'confirm.approve': 'Confirm approval and apply',
      'confirm.busyApprove': 'Checking hash and writing…',
      'reject.placeholder': 'Rejection reason (required)',
      'reject.label': 'Rejection reason',
      'reject.quick1': 'Not needed now',
      'reject.quick2': 'Does not match current policy',
      'reject.quick3': 'Needs correction',
      'reject.confirm': 'Confirm rejection',
      'reject.busy': 'Recording rejection…',
      'cancel': 'Cancel',
      'saved': 'Done; the list has been refreshed.',
      'details.label': 'Technical details',
      'close.button': 'Organize now',
      'close.confirm': '“Organize now” reads increments after this session’s last checkpoint and calls the configured model to create pending proposals (a few seconds up to tens of seconds; model charges may apply). It never modifies authoritative files. Start now?',
      'close.start': 'Start organizing',
      'close.running': 'Organizing this session… please wait and keep the window open.',
      'close.skipped': 'No new session increments; no model call and no new proposals.',
      'close.done': 'Organizing finished: {count} new pending proposal(s).',
      'close.doneQuestions': 'Organizing finished: {proposals} new pending proposal(s) and {questions} new conflict/clarification question(s) (questions are still handled through /assistant).',
      'close.doneQuestionsOnly': 'Organizing finished: no new pending proposals; {questions} new conflict/clarification question(s) were created (still handled through /assistant).',
      'close.doneNone': 'Organizing finished: no new pending proposals or conflict questions.',
      'close.doneGeneric': 'Organizing finished; the pending list has been refreshed.',
      'close.partial': 'Only the first part was processed (partial); the checkpoint stopped at the processed part and will continue later automatically, or choose “Organize now” again.',
      'close.errTruncated': 'The model output did not finish; no proposals were created and the checkpoint did not advance. Try again later or raise consolidation.maxOutputTokens.',
      'close.errNoModel': 'No model route is available; set a model in DSH or configure consolidation.model.',
      'close.errRead': 'Could not read the current session; no proposals were created.',
      'close.errBusy': 'The project is handling another task; try again shortly.',
      'notice.notExecuted': 'The command was not executed.',
      'notice.failed': 'The action failed; nothing was written.',
      'notice.rpcFailed': 'The action did not reach the project assistant: {message}',
      'notice.approved': 'Approved and applied; backup and read-back verification completed.',
      'notice.approvedCreateSop': 'Approved; the new SOP was written and read-back verification completed.',
      'notice.rejected': 'Rejected; the target file was not modified.',
      'notice.stale': 'The target file changed during review, so nothing was written. Ask the project assistant to generate a fresh proposal, then review again.',
      'notice.notApprovable': 'This proposal state changed, so it was not applied again; the list was refreshed.',
      'notice.needsConfirmation': 'This proposal needs a confirmation note before approval.',
      'notice.busy': 'The project is handling another task; try again shortly.',
      'notice.notFound': 'The proposal no longer exists; the list was refreshed.',
      'notice.genericError': 'The action did not complete; nothing was written.',
      'auto.enabled': 'Auto-organize is on: after ≥ {minutes} min idle with unprocessed increments it runs automatically and only creates pending proposals; authoritative files are never changed.',
      'auto.strict': 'strict mode: session content is never sent to the model automatically. Use “Organize now” and confirm when needed.',
      'auto.disabled': 'standard mode, but auto-organize is off (consolidation.auto=false). Use “Organize now” when needed.',
      'auto.usage': 'Auto usage: {runs}/{runsLimit} runs this hour, {tokens}/{tokensLimit} tokens today (local-time windows)',
      'auto.lastNone': 'No consolidation has run yet.',
      'auto.last': 'Last consolidation: {time} ({trigger} · {status}){coverage}',
      'auto.coverage': '; covered through seq {seq}',
      'auto.triggerAuto': 'auto',
      'auto.triggerManual': 'manual',
      'auto.status.succeeded': 'succeeded',
      'auto.status.skipped': 'nothing new',
      'auto.status.failed': 'failed',
      'auto.status.running': 'running',
      'auto.failed': 'Last failure: {code} ({message})',
      'auto.retryAt': '; automatic retry no earlier than {time} (checkpoint did not advance)',
      'auto.tick': 'Scheduler heartbeat: {time}',
      'auto.tickNever': 'The scheduler has not run yet.',
      'auto.tickError': '; last scheduler error: {message}',
      'auto.tickErrorDetail': 'Scheduler error: {message}',
      'auto.baseline': 'Only increments after auto-organize was enabled are processed automatically.',
    }

    const CSS = `
.dshpa-dockWrap{display:flex;justify-content:center;margin-top:6px}
.dshpa-dock{display:inline-flex;align-items:center;gap:7px;max-width:min(100%,560px);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1.5;padding:4px 12px;cursor:pointer}
.dshpa-dock:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dshpa-dock:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dshpa-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);flex:none}
.dshpa-dot.idle{background:var(--dsw-alias-state-idle-primary)}
.dshpa-dockLabel{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshpa-dockAction{color:var(--dsw-alias-brand-primary);font-weight:600;flex:none}
.dshpa-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent);backdrop-filter:blur(2px)}
.dshpa-modal{display:flex;flex-direction:column;width:min(760px,calc(100vw - 32px));max-height:min(86vh,760px);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;overflow:hidden;outline:none;font:inherit;font-size:13px;line-height:1.55}
.dshpa-head{display:flex;align-items:flex-start;gap:12px;padding:16px 18px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.dshpa-headText{flex:1;min-width:0}
.dshpa-title{margin:0;font-size:15px;font-weight:600;line-height:1.4}
.dshpa-sub{margin:3px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshpa-headActions{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex:none;flex-wrap:wrap}
.dshpa-body{padding:14px 18px 18px;overflow-y:auto;min-height:80px;scrollbar-gutter:stable}
.dshpa-notice{margin:0 0 12px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);font-size:12.5px;white-space:pre-wrap;word-break:break-word}
.dshpa-notice.ok{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-label-primary)}
.dshpa-notice.error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary)}
.dshpa-auto{margin:0 0 12px;padding:8px 10px;border-radius:8px;border:1px dashed var(--dsw-alias-border-l2);font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);word-break:break-word}
.dshpa-autoLine{margin:0}
.dshpa-autoLine strong{color:var(--dsw-alias-label-primary);font-weight:600}
.dshpa-closePanel{margin:0 0 12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.dshpa-closePanel .dshpa-confirmText{margin-bottom:8px}
.dshpa-closeText{margin:0;font-size:12.5px;color:var(--dsw-alias-label-primary)}
.dshpa-progress{position:relative;height:3px;border-radius:999px;background:var(--dsw-alias-border-l1);overflow:hidden;margin:2px 0 9px}
.dshpa-progressBar{position:absolute;top:0;left:0;height:100%;width:35%;border-radius:999px;background:var(--dsw-alias-brand-primary);animation:dshpaIndeterminate 1.25s ease-in-out infinite}
@keyframes dshpaIndeterminate{0%{transform:translateX(-110%)}100%{transform:translateX(330%)}}
.dshpa-details{margin-top:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px}
.dshpa-details summary{cursor:pointer;font-size:11.5px;color:var(--dsw-alias-label-secondary);outline:none}
.dshpa-details summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshpa-details .dshpa-pre{margin-top:6px;max-height:150px}
.dshpa-empty{padding:22px 6px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px}
.dshpa-empty p{margin:0 0 10px}
.dshpa-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:12px 14px;margin:0 0 12px}
.dshpa-cardHead{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap}
.dshpa-cardTitle{font-size:13.5px;font-weight:600;line-height:1.5;flex:1;min-width:180px;word-break:break-word}
.dshpa-badge{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 8px;font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dshpa-meta{display:flex;flex-wrap:wrap;gap:6px 10px;margin:6px 0 0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dshpa-target{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-label-primary);display:flex;align-items:flex-start;gap:6px}
.dshpa-target::before{content:"";width:7px;height:7px;border-radius:50%;margin-top:5px;flex:none;background:var(--dsw-alias-state-success-primary)}
.dshpa-target.changed::before{background:var(--dsw-alias-state-warn-primary)}
.dshpa-target.missing::before{background:var(--dsw-alias-state-error-primary)}
.dshpa-sectionLabel{margin:10px 0 3px;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.02em}
.dshpa-why{margin:0;font-size:12.5px;color:var(--dsw-alias-label-primary);white-space:pre-wrap;word-break:break-word}
.dshpa-pre{margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:11.5px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:170px;overflow:auto}
.dshpa-prev{margin:6px 0 0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dshpa-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-top:10px}
.dshpa-confirm{margin-top:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.dshpa-confirmText{font-size:12.5px;margin:0 0 8px}
.dshpa-input,.dshpa-textarea{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:1.55;padding:7px 9px;resize:vertical}
.dshpa-input:focus,.dshpa-textarea:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshpa-quick{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
.dshpa-chip{appearance:none;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;line-height:1.5;padding:2px 9px;cursor:pointer;white-space:nowrap}
.dshpa-chip:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dshpa-chip[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}
.dshpa-chip:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshpa-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:1.5;padding:5px 12px;cursor:pointer;white-space:nowrap}
.dshpa-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.dshpa-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshpa-btn:disabled{opacity:.45;cursor:default}
.dshpa-btn-primary{background:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);font-weight:600}
.dshpa-btn-primary:hover:not(:disabled){color:var(--dsw-alias-bg-layer-1);opacity:.9}
.dshpa-btn-danger{color:var(--dsw-alias-state-error-primary)}
.dshpa-iconBtn{appearance:none;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:1.5;padding:4px 8px;cursor:pointer}
.dshpa-iconBtn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1)}
.dshpa-iconBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshpa-iconBtn:disabled{opacity:.45;cursor:default}
.dshpa-foot{display:flex;justify-content:space-between;gap:10px;padding:10px 18px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11.5px;flex:none}
.dshpa-footCount{white-space:nowrap}
.dshpa-inboxSeat{display:inline-flex;align-items:center}
.dshpa-inboxTrigger{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:5px;appearance:none;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:1.5;padding:5px 8px;cursor:pointer;white-space:nowrap}
.dshpa-inboxTrigger--rail{padding:4px 5px;gap:3px}
.dshpa-inboxTrigger:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.dshpa-inboxTrigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshpa-inboxTrigger[aria-expanded="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1)}
.dshpa-inboxIcon{display:inline-flex;align-items:center;justify-content:center}
.dshpa-inboxBadge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;border:1px solid var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:10.5px;line-height:14px;font-weight:600}
.dshpa-inboxBadge.error{border-color:var(--dsw-alias-state-error-primary)}
.dshpa-group{margin:0 0 16px}
.dshpa-group:last-child{margin-bottom:2px}
.dshpa-groupHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;position:sticky;top:0;z-index:2;margin:0 0 6px;padding:4px 2px 8px;background:var(--dsw-alias-bg-overlay);border-bottom:1px solid var(--dsw-alias-border-l1)}
.dshpa-groupText{min-width:0;flex:1}
.dshpa-groupName{margin:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);word-break:break-word}
.dshpa-groupRoot{margin-top:2px;font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dshpa-groupCount{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:none}
.dshpa-groupError{margin:0 0 10px}
.dshpa-projectLine{margin:0 0 8px;font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dshpa-inlineHint{margin:8px 0 0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
@media (max-width:720px){.dshpa-overlay{padding:10px}.dshpa-modal{width:calc(100vw - 20px);max-height:92vh}.dshpa-head,.dshpa-body{padding-left:14px;padding-right:14px}.dshpa-foot{padding-left:14px;padding-right:14px}}
`

    function cleanCommandText(value) {
      return String(value ?? '').replace(/\r\n?/g, ' ').replace(/"/g, "'").replace(/\s+/g, ' ').trim()
    }
    function approveLine(id, confirmText) {
      const confirm = cleanCommandText(confirmText)
      return confirm === '' ? `/assistant approve ${id}` : `/assistant approve ${id} "${confirm}"`
    }
    function rejectLine(id, reason) {
      return `/assistant reject ${id} --reason "${cleanCommandText(reason)}"`
    }
    function safeProjectId(value) {
      const id = String(value ?? '').trim()
      return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(id) ? id : null
    }
    function inboxApproveLine(projectId, id, confirmText) {
      const confirm = cleanCommandText(confirmText)
      return `/assistant approve ${id}${confirm === '' ? '' : ` "${confirm}"`} --project ${projectId}`
    }
    function inboxRejectLine(projectId, id, reason) {
      return `/assistant reject ${id} --reason "${cleanCommandText(reason)}" --project ${projectId}`
    }
    function evidenceSummary(proposal) {
      const items = Array.isArray(proposal.evidence) ? proposal.evidence : []
      return items.map((item) => `seq ${item.seqFrom}..${item.seqTo}`).join('、')
    }
    function formatWhen(value) {
      if (!value) return ''
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, 'zh', zh))
      ctx.effect(() => ctx.locale.register(NS, 'en', en))
      const fallbackT = ctx.locale.bind(NS)
      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-dsh-project-assistant', 'review')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => { try { style.remove() } catch { /* unmounted */ } }
      })

      function ReviewDock(props) {
        const { sessionId } = props
        const tr = typeof props.t === 'function' ? props.t : fallbackT
        const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null
        const [data, setData] = useState(null)
        const [loadError, setLoadError] = useState(null)
        const [open, setOpen] = useState(false)
        const [busyId, setBusyId] = useState(null)
        const [closing, setClosing] = useState(false)
        const [closeConfirm, setCloseConfirm] = useState(false)
        const [notice, setNotice] = useState(null)
        const [action, setAction] = useState(null)
        const [confirmText, setConfirmText] = useState('')
        const [reason, setReason] = useState('')
        const dockRef = useRef(null)
        const modalRef = useRef(null)
        const titleId = useId()
        const busyRef = useRef(false)
        const openRef = useRef(false)
        busyRef.current = busyId !== null || closing
        openRef.current = open

        const refresh = useCallback(async () => {
          if (!sessionId) return
          try {
            const response = await fetch(`${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
              cache: 'no-store', credentials: 'same-origin',
            })
            const payload = await response.json().catch(() => null)
            if (!response.ok || !payload || payload.ok !== true) {
              throw new Error(payload?.message ?? `HTTP ${response.status}`)
            }
            setData(payload)
            setLoadError(null)
          } catch (error) {
            setLoadError(String(error?.message ?? error))
          }
        }, [sessionId])

        useEffect(() => {
          let alive = true
          const load = async () => { if (alive) await refresh() }
          load()
          const interval = setInterval(load, 12000)
          const off = ctx.on('command/executed', (sid, name) => {
            if (sid === sessionId && name === 'assistant') { void refresh() }
          })
          return () => {
            alive = false
            clearInterval(interval)
            if (typeof off === 'function') { try { off() } catch { /* best effort */ } }
          }
        }, [sessionId, refresh])

        useEffect(() => {
          if (!open) return undefined
          const timer = setTimeout(() => { try { modalRef.current?.focus() } catch { /* best effort */ } }, 0)
          const onKey = (event) => {
            if (event.defaultPrevented) return
            if (event.key === 'Escape') {
              if (busyRef.current) return
              event.preventDefault()
              event.stopPropagation()
              setOpen(false)
              setAction(null)
              setCloseConfirm(false)
              setNotice(null)
              try { if (dockRef.current?.isConnected) dockRef.current.focus() } catch { /* best effort */ }
              return
            }
            if (event.key !== 'Tab') return
            const root = modalRef.current
            if (!root) return
            const focusable = Array.from(root.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'))
              .filter((element) => element.getClientRects().length > 0)
            if (focusable.length === 0) { event.preventDefault(); root.focus(); return }
            const first = focusable[0]
            const last = focusable[focusable.length - 1]
            const active = document.activeElement
            if (!root.contains(active) || active === root) {
              event.preventDefault()
              ;(event.shiftKey ? last : first).focus()
            } else if (event.shiftKey && active === first) {
              event.preventDefault()
              last.focus()
            } else if (!event.shiftKey && active === last) {
              event.preventDefault()
              first.focus()
            }
          }
          document.addEventListener('keydown', onKey, true)
          return () => {
            clearTimeout(timer)
            document.removeEventListener('keydown', onKey, true)
          }
        }, [open])

        useEffect(() => {
          if (!open || action === null) return undefined
          const timer = setTimeout(() => {
            try {
              const target = modalRef.current?.querySelector('[data-dshpa-confirm]')
              if (target instanceof HTMLElement) target.focus()
            } catch { /* best effort */ }
          }, 0)
          return () => clearTimeout(timer)
        }, [open, action, closeConfirm])

        useEffect(() => {
          if (!open || notice === null) return undefined
          const timer = setTimeout(() => {
            try {
              const body = modalRef.current?.querySelector('.dshpa-body')
              if (body instanceof HTMLElement) body.scrollTop = 0
            } catch { /* best effort */ }
          }, 0)
          return () => clearTimeout(timer)
        }, [open, notice])

        const openModal = () => {
          setOpen(true)
          setNotice(null)
          setAction(null)
          setCloseConfirm(false)
          setConfirmText('')
          setReason('')
          void refresh()
        }
        const closeModal = () => {
          if (busyRef.current) return
          setOpen(false)
          setAction(null)
          setCloseConfirm(false)
          setNotice(null)
          try { dockRef.current?.focus() } catch { /* best effort */ }
        }

        const runAction = async (proposal, kind) => {
          if (busyRef.current) return
          const line = kind === 'approve'
            ? approveLine(proposal.id, confirmText)
            : rejectLine(proposal.id, reason)
          setBusyId(proposal.id)
          setNotice(null)
          let result
          try {
            const response = await ctx.remote.commands.execute(sessionId, line, [])
            if (!response.ok) {
              result = { kind: 'error', text: `${response.error?.code ?? 'RPC_FAILED'}: ${response.error?.message ?? ''}` }
            } else if (response.value === undefined) {
              result = { kind: 'error', text: '', missing: true }
            } else {
              result = response.value.result
            }
          } catch (error) {
            result = { kind: 'error', text: String(error?.message ?? error), rpc: true }
          }
          setBusyId(null)
          setAction(null)
          setConfirmText('')
          setReason('')
          const raw = String(result?.text ?? '')
          if (result?.kind === 'success') {
            const warningLines = raw.split('\n')
              .filter((line) => line.includes('缓存重建警告') || line.startsWith('- 警告：'))
              .map((line) => line.replace(/^- /, '').trim())
              .filter(Boolean)
            const baseMessage = kind === 'approve'
              ? tr(proposal?.type === 'create_sop' ? 'notice.approvedCreateSop' : 'notice.approved')
              : tr('notice.rejected')
            setNotice({
              kind: 'ok', text: warningLines.length > 0 ? `${baseMessage}\n${warningLines.join('\n')}` : baseMessage,
              detail: raw !== '' ? raw : null,
            })
          } else {
            const codeMatch = /（([A-Z][A-Z0-9_]*)）/.exec(raw) ?? /\(([A-Z][A-Z0-9_]*)\)/.exec(raw)
            const code = result?.missing ? 'NOT_EXECUTED' : result?.rpc ? 'RPC_FAILED' : (codeMatch ? codeMatch[1] : null)
            const byCode = {
              PROPOSAL_STALE: 'notice.stale',
              PROPOSAL_NOT_APPROVABLE: 'notice.notApprovable',
              PROPOSAL_NEEDS_CONFIRMATION: 'notice.needsConfirmation',
              PROPOSAL_NOT_FOUND: 'notice.notFound',
              PROJECT_BUSY: 'notice.busy',
              NOT_EXECUTED: 'notice.notExecuted',
            }
            let message
            if (code === 'RPC_FAILED') message = tr('notice.rpcFailed', { message: raw.slice(0, 160) })
            else if (byCode[code]) message = tr(byCode[code])
            else message = tr('notice.genericError')
            setNotice({ kind: 'error', text: message, detail: raw !== '' ? raw : null })
          }
          await refresh()
          setTimeout(() => { try { if (openRef.current) modalRef.current?.focus() } catch { /* best effort */ } }, 0)
        }

        const runClose = async () => {
          if (busyRef.current) return
          setCloseConfirm(false)
          setClosing(true)
          setNotice(null)
          let result
          try {
            const response = await ctx.remote.commands.execute(sessionId, '/assistant close', [])
            if (!response.ok) {
              result = { kind: 'error', text: `${response.error?.code ?? 'RPC_FAILED'}: ${response.error?.message ?? ''}` }
            } else if (response.value === undefined) {
              result = { kind: 'error', text: '', missing: true }
            } else {
              result = response.value.result
            }
          } catch (error) {
            result = { kind: 'error', text: String(error?.message ?? error), rpc: true }
          }
          setClosing(false)
          const raw = String(result?.text ?? '')
          if (result?.kind === 'success') {
            if (raw.includes('没有新的会话增量')) {
              setNotice({ kind: 'ok', text: tr('close.skipped'), detail: raw || null })
            } else {
              const countMatch = /新建待审提案：(\d+)/.exec(raw)
              const questionMatch = /新建冲突\/澄清问题：(\d+)/.exec(raw)
              const proposalsCreated = countMatch ? Number(countMatch[1]) : null
              const questionsCreated = questionMatch ? Number(questionMatch[1]) : 0
              let message
              if (proposalsCreated === null) message = tr('close.doneGeneric')
              else if (questionsCreated > 0 && proposalsCreated > 0) message = tr('close.doneQuestions', { proposals: proposalsCreated, questions: questionsCreated })
              else if (questionsCreated > 0) message = tr('close.doneQuestionsOnly', { questions: questionsCreated })
              else if (proposalsCreated > 0) message = tr('close.done', { count: proposalsCreated })
              else message = tr('close.doneNone')
              if (raw.includes('partial') || raw.includes('部分完成')) message = `${message}\n${tr('close.partial')}`
              setNotice({ kind: 'ok', text: message, detail: raw || null })
            }
          } else {
            const codeMatch = /（([A-Z][A-Z0-9_]*)）/.exec(raw) ?? /\(([A-Z][A-Z0-9_]*)\)/.exec(raw)
            const code = result?.missing ? 'NOT_EXECUTED' : result?.rpc ? 'RPC_FAILED' : (codeMatch ? codeMatch[1] : null)
            const closeByCode = {
              LLM_OUTPUT_TRUNCATED: 'close.errTruncated',
              LLM_UNAVAILABLE: 'close.errNoModel',
              LLM_NO_MODEL: 'close.errNoModel',
              PROJECT_BUSY: 'close.errBusy',
              SESSION_READ_FAILED: 'close.errRead',
              EVIDENCE_READER_UNAVAILABLE: 'close.errRead',
            }
            let message
            if (code === 'RPC_FAILED') message = tr('notice.rpcFailed', { message: raw.slice(0, 160) })
            else if (code === 'NOT_EXECUTED') message = tr('notice.notExecuted')
            else if (closeByCode[code]) message = tr(closeByCode[code])
            else message = tr('notice.genericError')
            setNotice({ kind: 'error', text: message, detail: raw || null })
          }
          await refresh()
          setTimeout(() => { try { if (openRef.current) modalRef.current?.focus() } catch { /* best effort */ } }, 0)
        }

        const pending = Array.isArray(data?.pending) ? data.pending : []
        const registered = data?.registered !== false
        const showDock = data !== null && registered
        if (!open && !showDock) return null
        const anyBusy = busyId !== null || closing
        const auto = data?.auto ?? null
        const autoEnabled = auto?.enabled === true

        const autoLines = []
        if (auto) {
          autoLines.push(autoEnabled
            ? tr('auto.enabled', { minutes: auto.idleMinutes })
            : auto.reason === 'strict_explicit_only' ? tr('auto.strict') : tr('auto.disabled'))
          const last = auto.lastJob
          if (last) {
            const coverage = last.processedToSeq !== null && last.processedToSeq !== undefined
              ? tr('auto.coverage', { seq: last.processedToSeq })
              : ''
            autoLines.push(tr('auto.last', {
              time: formatWhen(last.finishedAt ?? last.startedAt),
              trigger: tr(last.trigger === 'auto' ? 'auto.triggerAuto' : 'auto.triggerManual'),
              status: tr(`auto.status.${last.status}`),
              coverage,
            }))
            if (last.status === 'failed') {
              let line = tr('auto.failed', { code: last.errorCode ?? 'CLOSE_FAILED', message: last.errorMessage ?? '' })
              if (auto.retryAt) line += tr('auto.retryAt', { time: formatWhen(auto.retryAt) })
              autoLines.push(line)
            }
          } else {
            autoLines.push(tr('auto.lastNone'))
          }
          if (auto.usage) {
            autoLines.push(tr('auto.usage', {
              runs: auto.usage.runsLastHour, runsLimit: auto.usage.runsLimit,
              tokens: auto.usage.tokensToday, tokensLimit: auto.usage.tokensLimit,
            }))
          }
          if (autoEnabled) autoLines.push(tr('auto.baseline'))
          if (auto.lastTickAt) {
            let line = tr('auto.tick', { time: formatWhen(auto.lastTickAt) })
            if (auto.lastTickError) line += tr('auto.tickError', { message: auto.lastTickError.message ?? auto.lastTickError.code ?? '' })
            autoLines.push(line)
          } else {
            autoLines.push(tr('auto.tickNever'))
          }
        }
        const autoPanel = auto
          ? h('div', { className: 'dshpa-auto', role: 'status', 'aria-live': 'polite', 'data-auto-enabled': autoEnabled ? 'true' : 'false' },
              autoLines.map((line, index) => h('p', { key: index, className: 'dshpa-autoLine' }, line)))
          : null

        const cards = pending.map((proposal) => {
          const needsConfirm = proposal.risk === 'high' || (Array.isArray(proposal.questions) && proposal.questions.length > 0)
          const activeAction = action && action.id === proposal.id ? action.kind : null
          const busy = busyId === proposal.id
          const targetCheck = proposal.targetCheck ?? null
          const targetOk = targetCheck !== null && ((targetCheck.exists !== false && targetCheck.matchesBaseHash === true) || targetCheck.newFile === true)
          const targetClass = targetCheck?.newFile === true
            ? 'dshpa-target'
            : targetCheck?.exists === false
              ? 'dshpa-target missing'
              : targetCheck === null || targetCheck?.matchesBaseHash !== true
                ? 'dshpa-target changed'
                : 'dshpa-target'
          const targetText = targetCheck?.newFile === true
            ? tr('card.target.newFile')
            : targetCheck?.exists === false
              ? tr('card.target.missing')
              : targetCheck?.matchesBaseHash === false
                ? tr('card.target.changed')
                : targetCheck === null ? tr('card.target.unknown') : targetCheck?.matchesBaseHash === true ? tr('card.target.ok') : tr('card.target.unknown')
          const typeLabel = proposal.type === 'append_decision' ? tr('type.appendDecision')
            : proposal.type === 'update_handoff' ? tr('type.updateHandoff')
              : proposal.type === 'create_sop' ? tr('type.createSop')
                : proposal.type === 'update_sop' ? tr('type.updateSop') : String(proposal.type ?? '')
          const riskLabel = tr(`risk.${proposal.risk ?? 'medium'}`)
          const evidence = evidenceSummary(proposal)
          const sopMode = proposal.change?.mode === 'new_file' ? 'create' : proposal.change?.mode === 'replace_file' ? 'replace' : null
          const confirmKey = sopMode === 'create'
            ? (needsConfirm ? 'confirm.highRiskCreateSop' : 'confirm.createSop')
            : sopMode === 'replace'
              ? (needsConfirm ? 'confirm.highRiskReplaceSop' : 'confirm.replaceSop')
              : (needsConfirm ? 'confirm.highRisk' : 'confirm.apply')
          return h('div', { key: proposal.id, className: 'dshpa-card', 'data-proposal-id': proposal.id },
            h('div', { className: 'dshpa-cardHead' },
              h('div', { className: 'dshpa-cardTitle' }, proposal.title ?? proposal.id),
              h('span', { className: 'dshpa-badge' }, typeLabel),
              h('span', { className: 'dshpa-badge' }, tr('card.risk', { level: riskLabel })),
            ),
            h('div', { className: 'dshpa-meta' },
              h('span', null, tr('card.target', { path: proposal.target?.path ?? '?' })),
              h('span', null, tr('card.evidence', { count: Array.isArray(proposal.evidence) ? proposal.evidence.length : 0 })),
              evidence !== '' ? h('span', null, evidence) : null,
            ),
            h('p', { className: targetClass }, targetText),
            proposal.why ? h(React.Fragment, null,
              h('div', { className: 'dshpa-sectionLabel' }, tr('card.why')),
              h('p', { className: 'dshpa-why' }, proposal.why),
            ) : null,
            proposal.previousRejection?.reason ? h('p', { className: 'dshpa-prev' }, tr('card.previous', { reason: proposal.previousRejection.reason })) : null,
            h('div', { className: 'dshpa-sectionLabel' }, tr(sopMode === 'create' ? 'card.contentNew' : sopMode === 'replace' ? 'card.contentReplace' : 'card.content')),
            h('pre', { className: 'dshpa-pre' }, proposal.change?.content ?? ''),
            activeAction === 'approve' ? h('div', { className: 'dshpa-confirm' },
              h('p', { className: 'dshpa-confirmText' }, tr(confirmKey, { path: proposal.target?.path ?? '?' })),
              needsConfirm ? h('input', {
                type: 'text', className: 'dshpa-input', value: confirmText, maxLength: 300, disabled: anyBusy,
                placeholder: tr('confirm.highRiskPlaceholder'),
                'aria-label': tr('confirm.highRiskLabel'),
                'data-dshpa-confirm': 'true',
                onChange: (event) => setConfirmText(event.target.value),
              }) : null,
              h('div', { className: 'dshpa-actions' },
                h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => { setAction(null); setConfirmText('') } }, tr('cancel')),
                h('button', {
                  type: 'button', className: 'dshpa-btn dshpa-btn-primary',
                  'data-dshpa-confirm': needsConfirm ? undefined : 'true',
                  disabled: anyBusy || (needsConfirm && confirmText.trim() === ''),
                  onClick: () => { void runAction(proposal, 'approve') },
                }, busy ? tr('confirm.busyApprove') : tr('confirm.approve')),
              ),
            ) : null,
            activeAction === 'reject' ? h('div', { className: 'dshpa-confirm' },
              h('div', { className: 'dshpa-quick' },
                ['reject.quick1', 'reject.quick2', 'reject.quick3'].map((key) => {
                  const quick = tr(key)
                  return h('button', {
                    key, type: 'button', className: 'dshpa-chip', 'aria-pressed': reason === quick,
                    disabled: anyBusy, onClick: () => setReason(quick),
                  }, quick)
                }),
              ),
              h('textarea', {
                className: 'dshpa-textarea', rows: 2, value: reason, maxLength: 500, disabled: anyBusy,
                placeholder: tr('reject.placeholder'),
                'aria-label': tr('reject.label'),
                'data-dshpa-confirm': 'true',
                onChange: (event) => setReason(event.target.value),
              }),
              h('div', { className: 'dshpa-actions' },
                h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => { setAction(null); setReason('') } }, tr('cancel')),
                h('button', {
                  type: 'button', className: 'dshpa-btn dshpa-btn-danger',
                  disabled: anyBusy || reason.trim() === '',
                  onClick: () => { void runAction(proposal, 'reject') },
                }, busy ? tr('reject.busy') : tr('reject.confirm')),
              ),
            ) : null,
            activeAction === null ? h('div', { className: 'dshpa-actions' },
              h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => { setCloseConfirm(false); setAction({ id: proposal.id, kind: 'reject' }); setReason(''); setConfirmText('') } }, tr('card.reject')),
              targetOk ? h('button', { type: 'button', className: 'dshpa-btn dshpa-btn-primary', disabled: anyBusy, onClick: () => { setCloseConfirm(false); setAction({ id: proposal.id, kind: 'approve' }); setConfirmText(''); setReason('') } }, tr('card.approve'))
                : h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => { setAction(null); void refresh() } }, tr('card.recheck')),
            ) : null,
          )
        })

        const modal = open ? h('div', {
          className: 'dshpa-overlay',
          onMouseDown: (event) => { if (event.target === event.currentTarget) closeModal() },
        }, h('div', {
          className: 'dshpa-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId,
          tabIndex: -1, ref: modalRef,
        },
          h('div', { className: 'dshpa-head' },
            h('div', { className: 'dshpa-headText' },
              h('h2', { id: titleId, className: 'dshpa-title' }, `${tr('modal.title')}${data?.project?.name ? ` · ${data.project.name}` : ''}`),
              h('p', { className: 'dshpa-sub' }, tr('modal.subtitle')),
            ),
            h('div', { className: 'dshpa-headActions' },
              h('button', {
                type: 'button', className: 'dshpa-btn dshpa-btn-primary', disabled: anyBusy || closeConfirm,
                onClick: () => { setCloseConfirm(true); setNotice(null); setAction(null) },
              }, tr('close.button')),
              h('button', { type: 'button', className: 'dshpa-iconBtn', disabled: anyBusy, onClick: () => { void refresh() } }, tr('modal.refresh')),
              h('button', { type: 'button', className: 'dshpa-iconBtn', disabled: anyBusy, onClick: closeModal, 'aria-label': tr('modal.close') }, `${tr('modal.close')} ×`),
            ),
          ),
          h('div', { className: 'dshpa-body' },
            notice ? h('div', { className: `dshpa-notice ${notice.kind}`, role: notice.kind === 'error' ? 'alert' : 'status', 'aria-live': notice.kind === 'error' ? 'assertive' : 'polite' },
              h('span', null, notice.text),
              notice.detail ? h('details', { className: 'dshpa-details' },
                h('summary', null, tr('details.label')),
                h('pre', { className: 'dshpa-pre' }, notice.detail),
              ) : null,
            ) : null,
            autoPanel,
            closeConfirm && !closing ? h('div', { className: 'dshpa-closePanel', role: 'group', 'aria-label': tr('close.button') },
              h('p', { className: 'dshpa-confirmText' }, tr('close.confirm')),
              h('div', { className: 'dshpa-actions' },
                h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => setCloseConfirm(false) }, tr('cancel')),
                h('button', {
                  type: 'button', className: 'dshpa-btn dshpa-btn-primary', 'data-dshpa-confirm': 'true', disabled: anyBusy,
                  onClick: () => { void runClose() },
                }, tr('close.start')),
              ),
            ) : null,
            closing ? h('div', { className: 'dshpa-closePanel', role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
              h('div', { className: 'dshpa-progress', 'aria-hidden': 'true' }, h('div', { className: 'dshpa-progressBar' })),
              h('p', { className: 'dshpa-closeText' }, tr('close.running')),
            ) : null,
            loadError ? h('div', { className: 'dshpa-notice error', role: 'alert' }, tr('modal.loadError', { message: loadError })) : null,
            data === null && !loadError ? h('div', { className: 'dshpa-empty' }, tr('modal.loading')) : null,
            data !== null && pending.length === 0 && !closing ? h('div', { className: 'dshpa-empty' },
              h('p', null, tr('modal.empty')),
              !closeConfirm ? h('button', { type: 'button', className: 'dshpa-btn dshpa-btn-primary', disabled: anyBusy, onClick: () => { setCloseConfirm(true); setNotice(null) } }, tr('close.button')) : null,
            ) : null,
            cards,
          ),
          h('div', { className: 'dshpa-foot' }, h('span', null, tr('modal.footer')), pending.length > 0 ? h('span', { className: 'dshpa-footCount' }, `${tr('modal.pendingCount', { count: pending.length })}${pending.length > 1 ? tr('modal.scrollHint') : ''}`) : null),
        )) : null

        return h(React.Fragment, null,
          showDock ? h('div', { className: 'dshpa-dockWrap' },
            h('button', {
              ref: dockRef, type: 'button', className: 'dshpa-dock', 'aria-haspopup': 'dialog', 'aria-expanded': open,
              onClick: openModal,
            }, h('span', { className: `dshpa-dot${pending.length > 0 ? '' : ' idle'}`, 'aria-hidden': 'true' }),
              h('span', { className: 'dshpa-dockLabel' }, pending.length > 0 ? tr('dock.label', { count: pending.length }) : (autoEnabled ? tr('dock.labelAuto') : tr('dock.labelIdle'))),
              h('span', { className: 'dshpa-dockAction' }, pending.length > 0 ? tr('dock.action') : (autoEnabled ? tr('dock.actionAutoIdle') : tr('dock.actionIdle')))),
          ) : null,
          modal ? (Portal ? h(Portal, null, modal) : modal) : null,
        )
      }

      function Inbox(props) {
        const tr = typeof props.t === 'function' ? props.t : fallbackT
        const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null
        const useSessions = props.useSessions
        const usePanelInfo = props.usePanelInfo
        const conversationActive = typeof usePanelInfo === 'function'
          ? usePanelInfo((info) => info?.activePanelId === null)
          : true
        const mainSessionId = typeof useSessions === 'function' ? useSessions((state) => {
          try {
            const list = state?.byId && typeof state.byId === 'object' ? Object.values(state.byId) : []
            const main = list.find((item) => Number(item?.retainedBy?.mainView ?? 0) > 0)
            return main && typeof main.id === 'string' ? main.id : null
          } catch { return null }
        }) : null
        const currentSessionId = conversationActive ? mainSessionId : null
        const [data, setData] = useState(null)
        const [loadError, setLoadError] = useState(null)
        const [open, setOpen] = useState(false)
        const [busyKey, setBusyKey] = useState(null)
        const [notice, setNotice] = useState(null)
        const [action, setAction] = useState(null)
        const [confirmText, setConfirmText] = useState('')
        const [reason, setReason] = useState('')
        const triggerRef = useRef(null)
        const modalRef = useRef(null)
        const titleId = useId()
        const busyRef = useRef(false)
        const openRef = useRef(false)
        busyRef.current = busyKey !== null
        openRef.current = open

        const refresh = useCallback(async () => {
          try {
            const response = await fetch(INBOX_ROUTE, { cache: 'no-store', credentials: 'same-origin' })
            const payload = await response.json().catch(() => null)
            if (!response.ok || !payload || payload.ok !== true) {
              throw new Error(payload?.message ?? `HTTP ${response.status}`)
            }
            setData(payload)
            setLoadError(null)
          } catch (error) {
            setLoadError(String(error?.message ?? error))
          }
        }, [])

        useEffect(() => {
          let alive = true
          const load = async () => { if (alive) await refresh() }
          load()
          const interval = setInterval(load, 12000)
          const off = ctx.on('command/executed', (sid, name) => {
            if (name === 'assistant') void refresh()
          })
          return () => {
            alive = false
            clearInterval(interval)
            if (typeof off === 'function') { try { off() } catch { /* best effort */ } }
          }
        }, [refresh])

        useEffect(() => {
          if (!open) return undefined
          const timer = setTimeout(() => { try { modalRef.current?.focus() } catch { /* best effort */ } }, 0)
          const onKey = (event) => {
            if (event.defaultPrevented) return
            if (event.key === 'Escape') {
              if (busyRef.current) return
              event.preventDefault()
              event.stopPropagation()
              setOpen(false)
              setAction(null)
              setNotice(null)
              try { if (triggerRef.current?.isConnected) triggerRef.current.focus() } catch { /* best effort */ }
              return
            }
            if (event.key !== 'Tab') return
            const root = modalRef.current
            if (!root) return
            const focusable = Array.from(root.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'))
              .filter((element) => element.getClientRects().length > 0)
            if (focusable.length === 0) { event.preventDefault(); root.focus(); return }
            const first = focusable[0]
            const last = focusable[focusable.length - 1]
            const active = document.activeElement
            if (!root.contains(active) || active === root) {
              event.preventDefault()
              ;(event.shiftKey ? last : first).focus()
            } else if (event.shiftKey && active === first) {
              event.preventDefault()
              last.focus()
            } else if (!event.shiftKey && active === last) {
              event.preventDefault()
              first.focus()
            }
          }
          document.addEventListener('keydown', onKey, true)
          return () => {
            clearTimeout(timer)
            document.removeEventListener('keydown', onKey, true)
          }
        }, [open])

        useEffect(() => {
          if (!open || action === null) return undefined
          const timer = setTimeout(() => {
            try {
              const target = modalRef.current?.querySelector('[data-dshpa-confirm]')
              if (target instanceof HTMLElement) target.focus()
            } catch { /* best effort */ }
          }, 0)
          return () => clearTimeout(timer)
        }, [open, action])

        useEffect(() => {
          if (!open || notice === null) return undefined
          const timer = setTimeout(() => {
            try {
              const body = modalRef.current?.querySelector('.dshpa-body')
              if (body instanceof HTMLElement) body.scrollTop = 0
            } catch { /* best effort */ }
          }, 0)
          return () => clearTimeout(timer)
        }, [open, notice])

        const openModal = () => {
          setOpen(true)
          setNotice(null)
          setAction(null)
          setConfirmText('')
          setReason('')
          void refresh()
        }
        const closeModal = () => {
          if (busyRef.current) return
          setOpen(false)
          setAction(null)
          setNotice(null)
          try { if (triggerRef.current?.isConnected) triggerRef.current.focus() } catch { /* best effort */ }
        }

        const runAction = async (group, proposal, kind) => {
          if (busyRef.current) return
          const projectId = safeProjectId(group?.projectId)
          const commandSessionId = typeof currentSessionId === 'string' ? currentSessionId : null
          if (projectId === null) { setNotice({ kind: 'error', text: tr('inbox.unknownProject'), detail: null }); return }
          if (commandSessionId === null) { setNotice({ kind: 'error', text: tr('inbox.needSession'), detail: null }); return }
          const key = `${projectId}::${proposal.id}`
          setBusyKey(key)
          setNotice(null)
          const line = kind === 'approve' ? inboxApproveLine(projectId, proposal.id, confirmText) : inboxRejectLine(projectId, proposal.id, reason)
          let result
          try {
            const response = await ctx.remote.commands.execute(commandSessionId, line, [])
            if (!response.ok) {
              result = { kind: 'error', text: `${response.error?.code ?? 'RPC_FAILED'}: ${response.error?.message ?? ''}` }
            } else if (response.value === undefined) {
              result = { kind: 'error', text: '', missing: true }
            } else {
              result = response.value.result
            }
          } catch (error) {
            result = { kind: 'error', text: String(error?.message ?? error), rpc: true }
          }
          setBusyKey(null)
          setAction(null)
          setConfirmText('')
          setReason('')
          const raw = String(result?.text ?? '')
          const projectLabel = group?.name ?? group?.projectId ?? '?'
          const proposalLabel = proposal?.title ?? proposal?.id ?? '?'
          if (result?.kind === 'success') {
            const warningLines = raw.split('\n')
              .filter((item) => item.includes('缓存重建警告') || item.startsWith('- 警告：'))
              .map((item) => item.replace(/^- /, '').trim())
              .filter(Boolean)
            const baseMessage = kind === 'approve'
              ? tr(proposal?.type === 'create_sop' ? 'inbox.notice.approvedCreateSop' : 'inbox.notice.approved', { project: projectLabel, title: proposalLabel })
              : tr('inbox.notice.rejected', { project: projectLabel, title: proposalLabel })
            setNotice({
              kind: 'ok', text: warningLines.length > 0 ? `${baseMessage}\n${warningLines.join('\n')}` : baseMessage,
              detail: raw !== '' ? raw : null,
            })
          } else {
            const codeMatch = /（([A-Z][A-Z0-9_]*)）/.exec(raw) ?? /\(([A-Z][A-Z0-9_]*)\)/.exec(raw)
            const code = result?.missing ? 'NOT_EXECUTED' : result?.rpc ? 'RPC_FAILED' : (codeMatch ? codeMatch[1] : null)
            const byCode = {
              PROPOSAL_STALE: 'notice.stale',
              PROPOSAL_NOT_APPROVABLE: 'notice.notApprovable',
              PROPOSAL_NEEDS_CONFIRMATION: 'notice.needsConfirmation',
              PROPOSAL_NOT_FOUND: 'notice.notFound',
              PROJECT_BUSY: 'notice.busy',
              NOT_EXECUTED: 'notice.notExecuted',
            }
            let message
            if (code === 'RPC_FAILED') message = tr('notice.rpcFailed', { message: raw.slice(0, 160) })
            else if (byCode[code]) message = tr(byCode[code])
            else message = tr('notice.genericError')
            setNotice({ kind: 'error', text: tr('inbox.notice.scoped', { project: projectLabel, message }), detail: raw !== '' ? raw : null })
          }
          await refresh()
          setTimeout(() => { try { if (openRef.current) modalRef.current?.focus() } catch { /* best effort */ } }, 0)
        }

        const groups = Array.isArray(data?.projects) ? data.projects : []
        const visibleGroups = groups.filter((group) => (Array.isArray(group.pending) && group.pending.length > 0) || group.error)
        const totalPending = typeof data?.total === 'number'
          ? data.total
          : visibleGroups.reduce((sum, group) => sum + (Array.isArray(group.pending) ? group.pending.length : 0), 0)
        const pendingGroups = visibleGroups.filter((group) => Array.isArray(group.pending) && group.pending.length > 0)
        const errorCount = typeof data?.errorProjectCount === 'number' ? data.errorProjectCount : visibleGroups.filter((group) => group.error).length
        const anyBusy = busyKey !== null
        const canAct = typeof currentSessionId === 'string' && currentSessionId !== ''
        const triggerLabel = errorCount > 0
          ? tr('inbox.triggerWithErrors', { count: totalPending, errors: errorCount })
          : tr('inbox.trigger', { count: totalPending })
        const badgeText = errorCount > 0 ? '!' : totalPending > 0 ? String(totalPending) : null

        const groupCards = (group) => (Array.isArray(group.pending) ? group.pending : []).map((proposal) => {
          const cardKey = `${group.projectId}::${proposal.id}`
          const activeAction = action && action.key === cardKey ? action.kind : null
          const busy = busyKey === cardKey
          const targetCheck = proposal.targetCheck ?? null
          const targetOk = targetCheck !== null && ((targetCheck.exists !== false && targetCheck.matchesBaseHash === true) || targetCheck.newFile === true)
          const targetClass = targetCheck?.newFile === true
            ? 'dshpa-target'
            : targetCheck?.exists === false
              ? 'dshpa-target missing'
              : targetCheck === null || targetCheck?.matchesBaseHash !== true
                ? 'dshpa-target changed'
                : 'dshpa-target'
          const targetText = targetCheck?.newFile === true
            ? tr('card.target.newFile')
            : targetCheck?.exists === false
              ? tr('card.target.missing')
              : targetCheck?.matchesBaseHash === false
                ? tr('card.target.changed')
                : targetCheck === null ? tr('card.target.unknown') : targetCheck?.matchesBaseHash === true ? tr('card.target.ok') : tr('card.target.unknown')
          const typeLabel = proposal.type === 'append_decision' ? tr('type.appendDecision')
            : proposal.type === 'update_handoff' ? tr('type.updateHandoff')
              : proposal.type === 'create_sop' ? tr('type.createSop')
                : proposal.type === 'update_sop' ? tr('type.updateSop') : String(proposal.type ?? '')
          const riskLabel = tr(`risk.${proposal.risk ?? 'medium'}`)
          const needsConfirm = proposal.risk === 'high' || (Array.isArray(proposal.questions) && proposal.questions.length > 0)
          const evidence = evidenceSummary(proposal)
          const sopMode = proposal.change?.mode === 'new_file' ? 'create' : proposal.change?.mode === 'replace_file' ? 'replace' : null
          const confirmKey = sopMode === 'create'
            ? (needsConfirm ? 'confirm.highRiskCreateSop' : 'confirm.createSop')
            : sopMode === 'replace'
              ? (needsConfirm ? 'confirm.highRiskReplaceSop' : 'confirm.replaceSop')
              : (needsConfirm ? 'confirm.highRisk' : 'confirm.apply')
          const disabled = anyBusy || !canAct
          const groupLabel = group.name ?? group.projectId ?? '?'
          const proposalTitle = proposal.title ?? proposal.id
          return h('div', { key: cardKey, className: 'dshpa-card', 'data-proposal-id': proposal.id, 'data-project-id': group.projectId },
            h('div', { className: 'dshpa-cardHead' },
              h('div', { className: 'dshpa-cardTitle' }, proposal.title ?? proposal.id),
              h('span', { className: 'dshpa-badge' }, typeLabel),
              h('span', { className: 'dshpa-badge' }, tr('card.risk', { level: riskLabel })),
            ),
            h('div', { className: 'dshpa-meta' },
              h('span', null, tr('card.target', { path: proposal.target?.path ?? '?' })),
              h('span', null, tr('card.evidence', { count: Array.isArray(proposal.evidence) ? proposal.evidence.length : 0 })),
              evidence !== '' ? h('span', null, evidence) : null,
            ),
            h('p', { className: targetClass }, targetText),
            proposal.why ? h(React.Fragment, null,
              h('div', { className: 'dshpa-sectionLabel' }, tr('card.why')),
              h('p', { className: 'dshpa-why' }, proposal.why),
            ) : null,
            proposal.previousRejection?.reason ? h('p', { className: 'dshpa-prev' }, tr('card.previous', { reason: proposal.previousRejection.reason })) : null,
            h('div', { className: 'dshpa-sectionLabel' }, tr(sopMode === 'create' ? 'card.contentNew' : sopMode === 'replace' ? 'card.contentReplace' : 'card.content')),
            h('pre', { className: 'dshpa-pre' }, proposal.change?.content ?? ''),
            !canAct && activeAction === null ? h('p', { className: 'dshpa-inlineHint' }, tr('inbox.needSessionShort')) : null,
            activeAction === 'approve' ? h('div', { className: 'dshpa-confirm' },
              h('p', { className: 'dshpa-projectLine' }, tr('inbox.confirmProject', { project: groupLabel, root: group.root ?? '?' })),
              h('p', { className: 'dshpa-confirmText' }, tr(confirmKey, { path: proposal.target?.path ?? '?' })),
              needsConfirm ? h('input', {
                type: 'text', className: 'dshpa-input', value: confirmText, maxLength: 300, disabled: anyBusy,
                placeholder: tr('confirm.highRiskPlaceholder'),
                'aria-label': tr('confirm.highRiskLabel'),
                'data-dshpa-confirm': 'true',
                onChange: (event) => setConfirmText(event.target.value),
              }) : null,
              h('div', { className: 'dshpa-actions' },
                h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => { setAction(null); setConfirmText('') } }, tr('cancel')),
                h('button', {
                  type: 'button', className: 'dshpa-btn dshpa-btn-primary',
                  'aria-label': tr('inbox.card.approveAria', { title: proposalTitle, project: groupLabel }),
                  'data-dshpa-confirm': needsConfirm ? undefined : 'true',
                  disabled: anyBusy || (needsConfirm && confirmText.trim() === ''),
                  onClick: () => { void runAction(group, proposal, 'approve') },
                }, busy ? tr('confirm.busyApprove') : tr('confirm.approve')),
              ),
            ) : null,
            activeAction === 'reject' ? h('div', { className: 'dshpa-confirm' },
              h('p', { className: 'dshpa-projectLine' }, tr('inbox.confirmProject', { project: groupLabel, root: group.root ?? '?' })),
              h('div', { className: 'dshpa-quick' },
                ['reject.quick1', 'reject.quick2', 'reject.quick3'].map((key) => {
                  const quick = tr(key)
                  return h('button', {
                    key, type: 'button', className: 'dshpa-chip', 'aria-pressed': reason === quick,
                    disabled: anyBusy, onClick: () => setReason(quick),
                  }, quick)
                }),
              ),
              h('textarea', {
                className: 'dshpa-textarea', rows: 2, value: reason, maxLength: 500, disabled: anyBusy,
                placeholder: tr('reject.placeholder'),
                'aria-label': tr('reject.label'),
                'data-dshpa-confirm': 'true',
                onChange: (event) => setReason(event.target.value),
              }),
              h('div', { className: 'dshpa-actions' },
                h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => { setAction(null); setReason('') } }, tr('cancel')),
                h('button', {
                  type: 'button', className: 'dshpa-btn dshpa-btn-danger',
                  'aria-label': tr('inbox.card.rejectAria', { title: proposalTitle, project: groupLabel }),
                  disabled: anyBusy || reason.trim() === '',
                  onClick: () => { void runAction(group, proposal, 'reject') },
                }, busy ? tr('reject.busy') : tr('reject.confirm')),
              ),
            ) : null,
            activeAction === null ? h('div', { className: 'dshpa-actions' },
              h('button', { type: 'button', className: 'dshpa-btn', disabled, 'aria-label': tr('inbox.card.rejectAria', { title: proposalTitle, project: groupLabel }), onClick: () => { setAction({ key: cardKey, kind: 'reject' }); setReason(''); setConfirmText('') } }, tr('card.reject')),
              targetOk ? h('button', { type: 'button', className: 'dshpa-btn dshpa-btn-primary', disabled, 'aria-label': tr('inbox.card.approveAria', { title: proposalTitle, project: groupLabel }), onClick: () => { setAction({ key: cardKey, kind: 'approve' }); setConfirmText(''); setReason('') } }, tr('card.approve'))
                : h('button', { type: 'button', className: 'dshpa-btn', disabled: anyBusy, onClick: () => { setAction(null); void refresh() } }, tr('card.recheck')),
            ) : null,
          )
        })

        const modal = open ? h('div', {
          className: 'dshpa-overlay',
          onMouseDown: (event) => { if (event.target === event.currentTarget) closeModal() },
        }, h('div', {
          className: 'dshpa-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId,
          tabIndex: -1, ref: modalRef,
        },
          h('div', { className: 'dshpa-head' },
            h('div', { className: 'dshpa-headText' },
              h('h2', { id: titleId, className: 'dshpa-title' }, tr('inbox.title')),
              h('p', { className: 'dshpa-sub' }, tr('inbox.subtitle')),
            ),
            h('div', { className: 'dshpa-headActions' },
              h('button', { type: 'button', className: 'dshpa-iconBtn', disabled: anyBusy, onClick: () => { void refresh() } }, tr('modal.refresh')),
              h('button', { type: 'button', className: 'dshpa-iconBtn', disabled: anyBusy, onClick: closeModal, 'aria-label': tr('modal.close') }, `${tr('modal.close')} ×`),
            ),
          ),
          h('div', { className: 'dshpa-body' },
            notice ? h('div', { className: `dshpa-notice ${notice.kind}`, role: notice.kind === 'error' ? 'alert' : 'status', 'aria-live': notice.kind === 'error' ? 'assertive' : 'polite' },
              h('span', null, notice.text),
              notice.detail ? h('details', { className: 'dshpa-details' },
                h('summary', null, tr('details.label')),
                h('pre', { className: 'dshpa-pre' }, notice.detail),
              ) : null,
            ) : null,
            errorCount > 0 ? h('div', { className: 'dshpa-notice error', role: 'status' }, tr('inbox.incomplete', { errors: errorCount })) : null,
            loadError ? h('div', { className: 'dshpa-notice error', role: 'alert' }, tr('modal.loadError', { message: loadError })) : null,
            !canAct && data !== null ? h('div', { className: 'dshpa-notice error', role: 'status' }, tr('inbox.noSession')) : null,
            data === null && !loadError ? h('div', { className: 'dshpa-empty' }, tr('modal.loading')) : null,
            data !== null && visibleGroups.length === 0 ? h('div', { className: 'dshpa-empty' }, tr(groups.length === 0 ? 'inbox.noProjects' : 'inbox.empty')) : null,
            visibleGroups.map((group, groupIndex) => {
              const groupHeadingId = `${titleId}-group-${groupIndex}`
              return h('section', { key: group.projectId, className: 'dshpa-group', 'data-project-id': group.projectId, 'aria-labelledby': groupHeadingId },
                h('div', { className: 'dshpa-groupHead' },
                  h('div', { className: 'dshpa-groupText' },
                    h('h3', { id: groupHeadingId, className: 'dshpa-groupName' }, group.name ?? group.projectId ?? '?'),
                    h('div', { className: 'dshpa-groupRoot' }, tr('inbox.projectRoot', { root: group.root ?? '?' })),
                  ),
                  Array.isArray(group.pending) && group.pending.length > 0
                    ? h('span', { className: 'dshpa-groupCount' }, tr('inbox.groupCount', { count: group.pending.length }))
                    : null,
                ),
                group.error ? h('div', { className: 'dshpa-notice error dshpa-groupError', role: 'status' }, tr('inbox.groupError', { message: group.error.message ?? group.error.code ?? '?' })) : null,
                groupCards(group),
              )
            }),
          ),
          h('div', { className: 'dshpa-foot' },
            h('span', null, tr('inbox.openHint')),
            pendingGroups.length > 0 || errorCount > 0
              ? h('span', { className: 'dshpa-footCount' },
                [pendingGroups.length > 0 ? tr('inbox.total', { total: totalPending, projects: pendingGroups.length }) : null,
                  errorCount > 0 ? tr('inbox.incomplete', { errors: errorCount }) : null].filter(Boolean).join(' '))
              : null,
          ),
        )) : null

        return h(React.Fragment, null,
          h('span', { className: 'dshpa-inboxSeat' },
            h('button', {
              ref: triggerRef, type: 'button', className: `dshpa-inboxTrigger${props.wide === false ? ' dshpa-inboxTrigger--rail' : ''}`,
              'aria-haspopup': 'dialog', 'aria-expanded': open,
              title: triggerLabel,
              'aria-label': triggerLabel,
              onClick: openModal,
            },
              h('span', { className: 'dshpa-inboxIcon', 'aria-hidden': 'true' },
                h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
                  h('path', { d: 'M4 13l2.2-7.2A2 2 0 0 1 8.1 4.5h7.8a2 2 0 0 1 1.9 1.3L20 13' }),
                  h('path', { d: 'M4 13h4l1.2 2.3h5.6L16 13h4v5.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5Z' }),
                ),
              ),
              props.wide !== false ? h('span', { className: 'dshpa-inboxLabel' }, tr('inbox.triggerShort')) : null,
              badgeText !== null ? h('span', { className: `dshpa-inboxBadge${errorCount > 0 ? ' error' : ''}`, 'aria-hidden': 'true' }, badgeText) : null,
            ),
          ),
          modal ? (Portal ? h(Portal, null, modal) : modal) : null,
        )
      }

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'project-assistant-review', order: 50, locale: NS,
      }, ReviewDock))
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action', id: 'project-assistant-inbox', order: 40, label: '项目助理待审', locale: NS,
      }, Inbox))
    }

    return { inject: ['slots', 'remote', 'remote:commands', 'locale'], apply }
  },
})
