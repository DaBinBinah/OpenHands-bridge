import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { resultBlock } from "./tools.mjs"

const MAX_ENTRIES = 400
const TRANSCRIPT_LIMIT = 24_000

function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((p) => (typeof p === "string" ? p : p?.type === "text" || p?.type === "input_text" ? p.text ?? "" : /image/.test(p?.type ?? "") ? "[图片]" : ""))
    .filter(Boolean)
    .join("\n")
}

const callsOf = (m) => (m?.role === "assistant" && Array.isArray(m.tool_calls) ? m.tool_calls : [])
const turnsOf = (messages) => {
  const made = new Map()
  return (Array.isArray(messages) ? messages : [])
    .map((m) => {
      const calls = callsOf(m)
      for (const c of calls) made.set(c.id, c.function)
      return { role: m?.role, text: textOf(m?.content).trim(), calls, call: made.get(m?.tool_call_id) }
    })
    .filter((t) => t.text || t.calls.length || t.role === "tool")
}

export const systemText = (messages) =>
  turnsOf(messages).filter((t) => t.role === "system" || t.role === "developer").map((t) => t.text).join("\n\n")

// 把对话切成两段：云端已经知道的，和这次要发过去的。
export function splitTurns(messages) {
  const turns = turnsOf(messages).filter((t) => ["user", "assistant", "tool"].includes(t.role))
  const end = turns.findLastIndex((t) => t.role !== "assistant") + 1
  const start = turns.slice(0, end).findLastIndex((t) => t.role === "assistant") + 1
  return { known: turns.slice(0, start), fresh: turns.slice(start, end) }
}

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32)
// 有些客户端会改动空白，或把思考内容并进正文，比对前先去掉。
const essence = (text) => String(text ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/\s+/g, "")

// 一个云端会话停在哪一步：等工具结果时看调用编号，否则看「用户说过的话 + 最后一条回复」。
// 只看用户说过的话会把两个开头相同的对话认错。
export function stateKey(scope, { users, reply, callIds }) {
  return callIds?.length ? hash([scope, "calls", [...callIds].sort()]) : hash([scope, users.map(essence), essence(reply)])
}

export function stateOf(scope, known) {
  const last = known.at(-1)
  if (!last) return undefined
  return stateKey(scope, { users: usersOf(known), reply: last.text, callIds: last.calls.map((c) => c.id) })
}

export const usersOf = (turns) => turns.filter((t) => t.role === "user").map((t) => t.text)

export function titleOf(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim()
  return `Magpie · ${[...flat].slice(0, 30).join("")}${[...flat].length > 30 ? "…" : ""}`
}

const say = (turns) => turns.map((t) => (t.role === "tool" ? resultBlock(t) : t.text)).join("\n\n")
const record = (t) => {
  if (t.role === "tool") return `本地工具结果：\n${resultBlock(t)}`
  const calls = t.calls.map((c) => `（调用了本地工具 ${c.function?.name}：${c.function?.arguments ?? ""}）`)
  return `${t.role === "user" ? "用户" : "助手"}：${[t.text, ...calls].filter(Boolean).join("\n")}`
}

// 云端会话自己记得上文，续聊只发新内容；新会话若带着历史，就附上文字记录。
export function composeMessage({ known, fresh }, isNew) {
  if (!isNew || !known.length) return say(fresh)
  let history = known.map(record).join("\n\n")
  if (history.length > TRANSCRIPT_LIMIT) history = `…${history.slice(-TRANSCRIPT_LIMIT)}`
  return `【之前的对话记录】\n${history}\n\n【现在的消息】\n${say(fresh)}`
}

// 记住「哪个云端会话停在哪一步」。一个会话只会停在一个地方，续聊时取走、说完再放回，
// 这样两个对话、重新生成、改写旧消息都不会混进同一个云端会话。
export function createStore({ path = join(homedir(), ".config", "openhands-bridge", "conversations.json"), persist = true } = {}) {
  let entries = new Map()
  let durable = persist
  // 每次都重读文件：Magpie 和 OpenCode 可能同时在用。
  const load = () => {
    if (!durable) return
    try {
      const saved = JSON.parse(readFileSync(path, "utf8"))
      if (saved.version === 2) entries = new Map(Object.entries(saved.entries).filter(([, ids]) => Array.isArray(ids)))
    } catch {}
  }
  const save = () => {
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value)
    if (!durable) return
    try {
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 2, entries: Object.fromEntries(entries) }), { mode: 0o600 })
      renameSync(tmp, path)
    } catch {
      durable = false
    }
  }
  return {
    take(key) {
      load()
      const ids = entries.get(key)
      if (!ids?.length) return undefined
      const id = ids.at(-1)
      if (ids.length > 1) entries.set(key, ids.slice(0, -1))
      else entries.delete(key)
      save()
      return id
    },
    put(key, id) {
      load()
      const ids = (entries.get(key) ?? []).filter((x) => x !== id)
      entries.delete(key)
      entries.set(key, [...ids, id])
      save()
    },
  }
}
