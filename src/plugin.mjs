import { readUsage } from "./account.mjs"
import { checkKey, deviceSignIn, signInWithKey } from "./auth.mjs"
import { handleChat } from "./client.mjs"
import { createStore } from "./conversations.mjs"
import { errorResponse, fail } from "./http.mjs"
import { API, BILLING_URL, CHAT, KEYS_URL, MAX_CONCURRENCY, PROVIDER_ICON, PROVIDER_ID, PROVIDER_NAME, PROVIDER_OPTIONS, WEBSITE } from "./manifest.mjs"
import { catalog, DEFAULT_MODELS, liveModels, runtimeCatalog } from "./models.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")
const signedIn = (auth) => auth?.type === "api" && !!auth.key

export async function OpenHandsBridgePlugin({ magpie } = {}, pluginOptions = {}) {
  const option = (key) => {
    const fallback = PROVIDER_OPTIONS.find((o) => o.key === key)?.default ?? false
    if (typeof pluginOptions?.[key] === "boolean") return pluginOptions[key]
    try {
      return Boolean(magpie?.option?.(PROVIDER_ID, key) ?? fallback)
    } catch {
      return fallback
    }
  }
  const store = pluginOptions?.store ?? createStore()
  const actions = magpie?.cardActions
    ? [
        { id: "billing", label: "Billing", labels: { zh: "账单", "zh-TW": "帳單" } },
        { id: "conversations", label: "Open OpenHands", labels: { zh: "打开 OpenHands", "zh-TW": "開啟 OpenHands" } },
      ]
    : undefined

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: PROVIDER_ICON,
      keysUrl: KEYS_URL,
      maxConcurrency: MAX_CONCURRENCY,
      options: PROVIDER_OPTIONS,
      methods: [
        { type: "oauth", label: "浏览器登录（推荐）", labels: { en: "Browser sign-in (recommended)" }, authorize: (inputs) => deviceSignIn(inputs) },
        {
          type: "api",
          label: "OpenHands API Key",
          placeholder: "sk-…",
          prompts: [{ type: "password", key: "apiKey", message: `OpenHands API Key（在 ${KEYS_URL} 点 Create API Key，不是 LLM Key）`, placeholder: "sk-…", validate: checkKey }],
          authorize: (inputs) => signInWithKey(typeof inputs === "string" ? inputs : inputs?.apiKey ?? inputs?.key, { authMethod: "key" }),
        },
      ],

      async loader(getAuth) {
        if (!signedIn(await getAuth())) return {}
        return {
          baseURL: `${API}/v1`,
          apiKey: "",
          async fetch(input, init = {}) {
            const auth = await getAuth()
            if (!signedIn(auth)) return errorResponse(fail(401, "OpenHands-bridge 还没有登录", { signIn: "expired" }))
            const request = input instanceof Request ? input : new Request(input, init)
            if (!/\/chat\/completions\/?$/.test(new URL(request.url).pathname)) return errorResponse(fail(404, "OpenHands-bridge 只支持 /chat/completions"))
            let body
            try {
              body = await request.json()
            } catch {
              return errorResponse(fail(400, "请求内容不是有效的 JSON", { type: "invalid_request_error" }))
            }
            return handleChat({
              key: auth.key,
              account: auth.metadata?.userId ?? auth.key,
              body,
              store,
              signal: init.signal ?? request.signal,
              showActivity: option("show_activity"),
              includeSystem: option("include_system"),
              clientTools: option("client_tools"),
            })
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!signedIn(auth)) return { error: "还没有登录", signIn: "kept", windows: [] }
        try {
          const out = await readUsage(auth.key, auth.metadata)
          return actions ? { ...out, actions } : out
        } catch (e) {
          return { error: e?.message || "读取积分失败", signIn: e?.signIn ?? "kept", windows: [] }
        }
      },

      async action(_getAuth, _provider, { id } = {}) {
        if (id === "billing") return { url: BILLING_URL }
        if (id === "conversations") return { url: `${API}/conversations` }
        throw new Error(`未知操作：${id}`)
      },
    },

    async config(config) {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: CHAT,
        api: `${API}/v1`,
        website: WEBSITE,
        keysUrl: KEYS_URL,
        ...was,
        models: { ...catalog(DEFAULT_MODELS, { tools: option("client_tools") }), ...was.models },
      }
    },

    provider: {
      id: PROVIDER_ID,
      // 必须返回以模型 id 为键的对象，返回数组会变成 openhands-bridge/0、/1…
      async models(provider, { auth, signal } = {}) {
        const tools = option("client_tools")
        if (!signedIn(auth)) return provider?.models ?? runtimeCatalog(DEFAULT_MODELS, { tools })
        try {
          const live = await liveModels(auth.key, { freeOnly: option("free_only"), signal })
          if (!live.length) throw new Error("OpenHands 没有返回可用模型")
          return runtimeCatalog(live, { tools })
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return Object.assign({ ...(provider?.models ?? runtimeCatalog(DEFAULT_MODELS, { tools })) }, { [FELL_BACK]: true, [FELL_BACK_WHY]: e?.message || "读取模型列表失败，显示的是内置列表" })
        }
      },
    },
  }
}
