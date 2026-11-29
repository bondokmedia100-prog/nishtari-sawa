// Seeds showcase merchants and deals for Desouk (Kafr El Sheikh). All rows are tagged users.seed_tag='demo'
// and removed by Admin > Settings > "حذف البيانات الأولية" (DELETE /api/v1/admin/seed).
// Usage: DATABASE_URL=... node scripts/seed-desouk.mjs
import pg from "pg"
import { readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { runMigrations } from "../src/migrate.mjs"
import { hashPassword } from "../src/auth.mjs"
import { DealRepository } from "../src/deal-repository.mjs"

const img = (c) => ({ bytes: readFileSync(new URL(`../seed/images/${c}.jpg`, import.meta.url)), mimeType: "image/jpeg" })
// [name, category, emoji, imageCode, unit, price, retailPrice, moq, stock]
const SELLERS = [
  { name: "محمد إبراهيم", biz: "فاكهة محمد إبراهيم", addr: "ميدان المحطة، دسوق", email: "mohamed.ibrahim@seed.invalid", pt: ["حديقة ميدان المحطة", 31.1323, 30.6421], deals: [
    ["تفاح أحمر", "produce", "🍎", "1f34e", "كيلو", 52, 62, 10, 120], ["برتقال بلدي", "produce", "🍊", "1f34a", "كيلو", 18, 24, 20, 300], ["موز", "produce", "🍌", "1f34c", "كيلو", 34, 42, 10, 150]] },
  { name: "أحمد سالم", biz: "أحمد سالم للفاكهة والخضار", addr: "شارع مسجد أحمد سالم، دسوق", email: "ahmed.salem@seed.invalid", pt: ["الميدان الإبراهيمي (مسجد إبراهيم الدسوقي)", 31.1284, 30.6466], deals: [
    ["فراولة", "produce", "🍓", "1f353", "كيلو", 45, 60, 8, 80], ["عنب أحمر", "produce", "🍇", "1f347", "كيلو", 55, 70, 8, 90], ["ليمون", "produce", "🍋", "1f34b", "كيلو", 25, 32, 10, 100]] },
  { name: "الحاج عادل", biz: "الحاج عادل للخضروات", addr: "ميدان أحمد زويل، دسوق", email: "hag.adel@seed.invalid", pt: ["ميدان أحمد زويل", 31.1373, 30.6522], deals: [
    ["طماطم", "produce", "🍅", "1f345", "كيلو", 14, 19, 20, 400], ["بطاطس", "produce", "🥔", "1f954", "كيلو", 16, 21, 20, 400], ["جزر", "produce", "🥕", "1f955", "كيلو", 12, 16, 15, 200], ["خيار", "produce", "🥒", "1f952", "كيلو", 15, 20, 15, 200]] },
  { name: "هايبر دسوق سوا", biz: "هايبر دسوق سوا", addr: "بجوار حديقة الأسرة والطفولة، دسوق", email: "hyper.desouk@seed.invalid", pt: ["حديقة الأسرة والطفولة", 31.1254, 30.6439], deals: [
    ["أرز مصري", "grocery", "🍚", "1f35a", "كيلو", 33, 40, 20, 500], ["زيت عباد الشمس", "grocery", "🫒", "1fad2", "زجاجة 1 لتر", 68, 80, 12, 240], ["مكرونة", "grocery", "🍝", "1f35d", "كيس 400 جم", 11, 14, 24, 600], ["شاي", "grocery", "🍵", "1f375", "علبة 250 جم", 85, 100, 10, 150]] },
  { name: "الفرن البلدي", biz: "مخبز وحلويات الفرن البلدي", addr: "بجوار قصر ثقافة دسوق", email: "forn.baladi@seed.invalid", pt: ["قصر ثقافة دسوق", 31.142, 30.6524], deals: [
    ["عيش فينو", "bakery", "🥖", "1f956", "10 أرغفة", 20, 25, 20, 200], ["كرواسون بالجبنة", "bakery", "🥐", "1f950", "6 قطع", 60, 75, 10, 80], ["عسل نحل", "grocery", "🍯", "1f36f", "برطمان 500 جم", 140, 170, 6, 50]] },
  { name: "ألبان الدلتا", biz: "ألبان وبيض الدلتا", addr: "بجوار حديقة الصفا، دسوق", email: "albaan.delta@seed.invalid", pt: ["حديقة الصفا", 31.1188, 30.6529], deals: [
    ["لبن طازج", "dairy", "🥛", "1f95b", "لتر", 38, 45, 12, 200], ["جبنة بيضاء", "dairy", "🧀", "1f9c0", "كيلو", 130, 155, 6, 60], ["بيض بلدي", "dairy", "🥚", "1f95a", "طبق 30 بيضة", 125, 145, 6, 90]] },
]

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 })
await runMigrations(pool)
const repo = new DealRepository(pool)
const have = (await pool.query("SELECT count(*)::int AS n FROM users WHERE seed_tag = 'demo'")).rows[0].n
if (have) { console.log("demo sellers already present:", have); await pool.end(); process.exit(0) }
let deals = 0
for (const s of SELLERS) {
  const cred = await hashPassword(randomBytes(32).toString("hex"))
  const u = (await pool.query(
    `INSERT INTO users (full_name, email, password_salt, password_hash, role, phone, whatsapp_opt_in, governorate, city, address, latitude, longitude, is_active, seed_tag)
     VALUES ($1,$2,$3,$4,'supplier',NULL,false,'كفر الشيخ','دسوق',$5,$6,$7,false,'demo') RETURNING id`,
    [s.name, s.email, cred.salt, cred.hash, s.addr, s.pt[1], s.pt[2]])).rows[0]
  await pool.query("INSERT INTO supplier_profiles (user_id, business_name, business_address, business_phone) VALUES ($1,$2,$3,NULL)", [u.id, s.biz, s.addr])
  for (const [i, d] of s.deals.entries()) {
    const jitter = (i % 3 - 1) * 0.0006
    const offer = await repo.createOffer({ userId: u.id, name: d[0], category: d[1], emoji: d[2], unit: d[4], price: d[5], retailPrice: d[6], moq: d[7], maxQuantity: null,
      stockQuantity: d[8], acceptsShipping: false, acceptsPickup: true, latitude: s.pt[1] + jitter, longitude: s.pt[2] - jitter, pickupLabel: s.pt[0],
      endsAt: new Date(Date.now() + 80 * 86400000), image: img(d[3]) })
    await pool.query("UPDATE deals SET status = 'active' WHERE id = $1", [offer.id])
    await pool.query("UPDATE products SET is_active = true WHERE id = (SELECT product_id FROM deals WHERE id = $1)", [offer.id])
    deals++
  }
}
console.log("seeded sellers:", SELLERS.length, "deals:", deals)
await pool.end()
