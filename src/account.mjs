import { api } from "./http.mjs"

export async function readUsage(key, metadata = {}, { signal, fetchImpl } = {}) {
  const { credits } = await api("/api/billing/credits", { key, signal, fetchImpl })
  const amount = credits === null || credits === undefined || credits === "" ? NaN : Number(credits)
  const windows = [
    Number.isFinite(amount)
      ? { name: "剩余积分", text: true, display: `$${amount.toFixed(2)}`, amount, unit: "USD" }
      : { name: "剩余积分", text: true, display: "暂无数据" },
  ]
  const left = Date.parse(metadata.expiresAt ?? "") - Date.now()
  if (left < 48 * 3600_000) windows.push({ name: "登录", aside: true, text: true, display: left > 0 ? `${Math.ceil(left / 3600_000)} 小时后到期` : "已到期" })
  return { ...(metadata.email ? { user: metadata.email } : {}), windows }
}
