import { sendReport, startTelegramScheduler } from "./telegram.mjs"
import { registerCourier } from "./courier.mjs"
import { sellerEarnings, applyTiers, codFailedCount, flag } from "./features.mjs"
import Fastify from "fastify"
import pg from "pg"
import { readFileSync } from "node:fs"
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import { hashPassword, issueToken, publicUser, requireRole, verifyPassword, verifyToken } from "./auth.mjs"
import { DealRepository } from "./deal-repository.mjs"
import { runMigrations } from "./migrate.mjs"
import { webPushPublicKey } from "./webpush.mjs"
import { startNotificationDispatcher } from "./notification-dispatcher.mjs"
import { enqueuePushNotification, enqueueWhatsAppEvent } from "./notifications.mjs"
import { hashNonce, verifyProviderToken } from "./social-auth.mjs"
import { encryptWebhookSecret, isValidWebhookSecret, isValidWebhookUrl } from "./integration-secrets.mjs"
import { checkPhoneCode, sendPhoneCode, waConfigured } from "./whatsapp.mjs"
import { PRODUCT_CATEGORIES, isHttpsUrl, normalizeProductCategory, parseEgyptianLocation, parseProductImageDataUrl } from "./marketplace-validation.mjs"

const { Pool } = pg
const app = Fastify({ logger: true, bodyLimit: 16 * 1024, trustProxy: true })
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 })
const reservationTtlMinutes = Number(process.env.RESERVATION_TTL_MINUTES ?? 15)
const repository = new DealRepository(pool, { reservationTtlMinutes })
const jwtSecret = process.env.JWT_SECRET
const adminSetupToken = process.env.ADMIN_SETUP_TOKEN
const webOrigin = process.env.WEB_ORIGIN ?? "https://nishtari-sawa-preview.pages.bu.app"
const allowedOrigins = new Set([...envList(process.env.WEB_ORIGINS || webOrigin), "http://localhost:8081", "http://localhost:19006"])
const googleClientIds = envList(process.env.GOOGLE_CLIENT_IDS)
const appleClientIds = envList(process.env.APPLE_CLIENT_IDS)
const googleWebClientId = process.env.GOOGLE_WEB_CLIENT_ID ?? ""
const appleWebClientId = process.env.APPLE_WEB_CLIENT_ID ?? ""
const n8nWebhookUrl = process.env.N8N_WEBHOOK_URL ?? ""
const n8nWebhookSecret = process.env.N8N_WEBHOOK_SECRET ?? ""
const defaultManualPaymentPhone = process.env.MANUAL_PAYMENT_PHONE ?? ""
async function currentManualPaymentPhone() {
  const { rows } = await pool.query("SELECT manual_phone FROM payment_settings WHERE id = true")
  return rows[0]?.manual_phone || defaultManualPaymentPhone || null
}
async function userOut(row) {
  const { rows } = await pool.query("SELECT phone_verified_at FROM users WHERE id = $1", [row.id])
  const out = { ...publicUser(row), phoneVerified: Boolean(rows[0]?.phone_verified_at) }
  if (row.role === "staff") out.permissions = (await pool.query("SELECT staff_permissions FROM users WHERE id = $1", [row.id])).rows[0]?.staff_permissions ?? []
  return out
}
async function requireVerifiedPhone(identity, reply) {
  if (!waConfigured()) return false
  const { rows } = await pool.query("SELECT phone_verified_at FROM users WHERE id = $1", [identity.sub])
  if (rows[0]?.phone_verified_at) return false
  reply.code(403).send({ error: "phone_not_verified" })
  return true
}
async function requirePaymentNumber(reply) {
  if (await currentManualPaymentPhone()) return false
  reply.code(409).send({ error: "payment_number_not_set" })
  return true
}
const SITE_DEFAULTS = {
  joinTerms: "عند الانضمام تحجز الكمية اللي اخترتها بالسعر المعروض. التحويل لازم يتم بنفس المبلغ بالظبط ويتم رفع صورة الإيصال خلال مدة الحجز. الصفقة بتتنفذ لما الكمية المطلوبة تكتمل. الاستلام بيكون من نقطة التسليم المكتوبة أو بالتوصيل لو متاح، وهتحتاج كود الاستلام اللي بيظهر في طلباتي.",
  cancellationPolicy: "تقدر تلغي طلبك قبل الدفع. لو الصفقة ماكتملتش في مدتها فلوسك بترجع لك. بعد الدفع والاكتمال مش بنستقبل إلغاء إلا بالتواصل مع الدعم.",
  pickupMethods: [{ id: "self_pickup", label: "استلام من نقطة التسليم", details: "", enabled: true }],
  delivery: { enabled: true, note: "", feeEgp: 0 },
  cod: { enabled: false, maxEgp: 1500, note: "ادفع للمندوب عند الاستلام. الطلب بيتأكد بمكالمة، وعدم الاستلام بدون سبب ممكن يوقف الدفع عند الاستلام لحسابك." },
  paymentMethods: [
    { id: "vodafone_cash", label: "فودافون كاش", number: "", note: "", enabled: true },
    { id: "instapay", label: "إنستا باي", number: "", note: "", enabled: true },
  ],
}
async function siteOptions() {
  const { rows } = await pool.query("SELECT key, value FROM site_options")
  const o = { ...SITE_DEFAULTS }
  for (const r of rows) if (r.key in SITE_DEFAULTS) o[r.key] = r.value
  return o
}
const txt = (v, max) => String(v ?? "").trim().slice(0, max)
function cleanSiteOptions(b = {}) {
  const out = {}
  if ("joinTerms" in b) out.joinTerms = txt(b.joinTerms, 4000)
  if ("cancellationPolicy" in b) out.cancellationPolicy = txt(b.cancellationPolicy, 4000)
  if ("pickupMethods" in b) {
    if (!Array.isArray(b.pickupMethods) || b.pickupMethods.length > 12) throw Object.assign(new Error("invalid_pickup_methods"), { statusCode: 400 })
    out.pickupMethods = b.pickupMethods.map((m, i) => ({ id: /^[a-z0-9_]{2,40}$/.test(m?.id ?? "") ? m.id : `pickup_${i + 1}`, label: txt(m?.label, 80), details: txt(m?.details, 400), enabled: m?.enabled !== false })).filter((m) => m.label)
  }
  if ("delivery" in b) out.delivery = { enabled: b.delivery?.enabled !== false, note: txt(b.delivery?.note, 400), feeEgp: Math.max(0, Math.min(1000, Number(b.delivery?.feeEgp) || 0)) }
  if ("cod" in b) out.cod = { enabled: b.cod?.enabled === true, maxEgp: Math.max(50, Math.min(50000, Number(b.cod?.maxEgp) || 1500)), note: txt(b.cod?.note, 400) }
  if ("paymentMethods" in b) {
    if (!Array.isArray(b.paymentMethods) || b.paymentMethods.length > 12) throw Object.assign(new Error("invalid_payment_methods"), { statusCode: 400 })
    const seen = new Set()
    out.paymentMethods = b.paymentMethods.map((m) => ({ id: txt(m?.id, 40), label: txt(m?.label, 60), number: txt(m?.number, 20).replace(/[\s-]/g, ""), note: txt(m?.note, 300), enabled: m?.enabled !== false }))
      .filter((m) => /^[a-z0-9_]{2,40}$/.test(m.id) && m.label && !seen.has(m.id) && seen.add(m.id) && (m.number === "" || /^[0-9+]{8,16}$/.test(m.number)))
  }
  return out
}
async function manualPaymentMethodsNow() {
  const manual = await currentManualPaymentPhone()
  const opts = await siteOptions()
  return opts.paymentMethods.filter((m) => m.enabled).map((m) => ({ id: m.id, name: m.label, label: m.label, note: m.note, accountNumber: m.number || manual })).filter((m) => m.accountNumber)
}

if (!jwtSecret || jwtSecret.length < 32) throw new Error("JWT_SECRET must contain at least 32 characters")
if (adminSetupToken && adminSetupToken.length < 32) throw new Error("ADMIN_SETUP_TOKEN must contain at least 32 characters")

await runMigrations(pool)

const authAttempts = new Map()
app.addHook("onRequest", async (request, reply) => {
  const origin = request.headers.origin
  if (origin && allowedOrigins.has(origin)) {
    reply.header("Access-Control-Allow-Origin", origin)
    reply.header("Vary", "Origin")
    reply.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
    reply.header("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key")
  }
  reply.header("X-Content-Type-Options", "nosniff")
  reply.header("X-Frame-Options", "DENY")
  reply.header("Referrer-Policy", "strict-origin-when-cross-origin")
  reply.header("Strict-Transport-Security", "max-age=15552000; includeSubDomains")
  if (request.method === "OPTIONS") return reply.code(204).send()
  if (request.method !== "POST" || !request.url.startsWith("/api/v1/auth/")) return
  const now = Date.now()
  const key = request.ip
  const attempt = authAttempts.get(key)
  if (!attempt || now - attempt.startedAt > 15 * 60_000) {
    authAttempts.set(key, { startedAt: now, count: 1 })
  } else if (attempt.count >= 20) {
    reply.header("Retry-After", "900")
    return reply.code(429).send({ error: "too_many_auth_attempts" })
  } else {
    attempt.count += 1
  }
  if (authAttempts.size > 10_000) {
    for (const [ip, entry] of authAttempts) if (now - entry.startedAt > 15 * 60_000) authAttempts.delete(ip)
  }
})

const webIndex = readFileSync(new URL("../web/index.html", import.meta.url), "utf8")
const staticFiles = {
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/sw.js": ["sw.js", "text/javascript"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
}
for (const [route, [file, type]] of Object.entries(staticFiles)) {
  const data = readFileSync(new URL(`../web/${file}`, import.meta.url))
  app.get(route, async (_request, reply) => reply.header("Content-Type", type).header("Cache-Control", route === "/sw.js" ? "no-cache" : "public, max-age=86400").send(data))
}
const escHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
app.get("/", async (request, reply) => {
  let html = webIndex
  const dealId = request.query?.deal
  if (typeof dealId === "string" && isUuid(dealId)) {
    const card = await repository.publicDealCard(dealId).catch(() => null)
    if (card) {
      const base = `https://${request.headers.host}`
      const title = `${card.name} بـ ${Number(card.unit_price_minor) / 100} ج.م بدل ${Number(card.retail_price_minor) / 100} | نشتري سوا`
      const desc = `صفقة جماعية من ${card.business_name}. الحد الأدنى ${card.moq}. انضم قبل ما تنتهي.`
      const image = card.has_image ? `${base}/api/v1/deals/${dealId}/image` : `${base}/icon-512.png`
      const tags = `<meta property="og:title" content="${escHtml(title)}"><meta property="og:description" content="${escHtml(desc)}"><meta property="og:image" content="${escHtml(image)}"><meta property="og:type" content="website">`
      html = html.replace("</head>", `${tags}</head>`)
    }
  }
  return reply.header("Content-Type", "text/html; charset=utf-8").header("Cache-Control", "no-cache").send(html)
})

app.get("/api/info", async (_request, reply) => reply.send({
  service: "Nishtari Sawa API",
  status: "ok",
  health: "/health",
  nearbyDeals: "/api/v1/deals/nearby?lat=31.1335&lng=30.646&radius_km=4",
}))

app.get("/health", async (_request, reply) => {
  await pool.query("SELECT 1")
  return reply.send({ status: "ok", database: "connected" })
})

app.get("/api/v1/config", async (_request, reply) => {
  return reply.send({
    settings: await repository.appSettings(),
    authProviders: publicAuthProviders(),
    programProfile: await repository.programProfile(),
    extra: await (async () => { const e = await repository.programExtra(); return { supportPhone: e.supportPhone, supportHours: e.supportHours, referralDiscountPercent: e.referralDiscountPercent } })(),
    verification: { required: waConfigured() },
    site: await (async () => { const o = await siteOptions(); const promoNow = (await pool.query("SELECT value FROM site_options WHERE key = 'promoBanner'")).rows[0]?.value ?? null; return { joinTerms: o.joinTerms, cancellationPolicy: o.cancellationPolicy, pickupMethods: o.pickupMethods.filter((m) => m.enabled), delivery: o.delivery, cod: o.cod, promo: promoNow } })(),
    payment: await (async () => { const methods = await manualPaymentMethodsNow(); return { configured: methods.length > 0, methods } })(),
  })
})

app.get("/api/v1/categories", async (_request, reply) => reply.send({ categories: PRODUCT_CATEGORIES }))

app.post("/api/v1/auth/nonce", async (request, reply) => {
  const provider = request.body?.provider
  if (!providerAudiences(provider).length) return reply.code(503).send({ error: "identity_provider_not_configured" })
  const nonce = randomBytes(32).toString("base64url")
  await pool.query("DELETE FROM auth_nonces WHERE expires_at < now() - interval '1 day'")
  await pool.query(
    "INSERT INTO auth_nonces (nonce_hash, provider, expires_at) VALUES ($1, $2, now() + interval '5 minutes')",
    [hashNonce(nonce), provider],
  )
  return reply.send({ nonce, expiresIn: 300 })
})

