import { flag } from "./features.mjs"

const API = "https://api.telegram.org"

async function tg(token, method, body) {
  const r = await fetch(`${API}/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) })
  const j = await r.json().catch(() => ({}))
  if (!j.ok) throw new Error(j.description || `telegram_${r.status}`)
  return j.result
}

export function cairoParts(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) }
}

export async function buildReport(pool) {
  const q = async (sql) => (await pool.query(sql)).rows[0]
  const o = await q(`SELECT count(*)::int n FROM deal_memberships WHERE created_at > now() - interval '24 hours' AND status <> 'cancelled'`)
  const rev = await q(`SELECT coalesce(sum(amount_minor),0)::bigint s, count(*)::int n FROM payments WHERE status IN ('paid','cod_confirmed') AND updated_at > now() - interval '24 hours'`)
  const rv = await q(`SELECT count(*)::int n FROM payments WHERE status = 'submitted'`)
  const cod = await q(`SELECT count(*)::int n FROM payments WHERE status = 'cod_pending'`)
  const fail = await q(`SELECT count(*)::int n FROM payments WHERE status = 'cod_failed' AND updated_at > now() - interval '24 hours'`)
  const u = await q(`SELECT count(*)::int n FROM users WHERE created_at > now() - interval '24 hours' AND email NOT LIKE 'zz%@example.com'`)
  const dl = await q(`SELECT count(*)::int n FROM deals WHERE status = 'active'`)
  const pd = await q(`SELECT count(*)::int n FROM deals WHERE status = 'pending_review'`).catch(() => ({ n: 0 }))
  const { date } = cairoParts()
  return [
    `📊 تقرير نشتري سوا - ${date}`,
    `طلبات جديدة (24 ساعة): ${o.n}`,
    `مدفوعات مؤكدة: ${rev.n} بإجمالي ${(Number(rev.s) / 100).toLocaleString("en-US")} ج.م`,
    `إيصالات تنتظر مراجعتك: ${rv.n}`,
    `طلبات دفع عند الاستلام تنتظر القبول: ${cod.n}`,
    `توصيلات فاشلة: ${fail.n}`,
    `مستخدمين جدد: ${u.n}`,
    `عروض نشطة: ${dl.n}${pd.n ? ` · عروض تنتظر الموافقة: ${pd.n}` : ""}`,
  ].join("\n")
}

function tokenOf(cfg) {
  return process.env.TELEGRAM_BOT_TOKEN || cfg.botToken || ""
}

async function resolveChat(token, cfg) {
  if (cfg.chatId) return cfg.chatId
  const ups = await tg(token, "getUpdates", { limit: 20 })
  const last = [...ups].reverse().find((x) => x.message?.chat?.id)
  return last ? String(last.message.chat.id) : ""
}

export async function sendReport(pool, { force = false } = {}) {
  const f = await flag(pool, "telegram_report")
  if (!force && !f.enabled) return { sent: false, reason: "disabled" }
  const token = tokenOf(f.config)
  if (!token) return { sent: false, reason: "no_token" }
  const chat = await resolveChat(token, f.config)
  if (!chat) return { sent: false, reason: "no_chat" }
  await tg(token, "sendMessage", { chat_id: chat, text: await buildReport(pool) })
  const cfg = { ...f.config, chatId: chat, lastSent: cairoParts().date }
  await pool.query("UPDATE feature_flags SET config = $2::jsonb WHERE key = $1", ["telegram_report", JSON.stringify(cfg)])
  return { sent: true }
}

export function startTelegramScheduler(pool, log) {
  setInterval(async () => {
    try {
      const f = await flag(pool, "telegram_report")
      if (!f.enabled) return
      const { date, hour } = cairoParts()
      if (hour !== Number(f.config.hour ?? 21) || f.config.lastSent === date) return
      const r = await sendReport(pool)
      if (!r.sent) log.warn({ reason: r.reason }, "telegram report skipped")
    } catch (e) {
      log.warn({ err: e.message }, "telegram report failed")
    }
  }, 5 * 60 * 1000).unref()
}
