import assert from "node:assert/strict"
import test from "node:test"
import { awardDealSharePoints, getBuyerPointsBalance } from "../src/points.mjs"

const buyerId = "70000000-0000-4000-8000-000000000001"
const dealId = "50000000-0000-4000-8000-000000000002"

function createMockDb({ flagEnabled = true, pointsConfig = 15, existingShares = [] } = {}) {
  const ledger = [...existingShares]
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("FROM feature_flags")) {
        return { rows: [{ enabled: flagEnabled, config: { points: pointsConfig } }] }
      }
      if (sql.includes("SELECT 1 FROM loyalty_ledger WHERE buyer_id = $1 AND note = $2")) {
        const [, note] = params
        const found = ledger.filter((l) => l.buyer_id === params[0] && l.note === note && l.entry_type === 'earned')
        return { rows: found }
      }
      if (sql.includes("INSERT INTO loyalty_ledger")) {
        ledger.push({ buyer_id: params[0], points: params[1], entry_type: 'earned', status: 'confirmed', note: params[2] })
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes("FROM loyalty_ledger")) {
        const sum = ledger
          .filter((l) => l.buyer_id === params[0] && l.entry_type === 'earned' && l.status === 'confirmed')
          .reduce((acc, l) => acc + l.points, 0)
        return { rows: [{ balance: sum }] }
      }
      throw new Error(`Unexpected query: ${sql}`)
    }
  }
  return { pool, ledger }
}

test("awardDealSharePoints grants points on first share and returns balance", async () => {
  const { pool } = createMockDb({ flagEnabled: true, pointsConfig: 20 })
  const result = await awardDealSharePoints(pool, buyerId, dealId)
  assert.equal(result.granted, true)
  assert.equal(result.points, 20)
  assert.equal(result.balance, 20)
})

test("awardDealSharePoints does not grant points twice for the same deal share", async () => {
  const { pool, ledger } = createMockDb({ flagEnabled: true, pointsConfig: 20 })
  const first = await awardDealSharePoints(pool, buyerId, dealId)
  assert.equal(first.granted, true)
  assert.equal(first.balance, 20)

  const second = await awardDealSharePoints(pool, buyerId, dealId)
  assert.equal(second.granted, false)
  assert.equal(second.points, 0)
  assert.equal(second.balance, 20)
})

test("getBuyerPointsBalance returns correct sum of confirmed earned points", async () => {
  const { pool } = createMockDb({
    existingShares: [
      { buyer_id: buyerId, points: 10, entry_type: 'earned', status: 'confirmed', note: 'deal_share:1' },
      { buyer_id: buyerId, points: 25, entry_type: 'earned', status: 'confirmed', note: 'deal_share:2' }
    ]
  })
  const balance = await getBuyerPointsBalance(pool, buyerId)
  assert.equal(balance, 35)
})