app.post("/api/v1/auth/social", async (request, reply) => {
  const provider = request.body?.provider
  const audiences = providerAudiences(provider)
  if (!audiences.length) return reply.code(503).send({ error: "identity_provider_not_configured" })
  const identity = await verifyProviderToken({ provider, idToken: request.body?.idToken, nonce: request.body?.nonce, audiences })
  const consumed = await pool.query(
    `UPDATE auth_nonces SET consumed_at = now()
     WHERE nonce_hash = $1 AND provider = $2 AND consumed_at IS NULL AND expires_at > now()
     RETURNING nonce_hash`,
    [hashNonce(request.body.nonce), provider],
  )
  if (!consumed.rowCount) return reply.code(401).send({ error: "invalid_or_expired_nonce" })

  let { rows } = await pool.query(
    `SELECT u.id, u.full_name, u.email, u.role, u.phone, u.whatsapp_opt_in, u.is_active
     FROM social_identities s JOIN users u ON u.id = s.user_id
     WHERE s.provider = $1 AND s.provider_subject = $2 LIMIT 1`,
    [provider, identity.subject],
  )
  let user = rows[0]
  if (user && !user.is_active) return reply.code(403).send({ error: "account_disabled" })

  if (!user) {
    if (!identity.emailVerified || !validEmail(identity.email)) return reply.code(401).send({ error: "verified_email_required" })
    const existing = await pool.query(
      "SELECT id, full_name, email, role, phone, whatsapp_opt_in, is_active FROM users WHERE lower(email) = $1 LIMIT 1",
      [identity.email],
    )
    user = existing.rows[0]
    if (user?.role === "admin") return reply.code(409).send({ error: "admin_social_login_must_be_linked" })
    if (user && !user.is_active) return reply.code(403).send({ error: "account_disabled" })
    if (!user) {
      const settings = await repository.appSettings()
      if (settings.maintenance_mode) return reply.code(503).send({ error: "maintenance_mode" })
      if (!settings.buyer_registration_enabled) return reply.code(403).send({ error: "buyer_registration_paused" })
      const locationResult = parseEgyptianLocation(request.body ?? {})
      if (locationResult.error) return reply.code(400).send({ error: locationResult.error })
      const name = socialName(request.body?.name || identity.name, identity.email)
      const client = await pool.connect()
      try {
        await client.query("BEGIN")
        const created = await client.query(
          `INSERT INTO users (full_name, email, role, governorate, city, address, latitude, longitude)
           VALUES ($1, $2, 'buyer', $3, $4, $5, $6, $7)
           RETURNING id, full_name, email, role, phone, whatsapp_opt_in, is_active`,
          [name, identity.email, locationResult.location.governorate ?? null, locationResult.location.city ?? null,
            locationResult.location.address ?? null, locationResult.location.latitude ?? null, locationResult.location.longitude ?? null],
        )
        user = created.rows[0]
        await client.query(
          "INSERT INTO social_identities (user_id, provider, provider_subject) VALUES ($1, $2, $3)",
          [user.id, provider, identity.subject],
        )
        await enqueueWhatsAppEvent(client, "customer.registered", user.id, { source: provider })
        await client.query("COMMIT")
      } catch (error) {
        await client.query("ROLLBACK")
        if (error.code === "23505") return reply.code(409).send({ error: "social_account_already_linked" })
        throw error
      } finally {
        client.release()
      }
    } else {
      try {
        await pool.query(
          "INSERT INTO social_identities (user_id, provider, provider_subject) VALUES ($1, $2, $3)",
          [user.id, provider, identity.subject],
        )
      } catch (error) {
        if (error.code === "23505") return reply.code(409).send({ error: "social_account_already_linked" })
        throw error
      }
    }
  }
  return reply.send({ user: publicUser(user), accessToken: issueToken(user, jwtSecret), provider })
})

app.post("/api/v1/auth/register", async (request, reply) => {
  const body = request.body ?? {}
  const fullName = String(body.name ?? "").trim()
  const email = normalizeEmail(body.email)
  const password = body.password
  const role = body.role
  const businessName = String(body.businessName ?? "").trim()
  const businessAddress = typeof body.businessAddress === "string" ? body.businessAddress.trim() : ""
  const businessPhone = normalizePhone(body.businessPhone)
  const phone = normalizePhone(body.phone)
  const whatsappOptIn = true
  const locationResult = parseEgyptianLocation(body)
  const settings = await repository.appSettings()
  if (settings.maintenance_mode) return reply.code(503).send({ error: "maintenance_mode" })
  if (fullName.length < 2 || fullName.length > 100 || !validEmail(email)) {
    return reply.code(400).send({ error: "valid_name_and_email_required" })
  }
  if (typeof password !== "string" || password.length < 12 || password.length > 128) {
    return reply.code(400).send({ error: "password_must_be_12_to_128_characters" })
  }
  if (role !== "buyer" && role !== "supplier") return reply.code(400).send({ error: "invalid_account_role" })
  if (locationResult.error) return reply.code(400).send({ error: locationResult.error })
  if (role === "buyer" && !settings.buyer_registration_enabled) return reply.code(403).send({ error: "buyer_registration_paused" })
  if (role === "supplier" && !settings.seller_registration_enabled) return reply.code(403).send({ error: "seller_registration_paused" })
  if (role === "supplier" && (businessName.length < 2 || businessName.length > 120 ||
      businessAddress.length < 5 || businessAddress.length > 300 || !businessPhone)) {
    return reply.code(400).send({ error: "supplier_business_details_required" })
  }
  if (!phone) return reply.code(400).send({ error: "valid_phone_required_for_whatsapp" })

  const credentials = await hashPassword(password)
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const { rows } = await client.query(
      `INSERT INTO users (full_name, email, password_salt, password_hash, role, phone, whatsapp_opt_in,
                          governorate, city, address, latitude, longitude)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id, full_name, email, role, phone, whatsapp_opt_in`,
      [fullName, email, credentials.salt, credentials.hash, role, phone, whatsappOptIn && role === "buyer",
        locationResult.location.governorate ?? null, locationResult.location.city ?? null, locationResult.location.address ?? null,
        locationResult.location.latitude ?? null, locationResult.location.longitude ?? null],
    )
    if (role === "buyer" && body.referralCode) {
      const referrer = await repository.resolveReferral(client, body.referralCode)
      if (referrer) await client.query("UPDATE users SET referred_by = $2 WHERE id = $1", [rows[0].id, referrer])
    }
    if (role === "supplier") {
      await client.query(
        "INSERT INTO supplier_profiles (user_id, business_name, business_address, business_phone) VALUES ($1, $2, $3, $4)",
        [rows[0].id, businessName, businessAddress, businessPhone],
      )
    } else if (role === "buyer") {
      await enqueueWhatsAppEvent(client, "customer.registered", rows[0].id, { source: "email" })
    }
    await client.query("COMMIT")
    let verification = { required: waConfigured(), sent: false }
    if (waConfigured()) {
      try { await sendPhoneCode(pool, jwtSecret, rows[0]); verification.sent = true } catch { verification.sent = false }
    }
    return reply.code(201).send({ user: await userOut(rows[0]), accessToken: issueToken(rows[0], jwtSecret), verification })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    if (error.code === "23505") return reply.code(409).send({ error: /phone/i.test(error.constraint || error.detail || "") ? "phone_already_used" : "email_already_registered" })
    throw error
  } finally {
    client.release()
  }
})

app.post("/api/v1/auth/login", async (request, reply) => {
  const email = normalizeEmail(request.body?.email)
  const password = request.body?.password
  if (!validEmail(email) || typeof password !== "string" || password.length > 128) {
    return reply.code(401).send({ error: "invalid_credentials" })
  }
  const { rows } = await pool.query(
    `SELECT id, full_name, email, role, phone, whatsapp_opt_in, password_salt, password_hash, is_active
     FROM users WHERE lower(email) = $1 LIMIT 1`,
    [email],
  )
  const user = rows[0]
  const valid = user
    ? await verifyPassword(password, user.password_salt, user.password_hash)
    : (await verifyPassword(password, "0".repeat(32), "0".repeat(128)), false)
  if (!user || !valid || !user.is_active) return reply.code(401).send({ error: "invalid_credentials" })
  return reply.send({ user: await userOut(user), accessToken: issueToken(user, jwtSecret) })
})

app.get("/api/v1/auth/me", async (request, reply) => {
  const identity = authenticated(request)
  const { rows } = await pool.query(
    "SELECT id, full_name, email, role, phone, whatsapp_opt_in, is_active, staff_permissions FROM users WHERE id = $1",
    [identity.sub],
  )
  if (!rows[0]?.is_active) return reply.code(401).send({ error: "unauthorized" })
  return reply.send({ user: await userOut(rows[0]) })
})

app.post("/api/v1/auth/phone/send", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  const { rows } = await pool.query("SELECT id, phone FROM users WHERE id = $1", [identity.sub])
  let user = rows[0]
  if (request.body?.phone) {
    const phone = normalizePhone(request.body.phone)
    if (!phone) return reply.code(400).send({ error: "valid_phone_required_for_whatsapp" })
    if (phone !== user.phone) {
      await pool.query("UPDATE users SET phone = $2, phone_verified_at = NULL WHERE id = $1", [user.id, phone])
      user = { ...user, phone }
    }
  }
  return reply.send(await sendPhoneCode(pool, jwtSecret, user))
})

app.post("/api/v1/auth/phone/verify", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  const { rows } = await pool.query("SELECT id, phone FROM users WHERE id = $1", [identity.sub])
  return reply.send(await checkPhoneCode(pool, jwtSecret, rows[0], request.body?.code))
})

app.get("/api/v1/me/profile", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  return reply.send({ profile: await repository.myProfile(identity.sub) })
})

app.patch("/api/v1/me/profile", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  const body = request.body ?? {}
  const profile = {}
  if (Object.hasOwn(body, "name")) {
    const name = typeof body.name === "string" ? body.name.trim() : ""
    if (name.length < 2 || name.length > 100) return reply.code(400).send({ error: "invalid_name" })
    profile.name = name
  }
  if (Object.hasOwn(body, "phone")) {
    profile.phone = body.phone === null || body.phone === "" ? null : normalizePhone(body.phone)
    if (body.phone !== null && body.phone !== "" && !profile.phone) return reply.code(400).send({ error: "invalid_phone" })
  }
  const locationResult = parseEgyptianLocation(body, { partial: true })
  if (locationResult.error) return reply.code(400).send({ error: locationResult.error })
  if (profile.phone !== undefined) await pool.query("UPDATE users SET phone_verified_at = NULL WHERE id = $1 AND phone IS DISTINCT FROM $2", [identity.sub, profile.phone])
  Object.assign(profile, locationResult.location)
  if (identity.role === "supplier") {
    if (Object.hasOwn(body, "businessName")) {
      profile.businessName = typeof body.businessName === "string" ? body.businessName.trim() : ""
      if (profile.businessName.length < 2 || profile.businessName.length > 120) return reply.code(400).send({ error: "invalid_business_name" })
    }
    if (Object.hasOwn(body, "businessAddress")) {
      profile.businessAddress = typeof body.businessAddress === "string" ? body.businessAddress.trim() : ""
      if (profile.businessAddress.length < 5 || profile.businessAddress.length > 300) return reply.code(400).send({ error: "invalid_business_address" })
    }
    if (Object.hasOwn(body, "businessPhone")) {
      profile.businessPhone = normalizePhone(body.businessPhone)
      if (!profile.businessPhone) return reply.code(400).send({ error: "invalid_business_phone" })
    }
    const current = await repository.myProfile(identity.sub)
    const businessName = profile.businessName ?? current.businessName ?? ""
    const businessAddress = profile.businessAddress ?? current.businessAddress ?? ""
    const businessPhone = profile.businessPhone ?? current.businessPhone ?? ""
    if (businessName.length < 2 || businessName.length > 120 || businessAddress.length < 5 || businessAddress.length > 300 ||
        !/^\+[1-9]\d{7,14}$/.test(businessPhone)) {
      return reply.code(400).send({ error: "supplier_business_details_required" })
    }
  } else if (["businessName", "businessAddress", "businessPhone"].some((key) => Object.hasOwn(body, key))) {
    return reply.code(403).send({ error: "supplier_profile_required" })
  }
  if (!Object.keys(profile).length) return reply.code(400).send({ error: "profile_update_required" })
  try {
    return reply.send({ profile: await repository.updateMyProfile(identity.sub, profile) })
  } catch (error) {
    if (error.code === "23505") return reply.code(409).send({ error: "phone_already_registered" })
    throw error
  }
})

app.post("/api/v1/me/reviews", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  const membershipId = request.body?.membershipId
  const rating = request.body?.rating
  const comment = typeof request.body?.comment === "string" ? request.body.comment.trim() : ""
  if (!isUuid(membershipId)) return reply.code(400).send({ error: "invalid_membership_id" })
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length < 1 || comment.length > 1000) {
    return reply.code(400).send({ error: "invalid_review" })
  }
  return reply.code(201).send({ review: await repository.createReview({ buyerId: identity.sub, membershipId, rating, comment }) })
})

