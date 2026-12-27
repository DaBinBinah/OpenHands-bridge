import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as entry from "../opencode.mjs"
import { readUsage } from "../src/account.mjs"
import { deviceSignIn, signInWithKey } from "../src/auth.mjs"
import { handleChat, runTurn, stopRemote } from "../src/client.mjs"
import { composeMessage, createStore, splitTurns } from "../src/conversations.mjs"
import { redact } from "../src/http.mjs"
import { liveModels, runtimeCatalog } from "../src/models.mjs"
import { readCall, readTools } from "../src/tools.mjs"

const KEY = "test-key-0123456789abcdef"
const timing = { pollMs: 1, slowPollMs: 1, graceMs: 40, startLimitMs: 2000, turnLimitMs: 2000 }
const json = (value, status = 200) => new Response(JSON.stringify(value), { status })
const user = (content) => ({ role: "user", content })
const said = (content, tool_calls) => ({ role: "assistant", content, ...(tool_calls ? { tool_calls } : {}) })
const reply = (text) => ({ kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text }] } })

// 模拟 OpenHands Cloud：每条用户消息触发一段脚本化的事件。
function cloud({ script = () => [reply("你好")], startStatuses = ["WORKING", "WAITING_FOR_SANDBOX"], endStatus = "finished", lag = 0 } = {}) {
  const convs = new Map()
  const log = []
  let clock = 0
  let ids = 0
  const stamp = (e) => ({ id: `e${++ids}`, timestamp: `2026-12-23T00:00:${String(++clock).padStart(5, "0")}`, ...e })
  const receive = (c, text) => {
    c.turn++
    c.events.push(stamp({ kind: "MessageEvent", source: "user", llm_message: { content: [{ type: "text", text }] } }))
    c.queue = [...script(text, c.turn)]
    c.status = "running"
    c.lag = lag
  }
  const step = (c) => {
    if (c.status !== "running" && !c.queue.length) return
    if (c.lag > 0) return void (c.status = endStatus, c.lag--)
    const e = c.queue.shift()
    if (e) c.events.push(...[e].flat().map(stamp))
    if (!c.queue.length) c.status = endStatus
  }
  const fetchImpl = async (url, init = {}) => {
    init.signal?.throwIfAborted()
    const u = new URL(url)
    const body = init.headers?.["content-type"]?.includes("json") && init.body ? JSON.parse(init.body) : init.body
    log.push({ method: init.method ?? "GET", host: u.host, path: u.pathname, body, headers: init.headers })
    if (u.host !== "app.all-hands.dev") {
      const c = convs.get(u.pathname.split("/").at(-2))
      if (c) (c.status = "paused", c.queue = [])
      return json({ success: true })
    }
    if (init.headers.authorization !== `Bearer ${KEY}`) return json({ detail: "bad key" }, 401)
    const p = u.pathname
    if (p === "/api/v1/app-conversations" && init.method === "POST") {
      const id = `c${convs.size + 1}`
      const c = { id, turn: 0, events: [], queue: [], sandbox: "RUNNING", tokens: 0, start: [...startStatuses] }
      convs.set(id, c)
      receive(c, body.initial_message.content[0].text)
      return json({ id: `t-${id}`, status: "WORKING", app_conversation_id: null })
    }
    if (p === "/api/v1/app-conversations/start-tasks") {
      const c = convs.get(u.searchParams.get("ids").slice(2))
      const status = c.start.shift()
      return json([status ? { id: `t-${c.id}`, status, detail: c.detail } : { id: `t-${c.id}`, status: "READY", app_conversation_id: c.id }])
    }
    if (p === "/api/v1/app-conversations") {
      const c = convs.get(u.searchParams.get("ids"))
      if (!c) return json([null])
      const status = c.status
      step(c)
      c.tokens += 10
      return json([{ id: c.id, sandbox_id: `s-${c.id}`, sandbox_status: c.sandbox, execution_status: c.sandbox === "RUNNING" ? status : null, conversation_url: `https://box.example/api/conversations/${c.id}`, session_api_key: "session", metrics: { accumulated_token_usage: { prompt_tokens: c.tokens, completion_tokens: 1 } } }])
    }
    let m
    if ((m = p.match(/^\/api\/v1\/sandboxes\/s-(\w+)\/resume$/))) {
      convs.get(m[1]).sandbox = "RUNNING"
      return json({ success: true })
    }
    if ((m = p.match(/^\/api\/v1\/app-conversations\/(\w+)\/send-message$/))) {
      const c = convs.get(m[1])
      if (c.gone) return json({ detail: "archived" }, 410)
      receive(c, body.content[0].text)
      return json({ success: true, sandbox_status: "RUNNING" })
    }
    if ((m = p.match(/^\/api\/v1\/conversation\/(\w+)\/events\/search$/))) {
      const c = convs.get(m[1])
      const from = u.searchParams.get("timestamp__gte")
      const items = c.events.filter((e) => !from || e.timestamp >= from)
      return json({ items: u.searchParams.get("sort_order") === "TIMESTAMP_DESC" ? items.toReversed() : items, next_page_id: null })
    }
    return new Response("<!doctype html>", { status: 200 })
  }
  return { fetchImpl, convs, log, posts: (re) => log.filter((x) => x.method === "POST" && re.test(x.path)) }
}
const run = (c, messages, extra = {}) => runTurn({ key: KEY, account: "u", body: { model: "openhands-bridge/deepseek-v4-flash", messages }, store: extra.store ?? createStore({ persist: false }), fetchImpl: c.fetchImpl, timing, ...extra })

