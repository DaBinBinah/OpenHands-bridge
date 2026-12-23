import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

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

const turnsOf = (messages) =>
  (Array.isArray(messages) ? messages : []).map((m) => ({ role: m?.role, text: textOf(m?.content).trim() })).filter((t) => t.text)

export const userTexts = (messages) => turnsOf(messages).filter((t) => t.role === "user").map((t) => t.text)
export const systemText = (messages) =>
  turnsOf(messages).filter((t) => t.role === "system" || t.role === "developer").map((t) => t.text).join("\n\n")

// 用「账号 + 模型 + 到目前为止的用户消息」认出同一个对话；助手的文字客户端可能改写，不参与。
export function conversationKey(account, model, texts) {
  return createHash("sha256").update(JSON.stringify([account, model, texts])).digest("hex").slice(0, 32)
}

export function titleOf(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim()
  return `Magpie · ${[...flat].slice(0, 30).join("")}${[...flat].length > 30 ? "…" : ""}`
}

// 云端会话自己记得上文，续聊只发最新一句；新会话若带着历史，就附上文字记录。
export function composeMessage(messages, fresh) {
  const turns = turnsOf(messages).filter((t) => t.role === "user" || t.role === "assistant")
  const last = turns.findLastIndex((t) => t.role === "user")
  if (last < 0) return ""
  if (!fresh || last === 0) return turns[last].text
  let history = turns.slice(0, last).map((t) => `${t.role === "user" ? "用户" : "助手"}：${t.text}`).join("\n\n")
  if (history.length > TRANSCRIPT_LIMIT) history = `…${history.slice(-TRANSCRIPT_LIMIT)}`
  return `【之前的对话记录】\n${history}\n\n【现在的消息】\n${turns[last].text}`
}

export function createStore({ path = join(homedir(), ".config", "openhands-bridge", "conversations.json"), persist = true } = {}) {
  let entries
  const load = () => {
    if (entries) return entries
    entries = new Map()
    if (persist) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(readFileSync(path, "utf8")).entries ?? {})) if (typeof v === "string") entries.set(k, v)
      } catch {}
    }
    return entries
  }
  return {
    get: (key) => load().get(key),
    set(key, id) {
      const map = load()
      map.delete(key)
      map.set(key, id)
      while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value)
      if (!persist) return
      try {
        mkdirSync(dirname(path), { recursive: true })
        const tmp = `${path}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify({ version: 1, entries: Object.fromEntries(map) }), { mode: 0o600 })
        renameSync(tmp, path)
      } catch {}
    },
  }
}
