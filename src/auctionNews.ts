import { db } from './db.ts'
import { pushSubscribers, pushTo, type PushMessage } from './push.ts'

// Every five minutes, members with notifications on for the auction hear about the lots that have
// been published since the last look: one push each. Lots they are kept out of, and lots they
// made themselves, are left out. A lot the kjøpsmann starts is told about when it starts instead.

// Can be shortened to try it out, or for the tests
const EVERY_MS = Number(process.env.NEW_LOTS_CHECK_SECONDS ?? 5 * 60) * 1000
const MAX_BODY = 140
const CHECK = 'new-lots'

db.exec(`
  CREATE TABLE IF NOT EXISTS push_checks (
    name       TEXT PRIMARY KEY,
    checked_at TEXT NOT NULL
  );
`)

interface NewLot {
  id: string
  title: string
  kind: string
  created_by: string
  auction_id: string
  auction: string
}

const shorten = (text: string) => (text.length > MAX_BODY ? `${text.slice(0, MAX_BODY - 1)}…` : text)

function messageFor(lots: NewLot[]): PushMessage {
  // A newer one replaces an older one the member hasn't looked at
  const tag = 'new-lots'
  if (lots.length === 1) {
    const [lot] = lots
    return {
      title: `Nytt ${lot.kind === 'innsalg' ? 'innsalg' : 'utkjøp'} i ${lot.auction}`,
      body: lot.title,
      url: `/objekt/${lot.id}`,
      tag,
    }
  }
  const auctions = new Set(lots.map(lot => lot.auction_id))
  return {
    title: auctions.size === 1 ? `${lots.length} nye objekter i ${lots[0].auction}` : `${lots.length} nye objekter i auksjonen`,
    body: shorten(lots.map(lot => lot.title).join(' · ')),
    url: auctions.size === 1 ? `/auksjon/${lots[0].auction_id}` : '/',
    tag,
  }
}

export function announceNewLots() {
  const now = new Date().toISOString()
  const last = (db.prepare('SELECT checked_at FROM push_checks WHERE name = ?').get(CHECK) as { checked_at: string } | undefined)?.checked_at
  db.prepare('INSERT INTO push_checks (name, checked_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET checked_at = excluded.checked_at').run(
    CHECK,
    now,
  )
  // The first look only starts the clock, so a new installation doesn't announce every lot there is
  if (!last) return

  const lots = db
    .prepare(
      `SELECT l.id, l.title, l.kind, l.created_by, a.id AS auction_id, a.title AS auction
       FROM auction_lots l JOIN auction_windows w ON w.id = l.window_id JOIN auction_auctions a ON a.id = w.auction_id
       WHERE l.status = 'ready' AND l.publish_at > ? AND l.publish_at <= ?
       ORDER BY w.position, l.position`,
    )
    .all(last, now) as unknown as NewLot[]
  if (lots.length === 0) return

  const excluded = db.prepare('SELECT 1 FROM auction_exclusions WHERE lot_id = ? AND username = ?')
  for (const username of pushSubscribers('auksjon')) {
    const theirs = lots.filter(lot => lot.created_by !== username && !excluded.get(lot.id, username))
    if (theirs.length > 0) pushTo('auksjon', [username], messageFor(theirs))
  }
}

export function startNewLotsCheck() {
  const check = () => {
    try {
      announceNewLots()
    } catch (err) {
      console.error('could not announce new lots:', err)
    }
  }
  check()
  setInterval(check, EVERY_MS)
}
