import { readFileSync } from "node:fs"

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

export const PLUGIN_VERSION = manifest.version
export const PROVIDER_ID = "openhands-bridge"
export const PROVIDER_NAME = "OpenHands-bridge"

export const API = "https://app.all-hands.dev"
export const WEBSITE = API
export const KEYS_URL = `${API}/settings/api-keys`
export const BILLING_URL = `${API}/settings/billing`
export const CHAT = "@ai-sdk/openai-compatible"
// 每个新对话会占用一个云端沙箱，并发不宜高。
export const MAX_CONCURRENCY = 2

export const conversationUrl = (id) => `${API}/conversations/${encodeURIComponent(id)}`

// OpenHands 官网图标（商标归 All Hands AI 所有）。
export const PROVIDER_ICON = `data:image/svg+xml;base64,${readFileSync(new URL("../icon.svg", import.meta.url)).toString("base64")}`

export const PROVIDER_OPTIONS = [
  {
    key: "free_only",
    label: "只显示免费模型",
    description: "只列出 OpenHands 标记为免费的模型；关闭后也列出会消耗账号积分的模型",
    default: false,
  },
  {
    key: "show_activity",
    label: "显示执行过程",
    description: "把云端启动进度、思考和工具执行摘要作为思考内容输出",
    default: true,
  },
  {
    key: "include_system",
    label: "转发系统提示词",
    description: "普通对话也附带客户端的系统提示词，默认不发。用到客户端工具时一定会附带，因为工作目录和工具用法写在里面",
    default: false,
  },
  {
    key: "client_tools",
    label: "允许使用客户端工具",
    description: "让云端智能体通过你的客户端读写本地文件、使用 MCP 等工具，由客户端在本机执行，读到的内容会发给 OpenHands。关闭后只在云端沙箱里工作",
    default: true,
  },
]
