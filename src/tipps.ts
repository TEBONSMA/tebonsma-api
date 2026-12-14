import { randomUUID } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { balanceOf, ensureAccount } from './bets.ts'
import { db, transaction } from './db.ts'

// Tipps at tipps.tebonsma.no: members send each other TEB coins, ask each other for them, and
// write to each other, one chat per pair, like the payment app it is modelled on. Coins only move
// through bet_ledger, as a transfer-out and a transfer-in row with the item they belong to.

export const MAX_TRANSFER = 1000
export const MAX_TEXT = 1000
const REQUEST_DAYS = 7

export type ItemKind = 'message' | 'payment' | 'request'
// A request waits, is paid or declined by the one asked, or is withdrawn by the one asking.
// One still waiting past its time has expired.
export type RequestStatus = 'pending' | 'paid' | 'declined' | 'withdrawn'

db.exec(`
  -- Everything in the chats. message: from_user wrote to to_user. payment: from_user paid to_user.
  -- request: from_user asked to_user for the amount, which to_user pays if they say yes.
  CREATE TABLE IF NOT EXISTS tipps_items (
    id          TEXT PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('message', 'payment', 'request')),
    from_user   TEXT NOT NULL,
    to_user     TEXT NOT NULL,
    amount      INTEGER,
    text        TEXT NOT NULL DEFAULT '',
    status      TEXT CHECK (status IN ('pending', 'paid', 'declined', 'withdrawn')),
    created_at  TEXT NOT NULL,
    answered_at TEXT,
    expires_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS tipps_items_from ON tipps_items (from_user, to_user, created_at);
  CREATE INDEX IF NOT EXISTS tipps_items_to ON tipps_items (to_user, created_at);

  -- How far a member has read in each chat
  CREATE TABLE IF NOT EXISTS tipps_reads (
    username TEXT NOT NULL,
    other    TEXT NOT NULL,
    read_at  TEXT NOT NULL,
    PRIMARY KEY (username, other)
  );
`)

export interface ItemRow {
  id: string
  kind: ItemKind
  from_user: string
  to_user: string
  amount: number | null
  text: string
  status: RequestStatus | null
  created_at: string
  answered_at: string | null
  expires_at: string | null
}

const now = () => new Date().toISOString()
const bad = (message: string) => new HTTPException(400, { message })
const conflict = (message: string) => new HTTPException(409, { message })

export const isExpired = (item: ItemRow, at = now()) =>
  item.kind === 'request' && item.status === 'pending' && !!item.expires_at && item.expires_at <= at

// What a request is now, with the ones left waiting too long as expired
export const statusOf = (item: ItemRow) => (item.kind !== 'request' ? null : isExpired(item) ? 'expired' : item.status)

export function readAmount(raw: unknown) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_TRANSFER) {
    throw bad(`Beløpet må være et helt tall fra 1 til ${MAX_TRANSFER.toLocaleString('nb-NO')} ₮`)
  }
  return raw
}

export const itemRow = (id: string) => db.prepare('SELECT * FROM tipps_items WHERE id = ?').get(id) as ItemRow | undefined