app.post("/api/v1/me/memberships/:membershipId/payment-receipt", { bodyLimit: 1_500_000 }, async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  if (await requirePaymentNumber(reply)) return
  if (await requireVerifiedPhone(identity, reply)) return
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  const receiptResult = parseProductImageDataUrl(request.body?.receiptDataUrl, { maxBytes: 1024 * 1024 })
  if (receiptResult.error) return reply.code(400).send({ error: "invalid_payment_receipt" })
  const reference = request.body?.transferReference
  if (reference !== undefined && reference !== null && (typeof reference !== "string" || reference.trim().length > 80)) {
    return reply.code(400).send({ error: "invalid_transfer_reference" })
  }
  const result = await repository.submitPaymentReceipt({
    membershipId: request.params.membershipId,
    buyerId: identity.sub,
    receipt: receiptResult.image,
    paymentReference: reference?.trim() || null,
  })
  return reply.send(result)
})

app.get("/api/v1/deals/:dealId/reviews", async (request, reply) => {
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  return reply.send(await repository.dealReviews(request.params.dealId))
})

app.get("/api/v1/sellers/:sellerUserId/reviews", async (request, reply) => {
  if (!isUuid(request.params.sellerUserId)) return reply.code(400).send({ error: "invalid_seller_id" })
  return reply.send(await repository.sellerReviews(request.params.sellerUserId))
})

app.post("/api/v1/me/support-tickets", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  const subject = typeof request.body?.subject === "string" ? request.body.subject.trim() : ""
  const message = typeof request.body?.message === "string" ? request.body.message.trim() : ""
  if (subject.length < 3 || subject.length > 120 || message.length < 1 || message.length > 2000) {
    return reply.code(400).send({ error: "invalid_support_ticket" })
  }
  return reply.code(201).send({ ticket: await repository.createSupportTicket({ userId: identity.sub, subject, message }) })
})

app.get("/api/v1/me/support-tickets", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  return reply.send({ tickets: await repository.supportTickets(identity.sub) })
})

app.post("/api/v1/auth/bootstrap-admin", async (request, reply) => {
  if (!adminSetupToken) return reply.code(404).send({ error: "admin_setup_disabled" })
  if (!safeEqual(String(request.body?.setupCode ?? ""), adminSetupToken)) {
    return reply.code(401).send({ error: "invalid_admin_setup_code" })
  }
  const fullName = String(request.body?.name ?? "").trim()
  const email = normalizeEmail(request.body?.email)
  const password = request.body?.password
  if (fullName.length < 2 || fullName.length > 100 || !validEmail(email)) {
    return reply.code(400).send({ error: "valid_name_and_email_required" })
  }
  if (typeof password !== "string" || password.length < 12 || password.length > 128) {
    return reply.code(400).send({ error: "password_must_be_12_to_128_characters" })
  }

  const credentials = await hashPassword(password)
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT pg_advisory_xact_lock(780214, 2)")
    const existing = await client.query("SELECT 1 FROM users WHERE role = 'admin' AND password_hash IS NOT NULL LIMIT 1")
    if (existing.rowCount) {
      await client.query("ROLLBACK")
      return reply.code(409).send({ error: "admin_already_bootstrapped" })
    }
    const { rows } = await client.query(
      `INSERT INTO users (full_name, email, password_salt, password_hash, role)
       VALUES ($1, $2, $3, $4, 'admin')
       RETURNING id, full_name, email, role`,
      [fullName, email, credentials.salt, credentials.hash],
    )
    await client.query("COMMIT")
    return reply.code(201).send({ user: publicUser(rows[0]), accessToken: issueToken(rows[0], jwtSecret) })
  } catch (error) {
    await client.query("ROLLBACK")
    if (error.code === "23505") return reply.code(409).send({ error: "email_already_registered" })
    throw error
  } finally {
    client.release()
  }
})

const hm = (v) => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v ?? "").trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null }
const hmText = (n) => `${String(Math.floor(n / 60) % 24).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`
async function slotsList() {
  const { rows } = await pool.query("SELECT s.id, s.title, s.start_min, s.end_min, s.enabled, s.sort, COALESCE(array_agg(i.deal_id) FILTER (WHERE i.deal_id IS NOT NULL), '{}') AS deal_ids FROM deal_slots s LEFT JOIN deal_slot_items i ON i.slot_id = s.id GROUP BY s.id ORDER BY s.sort, s.created_at")
  return rows.map((r) => ({ id: r.id, title: r.title, from: hmText(r.start_min), to: r.end_min === 1440 ? "24:00" : hmText(r.end_min), enabled: r.enabled, dealIds: r.deal_ids }))
}
app.get("/api/v1/admin/slots", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send({ slots: await slotsList() })
})
app.put("/api/v1/admin/slots", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const list = request.body?.slots
  if (!Array.isArray(list) || list.length > 20) return reply.code(400).send({ error: "invalid_slots" })
  const clean = []
  for (const [i, sl] of list.entries()) {
    const title = String(sl?.title ?? "").trim().slice(0, 60)
    const from = hm(sl?.from)
    const to = String(sl?.to).trim() === "24:00" ? 1440 : hm(sl?.to)
    if (!title || from === null || to === null || to === 0) return reply.code(400).send({ error: "invalid_slot_times" })
    const ids = (Array.isArray(sl.dealIds) ? sl.dealIds : []).filter((x) => isUuid(x)).slice(0, 100)
    clean.push({ title, from, to, enabled: sl.enabled !== false, sort: i, ids })
  }
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("DELETE FROM deal_slots")
    for (const sl of clean) {
      const { rows } = await client.query("INSERT INTO deal_slots (title, start_min, end_min, enabled, sort) VALUES ($1,$2,$3,$4,$5) RETURNING id", [sl.title, sl.from, sl.to, sl.enabled, sl.sort])
      for (const d of sl.ids) await client.query("INSERT INTO deal_slot_items (slot_id, deal_id) SELECT $1, id FROM deals WHERE id = $2", [rows[0].id, d])
    }
    await client.query("COMMIT")
  } catch (e) { await client.query("ROLLBACK"); throw e } finally { client.release() }
  return reply.send({ slots: await slotsList() })
})
async function wheelConfig() {
  const { rows } = await pool.query("SELECT enabled, title, prizes, max_discount_egp, validity_hours FROM wheel_config WHERE singleton = true")
  const c = rows[0]
  return { enabled: c.enabled, title: c.title, prizes: c.prizes, maxDiscountEgp: c.max_discount_egp, validityHours: c.validity_hours }
}
function wheelPublic(c) {
  const total = c.prizes.reduce((a, p) => a + p.weight, 0) || 1
  return { enabled: c.enabled && c.prizes.length > 1, title: c.title, validityHours: c.validityHours, maxDiscountEgp: c.maxDiscountEgp,
    prizes: c.prizes.map((p) => ({ label: p.label, percent: p.percent, oddsPercent: Math.round(p.weight / total * 1000) / 10 })) }
}
const SMS_AR = "٠١٢٣٤٥٦٧٨٩"
function parseSmsAmount(text) {
  const t = String(text ?? "").replace(/[٠-٩]/g, (d) => String(SMS_AR.indexOf(d))).replace(/٫/g, ".").replace(/٬/g, ",")
  if (!/(استلا?م|استقبل|استقبال|received|وصلك|حول(ت)? لك|تحويل)/i.test(t)) return null
  if (/(تم (خصم|سحب)|sent to|paid to|دفع(ت)? لـ)/i.test(t) && !/(استلا?م|received|وصلك)/i.test(t)) return null
  const m = t.match(/([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)\s*(?:جنيه|ج\.م|EGP|LE|L\.E)/i) || t.match(/(?:جنيه|EGP|LE)\s*([0-9]+(?:\.[0-9]{1,2})?)/i)
  if (!m) return null
  const v = Math.round(Number(m[1].replace(/,/g, "")) * 100)
  return v > 0 ? v : null
}
async function smsSettings() {
  const { rows } = await pool.query("SELECT enabled, secret, sender_filter, window_minutes FROM sms_settings WHERE singleton = true")
  return rows[0]
}
async function smsMatchAndApprove(amountMinor, windowMin) {
  const { rows } = await pool.query(
    `SELECT p.membership_id FROM payments p JOIN deal_memberships m ON m.id = p.membership_id
     WHERE p.amount_minor = $1 AND p.payment_method = 'vodafone_cash' AND p.status IN ('awaiting_transfer','submitted')
       AND m.status = 'pending_payment' AND (m.reservation_expires_at IS NULL OR m.reservation_expires_at > now())
       AND p.sms_claimed_at IS NOT NULL AND p.sms_claimed_at > now() - make_interval(mins => $2)`, [amountMinor, windowMin])
  if (rows.length === 0) return { status: "unmatched" }
  if (rows.length > 1) return { status: "ambiguous" }
  try { await repository.reviewManualPayment({ membershipId: rows[0].membership_id, adminId: null, action: "approve", auto: true }) } catch { return { status: "error" } }
  return { status: "matched", membershipId: rows[0].membership_id }
}
app.post("/api/v1/sms/webhook", async (request, reply) => {
  const st = await smsSettings()
  const key = String(request.headers["x-webhook-key"] ?? request.query?.key ?? "")
  if (!st.secret || key.length !== st.secret.length || !timingSafeEqual(Buffer.from(key), Buffer.from(st.secret))) return reply.code(401).send({ error: "unauthorized" })
  if (!st.enabled) return reply.code(403).send({ error: "sms_confirm_disabled" })
  const b = request.body ?? {}
  const body = String(b.body ?? b.text ?? b.message ?? "").slice(0, 1000)
  const sender = String(b.from ?? b.sender ?? "").slice(0, 60)
  const smsId = String(b.id ?? b.sms_id ?? "").slice(0, 80) || null
  if (!body) return reply.code(400).send({ error: "empty_sms" })
  const dedupe = smsId ?? ("h:" + createHash("sha256").update(sender + "|" + body + "|" + String(b.ts ?? "")).digest("hex"))
  const filter = (st.sender_filter ?? "").trim().toLowerCase()
  const amount = parseSmsAmount(body)
  let status = "ignored", membershipId = null
  if (filter && !sender.toLowerCase().includes(filter)) status = "ignored_sender"
  else if (amount) { const r = await smsMatchAndApprove(amount, st.window_minutes); status = r.status; membershipId = r.membershipId ?? null }
  const ins = await pool.query("INSERT INTO sms_log (sms_id, sender, body, amount_minor, status, membership_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (sms_id) DO NOTHING RETURNING id", [dedupe, sender, body, amount, status, membershipId])
  if (!ins.rowCount) return reply.send({ ok: true, duplicate: true })
  return reply.send({ ok: true, status })
})
app.post("/api/v1/me/memberships/:membershipId/sms-claim", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  const st = await smsSettings()
  if (!st.enabled) return reply.code(403).send({ error: "sms_confirm_disabled" })
  const { rows } = await pool.query(
    `UPDATE payments p SET sms_claimed_at = now() FROM deal_memberships m
     WHERE m.id = p.membership_id AND m.id = $1 AND m.buyer_id = $2 AND m.status = 'pending_payment'
       AND p.payment_method = 'vodafone_cash' AND p.status IN ('awaiting_transfer','submitted') RETURNING p.amount_minor`, [request.params.membershipId, identity.sub])
  if (!rows.length) return reply.code(409).send({ error: "claim_not_available" })
  const amount = Number(rows[0].amount_minor)
  const { rows: logs } = await pool.query("SELECT id FROM sms_log WHERE status IN ('unmatched','ambiguous') AND amount_minor = $1 AND created_at > now() - make_interval(mins => $2)", [amount, st.window_minutes])
  if (logs.length === 1) {
    const r = await smsMatchAndApprove(amount, st.window_minutes)
    if (r.status === "matched") await pool.query("UPDATE sms_log SET status = 'matched', membership_id = $2 WHERE id = $1", [logs[0].id, r.membershipId])
  }
  return reply.send({ claimed: true })
})
app.get("/api/v1/me/memberships/:membershipId/payment-status", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  const { rows } = await pool.query("SELECT p.status FROM payments p JOIN deal_memberships m ON m.id = p.membership_id WHERE m.id = $1 AND m.buyer_id = $2", [request.params.membershipId, identity.sub])
  if (!rows.length) return reply.code(404).send({ error: "order_not_found" })
  return reply.send({ paymentStatus: rows[0].status })
})
app.get("/api/v1/sms/enabled", async (request, reply) => reply.send({ enabled: (await smsSettings()).enabled }))
app.get("/api/v1/admin/sms", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const st = await smsSettings()
  const { rows } = await pool.query("SELECT sender, left(body, 160) AS body, amount_minor, status, membership_id, created_at FROM sms_log ORDER BY created_at DESC LIMIT 40")
  return reply.send({ enabled: st.enabled, hasSecret: !!st.secret, secret: st.secret, senderFilter: st.sender_filter, windowMinutes: st.window_minutes, log: rows })
})
app.patch("/api/v1/admin/sms", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const b = request.body ?? {}
  let secret = (await smsSettings()).secret
  if (b.rotateSecret === true || !secret) secret = randomBytes(24).toString("hex")
  if (b.enabled === true && !secret) return reply.code(400).send({ error: "no_secret" })
  await pool.query("UPDATE sms_settings SET enabled = $1, secret = $2, sender_filter = $3, window_minutes = $4 WHERE singleton = true",
    [b.enabled === true, secret, String(b.senderFilter ?? "vodafone").trim().slice(0, 60), Math.max(5, Math.min(240, Math.floor(Number(b.windowMinutes) || 30)))])
  return reply.send({ ok: true })
})

