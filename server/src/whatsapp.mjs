import { createHmac, randomInt, timingSafeEqual } from "node:crypto"

export const waConfigured = () => Boolean(process.env.WA_API_URL && process.env.WA_AUTHKEY && process.env.WA_APPKEY)
const minGapMs = () => Number(process.env.WA_MIN_GAP_MS ?? 6000)
const dailyCap = () => Number(process.env.WA_DAILY_CAP ?? 200)
let chain = Promise.resolve()
let lastSentAt = 0

export function waDigits(phone) {
  return String(phone ?? "").replace(/\D/g, "")
}

// Sends one text through the user's own WhatsApp gateway. One message at a time, with a gap and a daily cap,
// to keep the sending number safe.
export function sendWaText(pool, phone, message, kind = "notice") {
  const run = async () => {
    if (!waConfigured()) throw new Error("wa_not_configured")
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM wa_send_log WHERE ts > now() - interval '24 hours'")
    if (rows[0].n >= dailyCap()) throw new Error("wa_daily_cap")
    const wait = lastSentAt + minGapMs() - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    lastSentAt = Date.now()
    const response = await fetch(process.env.WA_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "nishtari-sawa/1.0", Accept: "application/json" },
      body: JSON.stringify({ authkey: process.env.WA_AUTHKEY, appkey: process.env.WA_APPKEY, to: waDigits(phone), message }),
      signal: AbortSignal.timeout(15000),
    })
    let body = null
    try { body = await response.json() } catch { body = null }
    if (!response.ok) throw new Error(`wa_http_${response.status}`)
    if (body && (body.success === false || body.error)) throw new Error("wa_rejected")
    await pool.query("INSERT INTO wa_send_log (kind) VALUES ($1)", [kind])
  }
  const result = chain.catch(() => {}).then(run)
  chain = result
  return result
}

const hashCode = (secret, userId, code) => createHmac("sha256", secret).update(`${userId}:${code}`).digest("hex")

function httpError(statusCode, code) {
  return Object.assign(new Error(code), { statusCode, code })
}

export async function sendPhoneCode(pool, secret, user) {
  if (!waConfigured()) throw httpError(503, "whatsapp_unavailable")
  if (!user.phone) throw httpError(400, "phone_required")
  const { rows } = await pool.query("SELECT last_sent_at, window_start, sends_in_window, phone FROM phone_verifications WHERE user_id = $1", [user.id])
  const row = rows[0]
  const now = Date.now()
  if (row && row.phone === user.phone) {
    if (now - new Date(row.last_sent_at).getTime() < 60_000) throw httpError(429, "code_cooldown")
    const inWindow = now - new Date(row.window_start).getTime() < 3_600_000
    if (inWindow && row.sends_in_window >= 5) throw httpError(429, "too_many_codes")
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
  const fresh = !row || row.phone !== user.phone || now - new Date(row.window_start).getTime() >= 3_600_000
  await pool.query(
    `INSERT INTO phone_verifications (user_id, phone, code_hash, expires_at, attempts, last_sent_at, window_start, sends_in_window)
     VALUES ($1, $2, $3, now() + interval '10 minutes', 0, now(), now(), 1)
     ON CONFLICT (user_id) DO UPDATE SET phone = $2, code_hash = $3, expires_at = now() + interval '10 minutes', attempts = 0,
       last_sent_at = now(),
       window_start = CASE WHEN $4 THEN now() ELSE phone_verifications.window_start END,
       sends_in_window = CASE WHEN $4 THEN 1 ELSE phone_verifications.sends_in_window + 1 END`,
    [user.id, user.phone, hashCode(secret, user.id, code), fresh],
  )
  try {
    await sendWaText(pool, user.phone, `كود تفعيل حسابك في نشتري سوا: ${code}\nصالح 10 دقائق. لو ما طلبتوش تجاهل الرسالة.`, "otp")
  } catch (error) {
    await pool.query("DELETE FROM phone_verifications WHERE user_id = $1", [user.id])
    throw httpError(503, "code_not_sent")
  }
  return { sent: true, expiresInSeconds: 600 }
}

export async function checkPhoneCode(pool, secret, user, code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) throw httpError(400, "invalid_code")
  const { rows } = await pool.query("SELECT code_hash, expires_at, attempts, phone FROM phone_verifications WHERE user_id = $1", [user.id])
  const row = rows[0]
  if (!row || row.phone !== user.phone || new Date(row.expires_at) < new Date()) throw httpError(400, "code_expired")
  if (row.attempts >= 5) throw httpError(429, "too_many_attempts")
  await pool.query("UPDATE phone_verifications SET attempts = attempts + 1 WHERE user_id = $1", [user.id])
  const expected = Buffer.from(row.code_hash, "hex")
  const given = Buffer.from(hashCode(secret, user.id, code.trim()), "hex")
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw httpError(400, "wrong_code")
  try {
    await pool.query("UPDATE users SET phone_verified_at = now() WHERE id = $1", [user.id])
  } catch (error) {
    if (error.code === "23505") throw httpError(409, "phone_already_used")
    throw error
  }
  await pool.query("DELETE FROM phone_verifications WHERE user_id = $1", [user.id])
  return { verified: true }
}

export function waText(eventType, data) {
  const product = data?.order?.productName ?? data?.item?.name ?? ""
  const labels = { preparing: "قيد التجهيز", shipped: "تم الشحن", in_transit: "في الطريق", ready_for_pickup: "جاهز للاستلام", delivered: "تم التوصيل", picked_up: "تم الاستلام" }
  const head = "نشتري سوا:"
  switch (eventType) {
    case "order.payment_approved": return `${head} تم تأكيد دفعك لطلب ${product}. هنبلغك لما يجهز.`
    case "order.payment_rejected": return `${head} إيصال التحويل لطلب ${product} محتاج مراجعة${data?.order?.reason ? ": " + data.order.reason : ""}. ارفع إيصال جديد من "طلباتي".`
    case "order.fulfillment_updated": return labels[data?.order?.fulfillmentStatus] ? `${head} طلبك ${product}: ${labels[data.order.fulfillmentStatus]}.` : null
    case "order.refunded": return `${head} العرض (${product}) ما اكتملش وتم رد مبلغك على نفس وسيلة الدفع. لو ما وصلكش كلمنا.`
    case "staff.message": return data?.text ? `${head} ${String(data.text).slice(0, 500)}` : null
    default: return null
  }
}
