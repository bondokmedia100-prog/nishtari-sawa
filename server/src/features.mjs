export async function flag(db, key) {
  const { rows } = await db.query("SELECT enabled, config FROM feature_flags WHERE key = $1", [key])
  return rows[0] ? { enabled: rows[0].enabled, config: rows[0].config } : { enabled: false, config: {} }
}

export async function tierPriceFor(db, dealId, baseMinor, totalQty) {
  if (!(await flag(db, "tier_pricing")).enabled) return Number(baseMinor)
  const { rows } = await db.query(
    "SELECT unit_price_minor FROM deal_price_tiers WHERE deal_id = $1 AND min_qty <= $2 ORDER BY min_qty DESC LIMIT 1", [dealId, totalQty])
  return rows[0] ? Math.min(Number(baseMinor), Number(rows[0].unit_price_minor)) : Number(baseMinor)
}

async function committed(db, ids) {
  const { rows } = await db.query(
    `SELECT deal_id, COALESCE(sum(quantity), 0)::int AS q FROM deal_memberships
     WHERE deal_id = ANY($1) AND (status IN ('held','handed_over') OR (status = 'pending_payment' AND reservation_expires_at > now()))
     GROUP BY deal_id`, [ids])
  return new Map(rows.map((r) => [r.deal_id, r.q]))
}

export async function applyTiers(db, deals) {
  if (!deals.length || !(await flag(db, "tier_pricing")).enabled) return deals
  const ids = deals.map((d) => d.id)
  const { rows } = await db.query("SELECT deal_id, min_qty, unit_price_minor FROM deal_price_tiers WHERE deal_id = ANY($1) ORDER BY min_qty", [ids])
  if (!rows.length) return deals
  const joined = await committed(db, ids)
  return deals.map((d) => {
    const tiers = rows.filter((r) => r.deal_id === d.id).map((r) => ({ minQty: r.min_qty, price: Number(r.unit_price_minor) / 100 }))
    if (!tiers.length) return d
    const q = joined.get(d.id) ?? 0
    const reached = tiers.filter((t) => t.minQty <= q).pop()
    const next = tiers.find((t) => t.minQty > q) ?? null
    const base = d.price
    const price = reached ? Math.min(base, reached.price) : base
    return { ...d, price, baseGroupPrice: base, tiers, joinedQty: q, nextTier: next }
  })
}

// Earlier buyers keep paying their join price; when a lower tier is reached they get the difference as loyalty points.
export async function settleTierCredits(client, dealId) {
  if (!(await flag(client, "tier_pricing")).enabled) return
  const { rows: ms } = await client.query(
    `SELECT m.id, m.buyer_id, m.quantity, m.unit_price_minor, d.unit_price_minor AS base,
            COALESCE(c.credited_minor, 0) AS credited
     FROM deal_memberships m JOIN deals d ON d.id = m.deal_id LEFT JOIN tier_credits c ON c.membership_id = m.id
     WHERE m.deal_id = $1 AND m.status IN ('held','handed_over')`, [dealId])
  if (!ms.length) return
  const total = ms.reduce((a, m) => a + m.quantity, 0)
  const final = await tierPriceFor(client, dealId, ms[0].base, total)
  const { rows: prof } = await client.query("SELECT loyalty_points_per_egp FROM program_profile WHERE singleton = true")
  const per = Number(prof[0]?.loyalty_points_per_egp ?? 100)
  for (const m of ms) {
    const owed = Math.max(0, (Number(m.unit_price_minor) - final) * m.quantity)
    const delta = owed - Number(m.credited)
    if (delta <= 0) continue
    const points = Math.floor(delta * per / 100)
    await client.query(
      `INSERT INTO tier_credits (membership_id, credited_minor) VALUES ($1, $2)
       ON CONFLICT (membership_id) DO UPDATE SET credited_minor = tier_credits.credited_minor + EXCLUDED.credited_minor`, [m.id, delta])
    if (points > 0) {
      await client.query(
        `INSERT INTO loyalty_ledger (buyer_id, membership_id, entry_type, points, status, note) VALUES ($1, NULL, 'earned', $2, 'confirmed', $3)`,
        [m.buyer_id, points, `tier_credit:${m.id}`])
    }
  }
}

