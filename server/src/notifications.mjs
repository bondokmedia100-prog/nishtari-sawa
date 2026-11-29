import { waConfigured, waText } from "./whatsapp.mjs"

export async function enqueueWhatsAppEvent(client, eventType, userId, data) {
  const { rows } = await client.query(
    `SELECT id, full_name, phone, whatsapp_opt_in
     FROM users WHERE id = $1 AND is_active AND role = 'buyer'`,
    [userId],
  )
  const customer = rows[0]
  if (!customer?.whatsapp_opt_in || !customer.phone) return false
  await client.query(
    `INSERT INTO notification_outbox (channel, user_id, event_type, payload)
     VALUES ('n8n', $1, $2, $3::jsonb)`,
    [customer.id, eventType, JSON.stringify({
      customer: { id: customer.id, name: customer.full_name, phone: customer.phone },
      ...data,
    })],
  )
  const text = waConfigured() ? waText(eventType, data) : null
  if (text) {
    await client.query(
      `INSERT INTO notification_outbox (channel, user_id, event_type, payload)
       VALUES ('wa', $1, $2, $3::jsonb)`,
      [customer.id, eventType, JSON.stringify({ text })],
    )
  }
  return true
}

export async function enqueuePushNotification(client, userId, eventType, { title, body, data = {} }) {
  await client.query(
    `INSERT INTO notification_outbox (channel, user_id, event_type, payload)
     SELECT 'push', $1, $2, $3::jsonb
     WHERE EXISTS (SELECT 1 FROM push_devices WHERE user_id = $1) OR EXISTS (SELECT 1 FROM web_push_subscriptions WHERE user_id = $1)`,
    [userId, eventType, JSON.stringify({ title, body, data })],
  )
}

export async function enqueuePublishedDeal(client, deal) {
  const data = {
    deal: {
      id: deal.id,
      name: deal.name,
      category: deal.category,
      price: Number(deal.unit_price_minor) / 100,
      unit: deal.unit,
      endsAt: deal.ends_at,
    },
  }
  const n8nData = JSON.stringify(data)
  await client.query(
    `INSERT INTO notification_outbox (channel, user_id, event_type, payload)
     SELECT 'n8n', u.id, 'deal.published',
            $1::jsonb || jsonb_build_object('customer', jsonb_build_object(
              'id', u.id, 'name', u.full_name, 'phone', u.phone
            ))
     FROM users u
     WHERE u.role = 'buyer' AND u.is_active AND u.whatsapp_opt_in AND u.phone IS NOT NULL`,
    [n8nData],
  )
  await client.query(
    `INSERT INTO notification_outbox (channel, user_id, event_type, payload)
     SELECT 'push', u.id, 'deal.published', $1::jsonb
     FROM users u
     WHERE u.role = 'buyer' AND u.is_active
       AND (EXISTS (SELECT 1 FROM push_devices d WHERE d.user_id = u.id) OR EXISTS (SELECT 1 FROM web_push_subscriptions w WHERE w.user_id = u.id))`,
    [JSON.stringify({ title: "عرض جديد", body: `${deal.name} متاح الآن ضمن عروض المجموعة.`, data: { dealId: deal.id } })],
  )
}

// Called after a payment is approved (the member is now confirmed). Tells the other confirmed members
// that someone joined, that the deal is almost complete (80% of the minimum), or that it is complete.
export async function notifyDealProgress(client, membershipId) {
  const { rows } = await client.query(
    `SELECT d.id AS deal_id, d.moq, p.name, m.buyer_id, m.quantity,
            (SELECT COALESCE(sum(x.quantity), 0)::int FROM deal_memberships x
              WHERE x.deal_id = d.id AND x.status IN ('held', 'handed_over')) AS total
     FROM deal_memberships m JOIN deals d ON d.id = m.deal_id JOIN products p ON p.id = d.product_id
     WHERE m.id = $1`,
    [membershipId],
  )
  const row = rows[0]
  if (!row) return
  const moq = Number(row.moq), total = Number(row.total), before = total - Number(row.quantity)
  let title, body, type
  if (total >= moq && before < moq) { type = "deal.completed"; title = "اكتملت الصفقة"; body = `${row.name}: وصلنا للحد الأدنى. الصفقة اتأكدت.` }
  else if (total < moq && total >= Math.ceil(moq * 0.8) && before < Math.ceil(moq * 0.8)) { type = "deal.almost_complete"; title = "الصفقة قربت تكتمل"; body = `${row.name}: ${total} من ${moq}. فاضل ${moq - total} بس.` }
  else if (total < moq) { type = "deal.member_joined"; title = "انضم عضو جديد للصفقة"; body = `${row.name}: ${total} من ${moq} اتأكدوا.` }
  else return
  const { rows: members } = await client.query(
    `SELECT DISTINCT buyer_id FROM deal_memberships WHERE deal_id = $1 AND status IN ('held', 'handed_over') AND buyer_id <> $2`,
    [row.deal_id, row.buyer_id],
  )
  for (const member of members) {
    await enqueuePushNotification(client, member.buyer_id, type, { title, body, data: { dealId: row.deal_id } })
  }
}