app.get("/api/v1/flash", async (request, reply) => {
  const { rows } = await pool.query(
    `SELECT f.id, f.title, c.code, c.value, c.max_discount_minor, c.ends_at, c.usage_limit,
            (SELECT count(*)::int FROM coupon_redemptions r WHERE r.coupon_id = c.id) AS used
     FROM flash_offers f JOIN coupons c ON c.id = f.coupon_id
     WHERE f.enabled AND c.enabled AND c.starts_at <= now() AND c.ends_at > now()
     ORDER BY c.ends_at ASC LIMIT 3`)
  return reply.send({ offers: rows.filter((r) => r.usage_limit === null || r.used < r.usage_limit).map((r) => ({ id: r.id, title: r.title, code: r.code, percent: r.value / 100, maxDiscountEgp: r.max_discount_minor ? Number(r.max_discount_minor) / 100 : null, endsAt: r.ends_at })) })
})
app.get("/api/v1/admin/flash", async (request, reply) => {
  await requirePerm(request, "marketing_flash")
  const { rows } = await pool.query(
    `SELECT f.id, f.title, f.enabled, c.code, c.value, c.max_discount_minor, c.usage_limit, c.starts_at, c.ends_at,
            (SELECT count(*)::int FROM coupon_redemptions r WHERE r.coupon_id = c.id) AS used
     FROM flash_offers f JOIN coupons c ON c.id = f.coupon_id ORDER BY c.starts_at DESC LIMIT 30`)
  return reply.send({ offers: rows })
})
app.post("/api/v1/admin/flash", async (request, reply) => {
  const identity = await requirePerm(request, "marketing_flash")
  const b = request.body ?? {}
  const title = String(b.title ?? "").trim().slice(0, 60)
  const percent = Math.floor(Number(b.percent))
  const maxEgp = Math.floor(Number(b.maxDiscountEgp))
  const minutes = Math.floor(Number(b.durationMinutes))
  const startsAt = b.startsAt ? new Date(b.startsAt) : new Date()
  const limit = b.usageLimit == null || b.usageLimit === "" ? null : Math.floor(Number(b.usageLimit))
  if (!title || !(percent >= 1 && percent <= 90) || !(maxEgp >= 1 && maxEgp <= 1000) || !(minutes >= 5 && minutes <= 10080) || Number.isNaN(startsAt.getTime()) || (limit !== null && !(limit >= 1))) return reply.code(400).send({ error: "invalid_flash_offer" })
  const code = "FLASH-" + randomBytes(4).toString("hex").toUpperCase()
  const ends = new Date(startsAt.getTime() + minutes * 60_000)
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const c = await client.query("INSERT INTO coupons (code, discount_type, value, max_discount_minor, usage_limit, per_user_limit, starts_at, ends_at, created_by) VALUES ($1,'percent',$2,$3,$4,1,$5,$6,$7) RETURNING id", [code, percent * 100, maxEgp * 100, limit, startsAt, ends, identity.sub])
    await client.query("INSERT INTO flash_offers (title, coupon_id) VALUES ($1,$2)", [title, c.rows[0].id])
    await client.query("COMMIT")
  } catch (e) { await client.query("ROLLBACK"); throw e } finally { client.release() }
  return reply.send({ ok: true, code })
})
app.patch("/api/v1/admin/flash/:id", async (request, reply) => {
  await requirePerm(request, "marketing_flash")
  if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_id" })
  await pool.query("UPDATE flash_offers SET enabled = $2 WHERE id = $1", [request.params.id, request.body?.enabled === true])
  return reply.send({ ok: true })
})

app.get("/api/v1/admin/staff", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const { rows } = await pool.query("SELECT id, full_name, email, phone, is_active, staff_permissions, created_at FROM users WHERE role = 'staff' ORDER BY created_at DESC")
  return reply.send({ staff: rows.map((r) => ({ id: r.id, name: r.full_name, email: r.email, phone: r.phone, isActive: r.is_active, permissions: r.staff_permissions })), allPermissions: STAFF_PERMS })
})
app.post("/api/v1/admin/staff", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const b = request.body ?? {}
  const name = String(b.name ?? "").trim().slice(0, 80), email = String(b.email ?? "").trim().toLowerCase()
  const password = String(b.password ?? "")
  if (!name || !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,20}$/.test(email)) return reply.code(400).send({ error: "valid_name_and_email_required" })
  if (password.length < 12 || password.length > 128) return reply.code(400).send({ error: "password_must_be_12_to_128_characters" })
  const perms = (Array.isArray(b.permissions) ? b.permissions : []).filter((x) => STAFF_PERMS.includes(x))
  const credentials = await hashPassword(password)
  try {
    const { rows } = await pool.query(
      "INSERT INTO users (full_name, email, password_salt, password_hash, role, staff_permissions) VALUES ($1,$2,$3,$4,'staff',$5) RETURNING id",
      [name, email, credentials.salt, credentials.hash, perms])
    return reply.code(201).send({ id: rows[0].id })
  } catch (e) { if (e.code === "23505") return reply.code(409).send({ error: "email_already_registered" }); throw e }
})
app.patch("/api/v1/admin/staff/:id", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_id" })
  const b = request.body ?? {}
  const perms = (Array.isArray(b.permissions) ? b.permissions : []).filter((x) => STAFF_PERMS.includes(x))
  const { rowCount } = await pool.query("UPDATE users SET staff_permissions = $2, is_active = $3 WHERE id = $1 AND role = 'staff'", [request.params.id, perms, b.isActive !== false])
  if (!rowCount) return reply.code(404).send({ error: "staff_not_found" })
  return reply.send({ ok: true })
})
app.post("/api/v1/admin/orders/:membershipId/message", async (request, reply) => {
  const identity = await requirePerm(request, "message_buyers")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  const text = String(request.body?.text ?? "").trim()
  if (text.length < 2 || text.length > 1000) return reply.code(400).send({ error: "invalid_message" })
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const { rows } = await client.query("SELECT m.buyer_id, p.name FROM deal_memberships m JOIN deals d ON d.id = m.deal_id JOIN products p ON p.id = d.product_id WHERE m.id = $1", [request.params.membershipId])
    if (!rows[0]) { await client.query("ROLLBACK"); return reply.code(404).send({ error: "order_not_found" }) }
    await client.query("INSERT INTO support_tickets (user_id, subject, message, status, admin_reply, replied_by, replied_at) VALUES ($1,$2,$3,'in_progress',$4,$5,now())",
      [rows[0].buyer_id, ("رسالة من فريق الدعم: " + rows[0].name).slice(0, 120), "(رسالة من فريق الدعم)", text, identity.sub])
    const sent = await enqueueWhatsAppEvent(client, "staff.message", rows[0].buyer_id, { order: { id: request.params.membershipId, productName: rows[0].name }, text })
    await enqueuePushNotification(client, rows[0].buyer_id, "staff.message", { title: "رسالة من فريق الدعم", body: text.slice(0, 120), data: { orderId: request.params.membershipId } })
    await client.query("COMMIT")
    return reply.send({ ok: true, whatsapp: sent })
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e } finally { client.release() }
})

const FLAG_KEYS = ["tier_pricing", "share_deal", "cod_lock", "seller_ratings", "telegram_report", "loyalty_tiers", "seller_payouts", "courier_dispatch", "buyer_cart", "demo_joinable"]
app.get("/api/v1/me/cod-status", async (request, reply) => {
  const identity = requireRole(authenticated(request), "buyer")
  const lock = await flag(pool, "cod_lock")
  if (!lock.enabled) return reply.send({ locked: false })
  const n = await codFailedCount(pool, identity.sub)
  return reply.send({ locked: n >= Number(lock.config.maxFailed ?? 2), failed: n })
})

app.get("/api/v1/features", async (request, reply) => {
  const { rows } = await pool.query("SELECT key, enabled, config FROM feature_flags WHERE key IN ('tier_pricing','share_deal','seller_ratings','loyalty_tiers','seller_payouts','courier_dispatch','buyer_cart','demo_joinable')")
  return reply.send({ features: Object.fromEntries(rows.map((r) => [r.key, { enabled: r.enabled, config: r.key === "loyalty_tiers" ? r.config : {} }])) })
})
app.get("/api/v1/admin/features", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const { rows } = await pool.query("SELECT key, enabled, config FROM feature_flags")
  return reply.send({ features: rows.map((r) => r.key === "telegram_report" ? { ...r, config: { chatId: r.config.chatId ?? "", hour: r.config.hour ?? 21, tokenSaved: !!(r.config.botToken || process.env.TELEGRAM_BOT_TOKEN) } } : r) })
})
app.patch("/api/v1/admin/features/:key", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!FLAG_KEYS.includes(request.params.key)) return reply.code(404).send({ error: "unknown_feature" })
  const b = request.body ?? {}
  const cur = await flag(pool, request.params.key)
  let config = cur.config
  if (b.config && typeof b.config === "object") {
    const c = b.config
    if (request.params.key === "cod_lock") config = { maxFailed: Math.max(1, Math.min(10, Math.floor(Number(c.maxFailed) || 2))) }
    else if (request.params.key === "courier_dispatch") config = { companies: (Array.isArray(c.companies) ? c.companies : []).map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 20), offerMinutes: Math.max(1, Math.min(120, Math.floor(Number(c.offerMinutes) || 10))) }
    else if (request.params.key === "seller_payouts") config = { feePercent: Math.max(0, Math.min(50, Number(c.feePercent) || 0)), minEgp: Math.max(1, Math.min(100000, Math.floor(Number(c.minEgp) || 100))) }
    else if (request.params.key === "loyalty_tiers") config = { tiers: (Array.isArray(c.tiers) ? c.tiers : []).slice(0, 6).map((t) => ({ name: String(t.name ?? "").slice(0, 30), minPoints: Math.max(0, Math.floor(Number(t.minPoints) || 0)), bonusPercent: Math.max(0, Math.min(50, Number(t.bonusPercent) || 0)) })).filter((t) => t.name).sort((a, b2) => a.minPoints - b2.minPoints) }
    else if (request.params.key === "telegram_report") config = { ...cur.config, chatId: String(c.chatId ?? "").trim().slice(0, 40), hour: Math.max(0, Math.min(23, Math.floor(Number(c.hour) || 21))) }
    if (request.params.key === "telegram_report" && typeof c.botToken === "string" && /^\d{6,}:[\w-]{20,}$/.test(c.botToken.trim())) config.botToken = c.botToken.trim()
  }
  await pool.query("UPDATE feature_flags SET enabled = $2, config = $3::jsonb WHERE key = $1", [request.params.key, b.enabled === true, JSON.stringify(config)])
  return reply.send({ ok: true })
})
app.post("/api/v1/admin/telegram/test", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  try {
    return reply.send(await sendReport(pool, { force: true }))
  } catch (e) {
    return reply.code(400).send({ error: "telegram_failed", message: String(e.message).slice(0, 120) })
  }
})
app.get("/api/v1/seller/earnings", async (request, reply) => {
  const identity = requireRole(authenticated(request), "supplier")
  return reply.send(await sellerEarnings(pool, identity.sub))
})
app.post("/api/v1/seller/payouts", async (request, reply) => {
  const identity = requireRole(authenticated(request), "supplier")
  const f = await flag(pool, "seller_payouts")
  if (!f.enabled) return reply.code(403).send({ error: "payouts_disabled" })
  const b = request.body ?? {}
  const amount = Math.round(Number(b.amountEgp) * 100)
  const method = ["vodafone_cash", "instapay", "bank"].includes(b.method) ? b.method : null
  const account = String(b.account ?? "").trim().slice(0, 80)
  if (!method || account.length < 6) return reply.code(400).send({ error: "invalid_payout_details" })
  if (!Number.isFinite(amount) || amount < Number(f.config.minEgp ?? 100) * 100) return reply.code(400).send({ error: "below_minimum_payout" })
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identity.sub])
    const e = await sellerEarnings(client, identity.sub)
    if (amount > Math.round(e.available * 100)) { await client.query("ROLLBACK"); return reply.code(409).send({ error: "insufficient_available_balance" }) }
    const { rows } = await client.query("INSERT INTO seller_payout_requests (seller_user_id, amount_minor, method, account) VALUES ($1,$2,$3,$4) RETURNING id", [identity.sub, amount, method, account])
    await client.query("COMMIT")
    return reply.code(201).send({ id: rows[0].id })
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {})
    throw e
  } finally {
    client.release()
  }
})
app.get("/api/v1/admin/payouts", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const { rows } = await pool.query(
    `SELECT r.id, r.amount_minor, r.method, r.account, r.status, r.note, r.created_at, u.full_name, u.phone
     FROM seller_payout_requests r JOIN users u ON u.id = r.seller_user_id ORDER BY (r.status = 'requested') DESC, r.created_at DESC LIMIT 100`)
  return reply.send({ payouts: rows.map((r) => ({ id: r.id, amount: Number(r.amount_minor) / 100, method: r.method, account: r.account, status: r.status, note: r.note, createdAt: r.created_at, seller: r.full_name, phone: r.phone })) })
})
app.patch("/api/v1/admin/payouts/:id", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_id" })
  const action = request.body?.action
  if (!["paid", "reject"].includes(action)) return reply.code(400).send({ error: "invalid_action" })
  const note = String(request.body?.note ?? "").slice(0, 300)
  const { rowCount } = await pool.query("UPDATE seller_payout_requests SET status = $2, note = $3, reviewed_at = now() WHERE id = $1 AND status = 'requested'", [request.params.id, action === "paid" ? "paid" : "rejected", note])
  if (!rowCount) return reply.code(404).send({ error: "payout_not_pending" })
  return reply.send({ ok: true })
})
app.get("/api/v1/admin/deals/:dealId/tiers", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_id" })
  const { rows } = await pool.query("SELECT min_qty, unit_price_minor FROM deal_price_tiers WHERE deal_id = $1 ORDER BY min_qty", [request.params.dealId])
  return reply.send({ tiers: rows.map((r) => ({ minQty: r.min_qty, price: Number(r.unit_price_minor) / 100 })) })
})
app.put("/api/v1/admin/deals/:dealId/tiers", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_id" })
  const list = Array.isArray(request.body?.tiers) ? request.body.tiers.slice(0, 6) : []
  const { rows: d } = await pool.query("SELECT unit_price_minor, moq FROM deals WHERE id = $1", [request.params.dealId])
  if (!d[0]) return reply.code(404).send({ error: "deal_not_found" })
  const tiers = list.map((t) => ({ q: Math.floor(Number(t.minQty)), p: Math.round(Number(t.price) * 100) }))
  if (tiers.some((t) => !(t.q > 1) || !(t.p > 0) || t.p >= Number(d[0].unit_price_minor))) return reply.code(400).send({ error: "tier_must_be_cheaper_than_group_price" })
  const sorted = [...tiers].sort((a, b2) => a.q - b2.q)
  for (let i = 1; i < sorted.length; i++) if (sorted[i].p >= sorted[i - 1].p || sorted[i].q === sorted[i - 1].q) return reply.code(400).send({ error: "tiers_must_get_cheaper_with_quantity" })
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("DELETE FROM deal_price_tiers WHERE deal_id = $1", [request.params.dealId])
    for (const t of tiers) await client.query("INSERT INTO deal_price_tiers (deal_id, min_qty, unit_price_minor) VALUES ($1,$2,$3)", [request.params.dealId, t.q, t.p])
    await client.query("COMMIT")
  } catch (e) { await client.query("ROLLBACK"); throw e } finally { client.release() }
  return reply.send({ ok: true })
})

