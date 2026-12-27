import { api } from "./http.mjs"
import { API, CHAT, PROVIDER_ID } from "./manifest.mjs"

// 读不到实时列表时的兜底，来自官方文档的免费模型。
export const DEFAULT_MODELS = [
  { id: "deepseek-v4-flash", free: true },
  { id: "deepseek-v4.1-flash", free: true },
]

export const bareModel = (id) => String(id ?? "").trim().replace(/^openhands-bridge\//, "").replace(/^openhands\//, "")

export function modelInfo({ id, free }, { tools = true } = {}) {
  return {
    id,
    name: free ? `${id}（免费）` : id,
    attachment: false,
    reasoning: true,
    temperature: false,
    // 客户端的工具会转给云端智能体，由客户端在本机执行。
    tool_call: tools,
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: 200000, output: 32000 },
    ...(free ? { cost: { input: 0, output: 0 } } : {}),
  }
}

export const catalog = (models, options) => Object.fromEntries(models.map((m) => [m.id, modelInfo(m, options)]))

// provider.models 钩子用的写法（OpenCode 内部形状）。
export const runtimeCatalog = (models, options) => Object.fromEntries(models.map((m) => {
  const info = modelInfo(m, options)
  const modes = { text: true, image: false, audio: false, video: false, pdf: false }
  return [m.id, {
    id: m.id,
    providerID: PROVIDER_ID,
    name: info.name,
    api: { id: m.id, url: `${API}/v1`, npm: CHAT },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: info.limit,
    capabilities: { temperature: false, reasoning: true, attachment: false, toolcall: info.tool_call, input: modes, output: modes, interleaved: false },
    release_date: "",
    variants: {},
  }]
}))

export async function liveModels(key, { freeOnly = false, signal, fetchImpl } = {}) {
  const found = new Map()
  let page
  for (let i = 0; i < 10; i++) {
    const res = await api("/api/v1/config/models/search", { key, query: { provider__eq: "openhands", limit: 100, page_id: page }, signal, fetchImpl })
    for (const m of res?.items ?? []) {
      const id = bareModel(m?.name)
      if (id && !m.hidden && (m.provider ?? "openhands") === "openhands") found.set(id, { id, free: m.free === true })
    }
    page = res?.next_page_id
    if (!page) break
  }
  const all = [...found.values()].sort((a, b) => Number(b.free) - Number(a.free))
  return freeOnly ? all.filter((m) => m.free) : all
}
