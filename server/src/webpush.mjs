import * as webpush from "web-push"

let vapid = null
async function loadVapid(pool) {
  if (vapid) return vapid
  const read = async () => (await pool.query("SELECT value FROM app_secrets WHERE key = 'vapid'")).rows[0]?.value
  let raw = await read()
  if (!raw) {
    const keys = webpush.generateVAPIDKeys()
    await pool.query("INSERT INTO app_secrets (key, value) VALUES ('vapid', $1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(keys)])
    raw = await read()
  }
  vapid = JSON.parse(raw)
  return vapid
}

export async function webPushPublicKey(pool) {
  return (await loadVapid(pool)).publicKey
}

// Sends to every browser subscription of the user. Dead subscriptions (404/410) are removed.
// Returns the number of delivered messages. Throws only on unexpected failures.
export async function sendWebPush(pool, userId, { title, body, data = {} }) {
  const { rows } = await pool.query("SELECT id, endpoint, p256dh, auth FROM web_push_subscriptions WHERE user_id = $1", [userId])
  if (!rows.length) return 0
  const keys = await loadVapid(pool)
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@nishtari-sawa.onrender.com"
  const payload = JSON.stringify({ title, body, data })
  let sent = 0
  for (const sub of rows) {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload,
        { vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 86400, timeout: 8000 })
      sent += 1
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) await pool.query("DELETE FROM web_push_subscriptions WHERE id = $1", [sub.id])
      else throw error
    }
  }
  return sent
}