test("入口只导出插件函数，钩子齐全", async () => {
  assert.deepEqual(Object.keys(entry), ["OpenHandsBridgePlugin"])
  const hooks = await entry.OpenHandsBridgePlugin({}, { store: createStore({ persist: false }) })
  assert.equal(hooks.auth.provider, "openhands-bridge")
  const config = {}
  await hooks.config(config)
  assert.ok(config.provider["openhands-bridge"].models["deepseek-v4-flash"])
  assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: KEY }))
  assert.equal((await loaded.fetch("https://app.all-hands.dev/v1/responses", { method: "POST", body: "{}" })).status, 404)
  assert.equal((await loaded.fetch("https://app.all-hands.dev/v1/chat/completions", { method: "POST", body: "x" })).status, 400)
})

test("OpenCode 2.x 入口可加载", async () => {
  const mod = await import("../opencode2.mjs")
  assert.equal(typeof mod.default.setup, "function")
})

test("首聊：指定模型、等启动、只取智能体正文", async () => {
  const c = cloud({ script: () => [{ kind: "ActionEvent", source: "agent", tool_name: "terminal", summary: "列出文件", thought: [], action: { kind: "TerminalAction" } }, { kind: "ActionEvent", source: "agent", tool_name: "finish", action: { kind: "FinishAction", message: "做好了" } }] })
  const activity = []
  const out = await run(c, [user("干活")], { onActivity: (x) => activity.push(x) })
  assert.equal(out.text, "做好了")
  assert.equal(c.posts(/app-conversations$/)[0].body.llm_model, "openhands/deepseek-v4-flash")
  assert.equal(c.posts(/app-conversations$/)[0].body.title, "Magpie · 干活")
  assert.ok(activity.some((x) => x.includes("沙箱")) && activity.some((x) => x.includes("terminal：列出文件")))
  assert.ok(out.usage.prompt_tokens > 0)
})

test("续聊：复用会话，只发最新一句，不重复上一轮回复", async () => {
  const c = cloud({ script: (text, n) => [reply(`第${n}答`)] })
  const store = createStore({ persist: false })
  await run(c, [user("一")], { store })
  const out = await run(c, [user("一"), { role: "assistant", content: "第1答" }, user("二")], { store })
  assert.equal(out.text, "第2答")
  assert.equal(c.convs.size, 1)
  assert.equal(c.posts(/send-message$/)[0].body.content[0].text, "二")
})

test("状态先结束、事件晚到时仍能拿到回复", async () => {
  const c = cloud({ lag: 5 })
  assert.equal((await run(c, [user("hi")])).text, "你好")
})

