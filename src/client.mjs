import { randomUUID } from "node:crypto"
import { api, cancelled, errorResponse, fail, looksLikeCredits, outOfCredits, redact, sleep } from "./http.mjs"
import { conversationUrl, PROVIDER_ID } from "./manifest.mjs"
import { bareModel } from "./models.mjs"
import { composeMessage, splitTurns, stateKey, stateOf, systemText, titleOf, usersOf } from "./conversations.mjs"
import { NO_LOCAL, readCall, readTools } from "./tools.mjs"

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

// 等一个已经发出去的请求；用户取消时立刻返回，但请求本身不中断，好知道云端到底收没收到。
function untilAborted(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const stop = () => reject(cancelled())
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
  })
}

export async function runTurn({ key, account = "", body, store, signal, fetchImpl, includeSystem = false, clientTools = true, onText = () => {}, onActivity = () => {}, timing = {} }) {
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
  const tools = readTools(body, clientTools)
  const turns = splitTurns(body?.messages)
  const users = usersOf([...turns.known, ...turns.fresh])
  if (!model) throw fail(400, "缺少模型名", { type: "invalid_request_error" })
  if (!turns.fresh.length) throw fail(400, "没有可发送的用户消息", { type: "invalid_request_error" })
  const scope = [account, model, tools.fingerprint]

  const seen = new Set()
  let id = ""
  // 已经发出、还没落定的请求（创建会话或发消息）。
  let pending
  let delivering = false
  let state = null
  let cursor
  let startTokens = null

  const deliver = (path, content) => {
    if (signal?.aborted) throw cancelled()
    pending = api(path, { key, fetchImpl, method: "POST", body: content, timeoutMs: 90_000 })
    return untilAborted(pending, signal)
  }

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
    // 这时再发消息，OpenHands 会当成用户同意了那个操作。
    if (state.execution_status === "waiting_for_confirmation") throw fail(409, `云端智能体还在等你确认一个操作，请先到这里处理，再回来继续：${conversationUrl(id)}`)
    const latest = await call(`/api/v1/conversation/${known}/events/search`, { query: { sort_order: "TIMESTAMP_DESC", limit: 100, exclude_full_state: true } })
    for (const e of latest?.items ?? []) seen.add(e.id)
    cursor = latest?.items?.[0]?.timestamp
    startTokens = state.metrics?.accumulated_token_usage ?? null
    // 发消息不重试：失败时无法确定对方有没有收到，重发会让任务执行两次。
    delivering = true
    await deliver(`${CONVERSATIONS}/${known}/send-message`, { role: "user", content: message(composeMessage(turns, false)), run: true })
    return true
  }

  // 个别账号的云端可能不接受客户端工具（比如默认智能体换成了别家的），那就退回普通对话，别让人聊不了。
  const begin = async (local = tools.size > 0) => {
    const withoutTools = () => {
      onActivity("OpenHands 没有接受客户端工具，这次只能在云端沙箱里工作")
      return begin(false)
    }
    id = ""
    state = null
    cursor = undefined
    startTokens = null
    seen.clear()
    // 带工具时，工作目录和工具用法都写在客户端的系统提示词里，必须一起发。
    const system = includeSystem || local ? systemText(body.messages) : ""
    let task
    try {
      task = await deliver(CONVERSATIONS, {
        initial_message: { role: "user", content: message(composeMessage(turns, true)), run: true },
        llm_model: `openhands/${model}`,
        title: titleOf(users[0]),
        system_message_suffix: [local ? tools.rules : NO_LOCAL, system && `The app the user is chatting from adds:\n${system}`].filter(Boolean).join("\n\n"),
        ...(local ? { client_tools: tools.specs } : {}),
      })
    } catch (e) {
      if (local && (e?.upstream === 400 || e?.upstream === 422)) return withoutTools()
      throw e
    }
    const taskId = String(task?.id ?? "")
    if (!taskId) throw fail(502, "OpenHands 没有返回会话启动信息")
    const until = Date.now() + t.startLimitMs
    let shown = ""
    while (task?.status !== "READY" || !task.app_conversation_id) {
      if (task?.status === "ERROR" && local && /client.?tool/i.test(task.detail ?? "")) return withoutTools()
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
    const calls = []
    let interruptedAt = 0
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
        const requested = readCall(e, tools)
        if (requested) {
          calls.push(requested)
          onActivity(readEvent({ ...e, tool_name: `本地 ${requested.function.name}` }).activity)
          continue
        }
        // 发出调用之后说的话都是在没有结果时说的，不能给用户看。
        if (calls.length) continue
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
      if (calls.length && !ended) {
        // 云端不会等结果，先让它停下；停不了也没关系，它会自己说完这一轮。
        if (!interruptedAt) {
          interruptedAt = Date.now()
          await interrupt(state, { fetchImpl, signal }).catch(() => {})
          continue
        }
        if (Date.now() - interruptedAt > t.graceMs) return { text, calls }
      }
      if (ended) {
        endedAt ||= Date.now()
        if (error) throw looksLikeCredits(error) ? outOfCredits(error) : fail(502, `OpenHands 执行出错：${redact(error)}`)
        if (open && status === "waiting_for_confirmation") {
          const note = `${text ? "\n\n" : ""}> ⏳ 云端智能体在等你确认一个操作，插件不会替你同意，请打开：${conversationUrl(id)}`
          onText(note)
          return { text: text + note }
        }
        if (calls.length && !events.length) return { text, calls }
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

  const from = stateOf(scope, turns.known)
  const known = from && store.take(from)
  let continued = false
  try {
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
    store.put(stateKey(scope, { users, reply: out.text, callIds: out.calls?.map((c) => c.id) }), id)
    return { ...out, id, usage: usage() }
  } catch (e) {
    const lost = ["timeout", "network_error"].includes(e?.code) || e?.upstream === 500 || e?.upstream === 504
    if (known && !continued && id === known) {
      // 消息确定没送达就把会话放回去，下次还能接着聊；说不清有没有送达就让它停下，免得同一件事做两遍。
      if (!delivering || (!signal?.aborted && !lost)) store.put(from, known)
      else if (!signal?.aborted) void stopRemote({ key, id, pending, fetchImpl, timing: t }).catch(() => {})
    }
    if (!signal?.aborted) throw e
    if (id !== known || delivering) void stopRemote({ key, id, pending, fetchImpl, timing: t }).catch(() => {})
    throw cancelled()
  }
}

// 只用该沙箱自己的临时钥匙，不会把账号 Key 发给沙箱。
async function interrupt(state, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (!state?.conversation_url || !state.session_api_key) return false
  const url = new URL(`${state.conversation_url.replace(/\/+$/, "")}/interrupt`)
  if (url.protocol !== "https:") return false
  const limit = AbortSignal.timeout(15_000)
  const res = await fetchImpl(url.toString(), { method: "POST", headers: { "x-session-api-key": state.session_api_key }, signal: signal ? AbortSignal.any([signal, limit]) : limit })
  return res.ok
}

// 客户端取消后，让云端也停下，避免继续消耗积分。
export async function stopRemote({ key, id, pending, fetchImpl, timing = TIMING }) {
  const until = Date.now() + timing.startLimitMs
  // 取消时请求可能还在路上，等它落定才知道要停哪个会话。
  const sent = await Promise.resolve(pending).catch(() => undefined)
  while (!id && sent?.id && Date.now() < until) {
    const task = (await api(`${CONVERSATIONS}/start-tasks`, { key, query: { ids: sent.id }, fetchImpl }))?.[0]
    if (task?.status === "ERROR") return false
    if (task?.status === "READY") id = task.app_conversation_id
    else await sleep(timing.slowPollMs)
  }
  if (!id) return false
  return interrupt((await api(CONVERSATIONS, { key, query: { ids: id }, fetchImpl }))?.[0], { fetchImpl })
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
        choices: [{ index: 0, message: { role: "assistant", content: out.calls ? out.text || null : out.text, ...(out.calls ? { tool_calls: out.calls } : {}), ...(showActivity && activity.length ? { reasoning_content: activity.join("\n") } : {}) }, finish_reason: out.calls ? "tool_calls" : "stop" }],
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
        if (out.calls) chunk({ tool_calls: out.calls.map((c, index) => ({ index, ...c })) })
        chunk({}, out.calls ? "tool_calls" : "stop", { usage: out.usage })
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