app.post("/api/v1/admin/customers/:customerId/cod-unlock", async (request, reply) => {
  await requirePerm(request, "orders_manage")
  if (!isUuid(request.params.customerId)) return reply.code(400).send({ error: "invalid_id" })
  await pool.query("UPDATE users SET cod_lock_reset_at = now() WHERE id = $1 AND role = 'buyer'", [request.params.customerId])
  return reply.send({ ok: true })
})

app.get("/api/v1/wheel", async (request, reply) => reply.send(wheelPublic(await wheelConfig())))
app.post("/api/v1/wheel/spin", async (request, reply) => {
  const cfgW = await wheelConfig()
  if (!cfgW.enabled || cfgW.prizes.length < 2) return reply.code(403).send({ error: "wheel_disabled" })
  const raw = String(request.body?.contact ?? "").trim().toLowerCase()
  let contact = null
  if (/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,20}$/.test(raw)) contact = raw
  else { const d = raw.replace(/[\s-]/g, ""); if (/^(\+?20|0)?1[0125][0-9]{8}$/.test(d)) contact = "ph:" + d.replace(/^(\+?20|0)/, "") }
  if (!contact) return reply.code(400).send({ error: "invalid_contact" })
  const ip = String(request.ip ?? "")
  const { rows: recent } = await pool.query("SELECT count(*)::int AS n FROM wheel_spins WHERE ip = $1 AND created_at > now() - interval '24 hours'", [ip])
  if (recent[0].n >= 5) return reply.code(429).send({ error: "too_many_spins" })
  const total = cfgW.prizes.reduce((a, p) => a + p.weight, 0)
  let pick = randomInt(0, total), index = 0
  for (const [i, p] of cfgW.prizes.entries()) { if (pick < p.weight) { index = i; break } pick -= p.weight }
  const prize = cfgW.prizes[index]
  let code = null, expires = null
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const ins = await client.query("INSERT INTO wheel_spins (contact, ip, prize_label, percent) VALUES ($1,$2,$3,$4) ON CONFLICT (contact) DO NOTHING RETURNING id", [contact, ip, prize.label, prize.percent])
    if (!ins.rowCount) { await client.query("ROLLBACK"); return reply.code(409).send({ error: "already_spun" }) }
    if (prize.percent > 0) {
      code = "WHEEL-" + randomBytes(5).toString("hex").toUpperCase()
      expires = new Date(Date.now() + cfgW.validityHours * 3600_000)
      await client.query("INSERT INTO coupons (code, discount_type, value, max_discount_minor, usage_limit, per_user_limit, ends_at) VALUES ($1,'percent',$2,$3,1,1,$4)", [code, prize.percent * 100, cfgW.maxDiscountEgp * 100, expires])
      await client.query("UPDATE wheel_spins SET coupon_code = $2 WHERE id = $1", [ins.rows[0].id, code])
    }
    await client.query("COMMIT")
  } catch (e) { await client.query("ROLLBACK"); throw e } finally { client.release() }
  return reply.send({ index, label: prize.label, percent: prize.percent, couponCode: code, expiresAt: expires, maxDiscountEgp: cfgW.maxDiscountEgp })
})
app.get("/api/v1/admin/wheel", async (request, reply) => {
  await requirePerm(request, "marketing_wheel")
  const { rows } = await pool.query("SELECT prize_label, percent, coupon_code, created_at, left(contact, 3) || '***' AS who FROM wheel_spins ORDER BY created_at DESC LIMIT 30")
  const { rows: cnt } = await pool.query("SELECT count(*)::int AS spins, count(*) FILTER (WHERE percent > 0)::int AS wins FROM wheel_spins")
  return reply.send({ config: await wheelConfig(), stats: cnt[0], recent: rows })
})
app.patch("/api/v1/admin/wheel", async (request, reply) => {
  await requirePerm(request, "marketing_wheel")
  const b = request.body ?? {}
  const prizes = (Array.isArray(b.prizes) ? b.prizes : []).slice(0, 12).map((p) => ({ label: String(p?.label ?? "").trim().slice(0, 40), percent: Math.max(0, Math.min(90, Math.floor(Number(p?.percent) || 0))), weight: Math.max(0, Math.min(1000, Math.floor(Number(p?.weight) || 0))) })).filter((p) => p.label && p.weight > 0)
  if (prizes.length < 2 && b.enabled === true) return reply.code(400).send({ error: "wheel_needs_two_prizes" })
  await pool.query("UPDATE wheel_config SET enabled = $1, title = $2, prizes = $3::jsonb, max_discount_egp = $4, validity_hours = $5 WHERE singleton = true",
    [b.enabled === true, String(b.title ?? "عجلة الحظ").trim().slice(0, 40) || "عجلة الحظ", JSON.stringify(prizes), Math.max(1, Math.min(1000, Math.floor(Number(b.maxDiscountEgp) || 30))), Math.max(1, Math.min(720, Math.floor(Number(b.validityHours) || 72)))])
  return reply.send({ config: await wheelConfig() })
})

app.get("/api/v1/deals/slots", async (request, reply) => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date())
  const now = Number(parts.find((p) => p.type === "hour").value) % 24 * 60 + Number(parts.find((p) => p.type === "minute").value)
  const active = (await slotsList()).filter((sl) => {
    if (!sl.enabled) return false
    const a = hm(sl.from), b = sl.to === "24:00" ? 1440 : hm(sl.to)
    return a < b ? now >= a && now < b : now >= a || now < b
  })
  return reply.send({ slots: active.map((sl) => ({ id: sl.id, title: sl.title, from: sl.from, to: sl.to, dealIds: sl.dealIds })) })
})

app.get("/api/v1/deals/sections", async (request, reply) => {
  const latitude = Number(request.query.lat)
  const longitude = Number(request.query.lng)
  const radiusKm = Number(request.query.radius_km ?? 2)
  const coordinates = parseEgyptianLocation({ latitude, longitude })
  if (coordinates.error) return reply.code(400).send({ error: coordinates.error })
  if (!Number.isFinite(radiusKm) || radiusKm < 1 || radiusKm > 5) return reply.code(400).send({ error: "radius_must_be_between_1_and_5_km" })
  return reply.send(await repository.dealSections({ latitude, longitude, radiusKm }))
})

app.get("/api/v1/deals/nearby", async (request, reply) => {
  const settings = await repository.appSettings()
  if (settings.maintenance_mode) return reply.code(503).send({ error: "maintenance_mode" })
  const latitude = Number(request.query.lat)
  const longitude = Number(request.query.lng)
  const radiusKm = Number(request.query.radius_km ?? 2)
  const coordinates = parseEgyptianLocation({ latitude, longitude })
  if (coordinates.error) return reply.code(400).send({ error: coordinates.error })
  if (!Number.isFinite(radiusKm) || radiusKm < 1 || radiusKm > 5) {
    return reply.code(400).send({ error: "radius_must_be_between_1_and_5_km" })
  }
  const deals = await applyTiers(pool, await repository.nearby({ latitude, longitude, radiusKm }))
  return reply.send({ deals })
})

app.get("/api/v1/deals/highlights", async (request, reply) => {
  const latitude = Number(request.query.lat)
  const longitude = Number(request.query.lng)
  const radiusKm = Number(request.query.radius_km ?? 2)
  const coordinates = parseEgyptianLocation({ latitude, longitude })
  if (coordinates.error) return reply.code(400).send({ error: coordinates.error })
  if (!Number.isFinite(radiusKm) || radiusKm < 1 || radiusKm > 50) {
    return reply.code(400).send({ error: "radius_must_be_between_1_and_50_km" })
  }
  return reply.send(await repository.highlights({ latitude, longitude, radiusKm }))
})

app.get("/api/v1/deals/:dealId/image", async (request, reply) => {
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  const image = await repository.dealImage(request.params.dealId)
  if (!image) return reply.code(404).send({ error: "deal_image_not_found" })
  return reply
    .header("Content-Type", image.mimeType)
    .header("Content-Length", String(image.bytes.length))
    .header("X-Content-Type-Options", "nosniff")
    .header("Cache-Control", "public, max-age=300")
    .send(image.bytes)
})

app.get("/api/v1/me/memberships", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  return reply.send({ memberships: await repository.buyerMemberships(identity.sub) })
})

app.get("/api/v1/me/loyalty", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  return reply.send(await repository.buyerLoyalty(identity.sub))
})

app.delete("/api/v1/me/memberships/:membershipId", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_membership_id" })
  return reply.send(await repository.cancelBuyerMembership(identity.sub, request.params.membershipId))
})

app.get("/api/v1/me/cart", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  return reply.send({ items: await repository.buyerCart(identity.sub) })
})

app.put("/api/v1/me/cart/items/:dealId", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  const quantity = Number(request.body?.quantity)
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000) {
    return reply.code(400).send({ error: "quantity_must_be_1_to_1000000" })
  }
  const settings = await repository.appSettings()
  if (settings.maintenance_mode || !settings.orders_enabled) return reply.code(403).send({ error: "orders_paused" })
  return reply.send({ item: await repository.setCartItem({ buyerId: identity.sub, dealId: request.params.dealId, quantity }) })
})

app.delete("/api/v1/me/cart/items/:dealId", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  return reply.send(await repository.removeCartItem(identity.sub, request.params.dealId))
})

app.get("/api/v1/push/public-key", async (request, reply) => {
  return reply.send({ publicKey: await webPushPublicKey(pool) })
})