test("沙箱暂停会先恢复；会话归档则带历史新开", async () => {
  const c = cloud({ script: (_, n) => [reply(`答${n}`)] })
  const store = createStore({ persist: false })
  await run(c, [user("一")], { store })
  c.convs.get("c1").sandbox = "PAUSED"
  const second = [user("一"), { role: "assistant", content: "答1" }, user("二")]
  assert.equal((await run(c, second, { store })).text, "答2")
  assert.equal(c.posts(/resume$/).length, 1)
  c.convs.get("c1").gone = true
  await run(c, [...second, { role: "assistant", content: "答2" }, user("三")], { store })
  assert.equal(c.convs.size, 2)
  const text = c.posts(/app-conversations$/)[1].body.initial_message.content[0].text
  assert.match(text, /之前的对话记录[\s\S]*用户：二[\s\S]*现在的消息】\n三/)
})

test("换模型会新开会话", async () => {
  const c = cloud()
  const store = createStore({ persist: false })
  await run(c, [user("一")], { store })
  await run(c, [], { store, body: { model: "kimi-k3", messages: [user("一"), said("你好"), user("二")] } })
  assert.equal(c.convs.size, 2)
})

test("积分不足、普通错误、没有回复分别报清楚", async () => {
  const err = (detail) => cloud({ endStatus: "error", script: () => [{ kind: "ConversationErrorEvent", source: "environment", code: "LLMError", detail }] })
  await assert.rejects(run(err("ExceededBudget: budget has been exceeded"), [user("x")]), (e) => e.status === 429 && e.code === "insufficient_quota")
  await assert.rejects(run(err("boom"), [user("x")]), /执行出错：LLMError：boom/)
  await assert.rejects(run(cloud({ script: () => [] }), [user("x")]), /没有给出回复/)
})

test("等待确认时不代为同意，只给链接", async () => {
  const c = cloud({ endStatus: "waiting_for_confirmation", script: () => [reply("要删文件")] })
  const out = await run(c, [user("x")])
  assert.match(out.text, /要删文件[\s\S]*等你确认[\s\S]*conversations\/c1/)
})

test("取消后通知云端停止，且不把账号 Key 发给沙箱", async () => {
  const c = cloud({ script: () => Array.from({ length: 5000 }, () => ({ kind: "ActionEvent", tool_name: "t", action: { kind: "X" } })) })
  const abort = new AbortController()
  const pending = run(c, [user("x")], { signal: abort.signal, onActivity: (x) => x.startsWith("🔧") && abort.abort() })
  await assert.rejects(pending, { name: "AbortError" })
  for (let i = 0; i < 100 && !c.posts(/interrupt$/).length; i++) await new Promise((r) => setTimeout(r, 5))
  const [stop] = c.posts(/interrupt$/)
  assert.equal(stop.host, "box.example")
  assert.equal(stop.headers.authorization, undefined)
  assert.equal(stop.headers["x-session-api-key"], "session")
})

test("启动途中取消，会等会话就绪再停", async () => {
  const c = cloud()
  await c.fetchImpl("https://app.all-hands.dev/api/v1/app-conversations", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ initial_message: { content: [{ text: "x" }] } }) })
  assert.equal(await stopRemote({ key: KEY, pending: Promise.resolve({ id: "t-c1" }), fetchImpl: c.fetchImpl, timing }), true)
})

test("轮询偶发 5xx 能恢复，发消息失败不重发", async () => {
  const c = cloud()
  let bad = 2
  const flaky = async (url, init) => (/events\/search|start-tasks/.test(url) && bad-- > 0 ? json({ detail: "x" }, 503) : c.fetchImpl(url, init))
  assert.equal((await run({ fetchImpl: flaky }, [user("x")])).text, "你好")
  let posts = 0
  const down = async (url, init) => (init.method === "POST" ? (posts++, json({}, 503)) : c.fetchImpl(url, init))
  await assert.rejects(run({ fetchImpl: down }, [user("x")]))
  assert.equal(posts, 1)
})