export async function codFailedCount(db, buyerId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM payments p JOIN deal_memberships m ON m.id = p.membership_id JOIN users u ON u.id = m.buyer_id
     WHERE m.buyer_id = $1 AND p.status = 'cod_failed' AND (u.cod_lock_reset_at IS NULL OR p.updated_at > u.cod_lock_reset_at)`, [buyerId])
  return rows[0].n
}

export async function loyaltyTier(db, buyerId) {
  const f = await flag(db, "loyalty_tiers")
  if (!f.enabled) return null
  const tiers = [...(f.config.tiers ?? [])].sort((a, b) => a.minPoints - b.minPoints)
  if (!tiers.length) return null
  const { rows } = await db.query("SELECT COALESCE(sum(points),0)::int AS p FROM loyalty_ledger WHERE buyer_id = $1 AND entry_type = 'earned' AND status = 'confirmed'", [buyerId])
  const lifetime = rows[0].p
  const cur = [...tiers].reverse().find((t) => lifetime >= t.minPoints) ?? null
  const next = tiers.find((t) => t.minPoints > lifetime) ?? null
  return { lifetime, name: cur?.name ?? null, bonusPercent: cur?.bonusPercent ?? 0, next: next ? { name: next.name, minPoints: next.minPoints, remaining: next.minPoints - lifetime } : null }
}

export async function grantTierBonus(db, buyerId, membershipId, earned) {
  const t = await loyaltyTier(db, buyerId)
  if (!t || !(t.bonusPercent > 0)) return 0
  const bonus = Math.floor(earned * t.bonusPercent / 100)
  if (bonus <= 0) return 0
  const note = `tier_bonus:${membershipId}`
  const { rows } = await db.query("SELECT 1 FROM loyalty_ledger WHERE buyer_id = $1 AND note = $2", [buyerId, note])
  if (rows.length) return 0
  await db.query("INSERT INTO loyalty_ledger (buyer_id, membership_id, entry_type, points, status, note) VALUES ($1, NULL, 'earned', $2, 'confirmed', $3)", [buyerId, bonus, note])
  return bonus
}

export async function sellerEarnings(db, sellerUserId) {
  const f = await flag(db, "seller_payouts")
  const feePct = Number(f.config.feePercent ?? 0)
  const minEgp = Number(f.config.minEgp ?? 100)
  const { rows } = await db.query(
    `SELECT COALESCE(sum(m.quantity * m.unit_price_minor - COALESCE(c.credited_minor, 0)), 0)::bigint AS gross, count(*)::int AS orders
     FROM deal_memberships m JOIN deals d ON d.id = m.deal_id JOIN supplier_profiles sp ON sp.id = d.supplier_id
     JOIN payments p ON p.membership_id = m.id LEFT JOIN tier_credits c ON c.membership_id = m.id
     WHERE sp.user_id = $1 AND m.fulfillment_status IN ('delivered','picked_up') AND p.status IN ('paid','cod_confirmed')`, [sellerUserId])
  const gross = Number(rows[0].gross)
  const fee = Math.round(gross * feePct / 100)
  const { rows: pr } = await db.query(
    `SELECT COALESCE(sum(amount_minor) FILTER (WHERE status = 'paid'), 0)::bigint AS paid,
            COALESCE(sum(amount_minor) FILTER (WHERE status = 'requested'), 0)::bigint AS pending
     FROM seller_payout_requests WHERE seller_user_id = $1`, [sellerUserId])
  const net = gross - fee
  const available = Math.max(0, net - Number(pr[0].paid) - Number(pr[0].pending))
  const { rows: list } = await db.query("SELECT id, amount_minor, method, account, status, note, created_at FROM seller_payout_requests WHERE seller_user_id = $1 ORDER BY created_at DESC LIMIT 30", [sellerUserId])
  return {
    enabled: f.enabled, feePercent: feePct, minEgp, orders: rows[0].orders,
    gross: gross / 100, fee: fee / 100, net: net / 100, paid: Number(pr[0].paid) / 100, pending: Number(pr[0].pending) / 100, available: available / 100,
    requests: list.map((r) => ({ id: r.id, amount: Number(r.amount_minor) / 100, method: r.method, account: r.account, status: r.status, note: r.note, createdAt: r.created_at })),
  }
}
