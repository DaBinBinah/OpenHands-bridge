import { API, BILLING_URL, PLUGIN_VERSION } from "./manifest.mjs"

export const redact = (value, max = 400) => {
  const text = String(value ?? "")
    .replace(/(bearer\s+)\S{8,}/gi, "$1[已隐藏]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[已隐藏]")
    .replace(/eyJ[\w-]{6,}\.[\w-]{4,}\.[\w-]{4,}/g, "[已隐藏]")
    .replace(/\s+/g, " ")
    .trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status }, extra)
export const cancelled = () => Object.assign(new Error("请求已取消"), { name: "AbortError" })

export function outOfCredits(detail = "") {
  return fail(429, `OpenHands 积分不足或已达预算上限，可换用免费模型，或到 ${BILLING_URL} 查看余额${detail ? `（${redact(detail, 160)}）` : ""}`, {
    type: "rate_limit_error",
    code: "insufficient_quota",
  })
}

export const looksLikeCredits = (text) =>
  /budget|insufficient.{0,20}(credit|fund|quota|balance)|out of credits|payment required|exceeded.{0,20}(credit|quota)/i.test(String(text ?? ""))

function errorText(body) {
  const d = body?.detail ?? body?.error_description ?? body?.message ?? body?.error
  if (typeof d === "string") return d
  if (Array.isArray(d)) return d.map((x) => x?.msg ?? "").filter(Boolean).join("；")
  return typeof d?.message === "string" ? d.message : ""
}

export function httpFailure(status, body) {
  const detail = redact(errorText(body))
  if (status === 401) return fail(401, "OpenHands 登录已失效，请重新登录", { signIn: "expired", type: "authentication_error" })
  if (status === 402 || looksLikeCredits(detail)) return outOfCredits(detail)
  if (status === 403) return fail(403, `OpenHands 拒绝了请求${detail ? `：${detail}` : ""}`)
  if (status === 429) return fail(429, `OpenHands 请求过于频繁，请稍后再试${detail ? `：${detail}` : ""}`, { type: "rate_limit_error" })
  return fail(status >= 500 ? 502 : status, `OpenHands 返回 HTTP ${status}${detail ? `：${detail}` : ""}`, { upstream: status })
}

const deadline = (signal, ms) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms))

// 只访问 OpenHands 官方域名；路径由插件自己拼，不接受外部地址。
export async function api(path, { key, method = "GET", body, form, query, signal, timeoutMs = 30_000, fetchImpl = globalThis.fetch, raw = false } = {}) {
  const url = new URL(API + path)
  for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined && value !== null) url.searchParams.set(name, String(value))
  let res
  let text
  try {
    res = await fetchImpl(url.toString(), {
      method,
      headers: {
        accept: "application/json",
        "user-agent": `openhands-bridge/${PLUGIN_VERSION}`,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : form ? { body: new URLSearchParams(form).toString() } : {}),
      signal: deadline(signal, timeoutMs),
    })
    text = await res.text()
  } catch (e) {
    if (signal?.aborted) throw cancelled()
    if (e?.name === "TimeoutError") throw fail(504, "连接 OpenHands 超时", { code: "timeout" })
    throw fail(502, `连不上 OpenHands，请检查网络或代理（${redact(e?.cause?.code || e?.message, 120)}）`, { code: "network_error" })
  }
  let data
  try {
    data = JSON.parse(text)
  } catch {}
  if (raw) return { status: res.status, ok: res.ok, body: data }
  if (!res.ok) throw httpFailure(res.status, data)
  // 路径不存在时官网会返回 200 的网页。
  if (data === undefined) throw fail(502, `OpenHands 接口 ${path} 返回了无法识别的内容，接口可能已变更`)
  return data
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled())
    const stop = () => {
      clearTimeout(timer)
      reject(cancelled())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop)
      resolve()
    }, ms)
    signal?.addEventListener("abort", stop, { once: true })
  })
}

export function errorResponse(e) {
  const status = e?.name === "AbortError" ? 499 : Number(e?.status) || 502
  return new Response(JSON.stringify({ error: { message: redact(e?.message ?? e), type: e?.type ?? "openhands_bridge_error", code: e?.code ?? "" } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...(e?.signIn ? { "x-magpie-sign-in": e.signIn } : {}) },
  })
}