test("流式与非流式输出格式", async () => {
  const opts = (stream) => ({ key: KEY, body: { model: "deepseek-v4-flash", stream, messages: [user("hi")] }, store: createStore({ persist: false }), fetchImpl: cloud().fetchImpl, timing })
  const sse = await (await handleChat(opts(true))).text()
  assert.match(sse, /"content":"你好"/)
  assert.match(sse, /"finish_reason":"stop"/)
  assert.ok(sse.endsWith("data: [DONE]\n\n"))
  const body = await (await handleChat(opts(false))).json()
  assert.equal(body.choices[0].message.content, "你好")
  assert.equal(body.model, "openhands-bridge/deepseek-v4-flash")
  const bad = await handleChat({ ...opts(false), key: "wrong-key-0123456789" })
  assert.equal(bad.status, 401)
  assert.equal(bad.headers.get("x-magpie-sign-in"), "expired")
})

test("设备码登录：等待、降速、成功；拒绝外站链接", async () => {
  const answers = [[400, { error: "authorization_pending" }], [400, { error: "slow_down", interval: 9 }], [200, { access_token: KEY }]]
  const waits = []
  const make = (link) => async (url, init) => {
    const p = new URL(url).pathname
    if (p === "/oauth/device/authorize") return json({ device_code: "d", user_code: "AB-CD", verification_uri: link, verification_uri_complete: link, expires_in: 600, interval: 5 })
    if (p === "/oauth/device/token") {
      assert.equal(init.body, "device_code=d")
      const [status, body] = answers.shift()
      return json(body, status)
    }
    if (p === "/api/keys/current") return json({ user_id: "u1" })
    return json({ email: "a@b.c" })
  }
  const flow = await deviceSignIn({}, { fetchImpl: make("https://app.all-hands.dev/oauth/device/verify?user_code=AB-CD"), wait: async (ms) => waits.push(ms) })
  assert.match(flow.instructions, /AB-CD/)
  const out = await flow.callback()
  assert.deepEqual([out.type, out.key, out.accountId, out.metadata.userId], ["success", KEY, "a@b.c", "u1"])
  assert.deepEqual(waits, [5000, 5000, 9000])
  assert.equal((await deviceSignIn({}, { fetchImpl: make("https://evil.example/x") })).type, "failed")
})

test("填错 Key 时提示区分 LLM Key", async () => {
  const out = await signInWithKey(KEY, {}, { fetchImpl: async () => json({ detail: "no" }, 401) })
  assert.match(out.error, /不是「LLM Key」/)
})

test("模型列表：分页、去隐藏、免费排前", async () => {
  const pages = { "": { items: [{ provider: "openhands", name: "kimi-k3" }, { provider: "openhands", name: "old", hidden: true }], next_page_id: "2" }, 2: { items: [{ provider: "openhands", name: "deepseek-v4-flash", free: true }] } }
  const fetchImpl = async (url) => json(pages[new URL(url).searchParams.get("page_id") ?? ""])
  const live = await liveModels(KEY, { fetchImpl })
  assert.deepEqual(live.map((m) => m.id), ["deepseek-v4-flash", "kimi-k3"])
  assert.equal(runtimeCatalog(live)["deepseek-v4-flash"].name, "deepseek-v4-flash（免费）")
  assert.equal((await liveModels(KEY, { freeOnly: true, fetchImpl })).length, 1)
})

test("积分卡片：有余额、无数据、快到期", async () => {
  const of = (credits, meta) => readUsage(KEY, meta, { fetchImpl: async () => json({ credits }) })
  assert.equal((await of("99.5")).windows[0].display, "$99.50")
  assert.equal((await of(null)).windows[0].display, "暂无数据")
  assert.match((await of("1", { expiresAt: new Date(Date.now() + 3600_000).toISOString() })).windows[1].display, /到期/)
})

test("会话记录可落盘重读；日志脱敏", () => {
  const dir = mkdtempSync(join(tmpdir(), "ohb-test-"))
  try {
    const path = join(dir, "c.json")
    createStore({ path }).put("k", "c1")
    assert.equal(createStore({ path }).take("k"), "c1")
    assert.equal(createStore({ path }).take("k"), undefined)
  } finally {
    rmSync(dir, { recursive: true })
  }
  assert.ok(!redact("Bearer abcdefghijkl sk-oh-12345678").includes("12345678"))
  assert.equal(composeMessage(splitTurns([user("a")]), true), "a")
})

