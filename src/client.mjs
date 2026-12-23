import { randomUUID } from "node:crypto"
import { api, cancelled, errorResponse, fail, looksLikeCredits, outOfCredits, redact, sleep } from "./http.mjs"
import { conversationUrl, PROVIDER_ID } from "./manifest.mjs"
import { bareModel } from "./models.mjs"
import { composeMessage, conversationKey, systemText, titleOf, userTexts } from "./conversations.mjs"

const CONVERSATIONS = "/api/v1/app-conversations"
export const TIMING = {
  pollMs: 1000,
  slowPollMs: 2500,
  slowAfterMs: 30_000,
  // 会话显示已结束、但事件还没写进来时，再等一会儿。
  graceMs: 45_000,
  startLimitMs: 5 * 60_000,
  turnLimitMs: 30 * 60_000,
  keepaliveMs: 10_000,
}
const START_TEXT = {
  WORKING: "正在创建云端会话",
  WAITING_FOR_SANDBOX: "正在等待云端沙箱",
  PREPARING_REPOSITORY: "正在准备工作区",
  RUNNING_SETUP_SCRIPT: "正在运行初始化脚本",
  SETTING_UP_GIT_HOOKS: "正在设置工作区",
  SETTING_UP_SKILLS: "正在加载技能",
  STARTING_CONVERSATION: "正在启动智能体",
}
const ENDED = new Set(["idle", "finished", "error", "stuck", "paused", "waiting_for_confirmation"])
const textBlocks = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => (b?.type === "text" ? b.text ?? "" : "")).join("").trim()
const message = (text) => [{ type: "text", text }]

// 把一条事件翻译成：正文 / 过程 / 错误。
export function readEvent(event) {
  if (event?.kind === "MessageEvent" && event.source === "agent") {
    return { text: textBlocks(event.llm_message?.content), activity: event.llm_message?.reasoning_content ?? "" }
  }
  if (event?.kind === "ActionEvent") {
    const thinking = event.reasoning_content ?? ""
    if (event.action?.kind === "FinishAction") return { text: String(event.action.message ?? "").trim(), activity: thinking }
    const thought = event.action?.kind === "ThinkAction" ? String(event.action.thought ?? "") : textBlocks(event.thought)
    const tool = event.action?.kind === "ThinkAction" ? "" : `🔧 ${event.tool_name}${event.summary ? `：${event.summary}` : ""}`
    return { activity: [thinking, thought, tool].filter(Boolean).join("\n") }
  }
  if (event?.kind === "ConversationErrorEvent") return { error: [event.code, event.detail].filter(Boolean).join("：") || "未知错误" }
  return {}
}

const locks = new Map()
async function withLock(id, task) {
  const before = locks.get(id) ?? Promise.resolve()
  const run = before.catch(() => {}).then(task)
  locks.set(id, run)
  try {
    return await run
  } finally {
    if (locks.get(id) === run) locks.delete(id)
  }
}