function insert(kind: ItemKind, from: string, to: string, amount: number | null, text: string, request = false) {
  const id = randomUUID()
  const at = now()
  db.prepare(
    `INSERT INTO tipps_items (id, kind, from_user, to_user, amount, text, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    kind,
    from,
    to,
    amount,
    text,
    request ? 'pending' : null,
    at,
    request ? new Date(Date.now() + REQUEST_DAYS * 24 * 60 * 60 * 1000).toISOString() : null,
  )
  return id
}

// The two rows of a transfer. Call inside a transaction, after ensureAccount for both.
function move(payer: string, payee: string, amount: number, itemId: string) {
  const balance = balanceOf(payer)
  if (balance < amount) throw conflict(`Du har bare ${balance.toLocaleString('nb-NO')} ₮`)
  const at = now()
  const row = db.prepare('INSERT INTO bet_ledger (id, username, amount, kind, transfer_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
  row.run(randomUUID(), payer, -amount, 'transfer-out', itemId, at)
  row.run(randomUUID(), payee, amount, 'transfer-in', itemId, at)
}

function different(from: string, to: string) {
  if (from === to) throw bad('Du kan ikke sende til deg selv')
}

export function sendMessage(from: string, to: string, text: string) {
  different(from, to)
  if (!text) throw bad('Skriv en melding')
  return insert('message', from, to, null, text)
}

export function sendCoins(from: string, to: string, amount: number, text: string) {
  different(from, to)
  ensureAccount(from)
  ensureAccount(to)
  return transaction(() => {
    const id = insert('payment', from, to, amount, text)
    move(from, to, amount, id)
    return id
  })
}

export function requestCoins(from: string, to: string, amount: number, text: string) {
  different(from, to)
  const waiting = db
    .prepare("SELECT COUNT(*) AS n FROM tipps_items WHERE kind = 'request' AND from_user = ? AND to_user = ? AND status = 'pending' AND expires_at > ?")
    .get(from, to, now()) as { n: number }
  if (waiting.n >= 5) throw conflict('Du har allerede fem forespørsler som venter på svar fra dette medlemmet')
  return insert('request', from, to, amount, text, true)
}

function pendingRequest(id: string) {
  const item = itemRow(id)
  if (!item || item.kind !== 'request') throw new HTTPException(404, { message: 'Finner ikke forespørselen' })
  if (isExpired(item)) throw conflict('Forespørselen har gått ut')
  if (item.status !== 'pending') throw conflict('Forespørselen er allerede besvart')
  return item
}

// The one asked pays: the coins go from them to the one who asked
export function payRequest(id: string, payer: string) {
  const item = pendingRequest(id)
  if (item.to_user !== payer) throw new HTTPException(404, { message: 'Finner ikke forespørselen' })
  ensureAccount(payer)
  ensureAccount(item.from_user)
  transaction(() => {
    const fresh = pendingRequest(id)
    move(payer, fresh.from_user, fresh.amount!, fresh.id)
    db.prepare("UPDATE tipps_items SET status = 'paid', answered_at = ? WHERE id = ?").run(now(), id)
  })
  return itemRow(id)!
}

export function declineRequest(id: string, by: string) {
  const item = pendingRequest(id)
  if (item.to_user !== by) throw new HTTPException(404, { message: 'Finner ikke forespørselen' })
  db.prepare("UPDATE tipps_items SET status = 'declined', answered_at = ? WHERE id = ?").run(now(), id)
  return itemRow(id)!
}

export function withdrawRequest(id: string, by: string) {
  const item = pendingRequest(id)
  if (item.from_user !== by) throw new HTTPException(404, { message: 'Finner ikke forespørselen' })
  db.prepare("UPDATE tipps_items SET status = 'withdrawn', answered_at = ? WHERE id = ?").run(now(), id)
  return itemRow(id)!
}

// The chat between two members, oldest first
export const threadOf = (me: string, other: string, limit = 300) =>
  (
    db
      .prepare(
        `SELECT * FROM tipps_items WHERE (from_user = ? AND to_user = ?) OR (from_user = ? AND to_user = ?)
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(me, other, other, me, limit) as unknown as ItemRow[]
  ).reverse()

export function markRead(me: string, other: string) {
  db.prepare(
    'INSERT INTO tipps_reads (username, other, read_at) VALUES (?, ?, ?) ON CONFLICT (username, other) DO UPDATE SET read_at = excluded.read_at',
  ).run(me, other, now())
}

// For the list of chats: the last thing in each, and how much the member hasn't read
export function chatsOf(me: string) {
  const last = db
    .prepare(
      `SELECT * FROM tipps_items i WHERE i.rowid IN (
         SELECT MAX(rowid) FROM tipps_items WHERE from_user = ? OR to_user = ?
         GROUP BY CASE WHEN from_user = ? THEN to_user ELSE from_user END
       )`,
    )
    .all(me, me, me) as unknown as ItemRow[]
  const unread = db
    .prepare(
      `SELECT i.from_user AS other, COUNT(*) AS n FROM tipps_items i
       LEFT JOIN tipps_reads r ON r.username = i.to_user AND r.other = i.from_user
       WHERE i.to_user = ? AND (r.read_at IS NULL OR i.created_at > r.read_at)
       GROUP BY i.from_user`,
    )
    .all(me) as { other: string; n: number }[]
  return {
    last: new Map(last.map(item => [item.from_user === me ? item.to_user : item.from_user, item])),
    unread: new Map(unread.map(row => [row.other, row.n])),
  }
}

// Requests waiting for the member to pay or decline, newest first
export const waitingFor = (me: string) =>
  db
    .prepare(
      `SELECT * FROM tipps_items WHERE kind = 'request' AND to_user = ? AND status = 'pending' AND expires_at > ?
       ORDER BY created_at DESC`,
    )
    .all(me, now()) as unknown as ItemRow[]