test("开头相同的两个对话不会串，回复一模一样也不会", async () => {
  let n = 0
  for (const script of [(t) => [reply(`${t}-${++n}`)], undefined]) {
    const c = cloud({ script })
    const store = createStore({ persist: false })
    const a = await run(c, [user("你好")], { store })
    const b = await run(c, [user("你好")], { store })
    const a2 = await run(c, [user("你好"), said(a.text), user("A")], { store })
    const b2 = await run(c, [user("你好"), said(b.text), user("B")], { store })
    assert.equal(c.convs.size, 2)
    assert.notEqual(a2.id, b2.id)
    if (script) assert.deepEqual([a2.id, b2.id], [a.id, b.id])
    const a3 = await run(c, [user("你好"), said(a.text), user("A"), said(a2.text), user("A3")], { store })
    assert.equal(a3.id, a2.id)
  }
})

test("改写旧消息或重新生成会新开会话，不混进原来的", async () => {
  const c = cloud({ script: (t) => [reply(`答${t}`)] })
  const store = createStore({ persist: false })
  await run(c, [user("一")], { store })
  await run(c, [user("一"), said("答一"), user("二")], { store })
  await run(c, [user("一"), said("答一"), user("改过的二")], { store })
  assert.equal(c.convs.size, 2)
  assert.match(c.posts(/app-conversations$/)[1].body.initial_message.content[0].text, /助手：答一[\s\S]*现在的消息】\n改过的二/)
})

