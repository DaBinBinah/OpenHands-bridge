import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as entry from "../opencode.mjs"
import { readUsage } from "../src/account.mjs"
import { deviceSignIn, signInWithKey } from "../src/auth.mjs"
import { handleChat, runTurn, stopRemote } from "../src/client.mjs"
import { composeMessage, createStore } from "../src/conversations.mjs"
import { redact } from "../src/http.mjs"
import { liveModels, runtimeCatalog } from "../src/models.mjs"

const KEY = "test-key-0123456789abcdef"
const timing = { pollMs: 1, slowPollMs: 1, graceMs: 40, startLimitMs: 2000, turnLimitMs: 2000 }
const json = (value, status = 200) => new Response(JSON.stringify(value), { status })
const user = (content) => ({ role: "user", content })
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
    c.queue = script(text, c.turn).map((e) => ({ ...e }))
    c.status = "running"
    c.lag = lag
  }
  const step = (c) => {
    if (c.status !== "running" && !c.queue.length) return
    if (c.lag > 0) return void (c.status = endStatus, c.lag--)
    const e = c.queue.shift()
    if (e) c.events.push(stamp(e))
    if (!c.queue.length) c.status = endStatus
  }
  const fetchImpl = async (url, init = {}) => {
    init.signal?.throwIfAborted()
    const u = new URL(url)
    const body = init.headers?.["content-type"]?.includes("json") && init.body ? JSON.parse(init.body) : init.body
    log.push({ method: init.method ?? "GET", host: u.host, path: u.pathname, body, headers: init.headers })
    if (u.host !== "app.all-hands.dev") return json({ success: true })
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
  await run(c, [user("一"), user("二")], { store, body: { model: "kimi-k3", messages: [user("一"), user("二")] } })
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
  assert.equal(await stopRemote({ key: KEY, taskId: "t-c1", fetchImpl: c.fetchImpl, timing }), true)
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
    createStore({ path }).set("k", "c1")
    assert.equal(createStore({ path }).get("k"), "c1")
  } finally {
    rmSync(dir, { recursive: true })
  }
  assert.ok(!redact("Bearer abcdefghijkl sk-oh-12345678").includes("12345678"))
  assert.equal(composeMessage([user("a")], true), "a")
})