export async function runTurn({ key, account = "", body, store, signal, fetchImpl, includeSystem = false, onText = () => {}, onActivity = () => {}, timing = {} }) {
  const t = { ...TIMING, ...timing }
  const call = (path, options = {}) => api(path, { key, signal, fetchImpl, ...options })
  // 轮询途中偶发的网络错误、限流和 5xx 不该丢掉整轮对话。
  let hiccups = 0
  const poll = async (path, options) => {
    try {
      const out = await call(path, options)
      hiccups = 0
      return out
    } catch (e) {
      if (e?.name === "AbortError" || (e?.status < 500 && e?.status !== 429) || ++hiccups > 5) throw e
      await sleep(t.slowPollMs * hiccups, signal)
      return undefined
    }
  }
  const conversation = async (id, options) => {
    const list = await (options?.strict ? call : poll)(CONVERSATIONS, { query: { ids: id } })
    return list === undefined ? undefined : list?.[0] ?? null
  }

  const model = bareModel(body?.model)
  const users = userTexts(body?.messages)
  if (!model) throw fail(400, "缺少模型名", { type: "invalid_request_error" })
  if (!users.length) throw fail(400, "没有可发送的用户消息", { type: "invalid_request_error" })
  const keyAfter = conversationKey(account, model, users)

  const seen = new Set()
  let id = ""
  let taskId = ""
  let state = null
  let cursor
  let startTokens = null

  const waitForSandbox = async () => {
    const until = Date.now() + t.startLimitMs
    while (Date.now() < until) {
      const now = await conversation(id)
      if (now) state = now
      if (now === null || state?.sandbox_status === "MISSING" || state?.sandbox_status === "ERROR") return false
      if (state?.sandbox_status === "RUNNING") return true
      await sleep(t.pollMs, signal)
    }
    throw fail(504, `云端沙箱恢复超时，请稍后再试：${conversationUrl(id)}`)
  }

  // 续聊：返回 false 表示原会话已不可用，需要新开。
  const resume = async (known) => {
    id = known
    state = await conversation(known, { strict: true })
    if (!state || state.sandbox_status === "MISSING" || state.sandbox_status === "ERROR") return false
    if (state.sandbox_status === "PAUSED") {
      onActivity("正在恢复云端沙箱…")
      await call(`/api/v1/sandboxes/${encodeURIComponent(state.sandbox_id)}/resume`, { method: "POST", timeoutMs: 90_000 })
    }
    if (state.sandbox_status !== "RUNNING" && !(await waitForSandbox())) return false
    const latest = await call(`/api/v1/conversation/${known}/events/search`, { query: { sort_order: "TIMESTAMP_DESC", limit: 100, exclude_full_state: true } })
    for (const e of latest?.items ?? []) seen.add(e.id)
    cursor = latest?.items?.[0]?.timestamp
    startTokens = state.metrics?.accumulated_token_usage ?? null
    // 发消息不重试：失败时无法确定对方有没有收到，重发会让任务执行两次。
    await call(`${CONVERSATIONS}/${known}/send-message`, { method: "POST", body: { role: "user", content: message(composeMessage(body.messages, false)), run: true }, timeoutMs: 90_000 })
    return true
  }

  const begin = async () => {
    id = ""
    state = null
    cursor = undefined
    startTokens = null
    seen.clear()
    const system = includeSystem ? systemText(body.messages) : ""
    let task = await call(CONVERSATIONS, {
      method: "POST",
      timeoutMs: 90_000,
      body: {
        initial_message: { role: "user", content: message(composeMessage(body.messages, true)), run: true },
        llm_model: `openhands/${model}`,
        title: titleOf(users[0]),
        ...(system ? { system_message_suffix: system } : {}),
      },
    })
    taskId = String(task?.id ?? "")
    if (!taskId) throw fail(502, "OpenHands 没有返回会话启动信息")
    const until = Date.now() + t.startLimitMs
    let shown = ""
    while (task?.status !== "READY" || !task.app_conversation_id) {
      if (task?.status === "ERROR") throw looksLikeCredits(task.detail) ? outOfCredits(task.detail) : fail(502, `云端会话启动失败${task.detail ? `：${redact(task.detail)}` : ""}`)
      if (task?.status && task.status !== shown) {
        shown = task.status
        onActivity(`${START_TEXT[shown] ?? "正在启动"}…`)
      }
      if (Date.now() > until) throw fail(504, "云端会话启动超时，请稍后再试")
      await sleep(t.pollMs, signal)
      task = (await poll(`${CONVERSATIONS}/start-tasks`, { query: { ids: taskId } }))?.[0] ?? task
    }
    id = task.app_conversation_id
  }

  // 取游标之后的全部新事件。游标故意落后 20 条，免得漏掉晚写入的事件。
  const newEvents = async () => {
    const fresh = []
    const stamps = []
    let page
    do {
      const res = await poll(`/api/v1/conversation/${id}/events/search`, { query: { sort_order: "TIMESTAMP", limit: 100, exclude_full_state: true, timestamp__gte: cursor, page_id: page } })
      if (res === undefined) break
      for (const e of res.items ?? []) {
        if (e?.timestamp) stamps.push(e.timestamp)
        if (!e?.id || seen.has(e.id)) continue
        seen.add(e.id)
        fresh.push(e)
      }
      page = res.next_page_id
    } while (page)
    if (stamps.length > 20) cursor = stamps[stamps.length - 20]
    return fresh
  }

  const follow = async (continued) => {
    const started = Date.now()
    // 续聊时，在看到自己这条消息之前出现的，都是上一轮的尾巴。
    let open = !continued
    let text = ""
    let error = ""
    let endedAt = 0
    for (;;) {
      const now = await conversation(id)
      if (now) state = now
      else if (now === null) throw fail(410, "云端会话已被删除")
      const events = await newEvents()
      for (const e of events) {
        if (e.kind === "MessageEvent" && e.source === "user") {
          open = true
          continue
        }
        if (!open) continue
        const part = readEvent(e)
        if (part.activity) onActivity(part.activity)
        if (part.text) {
          const piece = text ? `\n\n${part.text}` : part.text
          text += piece
          onText(piece)
          error = ""
        }
        if (part.error) error = part.error
      }
      const status = state?.execution_status
      if (state?.sandbox_status === "ERROR" || state?.sandbox_status === "MISSING") throw fail(502, `云端沙箱已停止：${conversationUrl(id)}`)
      const ended = ENDED.has(status) || state?.sandbox_status === "PAUSED"
      if (!ended || events.length) endedAt = 0
      if (ended) {
        endedAt ||= Date.now()
        if (error) throw looksLikeCredits(error) ? outOfCredits(error) : fail(502, `OpenHands 执行出错：${redact(error)}`)
        if (open && status === "waiting_for_confirmation") {
          const note = `${text ? "\n\n" : ""}> ⏳ 云端智能体在等你确认一个操作，插件不会替你同意，请打开：${conversationUrl(id)}`
          onText(note)
          return { text: text + note }
        }
        // 出正文后再确认一次没有新事件，才算说完。
        if (text && !events.length) return { text }
        if (Date.now() - endedAt > t.graceMs) throw fail(502, `云端会话结束了（${status ?? state?.sandbox_status}），但没有给出回复：${conversationUrl(id)}`)
      }
      if (Date.now() - started > t.turnLimitMs) {
        const note = `${text ? "\n\n" : ""}> 任务仍在云端运行，后续结果请到这里查看：${conversationUrl(id)}`
        onText(note)
        return { text: text + note }
      }
      await sleep(Date.now() - started > t.slowAfterMs ? t.slowPollMs : t.pollMs, signal)
    }
  }

  const usage = () => {
    const end = state?.metrics?.accumulated_token_usage
    const diff = (name) => Math.max(0, (Number(end?.[name]) || 0) - (Number(startTokens?.[name]) || 0))
    const input = diff("prompt_tokens")
    const output = diff("completion_tokens")
    return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
  }

  const known = users.length > 1 ? store.get(conversationKey(account, model, users.slice(0, -1))) : undefined
  const go = async () => {
    try {
      let continued = false
      if (known) {
        try {
          continued = await resume(known)
        } catch (e) {
          // 404/410：会话或沙箱已经没了，消息没有送达，可以放心新开。
          if (e?.upstream !== 404 && e?.upstream !== 410) throw e
        }
      }
      if (!continued) await begin()
      const out = await follow(continued)
      store.set(keyAfter, id)
      return { ...out, id, usage: usage() }
    } catch (e) {
      if (signal?.aborted) {
        void stopRemote({ key, id, taskId, fetchImpl, timing: t }).catch(() => {})
        throw cancelled()
      }
      throw e
    }
  }
  return known ? withLock(known, go) : go()
}

