import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { hashPassword } from "./auth.mjs"
import { flag } from "./features.mjs"
import { enqueuePushNotification, enqueueWhatsAppEvent } from "./notifications.mjs"

const courierPage = readFileSync(new URL("../web/courier.html", import.meta.url))
const STATUS_AR = { offered: "بانتظار موافقة الطيار", no_courier: "لا يوجد طيار متاح", assigned: "تم تعيين الطيار", picked_up: "الطيار استلم الطلب", on_the_way: "الطيار في الطريق إليك", delivered: "تم التسليم", failed: "تعذر التسليم" }
const NEXT = { offered: [], no_courier: [], assigned: ["picked_up", "failed"], picked_up: ["on_the_way", "failed"], on_the_way: ["delivered", "failed"], failed: ["on_the_way"], delivered: [] }
const bad = (code, status = 400) => Object.assign(new Error(code), { statusCode: status, code })
const txt = (v, n) => String(v ?? "").trim().slice(0, n)

export function registerCourier(app, ctx) {
  const { pool, repository, requirePerm, requireAuthenticated, isUuid, normalizePhone, normalizeEmail, validEmail, STAFF_PERMS } = ctx

  async function enabled() { return (await flag(pool, "courier_dispatch")).enabled }
  async function loadOrder(id) {
    const { rows } = await pool.query(
      `SELECT m.id, m.buyer_id, m.quantity, m.buyer_total_minor, m.fulfillment_method, m.fulfillment_status, m.shipping_address, m.pickup_code,
              m.status AS order_status, pay.status AS payment_status, p.name, p.emoji, u.full_name AS buyer_name, u.phone AS buyer_phone
       FROM deal_memberships m JOIN deals d ON d.id = m.deal_id JOIN products p ON p.id = d.product_id
       LEFT JOIN payments pay ON pay.membership_id = m.id LEFT JOIN users u ON u.id = m.buyer_id WHERE m.id = $1`, [id])
    return rows[0]
  }
  const mapA = (a, origin) => a && ({ kind: a.kind, courierId: a.courier_id, name: a.courier_name, phone: a.courier_phone, company: a.company_name, ref: a.external_ref, status: a.status, statusLabel: STATUS_AR[a.status], note: a.note, link: origin ? `${origin}/c/${a.token}` : undefined, updatedAt: a.updated_at })
  const origin = (request) => `https://${request.headers.host}`

  // ---- admin: assign / read / remove courier on an order
  app.get("/api/v1/admin/orders/:id/courier", async (request, reply) => {
    await requirePerm(request, "orders_view")
    if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_order_id" })
    const { rows } = await pool.query("SELECT * FROM delivery_assignments WHERE membership_id = $1", [request.params.id])
    return reply.send({ assignment: mapA(rows[0], origin(request)) })
  })
  app.put("/api/v1/admin/orders/:id/courier", async (request, reply) => {
    const identity = await requirePerm(request, "orders_manage")
    if (!(await enabled())) return reply.code(403).send({ error: "courier_dispatch_disabled" })
    if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_order_id" })
    const b = request.body ?? {}
    const o = await loadOrder(request.params.id)
    if (!o) return reply.code(404).send({ error: "order_not_found" })
    if (o.fulfillment_method !== "merchant_shipping") return reply.code(409).send({ error: "order_is_not_delivery" })
    if (o.order_status !== "held" || !["paid", "cod_confirmed"].includes(o.payment_status)) return reply.code(409).send({ error: "order_not_fulfillable" })
    if (["delivered"].includes(o.fulfillment_status)) return reply.code(409).send({ error: "order_already_delivered" })
    let kind = b.kind === "company" ? "company" : "freelance"
    let name = txt(b.courierName, 80), phone = txt(b.courierPhone, 20), company = txt(b.companyName, 80), courierId = null
    if (b.courierId) {
      if (!isUuid(b.courierId)) return reply.code(400).send({ error: "invalid_courier" })
      const { rows } = await pool.query("SELECT id, name, phone, company FROM couriers WHERE id = $1 AND is_active", [b.courierId])
      if (!rows[0]) return reply.code(404).send({ error: "courier_not_found" })
      courierId = rows[0].id; name = rows[0].name; phone = rows[0].phone; company = company || rows[0].company
    }
    if (kind === "company" && !company) return reply.code(400).send({ error: "company_name_required" })
    if (!name) name = kind === "company" ? company : ""
    if (!name) return reply.code(400).send({ error: "courier_name_required" })
    if (phone && !normalizePhone(phone)) return reply.code(400).send({ error: "invalid_courier_phone" })
    const ref = txt(b.externalRef, 120)
    const token = randomBytes(18).toString("hex")
    const { rows } = await pool.query(
      `INSERT INTO delivery_assignments (membership_id, token, kind, courier_id, courier_name, courier_phone, company_name, external_ref)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (membership_id) DO UPDATE SET kind = EXCLUDED.kind, courier_id = EXCLUDED.courier_id, courier_name = EXCLUDED.courier_name,
         courier_phone = EXCLUDED.courier_phone, company_name = EXCLUDED.company_name, external_ref = EXCLUDED.external_ref,
         status = CASE WHEN delivery_assignments.status = 'delivered' THEN 'delivered' ELSE 'assigned' END, updated_at = now()
       RETURNING *`, [o.id, token, kind, courierId, name, phone, company, ref])
    if (o.buyer_id) {
      const label = kind === "company" ? `${company}${name && name !== company ? " - " + name : ""}` : name
      await enqueuePushNotification(pool, o.buyer_id, "order.courier_assigned", { title: "تم تعيين طيار لطلبك", body: `${o.name}: ${label}${phone ? " - " + phone : ""}`, data: { orderId: o.id } }).catch(() => {})
    }
    app.log.info({ adminId: identity.sub, orderId: o.id }, "Courier assigned")
    return reply.send({ assignment: mapA(rows[0], origin(request)) })
  })
  app.delete("/api/v1/admin/orders/:id/courier", async (request, reply) => {
    await requirePerm(request, "orders_manage")
    if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_order_id" })
    await pool.query("DELETE FROM delivery_assignments WHERE membership_id = $1 AND status <> 'delivered'", [request.params.id])
    return reply.send({ ok: true })
  })

  // ---- courier registry (admin / orders_manage)
  app.get("/api/v1/admin/couriers", async (request, reply) => {
    await requirePerm(request, "orders_view")
    const { rows } = await pool.query("SELECT id, name, phone, company, is_active, is_available, user_id, (SELECT count(*)::int FROM delivery_assignments a WHERE a.courier_id = couriers.id AND a.status NOT IN ('delivered')) AS open_orders FROM couriers ORDER BY created_at DESC")
    return reply.send({ couriers: rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, company: r.company, isActive: r.is_active, isAvailable: r.is_available, hasAccount: !!r.user_id, openOrders: r.open_orders })) })
  })
  app.post("/api/v1/admin/couriers", async (request, reply) => {
    await requireAuthenticated(request, "admin")
    const b = request.body ?? {}
    const name = txt(b.name, 80), phone = normalizePhone(txt(b.phone, 20)) ?? "", company = txt(b.company, 80)
    if (name.length < 2) return reply.code(400).send({ error: "courier_name_required" })
    if (txt(b.phone, 20) && !phone) return reply.code(400).send({ error: "invalid_courier_phone" })
    const { rows } = await pool.query("INSERT INTO couriers (name, phone, company) VALUES ($1,$2,$3) RETURNING id", [name, phone, company])
    return reply.code(201).send({ id: rows[0].id })
  })
  app.patch("/api/v1/admin/couriers/:id", async (request, reply) => {
    await requireAuthenticated(request, "admin")
    if (!isUuid(request.params.id) || typeof request.body?.isActive !== "boolean") return reply.code(400).send({ error: "invalid_request" })
    await pool.query("UPDATE couriers SET is_active = $2 WHERE id = $1", [request.params.id, request.body.isActive])
    return reply.send({ ok: true })
  })

  // ---- buyer: courier info for own orders
  app.get("/api/v1/me/courier-status", async (request, reply) => {
    const identity = await requireAuthenticated(request, "buyer")
    const { rows } = await pool.query(
      `SELECT a.* FROM delivery_assignments a JOIN deal_memberships m ON m.id = a.membership_id WHERE m.buyer_id = $1`, [identity.sub])
    return reply.send({ couriers: Object.fromEntries(rows.map((r) => [r.membership_id, mapA(r)])) })
  })

  // ---- courier page + token API (no account)
  app.get("/c/:token", async (request, reply) => reply.header("Content-Type", "text/html; charset=utf-8").header("Cache-Control", "no-store").send(courierPage))
  async function byToken(token) {
    if (!/^[a-f0-9]{36}$/.test(String(token))) throw bad("not_found", 404)
    if (!(await enabled())) throw bad("not_found", 404)
    const { rows } = await pool.query("SELECT * FROM delivery_assignments WHERE token = $1", [token])
    if (!rows[0]) throw bad("not_found", 404)
    return rows[0]
  }
  app.get("/api/v1/courier/:token", async (request, reply) => {
    const a = await byToken(request.params.token)
    const o = await loadOrder(a.membership_id)
    const addr = typeof o.shipping_address === "string" ? o.shipping_address : JSON.stringify(o.shipping_address ?? "")
    const cod = o.payment_status === "cod_confirmed"
    return reply.send({
      courierName: a.courier_name, company: a.company_name, status: a.status, statusLabel: STATUS_AR[a.status], next: NEXT[a.status].map((s) => ({ status: s, label: STATUS_AR[s] })),
      order: { product: `${o.emoji ?? ""} ${o.name} × ${o.quantity}`, buyerName: o.buyer_name, buyerPhone: o.buyer_phone, address: addr, collectEgp: cod ? Number(o.buyer_total_minor) / 100 : 0 },
      note: a.note,
    })
  })
  async function applyStatus(a, to, b) {
    if (!NEXT[a.status].includes(to)) throw bad("invalid_transition", 409)
    const note = txt(b.note, 300)
    const o = await loadOrder(a.membership_id)
    const carrier = a.company_name || a.courier_name
    const track = a.external_ref || `courier-${a.membership_id.slice(0, 8)}`
    if (to === "picked_up") {
      if (o.fulfillment_status === "not_started") await repository.setFulfillment({ membershipId: o.id, status: "preparing" })
      const cur = (await loadOrder(o.id)).fulfillment_status
      if (cur === "preparing") await repository.setFulfillment({ membershipId: o.id, status: "shipped", carrierName: carrier, trackingNumber: track })
    } else if (to === "on_the_way") {
      const cur = (await loadOrder(o.id)).fulfillment_status
      if (cur === "shipped") await repository.setFulfillment({ membershipId: o.id, status: "in_transit" })
    } else if (to === "delivered") {
      const code = String(b.pickupCode ?? "").trim()
      if (!o.pickup_code || code !== o.pickup_code) throw bad("pickup_code_invalid", 400)
      await repository.setFulfillment({ membershipId: o.id, status: "delivered" })
    }
    await pool.query("UPDATE delivery_assignments SET status = $2, note = CASE WHEN $3 <> '' THEN $3 ELSE note END, updated_at = now() WHERE membership_id = $1", [a.membership_id, to, note])
    if (o.buyer_id && to !== "delivered") {
      await enqueuePushNotification(pool, o.buyer_id, "order.courier_update", { title: "تحديث التوصيل", body: `${o.name}: ${STATUS_AR[to]}`, data: { orderId: o.id } }).catch(() => {})
    }
    if (to === "failed") await notifyAdmins(`تعذر تسليم طلب ${o.name}`, `الطيار ${a.courier_name} سجّل تعذر التسليم${note ? ": " + note : ""}`)
    return { status: to, statusLabel: STATUS_AR[to], next: NEXT[to].map((s) => ({ status: s, label: STATUS_AR[s] })) }
  }
  app.post("/api/v1/courier/:token/status", async (request, reply) => {
    const a = await byToken(request.params.token)
    return reply.send(await applyStatus(a, String(request.body?.status ?? ""), request.body ?? {}))
  })

  // ---- auto dispatch: offer the order to the next available courier account, one at a time
  async function notifyAdmins(title, body) {
    const { rows } = await pool.query("SELECT id FROM users WHERE role = 'admin' AND is_active")
    for (const r of rows) await enqueuePushNotification(pool, r.id, "admin.courier_alert", { title, body, data: {} }).catch(() => {})
  }
  async function dispatch(membershipId) {
    const o = await loadOrder(membershipId)
    if (!o) throw bad("order_not_found", 404)
    const { rows: pick } = await pool.query(
      `SELECT c.id, c.user_id, c.name, c.phone, c.company FROM couriers c
       WHERE c.is_active AND c.is_available AND c.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM users cu WHERE cu.id = c.user_id AND cu.is_active)
         AND NOT EXISTS (SELECT 1 FROM delivery_offers f WHERE f.membership_id = $1 AND f.courier_id = c.id)
       ORDER BY (SELECT count(*) FROM delivery_assignments a WHERE a.courier_id = c.id AND a.status IN ('offered','assigned','picked_up','on_the_way')) ASC, c.created_at ASC LIMIT 1`, [membershipId])
    const c = pick[0]
    if (!c) {
      await pool.query(
        `INSERT INTO delivery_assignments (membership_id, token, kind, courier_name, status) VALUES ($1,$2,'freelance','-', 'no_courier')
         ON CONFLICT (membership_id) DO UPDATE SET status = 'no_courier', courier_id = NULL, updated_at = now()`, [membershipId, randomBytes(18).toString("hex")])
      await notifyAdmins("لا يوجد طيار متاح", `كل الطيارين رفضوا أو غير متاحين لطلب ${o.name}. عيّن طيار يدويًا.`)
      return { status: "no_courier" }
    }
    await pool.query("INSERT INTO delivery_offers (membership_id, courier_id) VALUES ($1,$2)", [membershipId, c.id])
    await pool.query(
      `INSERT INTO delivery_assignments (membership_id, token, kind, courier_id, courier_name, courier_phone, company_name, status)
       VALUES ($1,$2,'freelance',$3,$4,$5,$6,'offered')
       ON CONFLICT (membership_id) DO UPDATE SET kind='freelance', courier_id = EXCLUDED.courier_id, courier_name = EXCLUDED.courier_name,
         courier_phone = EXCLUDED.courier_phone, company_name = EXCLUDED.company_name, status = 'offered', updated_at = now()`,
      [membershipId, randomBytes(18).toString("hex"), c.id, c.name, c.phone, c.company])
    await enqueuePushNotification(pool, c.user_id, "courier.offer", { title: "طلب توصيل جديد", body: `${o.name} - افتح التطبيق واقبل أو ارفض`, data: { orderId: membershipId } }).catch(() => {})
    return { status: "offered", courier: c.name }
  }
  async function sweepOffers() {
    const mins = Number((await flag(pool, "courier_dispatch")).config.offerMinutes ?? 10)
    const { rows } = await pool.query(
      `UPDATE delivery_offers SET outcome = 'expired', responded_at = now() WHERE outcome = 'offered' AND offered_at < now() - make_interval(mins => $1) RETURNING membership_id`, [mins])
    for (const r of rows) await dispatch(r.membership_id).catch(() => {})
  }
  setInterval(() => { enabled().then((on) => on && sweepOffers()).catch(() => {}) }, 60_000).unref()

  app.post("/api/v1/admin/orders/:id/courier/dispatch", async (request, reply) => {
    await requirePerm(request, "orders_manage")
    if (!(await enabled())) return reply.code(403).send({ error: "courier_dispatch_disabled" })
    if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_order_id" })
    const o = await loadOrder(request.params.id)
    if (!o) return reply.code(404).send({ error: "order_not_found" })
    if (o.fulfillment_method !== "merchant_shipping" || o.order_status !== "held" || !["paid", "cod_confirmed"].includes(o.payment_status)) return reply.code(409).send({ error: "order_not_dispatchable" })
    await pool.query("UPDATE delivery_offers SET outcome = 'cancelled', responded_at = now() WHERE membership_id = $1 AND outcome = 'offered'", [o.id])
    await pool.query("DELETE FROM delivery_offers WHERE membership_id = $1", [o.id])
    return reply.send(await dispatch(o.id))
  })

  // ---- courier account: offers, accept / reject, status
  async function myCourier(request) {
    const identity = await requireAuthenticated(request, "courier")
    const { rows } = await pool.query("SELECT * FROM couriers WHERE user_id = $1 AND is_active", [identity.sub])
    if (!rows[0]) throw bad("courier_profile_missing", 403)
    return rows[0]
  }
  app.get("/api/v1/courier-me/orders", async (request, reply) => {
    const c = await myCourier(request)
    const { rows } = await pool.query(
      `SELECT a.*, m.id AS mid, m.quantity, m.buyer_total_minor, m.shipping_address, m.fulfillment_status, p.name, p.emoji, u.full_name AS buyer_name, u.phone AS buyer_phone, pay.status AS pay_status
       FROM delivery_assignments a JOIN deal_memberships m ON m.id = a.membership_id JOIN deals d ON d.id = m.deal_id JOIN products p ON p.id = d.product_id
       LEFT JOIN users u ON u.id = m.buyer_id LEFT JOIN payments pay ON pay.membership_id = m.id
       WHERE a.courier_id = $1 AND (a.status IN ('offered','assigned','picked_up','on_the_way','failed') OR a.updated_at > now() - interval '2 days') ORDER BY a.updated_at DESC LIMIT 50`, [c.id])
    return reply.send({ available: c.is_available, orders: rows.map((r) => ({
      orderId: r.membership_id, status: r.status, statusLabel: STATUS_AR[r.status], next: (NEXT[r.status] || []).map((s) => ({ status: s, label: STATUS_AR[s] })),
      product: `${r.emoji ?? ""} ${r.name} × ${r.quantity}`, buyerName: r.status === "offered" ? "" : r.buyer_name, buyerPhone: r.status === "offered" ? "" : r.buyer_phone,
      address: typeof r.shipping_address === "string" ? r.shipping_address : JSON.stringify(r.shipping_address ?? ""), collectEgp: r.pay_status === "cod_confirmed" ? Number(r.buyer_total_minor) / 100 : 0 })) })
  })
  app.patch("/api/v1/courier-me/availability", async (request, reply) => {
    const c = await myCourier(request)
    await pool.query("UPDATE couriers SET is_available = $2 WHERE id = $1", [c.id, request.body?.available === true])
    return reply.send({ available: request.body?.available === true })
  })
  app.post("/api/v1/courier-me/orders/:id/respond", async (request, reply) => {
    const c = await myCourier(request)
    if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_order_id" })
    const accept = request.body?.accept === true
    const { rows } = await pool.query("UPDATE delivery_offers SET outcome = $3, responded_at = now() WHERE membership_id = $1 AND courier_id = $2 AND outcome = 'offered' RETURNING id", [request.params.id, c.id, accept ? "accepted" : "rejected"])
    if (!rows[0]) return reply.code(409).send({ error: "offer_not_open" })
    if (accept) {
      await pool.query("UPDATE delivery_assignments SET status = 'assigned', updated_at = now() WHERE membership_id = $1 AND courier_id = $2", [request.params.id, c.id])
      const o = await loadOrder(request.params.id)
      if (o?.buyer_id) await enqueuePushNotification(pool, o.buyer_id, "order.courier_assigned", { title: "تم تعيين طيار لطلبك", body: `${o.name}: ${c.name}${c.phone ? " - " + c.phone : ""}`, data: { orderId: o.id } }).catch(() => {})
      return reply.send({ status: "assigned" })
    }
    return reply.send(await dispatch(request.params.id))
  })
  app.post("/api/v1/courier-me/orders/:id/status", async (request, reply) => {
    const c = await myCourier(request)
    if (!isUuid(request.params.id)) return reply.code(400).send({ error: "invalid_order_id" })
    const { rows } = await pool.query("SELECT * FROM delivery_assignments WHERE membership_id = $1 AND courier_id = $2", [request.params.id, c.id])
    if (!rows[0]) return reply.code(404).send({ error: "not_found" })
    return reply.send(await applyStatus(rows[0], String(request.body?.status ?? ""), request.body ?? {}))
  })

  app.get("/api/v1/admin/courier-alerts", async (request, reply) => {
    await requirePerm(request, "orders_view")
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM delivery_assignments WHERE status = 'no_courier'")
    return reply.send({ noCourier: rows[0].n })
  })

  // ---- admin: create accounts for any role (password typed by admin in the form)
  app.post("/api/v1/admin/accounts", async (request, reply) => {
    const identity = await requireAuthenticated(request, "admin")
    const b = request.body ?? {}
    const role = b.role
    if (!["buyer", "supplier", "staff", "courier"].includes(role)) return reply.code(400).send({ error: "invalid_account_role" })
    const name = txt(b.name, 100), email = normalizeEmail(b.email), password = b.password
    if (name.length < 2 || !validEmail(email)) return reply.code(400).send({ error: "valid_name_and_email_required" })
    if (typeof password !== "string" || password.length < 12 || password.length > 128) return reply.code(400).send({ error: "password_must_be_12_to_128_characters" })
    const phone = txt(b.phone, 20) ? normalizePhone(txt(b.phone, 20)) : null
    if (txt(b.phone, 20) && !phone) return reply.code(400).send({ error: "invalid_phone" })
    let biz = null
    if (role === "supplier") {
      biz = { name: txt(b.businessName, 120), address: txt(b.businessAddress, 300), phone: normalizePhone(txt(b.businessPhone, 20)) ?? phone }
      if (biz.name.length < 2 || biz.address.length < 5 || !biz.phone) return reply.code(400).send({ error: "supplier_business_details_required" })
    }
    const perms = role === "staff" ? (Array.isArray(b.permissions) ? b.permissions : []).filter((x) => STAFF_PERMS.includes(x)) : []
    const cred = await hashPassword(password)
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      const { rows } = await client.query(
        `INSERT INTO users (full_name, email, password_salt, password_hash, role, phone, phone_verified_at, staff_permissions)
         VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $6::text IS NULL THEN NULL ELSE now() END, $7) RETURNING id`,
        [name, email, cred.salt, cred.hash, role, phone, perms])
      if (role === "supplier") await client.query("INSERT INTO supplier_profiles (user_id, business_name, business_address, business_phone) VALUES ($1,$2,$3,$4)", [rows[0].id, biz.name, biz.address, biz.phone])
      if (role === "courier") await client.query("INSERT INTO couriers (name, phone, company, user_id) VALUES ($1,$2,$3,$4)", [name, phone ?? "", txt(b.company, 80), rows[0].id])
      await client.query("COMMIT")
      app.log.info({ adminId: identity.sub, userId: rows[0].id, role }, "Admin created account")
      return reply.code(201).send({ id: rows[0].id, role })
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {})
      if (e.code === "23505") return reply.code(409).send({ error: /phone/i.test(e.constraint || e.detail || "") ? "phone_already_used" : "email_already_registered" })
      throw e
    } finally { client.release() }
  })
  app.get("/api/v1/admin/accounts", async (request, reply) => {
    await requireAuthenticated(request, "admin")
    const { rows } = await pool.query("SELECT id, full_name, email, phone, role, is_active, created_at FROM users WHERE seed_tag IS DISTINCT FROM 'demo' ORDER BY created_at DESC LIMIT 300")
    return reply.send({ accounts: rows.map((r) => ({ id: r.id, name: r.full_name, email: r.email, phone: r.phone, role: r.role, isActive: r.is_active, createdAt: r.created_at })) })
  })

  // ---- marketing: stats without money, promo banner text
  app.get("/api/v1/admin/marketing-stats", async (request, reply) => {
    await requirePerm(request, "view_stats")
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM users WHERE role = 'buyer' AND is_active AND seed_tag IS DISTINCT FROM 'demo') AS buyers,
              (SELECT count(*)::int FROM users WHERE role = 'supplier' AND is_active AND seed_tag IS DISTINCT FROM 'demo') AS sellers,
              (SELECT count(*)::int FROM users WHERE role = 'buyer' AND created_at > now() - interval '7 days') AS new_buyers_7d,
              (SELECT count(*)::int FROM deals WHERE status = 'active' AND ends_at > now()) AS active_deals,
              (SELECT count(*)::int FROM deal_memberships WHERE status NOT IN ('cancelled','refunded') AND created_at > now() - interval '7 days') AS orders_7d,
              (SELECT count(*)::int FROM coupon_redemptions) AS coupon_uses,
              (SELECT count(*)::int FROM wheel_spins) AS wheel_spins,
              (SELECT count(*)::int FROM web_push_subscriptions) + (SELECT count(*)::int FROM push_devices) AS push_reach`)
    return reply.send({ stats: rows[0] })
  })
  app.get("/api/v1/admin/promo-text", async (request, reply) => {
    await requirePerm(request, "marketing_texts")
    const { rows } = await pool.query("SELECT value FROM site_options WHERE key = 'promoBanner'")
    return reply.send({ promo: rows[0]?.value ?? { enabled: false, text: "" } })
  })
  app.patch("/api/v1/admin/promo-text", async (request, reply) => {
    await requirePerm(request, "marketing_texts")
    const v = { enabled: request.body?.enabled === true, text: txt(request.body?.text, 160) }
    await pool.query("INSERT INTO site_options (key, value) VALUES ('promoBanner', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(v)])
    return reply.send({ promo: v })
  })
}
