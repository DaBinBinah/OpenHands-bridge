import { api, redact, sleep } from "./http.mjs"
import { API, KEYS_URL, PROVIDER_ID } from "./manifest.mjs"

const failed = (error) => ({ type: "failed", error })
// Magpie 自己约 10 分钟会放弃登录，这里先结束。
const SIGN_IN_TIMEOUT = 9 * 60 * 1000

export const cleanKey = (value) => String(value ?? "").trim().replace(/^bearer\s+/i, "").replace(/^["']|["']$/g, "")
export const checkKey = (value) => (/^[\x21-\x7e]{16,}$/.test(cleanKey(value)) ? undefined : "请粘贴完整的 OpenHands API Key")

export async function signInWithKey(value, extra = {}, { signal, fetchImpl } = {}) {
  const key = cleanKey(value)
  const problem = checkKey(key)
  if (problem) return failed(problem)
  try {
    const current = await api("/api/keys/current", { key, signal, fetchImpl })
    // 邮箱只用来在 Magpie 里区分账号，读不到不影响登录。
    const me = await api("/api/v1/users/me", { key, signal, fetchImpl }).catch(() => null)
    const email = typeof me?.email === "string" ? me.email : ""
    const userId = String(current?.user_id ?? "")
    return {
      type: "success",
      provider: PROVIDER_ID,
      key,
      accountId: email || userId || "OpenHands",
      metadata: { ...extra, ...(userId ? { userId } : {}), ...(email ? { email } : {}) },
    }
  } catch (e) {
    if (e?.status === 401) {
      return failed(`OpenHands 不接受这个 Key。请用 ${KEYS_URL} 里「OpenHands API Key」一栏新建的 Key，不是「LLM Key」。`)
    }
    return failed(e?.message || "登录失败")
  }
}

// 官方设备码登录（RFC 8628），与 OpenHands CLI 相同。
export async function deviceSignIn(_inputs, { signal: outer, fetchImpl, wait = sleep, timeoutMs = SIGN_IN_TIMEOUT } = {}) {
  let start
  try {
    start = await api("/oauth/device/authorize", { method: "POST", body: {}, signal: outer, fetchImpl })
  } catch (e) {
    return failed(e?.message || "无法开始登录")
  }
  let link
  try {
    link = new URL(start.verification_uri_complete || start.verification_uri)
  } catch {}
  if (!start.device_code || !link || link.origin !== API) return failed("OpenHands 返回了无法识别的登录信息，请稍后重试")

  const abort = new AbortController()
  const poll = async () => {
    let interval = Math.max(1, Number(start.interval) || 5)
    const until = Date.now() + Math.min(timeoutMs, (Number(start.expires_in) || 600) * 1000)
    let errors = 0
    while (Date.now() < until) {
      try {
        await wait(interval * 1000, abort.signal)
        const res = await api("/oauth/device/token", { method: "POST", form: { device_code: start.device_code }, signal: abort.signal, fetchImpl, raw: true })
        const token = res.body?.access_token
        if (res.ok && token) {
          const ttl = Number(res.body.expires_in)
          return signInWithKey(token, { authMethod: "device", ...(ttl > 0 ? { expiresAt: new Date(Date.now() + ttl * 1000).toISOString() } : {}) }, { signal: abort.signal, fetchImpl })
        }
        const code = res.body?.error
        if (code === "authorization_pending") errors = 0
        else if (code === "slow_down") interval = Number(res.body.interval) || Math.min(interval * 2, 30)
        else if (code === "access_denied") return failed("你在网页上拒绝了授权")
        else if (code === "expired_token") return failed("登录链接已过期，请重新登录")
        else if (res.status < 500 && res.status !== 429) return failed(`OpenHands 拒绝了登录（${redact(res.body?.error_description || code || `HTTP ${res.status}`)}）`)
        else if (++errors > 5) return failed("OpenHands 登录服务暂时不可用，请稍后再试")
      } catch (e) {
        if (abort.signal.aborted) return failed("登录已取消")
        if (++errors > 5) return failed(e?.message || "登录失败")
      }
    }
    return failed("登录超时，请重新登录")
  }
  return {
    url: link.toString(),
    method: "auto",
    instructions: `在网页里登录 OpenHands 并确认授权码 ${start.user_code}，完成后会自动继续。`,
    close: () => abort.abort(),
    callback(_code, options) {
      const signal = options?.signal ?? options
      if (signal?.aborted) abort.abort()
      else signal?.addEventListener?.("abort", () => abort.abort(), { once: true })
      return poll()
    },
  }
}