// 客户端取消后，让云端也停下，避免继续消耗积分。
export async function stopRemote({ key, id, taskId, fetchImpl = globalThis.fetch, timing = TIMING }) {
  const until = Date.now() + timing.startLimitMs
  while (!id && taskId && Date.now() < until) {
    const task = (await api(`${CONVERSATIONS}/start-tasks`, { key, query: { ids: taskId }, fetchImpl }))?.[0]
    if (task?.status === "ERROR") return false
    if (task?.status === "READY") id = task.app_conversation_id
    else await sleep(timing.slowPollMs)
  }
  if (!id) return false
  const now = (await api(CONVERSATIONS, { key, query: { ids: id }, fetchImpl }))?.[0]
  if (!now?.conversation_url || !now.session_api_key) return false
  const url = new URL(`${now.conversation_url.replace(/\/+$/, "")}/interrupt`)
  if (url.protocol !== "https:") return false
  // 这里只用该沙箱自己的临时钥匙，不会把账号 Key 发给沙箱。
  const res = await fetchImpl(url.toString(), { method: "POST", headers: { "x-session-api-key": now.session_api_key }, signal: AbortSignal.timeout(15_000) })
  return res.ok
}

export async function handleChat({ body, signal, showActivity = true, ...rest }) {
  const base = { id: `chatcmpl-${randomUUID().replaceAll("-", "")}`, created: Math.floor(Date.now() / 1000), model: `${PROVIDER_ID}/${bareModel(body?.model)}` }
  if (!body?.stream) {
    try {
      const activity = []
      const out = await runTurn({ body, signal, ...rest, onActivity: (x) => activity.push(x) })
      return Response.json({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: out.text, ...(showActivity && activity.length ? { reasoning_content: activity.join("\n") } : {}) }, finish_reason: "stop" }],
        usage: out.usage,
      })
    } catch (e) {
      return errorResponse(e)
    }
  }

  const abort = new AbortController()
  if (signal?.aborted) abort.abort()
  else signal?.addEventListener("abort", () => abort.abort(), { once: true })
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      const write = (s) => {
        try {
          controller.enqueue(encoder.encode(s))
        } catch {}
      }
      const send = (value) => write(`data: ${JSON.stringify(value)}\n\n`)
      const chunk = (delta, finish_reason = null, extra = {}) => send({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...extra })
      const beat = setInterval(() => write(": keepalive\n\n"), rest.timing?.keepaliveMs ?? TIMING.keepaliveMs)
      chunk({ role: "assistant", content: "" })
      try {
        const out = await runTurn({
          body,
          signal: abort.signal,
          ...rest,
          onText: (x) => chunk({ content: x }),
          onActivity: showActivity ? (x) => chunk({ reasoning_content: `${x}\n` }) : undefined,
        })
        chunk({}, "stop", { usage: out.usage })
        write("data: [DONE]\n\n")
      } catch (e) {
        if (e?.name !== "AbortError") send({ error: { message: redact(e?.message ?? e), type: e?.type ?? "openhands_bridge_error", code: e?.code ?? "" } })
      } finally {
        clearInterval(beat)
        try {
          controller.close()
        } catch {}
      }
    },
    cancel: () => abort.abort(),
  })
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}