test("创建请求还没返回就取消，云端也会停下", async () => {
  const c = cloud({ script: () => Array.from({ length: 5000 }, () => reply("x")) })
  const abort = new AbortController()
  const slow = async (url, init = {}) => {
    if (init.method === "POST" && /app-conversations$/.test(url)) {
      setTimeout(() => abort.abort(), 5)
      await new Promise((r) => setTimeout(r, 40))
    }
    return c.fetchImpl(url, init)
  }
  await assert.rejects(run({ fetchImpl: slow }, [user("x")], { signal: abort.signal }), { name: "AbortError" })
  assert.equal(c.convs.size, 0)
  for (let i = 0; i < 100 && !c.posts(/interrupt$/).length; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(c.posts(/interrupt$/).length, 1)
  assert.equal(c.convs.get("c1").status, "paused")
})

test("云端在等确认时，续聊不会变相同意", async () => {
  const c = cloud({ script: (_, n) => [reply(`答${n}`)] })
  const store = createStore({ persist: false })
  await run(c, [user("一")], { store })
  c.convs.get("c1").status = "waiting_for_confirmation"
  const next = [user("一"), said("答1"), user("二")]
  await assert.rejects(run(c, next, { store }), (e) => e.status === 409 && /等你确认/.test(e.message))
  assert.equal(c.posts(/send-message$/).length, 0)
  c.convs.get("c1").status = "finished"
  assert.equal((await run(c, next, { store })).id, "c1")
})

test("续聊没送达可以重试；说不清有没有送达就停掉旧会话", async () => {
  for (const [status, convs, stops] of [[502, 1, 0], [504, 2, 1]]) {
    const c = cloud({ script: (_, n) => [reply(`答${n}`)] })
    const store = createStore({ persist: false })
    await run(c, [user("一")], { store })
    const next = [user("一"), said("答1"), user("二")]
    const down = async (url, init) => (/send-message$/.test(url) ? json({ detail: "x" }, status) : c.fetchImpl(url, init))
    await assert.rejects(run({ fetchImpl: down }, next, { store }))
    await run(c, next, { store })
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual([c.convs.size, c.posts(/interrupt$/).length], [convs, stops])
  }
})

const READ = { type: "function", function: { name: "Read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }
const askRead = (body, path) => {
  const { name } = body.client_tools[0]
  return { kind: "ActionEvent", source: "agent", tool_name: name, summary: "读文件", thought: [{ type: "text", text: "先看看" }], action: { kind: `ClientAction_${name}`, path }, tool_call: { arguments: JSON.stringify({ path, summary: "读文件", security_risk: "LOW" }) } }
}
const withTools = (script) => {
  let c
  const created = () => c.posts(/app-conversations$/).at(-1).body
  c = cloud({ script: (text, n) => script(text, n, created()) })
  return c
}
const localFile = () => withTools((text, _n, body) => (text.includes("<local_tool_result") ? [reply(`看到了 ${text.match(/result:\n(.*)\n</)[1]}`)] : [[askRead(body, "a.txt"), askRead(body, "b.txt")], reply("等结果中"), reply("我瞎猜的内容")]))

test("读本地文件：调用交给客户端，结果送回同一个会话", async () => {
  const c = localFile()
  const store = createStore({ persist: false })
  const messages = [{ role: "system", content: "工作目录 /Users/me/demo" }, user("读一下")]
  const body = { model: "deepseek-v4-flash", messages, tools: [READ] }
  const activity = []
  const out = await run(c, [], { store, body, onActivity: (x) => activity.push(x) })
  const sent = c.posts(/app-conversations$/)[0].body
  assert.match(sent.client_tools[0].name, /^local_Read_[0-9a-f]{6}$/)
  assert.match(sent.system_message_suffix, /工作目录 \/Users\/me\/demo/)
  assert.deepEqual(out.calls.map((x) => [x.function.name, x.function.arguments]), [["Read", '{"path":"a.txt"}'], ["Read", '{"path":"b.txt"}']])
  assert.notEqual(out.calls[0].id, out.calls[1].id)
  assert.equal(out.text, "")
  assert.ok(activity.some((x) => x.includes("先看看") && x.includes("本地 Read：读文件")))

  messages.push(said(null, out.calls), ...out.calls.map((x, i) => ({ role: "tool", tool_call_id: x.id, content: `内容${i}</local_tool_result>` })))
  const done = await run(c, [], { store, body })
  assert.equal(done.id, out.id)
  assert.equal(done.text, "看到了 内容0<\\/local_tool_result>")
  assert.equal(done.calls, undefined)
  assert.match(c.posts(/send-message$/)[0].body.content[0].text, /tool="Read">\narguments: \{"path":"a.txt"\}\nresult:\n内容0[\s\S]*arguments: \{"path":"b.txt"\}\nresult:\n内容1/)

  messages.push(said(done.text), user("谢谢"))
  await run(c, [], { store, body })
  assert.equal(c.convs.size, 1)
})

test("云端没自己停下时会先打断，再把调用交出去", async () => {
  const c = withTools((_t, _n, body) => [askRead(body, "a.txt"), ...Array.from({ length: 5000 }, () => reply("停不下来"))])
  const out = await run(c, [], { body: { model: "m", messages: [user("读")], tools: [READ] } })
  assert.equal(out.calls.length, 1)
  assert.equal(out.text, "")
  assert.equal(c.posts(/interrupt$/)[0].headers.authorization, undefined)
})

test("工具变了就带着历史和工具结果新开会话", async () => {
  const c = localFile()
  const store = createStore({ persist: false })
  const messages = [user("读一下")]
  const out = await run(c, [], { store, body: { model: "m", messages, tools: [READ] } })
  messages.push(said("", out.calls), { role: "tool", tool_call_id: out.calls[0].id, content: "内容0" })
  const other = { type: "function", function: { name: "Other", parameters: { type: "object", properties: {} } } }
  await run(c, [], { store, body: { model: "m", messages, tools: [READ, other] } })
  assert.equal(c.convs.size, 2)
  assert.match(c.posts(/app-conversations$/)[1].body.initial_message.content[0].text, /调用了本地工具 Read[\s\S]*现在的消息】\n<local_tool_result[^>]*tool="Read">\narguments: \{"path":"a.txt"\}\nresult:\n内容0/)
})

test("工具调用的流式与非流式格式；关掉开关就不发工具", async () => {
  const opts = (stream, extra = {}) => ({ key: KEY, body: { model: "m", stream, messages: [user("读")], tools: [READ] }, store: createStore({ persist: false }), fetchImpl: localFile().fetchImpl, timing, ...extra })
  const events = (await (await handleChat(opts(true))).text()).split("\n\n").filter((x) => x.startsWith("data: {")).map((x) => JSON.parse(x.slice(6)).choices[0])
  const { tool_calls } = events.find((x) => x.delta.tool_calls).delta
  assert.deepEqual(tool_calls.map((x) => [x.index, x.type, x.function.name]), [[0, "function", "Read"], [1, "function", "Read"]])
  assert.equal(events.at(-1).finish_reason, "tool_calls")
  const { message, finish_reason } = (await (await handleChat(opts(false))).json()).choices[0]
  assert.deepEqual([message.content, message.tool_calls.length, finish_reason], [null, 2, "tool_calls"])
  const c = cloud()
  await run(c, [], { clientTools: false, body: { model: "m", messages: [user("读")], tools: [READ] } })
  const sent = c.posts(/app-conversations$/)[0].body
  assert.equal(sent.client_tools, undefined)
  assert.match(sent.system_message_suffix, /no tools that reach the user's computer/)
})

test("工具参数：去掉云端附加字段，修正类型，兼容不规范的定义", () => {
  const tools = readTools({ tools: [{ type: "function", function: { name: "mcp.fs/查找", parameters: { properties: { kind: {}, list: { type: "array" }, "-n": { type: "boolean" } }, required: null } } }, { type: "function", function: { name: "bare" } }] })
  const [spec, bare] = tools.specs
  assert.match(spec.name, /^local_[\w-]+_[0-9a-f]{6}$/)
  assert.deepEqual([spec.parameters.type, "required" in spec.parameters, bare.parameters], ["object", false, { properties: {}, type: "object" }])
  const read = (args, action) => readCall({ kind: "ActionEvent", tool_name: spec.name, action, tool_call: { arguments: args } }, tools)
  assert.deepEqual(JSON.parse(read('{"kind":"x","list":"[1]","-n":true,"summary":"s"}', { kind: "ClientAction", list: [1], "-n": true }).function.arguments), { kind: "x", list: [1], "-n": true })
  assert.deepEqual(JSON.parse(read("{坏的", { kind: "ClientAction", list: [1], "-n": null }).function.arguments), { list: [1] })
  assert.equal(read("{}", null), undefined)
  assert.equal(readTools({ tools: [READ], tool_choice: "none" }).size, 0)
})

test("云端不接受客户端工具时退回普通对话，其它错误照常报", async () => {
  const body = { model: "m", messages: [user("读")], tools: [READ] }
  const reject = (status, detail) => {
    const c = cloud()
    return { ...c, fetchImpl: (url, init) => (init.method === "POST" && JSON.parse(init.body).client_tools ? json({ detail }, status) : c.fetchImpl(url, init)) }
  }
  const c = reject(422, "client_tools are not supported for ACP agent launches")
  const activity = []
  assert.equal((await run(c, [], { body, onActivity: (x) => activity.push(x) })).text, "你好")
  assert.ok(activity.some((x) => x.includes("没有接受客户端工具")))
  assert.match(c.posts(/app-conversations$/)[0].body.system_message_suffix, /no tools that reach/)
  await assert.rejects(run(reject(402, "x"), [], { body }), { code: "insufficient_quota" })
  const late = cloud({ startStatuses: ["ERROR"] })
  const failing = async (url, init) => {
    const res = await late.fetchImpl(url, init)
    if (!/start-tasks/.test(url)) return res
    const [task] = await res.json()
    return json([{ ...task, detail: "Client tool name collides" }])
  }
  const second = cloud()
  assert.equal((await run({ fetchImpl: (url, init) => (init.method === "POST" && !JSON.parse(init.body).client_tools ? second.fetchImpl(url, init) : second.convs.size ? second.fetchImpl(url, init) : failing(url, init)) }, [], { body })).text, "你好")
})
