import { flag } from "./features.mjs"

export async function awardDealSharePoints(db, buyerId, dealId) {
  if (!buyerId || !dealId) return { granted: false, points: 0, balance: await getBuyerPointsBalance(db, buyerId) }
  
  // Check if share_deal flag is enabled or check a default share reward if configured, 
  // but let's check flag or grant a standard amount (e.g. 10 points or config sharePoints)
  const shareFlag = await flag(db, "share_deal")
  const pointsToAward = Number(shareFlag.config.points ?? 10)
  if (pointsToAward <= 0) return { granted: false, points: 0, balance: await getBuyerPointsBalance(db, buyerId) }

  const note = `deal_share:${dealId}`
  // Check if already rewarded for sharing this deal
  const { rows: existing } = await db.query(
    "SELECT 1 FROM loyalty_ledger WHERE buyer_id = $1 AND note = $2 AND entry_type = 'earned'",
    [buyerId, note]
  )
  if (existing.length > 0) {
    return { granted: false, points: 0, balance: await getBuyerPointsBalance(db, buyerId) }
  }

  await db.query(
    `INSERT INTO loyalty_ledger (buyer_id, membership_id, entry_type, points, status, note)
     VALUES ($1, NULL, 'earned', $2, 'confirmed', $3)`,
    [buyerId, pointsToAward, note]
  )

  const balance = await getBuyerPointsBalance(db, buyerId)
  return { granted: true, points: pointsToAward, balance }
}

export async function getBuyerPointsBalance(db, buyerId) {
  if (!buyerId) return 0
  const { rows } = await db.query(
    `SELECT COALESCE(sum(points), 0)::int AS balance
     FROM loyalty_ledger
     WHERE buyer_id = $1 AND entry_type = 'earned' AND status = 'confirmed'`,
    [buyerId]
  )
  return rows[0]?.balance ?? 0
}