app.post("/api/v1/me/web-push", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  const sub = request.body?.subscription
  const endpoint = sub?.endpoint, p256dh = sub?.keys?.p256dh, auth = sub?.keys?.auth
  if (typeof endpoint !== "string" || !/^https:\/\//.test(endpoint) || endpoint.length > 1000 ||
      typeof p256dh !== "string" || p256dh.length > 200 || typeof auth !== "string" || auth.length > 100) {
    return reply.code(400).send({ error: "invalid_push_subscription" })
  }
  await pool.query(
    `INSERT INTO web_push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    [identity.sub, endpoint, p256dh, auth],
  )
  return reply.code(204).send()
})

app.delete("/api/v1/me/web-push", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  await pool.query("DELETE FROM web_push_subscriptions WHERE user_id = $1 AND endpoint = $2", [identity.sub, String(request.body?.endpoint ?? "")])
  return reply.code(204).send()
})

app.post("/api/v1/me/push-devices", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  const token = request.body?.token
  const platform = request.body?.platform
  if (typeof token !== "string" || token.length > 200 || !/^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/.test(token) ||
      !["android", "ios"].includes(platform)) {
    return reply.code(400).send({ error: "valid_expo_push_token_required" })
  }
  await pool.query(
    `INSERT INTO push_devices (user_id, expo_push_token, platform)
     VALUES ($1, $2, $3)
     ON CONFLICT (expo_push_token) DO UPDATE
     SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, updated_at = now()`,
    [identity.sub, token, platform],
  )
  return reply.code(204).send()
})

app.delete("/api/v1/me/push-devices/:token", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer", "supplier")
  const token = decodeURIComponent(request.params.token)
  await pool.query("DELETE FROM push_devices WHERE user_id = $1 AND expo_push_token = $2", [identity.sub, token])
  return reply.code(204).send()
})

app.patch("/api/v1/me/notifications/whatsapp", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  const optIn = request.body?.whatsappOptIn
  const phone = normalizePhone(request.body?.phone)
  if (typeof optIn !== "boolean" || (request.body?.phone && !phone) || (optIn && !phone)) {
    return reply.code(400).send({ error: "valid_phone_required_for_whatsapp" })
  }
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const { rows } = await client.query(
      `UPDATE users SET phone = COALESCE($2, phone), whatsapp_opt_in = $3
       WHERE id = $1 AND role = 'buyer'
       RETURNING whatsapp_opt_in`,
      [identity.sub, phone, optIn],
    )
    if (!rows.length) {
      await client.query("ROLLBACK")
      return reply.code(404).send({ error: "customer_not_found" })
    }
    if (!optIn) {
      await client.query(
        `UPDATE notification_outbox
         SET suppressed_at = now(), locked_at = NULL,
             last_error = 'suppressed:whatsapp_opt_out', payload = '{}'::jsonb
         WHERE user_id = $1 AND channel = 'n8n' AND sent_at IS NULL AND suppressed_at IS NULL`,
        [identity.sub],
      )
    }
    await client.query("COMMIT")
    return reply.send({ whatsappOptIn: rows[0].whatsapp_opt_in })
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
})

app.get("/api/v1/seller/deals", async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  return reply.send({ deals: await repository.sellerDeals(identity.sub) })
})

app.get("/api/v1/seller/orders", async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  return reply.send({ orders: await repository.sellerOrders(identity.sub) })
})

app.get("/api/v1/seller/reviews", async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  return reply.send(await repository.sellerReviews(identity.sub))
})

app.get("/api/v1/seller/notifications", async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  return reply.send({ notifications: await repository.sellerNotifications(identity.sub) })
})

app.patch("/api/v1/seller/orders/:membershipId/fulfillment", async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  return reply.send(await repository.setFulfillment({
    membershipId: request.params.membershipId,
    ownerUserId: identity.sub,
    pickupCode: request.body?.pickupCode,
    ...fulfillmentUpdate(request.body),
  }))
})

app.patch("/api/v1/seller/deals/:dealId/inventory", async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  return reply.send(await repository.updateDealInventory({
    dealId: request.params.dealId,
    ownerUserId: identity.sub,
    ...inventoryUpdate(request.body),
  }))
})

app.post("/api/v1/seller/deals", { bodyLimit: 512 * 1024 }, async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  if (await requireVerifiedPhone(identity, reply)) return
  const body = request.body ?? {}
  const settings = await repository.appSettings()
  if (settings.maintenance_mode) return reply.code(503).send({ error: "maintenance_mode" })
  if (!settings.deal_creation_enabled) return reply.code(403).send({ error: "deal_creation_paused" })
  const name = String(body.name ?? "").trim()
  const category = normalizeProductCategory(body.category)
  const emoji = String(body.emoji ?? "🛍️").trim()
  const unit = String(body.unit ?? "").trim()
  const pickupLabel = String(body.pickupLabel ?? "").trim()
  const price = Number(body.price)
  const retailPrice = Number(body.retailPrice)
  const moq = Number(body.moq)
  const maxQuantity = body.maxQuantity == null || body.maxQuantity === "" ? null : Number(body.maxQuantity)
  const stockQuantity = Number(body.stockQuantity)
  const acceptsShipping = body.acceptsShipping
  const acceptsPickup = body.acceptsPickup
  const suppliedCoordinates = [body.latitude, body.longitude].some((value) => value !== undefined && value !== null && value !== "")
  const coordinates = suppliedCoordinates
    ? parseEgyptianLocation({ latitude: body.latitude, longitude: body.longitude })
    : { location: { latitude: 31.1335, longitude: 30.646 } }
  const latitude = coordinates.location?.latitude
  const longitude = coordinates.location?.longitude
  const endsAt = new Date(body.endsAt ?? Date.now() + 30 * 24 * 60 * 60 * 1000)
  if (name.length < 2 || name.length > 100 || unit.length < 1 || unit.length > 30 || emoji.length > 12) {
    return reply.code(400).send({ error: "invalid_product_details" })
  }
  if (!category) return reply.code(400).send({ error: "invalid_product_category" })
  if (coordinates.error) return reply.code(400).send({ error: coordinates.error })
  if (pickupLabel.length < 3 || pickupLabel.length > 150) return reply.code(400).send({ error: "pickup_label_required" })
  if (!Number.isFinite(price) || price <= 0 || price > 10_000_000 || !Number.isFinite(retailPrice) || retailPrice < price || retailPrice > 10_000_000) {
    return reply.code(400).send({ error: "invalid_product_price" })
  }
  if (!Number.isInteger(moq) || moq < 1 || moq > 1_000_000 ||
      (maxQuantity !== null && (!Number.isSafeInteger(maxQuantity) || maxQuantity < moq || maxQuantity > 1_000_000))) {
    return reply.code(400).send({ error: "invalid_group_quantity" })
  }
  if (!Number.isSafeInteger(stockQuantity) || stockQuantity < moq || stockQuantity > 1_000_000) {
    return reply.code(400).send({ error: "invalid_stock_quantity" })
  }
  if (typeof acceptsShipping !== "boolean" || typeof acceptsPickup !== "boolean" || (!acceptsShipping && !acceptsPickup)) {
    return reply.code(400).send({ error: "fulfillment_option_required" })
  }
  if ((acceptsShipping && !settings.merchant_shipping_enabled) || (acceptsPickup && !settings.self_pickup_enabled)) {
    return reply.code(403).send({ error: "fulfillment_option_disabled" })
  }
  let image = null
  if (body.imageDataUrl !== undefined && body.imageDataUrl !== null) {
    const imageResult = parseProductImageDataUrl(body.imageDataUrl)
    if (imageResult.error) return reply.code(400).send({ error: imageResult.error })
    image = imageResult.image
  }
  if (Number.isNaN(endsAt.getTime()) || endsAt <= new Date() || endsAt > new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)) {
    return reply.code(400).send({ error: "deal_end_must_be_within_90_days" })
  }
  const deal = await repository.createOffer({
    userId: identity.sub,
    name,
    category,
    emoji,
    unit,
    price,
    retailPrice,
    moq,
    maxQuantity,
    stockQuantity,
    acceptsShipping,
    acceptsPickup,
    latitude,
    longitude,
    pickupLabel,
    endsAt,
    image,
  })
  return reply.code(201).send({ deal })
})

app.patch("/api/v1/seller/deals/:dealId", { bodyLimit: 512 * 1024 }, async (request, reply) => {
  const identity = await requireAuthenticated(request, "supplier")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  if (!Object.hasOwn(request.body ?? {}, "imageDataUrl")) return reply.code(400).send({ error: "image_update_required" })
  let image = null
  if (request.body.imageDataUrl !== null) {
    const imageResult = parseProductImageDataUrl(request.body.imageDataUrl)
    if (imageResult.error) return reply.code(400).send({ error: imageResult.error })
    image = imageResult.image
  }
  return reply.send(await repository.updateDealImage({ dealId: request.params.dealId, ownerUserId: identity.sub, image }))
})

app.get("/api/v1/admin/dashboard", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send(await repository.adminDashboard())
})

app.get("/api/v1/admin/support-tickets", async (request, reply) => {
  await requirePerm(request, "support_chat")
  const limit = Number(request.query.limit ?? 100)
  const offset = Number(request.query.offset ?? 0)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 10_000) {
    return reply.code(400).send({ error: "invalid_pagination" })
  }
  return reply.send({ tickets: await repository.adminSupportTickets({ limit, offset }) })
})

app.patch("/api/v1/admin/support-tickets/:ticketId", async (request, reply) => {
  const identity = await requirePerm(request, "support_chat")
  if (!isUuid(request.params.ticketId)) return reply.code(400).send({ error: "invalid_ticket_id" })
  const body = request.body ?? {}
  let status
  let response
  if (Object.hasOwn(body, "status")) {
    status = body.status
    if (!["open", "in_progress", "resolved", "closed"].includes(status)) return reply.code(400).send({ error: "invalid_support_ticket_status" })
  }
  if (Object.hasOwn(body, "reply")) {
    if (body.reply !== null && typeof body.reply !== "string") return reply.code(400).send({ error: "invalid_support_reply" })
    response = body.reply === null ? null : body.reply.trim()
    if ((response ?? "").length > 2000) return reply.code(400).send({ error: "invalid_support_reply" })
  }
  if (status === undefined && response === undefined) return reply.code(400).send({ error: "support_ticket_update_required" })
  return reply.send({ ticket: await repository.updateSupportTicket({ ticketId: request.params.ticketId, adminId: identity.sub, status, reply: response }) })
})

app.get("/api/v1/admin/sellers/:userId", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.userId)) return reply.code(400).send({ error: "invalid_user_id" })
  const seller = await repository.adminSellerProfile(request.params.userId)
  if (!seller) return reply.code(404).send({ error: "seller_not_found" })
  return reply.send({ seller })
})

app.get("/api/v1/admin/orders", async (request, reply) => {
  await requirePerm(request, "orders_view")
  const limit = Number(request.query.limit ?? 100)
  const offset = Number(request.query.offset ?? 0)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 10_000) {
    return reply.code(400).send({ error: "invalid_pagination" })
  }
  return reply.send({ orders: await repository.adminOrders({ limit, offset }) })
})

app.get("/api/v1/admin/payments/pending", async (request, reply) => {
  await requirePerm(request, "payments_review")
  const limit = Number(request.query.limit ?? 100)
  const offset = Number(request.query.offset ?? 0)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 10_000) {
    return reply.code(400).send({ error: "invalid_pagination" })
  }
  return reply.send({ payments: await repository.adminPendingPayments({ limit, offset }) })
})

app.get("/api/v1/admin/payments/:membershipId/receipt", async (request, reply) => {
  await requirePerm(request, "payments_review")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  const receipt = await repository.adminPaymentReceipt(request.params.membershipId)
  if (!receipt) return reply.code(404).send({ error: "payment_receipt_not_found" })
  return reply
    .header("Content-Type", receipt.mimeType)
    .header("Content-Length", String(receipt.bytes.length))
    .header("X-Content-Type-Options", "nosniff")
    .header("Cache-Control", "private, no-store")
    .send(receipt.bytes)
})

app.patch("/api/v1/admin/payments/:membershipId", async (request, reply) => {
  const identity = await requirePerm(request, "payments_review")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  const action = request.body?.action
  if (!["approve", "reject"].includes(action)) return reply.code(400).send({ error: "invalid_payment_review_action" })
  const note = request.body?.note
  if (action === "reject" && (typeof note !== "string" || note.trim().length < 3 || note.trim().length > 300)) {
    return reply.code(400).send({ error: "payment_rejection_note_required" })
  }
  return reply.send(await repository.reviewManualPayment({
    membershipId: request.params.membershipId,
    adminId: identity.sub,
    action,
    note,
  }))
})

app.get("/api/v1/admin/customers", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const limit = Number(request.query.limit ?? 50)
  const offset = Number(request.query.offset ?? 0)
  const search = typeof request.query.search === "string" ? request.query.search.trim() : ""
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 10_000 || search.length > 100) {
    return reply.code(400).send({ error: "invalid_customer_query" })
  }
  return reply.send(await repository.adminCustomers({ search, limit, offset }))
})

app.get("/api/v1/admin/customers/export.csv", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  const search = typeof request.query.search === "string" ? request.query.search.trim() : ""
  if (search.length > 100) return reply.code(400).send({ error: "invalid_customer_query" })
  const customers = await repository.adminCustomerExportRows({ search })
  if (customers.length > 50_000) return reply.code(413).send({ error: "export_too_large_use_filters" })
  await repository.recordCustomerExport(identity.sub, { search }, customers.length)
  const columns = ["معرف العميل", "الاسم", "البريد الإلكتروني", "الهاتف", "موافقة واتساب", "الحالة", "عدد الطلبات", "إجمالي الطلبات المسجلة", "تاريخ التسجيل"]
  const rows = customers.map((customer) => [
    customer.id, customer.name, customer.email, customer.phone,
    customer.whatsappOptIn ? "نعم" : "لا", customer.isActive ? "نشط" : "موقوف",
    customer.orderCount, customer.orderTotal.toFixed(2), customer.createdAt,
  ])
  const csv = `\uFEFF${[columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}`
  const stamp = new Date().toISOString().slice(0, 10)
  return reply
    .header("Content-Type", "text/csv; charset=utf-8")
    .header("Content-Disposition", `attachment; filename="customers-${stamp}.csv"`)
    .send(csv)
})

app.get("/api/v1/admin/customers/:customerId", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.customerId)) return reply.code(400).send({ error: "invalid_customer_id" })
  const details = await repository.adminCustomerDetails(request.params.customerId)
  app.log.info({ adminId: identity.sub, customerId: request.params.customerId }, "Admin viewed customer profile")
  return reply.send(details)
})

app.get("/api/v1/admin/integrations/notifications", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const webhookConfig = await activeN8nWebhookConfig()
  const { rows } = await pool.query(
    `SELECT channel,
            count(*) FILTER (WHERE sent_at IS NULL AND suppressed_at IS NULL AND attempts < 8)::int AS pending,
            count(*) FILTER (WHERE sent_at IS NULL AND suppressed_at IS NULL AND attempts >= 8)::int AS failed,
            count(*) FILTER (WHERE suppressed_at IS NOT NULL)::int AS suppressed
     FROM notification_outbox GROUP BY channel`,
  )
  const totals = Object.fromEntries(rows.map((row) => [row.channel, row]))
  return reply.send({
    n8n: {
      configured: Boolean(webhookConfig.webhookUrl && webhookConfig.webhookSecret),
      webhookUrl: webhookConfig.webhookUrl,
      ...(totals.n8n ?? { pending: 0, failed: 0, suppressed: 0 }),
    },
    push: { available: true, ...(totals.push ?? { pending: 0, failed: 0, suppressed: 0 }) },
  })
})

app.patch("/api/v1/admin/integrations/notifications", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  const body = request.body ?? {}
  if (body.clear === true) {
    await repository.disableN8nWebhookConfig(identity.sub)
    return reply.send({ n8n: { configured: false, webhookUrl: "" } })
  }
  const webhookUrl = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : ""
  if (!isValidWebhookUrl(webhookUrl)) return reply.code(400).send({ error: "valid_public_https_webhook_required" })
  let webhookSecret = body.webhookSecret
  if (webhookSecret === undefined || webhookSecret === "") {
    webhookSecret = (await activeN8nWebhookConfig()).webhookSecret
  }
  if (!isValidWebhookSecret(webhookSecret)) return reply.code(400).send({ error: "webhook_secret_must_be_32_to_4096_characters" })
  await repository.saveN8nWebhookConfig({
    webhookUrl,
    encryptedSecret: encryptWebhookSecret(webhookSecret, jwtSecret),
    adminId: identity.sub,
  })
  return reply.send({ n8n: { configured: true, webhookUrl } })
})

app.get("/api/v1/admin/settings", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send({ settings: await repository.appSettings() })
})

app.get("/api/v1/me/referral", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  return reply.send(await repository.referralInfo(identity.sub))
})

app.get("/api/v1/sellers/:sellerUserId/profile", async (request, reply) => {
  if (!isUuid(request.params.sellerUserId)) return reply.code(400).send({ error: "invalid_seller_id" })
  const profile = await repository.sellerProfile(request.params.sellerUserId)
  if (!profile) return reply.code(404).send({ error: "seller_not_found" })
  return reply.send({ seller: profile })
})

app.get("/api/v1/admin/refunds", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send({ refunds: await repository.adminRefunds() })
})

app.patch("/api/v1/admin/refunds/:membershipId", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  const note = typeof request.body?.note === "string" ? request.body.note.trim().slice(0, 300) : ""
  return reply.send(await repository.markRefunded(request.params.membershipId, note))
})


app.get("/api/v1/admin/payment-settings", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send({ manualPhone: await currentManualPaymentPhone() })
})

app.patch("/api/v1/admin/payment-settings", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  const phone = String(request.body?.manualPhone ?? "").replace(/[\s-]/g, "")
  if (!/^[0-9+]{8,16}$/.test(phone)) return reply.code(400).send({ error: "invalid_payment_phone" })
  await pool.query("UPDATE payment_settings SET manual_phone = $1, updated_by = $2, updated_at = now() WHERE id = true", [phone, identity.sub])
  app.log.info({ adminId: identity.sub }, "Admin updated manual payment phone")
  return reply.send({ manualPhone: phone })
})

app.get("/api/v1/admin/site-options", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send({ options: await siteOptions() })
})

app.patch("/api/v1/admin/site-options", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const clean = cleanSiteOptions(request.body ?? {})
  for (const [k, v] of Object.entries(clean)) {
    await pool.query("INSERT INTO site_options (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [k, JSON.stringify(v)])
  }
  return reply.send({ options: await siteOptions() })
})

app.get("/api/v1/admin/program-extra", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send({ extra: await repository.programExtra() })
})

app.patch("/api/v1/admin/program-extra", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  const cur = await repository.programExtra(), b = request.body ?? {}
  const phone = b.supportPhone === undefined ? cur.supportPhone : (String(b.supportPhone ?? "").replace(/[\s().-]/g, "") || null)
  const hours = b.supportHours === undefined ? cur.supportHours : (String(b.supportHours ?? "").trim() || null)
  const pct = b.referralDiscountPercent === undefined ? cur.referralDiscountPercent : Number(b.referralDiscountPercent)
  const reward = b.referralRewardEgp === undefined ? cur.referralRewardEgp : Number(b.referralRewardEgp)
  if ((phone !== null && !/^[0-9+]{8,16}$/.test(phone)) || (hours !== null && hours.length > 80) ||
      !Number.isInteger(pct) || pct < 0 || pct > 60 || !Number.isInteger(reward) || reward < 0 || reward > 1000) {
    return reply.code(400).send({ error: "invalid_program_extra" })
  }
  return reply.send({ extra: await repository.updateProgramExtra({ supportPhone: phone, supportHours: hours, referralDiscountPercent: pct, referralRewardEgp: reward }) })
})

app.get("/api/v1/admin/program-profile", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send({ programProfile: await repository.programProfile() })
})

app.patch("/api/v1/admin/program-profile", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  const body = request.body ?? {}
  const current = await repository.programProfile()
  const profile = {
    brandName: body.brandName === undefined ? current.brandName : typeof body.brandName === "string" ? body.brandName.trim() : "",
    brandTagline: body.brandTagline === undefined ? current.brandTagline : typeof body.brandTagline === "string" ? body.brandTagline.trim() : "",
    brandDescription: body.brandDescription === undefined ? current.brandDescription : typeof body.brandDescription === "string" ? body.brandDescription.trim() : "",
    loyaltyEarnPointsPerEgp: body.loyaltyEarnPointsPerEgp === undefined ? current.loyaltyEarnPointsPerEgp : Number(body.loyaltyEarnPointsPerEgp),
    loyaltyPointsPerEgp: body.loyaltyPointsPerEgp === undefined ? current.loyaltyPointsPerEgp : Number(body.loyaltyPointsPerEgp),
    brandLogoUrl: body.brandLogoUrl === undefined ? current.brandLogoUrl : body.brandLogoUrl === null || body.brandLogoUrl === "" ? null : String(body.brandLogoUrl).trim(),
    brandPrimaryColor: body.brandPrimaryColor === undefined ? current.brandPrimaryColor : body.brandPrimaryColor,
    brandAccentColor: body.brandAccentColor === undefined ? current.brandAccentColor : body.brandAccentColor,
  }
  if (profile.brandName.length < 2 || profile.brandName.length > 60 ||
      profile.brandTagline.length < 2 || profile.brandTagline.length > 120 ||
      profile.brandDescription.length < 2 || profile.brandDescription.length > 300 ||
      !Number.isInteger(profile.loyaltyEarnPointsPerEgp) || profile.loyaltyEarnPointsPerEgp < 0 || profile.loyaltyEarnPointsPerEgp > 100 ||
      !Number.isInteger(profile.loyaltyPointsPerEgp) || profile.loyaltyPointsPerEgp < 1 || profile.loyaltyPointsPerEgp > 100_000 ||
      (profile.brandLogoUrl !== null && !isHttpsUrl(profile.brandLogoUrl)) ||
      typeof profile.brandPrimaryColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(profile.brandPrimaryColor) ||
      typeof profile.brandAccentColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(profile.brandAccentColor)) {
    return reply.code(400).send({ error: "invalid_program_profile" })
  }
  return reply.send({ programProfile: await repository.updateProgramProfile(profile, identity.sub) })
})

app.patch("/api/v1/admin/sellers/:sellerUserId/trust", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.sellerUserId) || typeof request.body?.verified !== "boolean") {
    return reply.code(400).send({ error: "valid_seller_id_and_verified_required" })
  }
  return reply.send({ seller: await repository.setSellerTrusted(request.params.sellerUserId, request.body.verified) })
})

app.get("/api/v1/admin/coupons", async (request, reply) => {
  await requirePerm(request, "marketing_coupons")
  return reply.send({ coupons: await repository.adminCoupons() })
})

app.post("/api/v1/admin/coupons", async (request, reply) => {
  const identity = await requirePerm(request, "marketing_coupons")
  const body = request.body ?? {}
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : ""
  const discountType = body.discountType
  const value = Number(body.value)
  const minOrder = Number(body.minOrder ?? 0)
  const maxDiscount = body.maxDiscount == null || body.maxDiscount === "" ? null : Number(body.maxDiscount)
  const usageLimit = body.usageLimit == null || body.usageLimit === "" ? null : Number(body.usageLimit)
  const perUserLimit = Number(body.perUserLimit ?? 1)
  const startsAt = new Date(body.startsAt ?? Date.now())
  const endsAt = body.endsAt ? new Date(body.endsAt) : null
  if (!/^[A-Z0-9_-]{3,40}$/.test(code) || !["fixed", "percent"].includes(discountType) ||
      !Number.isFinite(value) || value <= 0 || (discountType === "percent" && value > 90) ||
      !Number.isFinite(minOrder) || minOrder < 0 || minOrder > 10_000_000 ||
      (maxDiscount !== null && (!Number.isFinite(maxDiscount) || maxDiscount <= 0 || maxDiscount > 10_000_000)) ||
      (usageLimit !== null && (!Number.isSafeInteger(usageLimit) || usageLimit < 1 || usageLimit > 1_000_000)) ||
      !Number.isInteger(perUserLimit) || perUserLimit < 1 || perUserLimit > 1000 ||
      Number.isNaN(startsAt.getTime()) || (endsAt && (Number.isNaN(endsAt.getTime()) || endsAt <= startsAt))) {
    return reply.code(400).send({ error: "invalid_coupon" })
  }
  try {
    const coupon = await repository.createCoupon({
      code,
      discountType,
      value: discountType === "percent" ? Math.round(value * 100) : Math.round(value * 100),
      minOrderMinor: Math.round(minOrder * 100),
      maxDiscountMinor: maxDiscount === null ? null : Math.round(maxDiscount * 100),
      usageLimit,
      perUserLimit,
      startsAt,
      endsAt,
    }, identity.sub)
    return reply.code(201).send({ coupon })
  } catch (error) {
    if (error.code === "23505") return reply.code(409).send({ error: "coupon_code_exists" })
    throw error
  }
})

app.patch("/api/v1/admin/coupons/:couponId", async (request, reply) => {
  await requirePerm(request, "marketing_coupons")
  if (!isUuid(request.params.couponId) || typeof request.body?.enabled !== "boolean") {
    return reply.code(400).send({ error: "valid_coupon_status_required" })
  }
  return reply.send({ coupon: await repository.setCouponEnabled(request.params.couponId, request.body.enabled) })
})

app.patch("/api/v1/admin/settings", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  return reply.send({ settings: await repository.updateAppSettings(request.body?.settings, identity.sub) })
})

app.post("/api/v1/admin/broadcast", async (request, reply) => {
  const identity = await requirePerm(request, "marketing_broadcast")
  const title = String(request.body?.title ?? "").trim()
  const body = String(request.body?.body ?? "").trim()
  if (title.length < 2 || title.length > 60 || body.length < 2 || body.length > 200) return reply.code(400).send({ error: "invalid_broadcast" })
  const { rowCount } = await pool.query(
    `INSERT INTO notification_outbox (channel, user_id, event_type, payload)
     SELECT 'push', u.id, 'promo.broadcast', $1::jsonb FROM users u
     WHERE u.is_active AND u.role IN ('buyer', 'supplier') AND u.seed_tag IS DISTINCT FROM 'demo'
       AND (EXISTS (SELECT 1 FROM web_push_subscriptions w WHERE w.user_id = u.id) OR EXISTS (SELECT 1 FROM push_devices d WHERE d.user_id = u.id))`,
    [JSON.stringify({ title, body, data: {} })],
  )
  return reply.send({ queued: rowCount, by: identity.sub })
})

app.get("/api/v1/admin/seed", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send(await repository.seedSummary())
})

app.delete("/api/v1/admin/seed", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  return reply.send(await repository.wipeSeed())
})

app.patch("/api/v1/admin/deals/:dealId", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  const action = request.body?.action
  if (!['approve', 'reject', 'pause', 'activate'].includes(action)) {
    return reply.code(400).send({ error: "invalid_admin_action" })
  }
  const result = await repository.reviewDeal(request.params.dealId, action)
  app.log.info({ adminId: identity.sub, dealId: result.id, action }, "Admin updated deal")
  return reply.send({ deal: result })
})

app.patch("/api/v1/admin/deals/:dealId/inventory", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  return reply.send(await repository.updateDealInventory({
    dealId: request.params.dealId,
    ...inventoryUpdate(request.body),
  }))
})

app.patch("/api/v1/admin/deals/:dealId/subsidy", async (request, reply) => {
  await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  const subsidy = Number(request.body?.subsidyPerUnit)
  if (!Number.isFinite(subsidy) || subsidy < 0 || subsidy > 10_000_000) return reply.code(400).send({ error: "invalid_subsidy" })
  return reply.send({ subsidy: await repository.setDealSubsidy(request.params.dealId, Math.round(subsidy * 100)) })
})

app.patch("/api/v1/admin/orders/:membershipId", async (request, reply) => {
  await requirePerm(request, "orders_manage")
  if (!isUuid(request.params.membershipId)) return reply.code(400).send({ error: "invalid_order_id" })
  if (request.body?.action === "cancel") return reply.send(await repository.cancelAdminOrder(request.params.membershipId))
  if (request.body?.action === "cod_failed") return reply.send(await repository.failCodOrder(request.params.membershipId))
  if (request.body?.action === "cod_accept") return reply.send(await repository.acceptCodOrder(request.params.membershipId, request.body.deliveryFeeEgp == null ? null : Math.round(Number(request.body.deliveryFeeEgp) * 100)))
  if (request.body?.action !== "fulfillment") return reply.code(400).send({ error: "invalid_admin_order_action" })
  return reply.send(await repository.setFulfillment({
    membershipId: request.params.membershipId,
    ...fulfillmentUpdate(request.body),
  }))
})

app.patch("/api/v1/admin/users/:userId", async (request, reply) => {
  const identity = await requireAuthenticated(request, "admin")
  if (!isUuid(request.params.userId) || typeof request.body?.isActive !== "boolean") {
    return reply.code(400).send({ error: "valid_user_id_and_status_required" })
  }
  const user = await repository.setUserActive(request.params.userId, request.body.isActive, identity.sub)
  app.log.info({ adminId: identity.sub, userId: user.id, isActive: user.isActive }, "Admin updated user")
  return reply.send({ user })
})

app.post("/api/v1/deals/:dealId/memberships", async (request, reply) => {
  const identity = await requireAuthenticated(request, "buyer")
  if (!isUuid(request.params.dealId)) return reply.code(400).send({ error: "invalid_deal_id" })
  if (await repository.isShowcaseDeal(request.params.dealId) && !(await pool.query("SELECT 1 FROM feature_flags WHERE key = 'demo_joinable' AND enabled")).rowCount) return reply.code(409).send({ error: "deal_unavailable" })
  if (await requirePaymentNumber(reply)) return
  if (await requireVerifiedPhone(identity, reply)) return
  const requestKey = request.headers["idempotency-key"]
  if (typeof requestKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(requestKey)) {
    return reply.code(400).send({ error: "idempotency_key_required" })
  }
  const body = request.body ?? {}
  {
    const so = await siteOptions()
    if (body.paymentMethod === "cod") {
      if (!so.cod.enabled || body.fulfillmentMethod !== "merchant_shipping" || !so.delivery.enabled) return reply.code(400).send({ error: "cod_not_available" })
      const u = (await pool.query("SELECT phone, phone_verified_at FROM users WHERE id = $1", [identity.sub])).rows[0]
      if (!u?.phone || (waConfigured() && !u.phone_verified_at)) return reply.code(400).send({ error: "phone_not_verified" })
    } else if (!so.paymentMethods.some((m) => m.enabled && m.id === body.paymentMethod)) return reply.code(400).send({ error: "payment_method_disabled" })
    if ((body.fulfillmentMethod ?? "self_pickup") === "merchant_shipping" && !so.delivery.enabled) return reply.code(400).send({ error: "delivery_disabled" })
    if ((body.fulfillmentMethod ?? "self_pickup") === "self_pickup" && !so.pickupMethods.some((m) => m.enabled)) return reply.code(400).send({ error: "pickup_disabled" })
  }
  const result = await repository.join({
    dealId: request.params.dealId,
    buyerId: identity.sub,
    quantity: Number(body.quantity),
    requestKey,
    paymentMethod: body.paymentMethod,
    fulfillmentMethod: body.fulfillmentMethod ?? "self_pickup",
    shippingAddress: body.shippingAddress,
    couponCode: body.couponCode ?? null,
    loyaltyPointsToUse: Number(body.loyaltyPointsToUse ?? 0),
    appSettings: await repository.appSettings(),
    deliveryFeeMinor: Math.round(Number((await siteOptions()).delivery.feeEgp || 0) * 100),
    cod: await (async () => { const o = await siteOptions(); return { enabled: o.cod.enabled, maxMinor: Math.round(o.cod.maxEgp * 100) } })(),
  })
  return reply.code(201).send(result)
})

app.setErrorHandler((error, _request, reply) => {
  if (error.statusCode) return reply.code(error.statusCode).send({ error: error.code ?? "request_failed" })
  app.log.error(error)
  return reply.code(500).send({ error: "internal_error" })
})

function authenticated(request) {
  return verifyToken(request.headers.authorization, jwtSecret)
}

const STAFF_PERMS = ["orders_view", "orders_manage", "payments_review", "support_chat", "message_buyers", "marketing_broadcast", "marketing_coupons", "marketing_flash", "marketing_wheel", "marketing_texts", "view_stats"]
async function requirePerm(request, perm) {
  const identity = requireRole(authenticated(request), "admin", "staff")
  const { rows } = await pool.query("SELECT role, is_active, staff_permissions FROM users WHERE id = $1", [identity.sub])
  if (!rows[0]?.is_active) throw Object.assign(new Error("unauthorized"), { statusCode: 401, code: "unauthorized" })
  if (rows[0].role !== identity.role) throw Object.assign(new Error("forbidden"), { statusCode: 403, code: "forbidden" })
  if (rows[0].role === "staff" && !rows[0].staff_permissions.includes(perm)) throw Object.assign(new Error("forbidden"), { statusCode: 403, code: "forbidden" })
  return identity
}
async function requireAuthenticated(request, ...roles) {
  const identity = requireRole(authenticated(request), ...roles)
  const { rows } = await pool.query("SELECT role, is_active FROM users WHERE id = $1", [identity.sub])
  if (!rows[0]?.is_active) throw Object.assign(new Error("unauthorized"), { statusCode: 401, code: "unauthorized" })
  if (rows[0].role !== identity.role) throw Object.assign(new Error("forbidden"), { statusCode: 403, code: "forbidden" })
  return identity
}

function inventoryUpdate(body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("invalid_inventory_update"), { statusCode: 400, code: "invalid_inventory_update" })
  }
  const fields = {}
  if (body.stockQuantity !== undefined) {
    fields.stockQuantity = Number(body.stockQuantity)
    if (!Number.isSafeInteger(fields.stockQuantity) || fields.stockQuantity < 0 || fields.stockQuantity > 1_000_000) {
      throw Object.assign(new Error("invalid_stock_quantity"), { statusCode: 400, code: "invalid_stock_quantity" })
    }
  }
  if (body.maxQuantity !== undefined) {
    fields.maxQuantity = body.maxQuantity === null || body.maxQuantity === "" ? null : Number(body.maxQuantity)
    if (fields.maxQuantity !== null && (!Number.isSafeInteger(fields.maxQuantity) || fields.maxQuantity < 1 || fields.maxQuantity > 1_000_000)) {
      throw Object.assign(new Error("invalid_group_quantity"), { statusCode: 400, code: "invalid_group_quantity" })
    }
  }
  for (const [input, output] of [["acceptsShipping", "acceptsShipping"], ["acceptsPickup", "acceptsPickup"]]) {
    if (body[input] !== undefined) {
      if (typeof body[input] !== "boolean") throw Object.assign(new Error("invalid_fulfillment_option"), { statusCode: 400, code: "invalid_fulfillment_option" })
      fields[output] = body[input]
    }
  }
  if (!Object.keys(fields).length) {
    throw Object.assign(new Error("inventory_update_required"), { statusCode: 400, code: "inventory_update_required" })
  }
  return fields
}

function fulfillmentUpdate(body = {}) {
  body ??= {}
  if (typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("invalid_fulfillment_update"), { statusCode: 400, code: "invalid_fulfillment_update" })
  }
  const status = String(body.status ?? "")
  const allowed = new Set(["preparing", "shipped", "in_transit", "ready_for_pickup", "delivered", "picked_up"])
  if (!allowed.has(status)) throw Object.assign(new Error("invalid_fulfillment_status"), { statusCode: 400, code: "invalid_fulfillment_status" })
  const carrierName = optionalText(body.carrierName, 120, "invalid_carrier_name")
  const trackingNumber = optionalText(body.trackingNumber, 120, "invalid_tracking_number")
  const trackingUrl = optionalText(body.trackingUrl, 500, "invalid_tracking_url")
  const note = optionalText(body.note, 500, "invalid_fulfillment_note")
  if (trackingUrl) {
    let url
    try { url = new URL(trackingUrl) } catch { throw Object.assign(new Error("invalid_tracking_url"), { statusCode: 400, code: "invalid_tracking_url" }) }
    if (url.protocol !== "https:") throw Object.assign(new Error("invalid_tracking_url"), { statusCode: 400, code: "invalid_tracking_url" })
  }
  return { status, carrierName, trackingNumber, trackingUrl, note }
}

function optionalText(value, max, code) {
  if (value === undefined || value === null || value === "") return null
  if (typeof value !== "string" || value.trim().length > max) throw Object.assign(new Error(code), { statusCode: 400, code })
  return value.trim()
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

function normalizePhone(value) {
  if (typeof value !== "string" || !value.trim()) return null
  const phone = value.trim().replace(/[\s().-]/g, "")
  if (/^01[0125]\d{8}$/.test(phone)) return `+2${phone}`
  if (/^20\d{10}$/.test(phone)) return `+${phone}`
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null
}

function validEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

function envList(value) {
  return typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : []
}

async function activeN8nWebhookConfig() {
  const config = await repository.n8nWebhookConfig({
    fallbackUrl: n8nWebhookUrl,
    fallbackSecret: n8nWebhookSecret,
    masterSecret: jwtSecret,
  })
  if (!isValidWebhookUrl(config.webhookUrl) || !isValidWebhookSecret(config.webhookSecret)) {
    return { webhookUrl: "", webhookSecret: "" }
  }
  return config
}

function csvCell(value) {
  let text = String(value ?? "")
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return `"${text.replaceAll('"', '""')}"`
}

function providerAudiences(provider) {
  if (provider === "google") return [...new Set([...googleClientIds, googleWebClientId].filter(Boolean))]
  if (provider === "apple") return [...new Set([...appleClientIds, appleWebClientId].filter(Boolean))]
  return []
}

function publicAuthProviders() {
  return {
    google: { enabled: googleClientIds.length > 0 || Boolean(googleWebClientId), clientId: googleWebClientId || null },
    apple: { enabled: appleClientIds.length > 0 || Boolean(appleWebClientId), clientId: appleWebClientId || null },
  }
}

function socialName(value, email) {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim() : ""
  return (name || email.split("@")[0] || "مستخدم جديد").slice(0, 100)
}

function safeEqual(left, right) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

registerCourier(app, { pool, repository, requirePerm, requireAuthenticated, isUuid, normalizePhone, normalizeEmail, validEmail, STAFF_PERMS })
const port = Number(process.env.PORT ?? 3000)
await app.listen({ host: "0.0.0.0", port })
startTelegramScheduler(pool, app.log)
const notificationsStop = startNotificationDispatcher(pool, app.log, { getWebhookConfig: activeN8nWebhookConfig })
const reservationTimer = setInterval(() => {
  void repository.expirePendingReservations().catch((error) => app.log.error({ error }, "Reservation expiry sweep failed"))
}, 60_000)
reservationTimer.unref?.()
void repository.expirePendingReservations().catch((error) => app.log.error({ error }, "Initial reservation expiry sweep failed"))

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    clearInterval(reservationTimer)
    await app.close()
    await notificationsStop()
    await pool.end()
    process.exit(0)
  })
}
