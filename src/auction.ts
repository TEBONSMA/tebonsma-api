import { randomUUID } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import type { Caller } from './authelia.ts'
import { isAdmin } from './auth.ts'
import { balanceOf, ensureAccount } from './bets.ts'
import { config } from './config.ts'
import { db, transaction } from './db.ts'
import { listGroupMembers } from './lldap.ts'

// The auction at auksjon.tebonsma.no: live auctions at the julebord, paid in TebBet's TEB coins.
//
// An auction (say «Julebord 2026») has windows, each an innsalg or an utkjøp, and the windows have
// lots. In an innsalg, members underbid each other to do a challenge, and the house pays the lowest
// bid once it is done. In an utkjøp, members outbid each other to make someone do something, or for
// a reward, and the coins go to the house. Bids are shouted in the room; the kjøpsmann (a group in
// LLDAP) logs every one of them here, and closes each lot as sold or unsold.
//
// Coins only move through bet_ledger. An utkjøp's price is taken from the winner when the lot is
// sold (auction-hold), so it can't be played away in TebBet while the challenge waits; an innsalg
// pays nothing until it is done.

export const WINDOW_KINDS = ['innsalg', 'utkjop'] as const
export type WindowKind = (typeof WINDOW_KINDS)[number]
// innsalg: a challenge for the lowest bidder. navngitt: the lot names who does it. velg: the winner
// picks who does it. premie: a reward for the winner.
export const LOT_KINDS = ['innsalg', 'navngitt', 'velg', 'premie'] as const
export type LotKind = (typeof LOT_KINDS)[number]
export type LotStatus = 'ready' | 'open' | 'sold' | 'unsold' | 'done' | 'failed'

export const MAX_PRICE = 1_000_000
export const MAX_IMAGES = 10
export const DEFAULT_STEP = 10

db.exec(`
  CREATE TABLE IF NOT EXISTS auction_auctions (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    -- The event in the calendar it belongs to, if any
    event_id    TEXT,
    created_by  TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    -- When anything in it last changed, so the live pages know when to look again
    changed_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS auction_windows (
    id         TEXT PRIMARY KEY,
    auction_id TEXT NOT NULL REFERENCES auction_auctions (id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('innsalg', 'utkjop')),
    title      TEXT NOT NULL,
    -- When it is planned to start; the kjøpsmann starts the lots by hand
    starts_at  TEXT,
    position   INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auction_windows_auction ON auction_windows (auction_id, position);

  CREATE TABLE IF NOT EXISTS auction_lots (
    id          TEXT PRIMARY KEY,
    window_id   TEXT NOT NULL REFERENCES auction_windows (id) ON DELETE CASCADE,
    -- The lot number shown on the site, counting up over all auctions
    number      INTEGER NOT NULL UNIQUE,
    position    INTEGER NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('innsalg', 'navngitt', 'velg', 'premie')),
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    -- Innsalg: the most it pays, which everyone sees
    start_price INTEGER,
    -- Utkjøp: the minstepris, which only the kjøpsmann sees. NULL: uten minstepris.
    min_price   INTEGER,
    step        INTEGER NOT NULL,
    -- Who does it: chosen with the lot (navngitt), or by the winner after the sale (velg)
    target      TEXT,
    deadline    TEXT,
    -- When members can see it; NULL is a draft
    publish_at  TEXT,
    status      TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'open', 'sold', 'unsold', 'done', 'failed')),
    winner      TEXT,
    price       INTEGER,
    opened_at   TEXT,
    closed_at   TEXT,
    settled_at  TEXT,
    settled_by  TEXT,
    -- When it wasn't done: what the winner of an utkjøp got back, and a fine and who paid it
    refund      INTEGER,
    fine        INTEGER,
    fined       TEXT,
    note        TEXT,
    -- The ledger rows of the settlement, as a JSON list of ids, so an admin can undo it exactly
    settle_rows TEXT,
    created_by  TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auction_lots_window ON auction_lots (window_id, position);

  -- Pictures of a lot, as JPEG (the site makes them smaller first), in the order shown
  CREATE TABLE IF NOT EXISTS auction_images (
    id         TEXT PRIMARY KEY,
    lot_id     TEXT NOT NULL REFERENCES auction_lots (id) ON DELETE CASCADE,
    position   INTEGER NOT NULL,
    data       BLOB NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auction_images_lot ON auction_images (lot_id, position);

  -- Every bid the kjøpsmann logged. One logged by mistake is marked removed, not deleted.
  CREATE TABLE IF NOT EXISTS auction_bids (
    id         TEXT PRIMARY KEY,
    lot_id     TEXT NOT NULL REFERENCES auction_lots (id) ON DELETE CASCADE,
    username   TEXT NOT NULL,
    amount     INTEGER NOT NULL,
    logged_by  TEXT NOT NULL,
    created_at TEXT NOT NULL,
    removed_at TEXT,
    removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS auction_bids_lot ON auction_bids (lot_id, created_at);

  -- Members who can't bid on a lot
  CREATE TABLE IF NOT EXISTS auction_exclusions (
    lot_id   TEXT NOT NULL REFERENCES auction_lots (id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    PRIMARY KEY (lot_id, username)
  );

  -- What the kjøpsmann and admins did to a lot, and when
  CREATE TABLE IF NOT EXISTS auction_log (
    id         TEXT PRIMARY KEY,
    lot_id     TEXT NOT NULL REFERENCES auction_lots (id) ON DELETE CASCADE,
    action     TEXT NOT NULL,
    actor      TEXT NOT NULL,
    detail     TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auction_log_lot ON auction_log (lot_id, created_at);

  -- Lots a member has starred, to hear when they start
  CREATE TABLE IF NOT EXISTS auction_favourites (
    lot_id     TEXT NOT NULL REFERENCES auction_lots (id) ON DELETE CASCADE,
    username   TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (lot_id, username)
  );
  CREATE INDEX IF NOT EXISTS auction_favourites_member ON auction_favourites (username);

  -- Ideas for challenges members send the kjøpsmann. used: made into a lot (lot_id).
  CREATE TABLE IF NOT EXISTS auction_suggestions (
    id          TEXT PRIMARY KEY,
    username    TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('innsalg', 'utkjop')),
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'used', 'dismissed')),
    lot_id      TEXT,
    handled_by  TEXT,
    handled_at  TEXT,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auction_suggestions_status ON auction_suggestions (status, created_at);
`)

export interface AuctionRow {
  id: string
  title: string
  description: string
  event_id: string | null
  created_by: string
  created_at: string
  changed_at: string
}

export interface WindowRow {
  id: string
  auction_id: string
  kind: WindowKind
  title: string
  starts_at: string | null
  position: number
  created_at: string
}

export interface LotRow {
  id: string
  window_id: string
  number: number
  position: number
  kind: LotKind
  title: string
  description: string
  start_price: number | null
  min_price: number | null
  step: number
  target: string | null
  deadline: string | null
  publish_at: string | null
  status: LotStatus
  winner: string | null
  price: number | null
  opened_at: string | null
  closed_at: string | null
  settled_at: string | null
  settled_by: string | null
  refund: number | null
  fine: number | null
  fined: string | null
  note: string | null
  settle_rows: string | null
  created_by: string
  created_at: string
}

export interface BidRow {
  id: string
  lot_id: string
  username: string
  amount: number
  logged_by: string
  created_at: string
  removed_at: string | null
  removed_by: string | null
}

const now = () => new Date().toISOString()

export const conflict = (message: string) => new HTTPException(409, { message })
const bad = (message: string) => new HTTPException(400, { message })
const notFound = (message: string) => new HTTPException(404, { message })

// --- Who may run the auction ---

// The kjøpsmann group as LLDAP has it now, so someone put in or taken out at the julebord counts
// within seconds instead of at their next login. Until it has been read, or when LLDAP can't be
// reached, the groups in the login count.
const MANAGERS_MS = 15_000
let managers: { at: number; usernames: Set<string> } | null = null
let reading = false

function managerGroup() {
  if (!reading && (!managers || Date.now() - managers.at > MANAGERS_MS)) {
    reading = true
    listGroupMembers(config.auction.group)
      .then(usernames => (managers = { at: Date.now(), usernames: new Set(usernames) }))
      .catch(() => {})
      .finally(() => (reading = false))
  }
  return managers?.usernames ?? null
}

export const canManage = (caller: Caller) =>
  isAdmin(caller) || (managerGroup()?.has(caller.username) ?? caller.groups.includes(config.auction.group))

// --- Reading rows ---

export const auctionRow = (id: string) => db.prepare('SELECT * FROM auction_auctions WHERE id = ?').get(id) as AuctionRow | undefined
export const windowRow = (id: string) => db.prepare('SELECT * FROM auction_windows WHERE id = ?').get(id) as WindowRow | undefined
export const lotRow = (id: string) => db.prepare('SELECT * FROM auction_lots WHERE id = ?').get(id) as LotRow | undefined

export function requireAuction(id: string) {
  const row = auctionRow(id)
  if (!row) throw notFound('Finner ikke auksjonen')
  return row
}
export function requireWindow(id: string) {
  const row = windowRow(id)
  if (!row) throw notFound('Finner ikke vinduet')
  return row
}
export function requireLot(id: string) {
  const row = lotRow(id)
  if (!row) throw notFound('Finner ikke objektet')
  return row
}

export const listAuctions = () => db.prepare('SELECT * FROM auction_auctions ORDER BY created_at DESC').all() as unknown as AuctionRow[]
export const windowsOf = (auctionId: string) =>
  db.prepare('SELECT * FROM auction_windows WHERE auction_id = ? ORDER BY position, created_at').all(auctionId) as unknown as WindowRow[]
export const lotsOf = (windowId: string) =>
  db.prepare('SELECT * FROM auction_lots WHERE window_id = ? ORDER BY position, number').all(windowId) as unknown as LotRow[]

export const auctionOfLot = (lot: LotRow) => requireWindow(lot.window_id).auction_id

// The bids that count, oldest first
export const bidsOf = (lotId: string) =>
  db
    .prepare('SELECT * FROM auction_bids WHERE lot_id = ? AND removed_at IS NULL ORDER BY created_at, rowid')
    .all(lotId) as unknown as BidRow[]

export const isUtkjop = (lot: Pick<LotRow, 'kind'>) => lot.kind !== 'innsalg'

// The best bid: the lowest in an innsalg, the highest in an utkjøp. Every bid must beat the best
// one by a step, so two can't be equal.
export function bestOf(lot: Pick<LotRow, 'kind'>, bids: BidRow[]) {
  let best: BidRow | null = null
  for (const bid of bids) {
    if (!best || (isUtkjop(lot) ? bid.amount > best.amount : bid.amount < best.amount)) best = bid
  }
  return best
}

export const excludedFrom = (lotId: string) =>
  (db.prepare('SELECT username FROM auction_exclusions WHERE lot_id = ?').all(lotId) as { username: string }[]).map(row => row.username)

export const imagesOf = (lotId: string) =>
  (db.prepare('SELECT id FROM auction_images WHERE lot_id = ? ORDER BY position, created_at').all(lotId) as { id: string }[]).map(
    row => row.id,
  )

export const readImage = (id: string) =>
  (db.prepare('SELECT data FROM auction_images WHERE id = ?').get(id) as { data: Uint8Array } | undefined)?.data ?? null

// Members see a lot from its publish time; one the kjøpsmann has started is always published
export const isPublished = (lot: Pick<LotRow, 'publish_at'>, at = now()) => lot.publish_at !== null && lot.publish_at <= at

function touch(auctionId: string) {
  db.prepare('UPDATE auction_auctions SET changed_at = ? WHERE id = ?').run(now(), auctionId)
}

function log(lotId: string, action: string, actor: string, detail?: unknown) {
  db.prepare('INSERT INTO auction_log (id, lot_id, action, actor, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    randomUUID(),
    lotId,
    action,
    actor,
    detail === undefined ? null : JSON.stringify(detail),
    now(),
  )
}

type AuctionKind = 'auction-hold' | 'auction-refund' | 'auction-payout' | 'auction-fine' | 'auction-correction'

// A row in the member's TebBet account. Call inside a transaction, after ensureAccount for the
// member (which can't run inside one), so an account gets its starting coins before anything else.
function ledger(username: string, amount: number, kind: AuctionKind, lotId: string, detail: string | null = null) {
  const id = randomUUID()
  db.prepare('INSERT INTO bet_ledger (id, username, amount, kind, lot_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    username,
    amount,
    kind,
    lotId,
    detail,
    now(),
  )
  return id
}

// --- Auctions and windows ---

export interface AuctionInput {
  title: string
  description: string
  eventId: string | null
}

export function createAuction(input: AuctionInput, by: string) {
  const id = randomUUID()
  const at = now()
  db.prepare(
    'INSERT INTO auction_auctions (id, title, description, event_id, created_by, created_at, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, input.title, input.description, input.eventId, by, at, at)
  return id
}

export function updateAuction(id: string, input: Partial<AuctionInput>) {
  const row = requireAuction(id)
  db.prepare('UPDATE auction_auctions SET title = ?, description = ?, event_id = ?, changed_at = ? WHERE id = ?').run(
    input.title ?? row.title,
    input.description ?? row.description,
    input.eventId === undefined ? row.event_id : input.eventId,
    now(),
    id,
  )
}

// Coins have moved for a lot that was sold, even if it was later reopened, so it stays for the
// account statement to point at
const hasMoney = (lotId: string) => !!db.prepare('SELECT 1 FROM bet_ledger WHERE lot_id = ? LIMIT 1').get(lotId)

function assertDeletable(lots: LotRow[]) {
  const kept = lots.find(lot => lot.status === 'open' || hasMoney(lot.id))
  if (kept) {
    throw conflict(
      kept.status === 'open'
        ? `Objekt ${kept.number} pågår. Avslutt det først.`
        : `Objekt ${kept.number} har flyttet mynter og kan ikke slettes.`,
    )
  }
}

export function deleteAuction(id: string) {
  requireAuction(id)
  transaction(() => {
    assertDeletable(windowsOf(id).flatMap(window => lotsOf(window.id)))
    db.prepare('DELETE FROM auction_auctions WHERE id = ?').run(id)
  })
}

export interface WindowInput {
  kind: WindowKind
  title: string
  startsAt: string | null
}

export function createWindow(auctionId: string, input: WindowInput) {
  requireAuction(auctionId)
  const id = randomUUID()
  transaction(() => {
    const { position } = db
      .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM auction_windows WHERE auction_id = ?')
      .get(auctionId) as { position: number }
    db.prepare(
      'INSERT INTO auction_windows (id, auction_id, kind, title, starts_at, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, auctionId, input.kind, input.title, input.startsAt, position, now())
    touch(auctionId)
  })
  return id
}

export function updateWindow(id: string, input: Partial<Omit<WindowInput, 'kind'>>) {
  const row = requireWindow(id)
  transaction(() => {
    db.prepare('UPDATE auction_windows SET title = ?, starts_at = ? WHERE id = ?').run(
      input.title ?? row.title,
      input.startsAt === undefined ? row.starts_at : input.startsAt,
      id,
    )
    touch(row.auction_id)
  })
}

export function deleteWindow(id: string) {
  const row = requireWindow(id)
  transaction(() => {
    assertDeletable(lotsOf(id))
    db.prepare('DELETE FROM auction_windows WHERE id = ?').run(id)
    touch(row.auction_id)
  })
}

// The order of an auction's windows, or of a window's lots
export function orderWindows(auctionId: string, ids: string[]) {
  requireAuction(auctionId)
  transaction(() => {
    const own = new Set(windowsOf(auctionId).map(window => window.id))
    if (ids.length !== own.size || ids.some(id => !own.has(id))) throw bad('Listen må ha alle vinduene i auksjonen')
    ids.forEach((id, position) => db.prepare('UPDATE auction_windows SET position = ? WHERE id = ?').run(position, id))
    touch(auctionId)
  })
}

export function orderLots(windowId: string, ids: string[]) {
  const window = requireWindow(windowId)
  transaction(() => {
    const own = new Set(lotsOf(windowId).map(lot => lot.id))
    if (ids.length !== own.size || ids.some(id => !own.has(id))) throw bad('Listen må ha alle objektene i vinduet')
    ids.forEach((id, position) => db.prepare('UPDATE auction_lots SET position = ? WHERE id = ?').run(position, id))
    touch(window.auction_id)
  })
}

// --- Lots ---

export interface LotInput {
  kind: LotKind
  title: string
  description: string
  startPrice: number | null
  minPrice: number | null
  step: number
  target: string | null
  deadline: string | null
  publishAt: string | null
  excluded: string[]
}

// What a lot of this kind needs, whatever was sent
export function checkLot(window: WindowRow, input: LotInput) {
  if (window.kind === 'innsalg' && input.kind !== 'innsalg') throw bad('Et innsalg har bare utfordringer for den som byr lavest')
  if (window.kind === 'utkjop' && input.kind === 'innsalg') throw bad('Velg hva slags utkjøp det er')
  if (input.kind === 'innsalg' && input.startPrice === null) throw bad('Sett hva utfordringen betaler på det meste')
  if (input.kind === 'navngitt' && input.target === null) throw bad('Velg hvem som skal gjøre det')
  if (input.kind !== 'navngitt' && input.kind !== 'velg' && input.target !== null) throw bad('Bare et utkjøp der noen må gjøre noe har en som gjør det')
}

function saveExcluded(lotId: string, usernames: string[]) {
  db.prepare('DELETE FROM auction_exclusions WHERE lot_id = ?').run(lotId)
  for (const username of new Set(usernames)) {
    db.prepare('INSERT INTO auction_exclusions (lot_id, username) VALUES (?, ?)').run(lotId, username)
  }
}

export function createLot(windowId: string, input: LotInput, by: string) {
  const window = requireWindow(windowId)
  checkLot(window, input)
  const id = randomUUID()
  transaction(() => {
    const { number } = db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS number FROM auction_lots').get() as { number: number }
    const { position } = db
      .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM auction_lots WHERE window_id = ?')
      .get(windowId) as { position: number }
    db.prepare(`
      INSERT INTO auction_lots (id, window_id, number, position, kind, title, description, start_price, min_price, step,
        target, deadline, publish_at, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      windowId,
      number,
      position,
      input.kind,
      input.title,
      input.description,
      input.kind === 'innsalg' ? input.startPrice : null,
      input.kind === 'innsalg' ? null : input.minPrice,
      input.step,
      input.target,
      input.deadline,
      input.publishAt,
      by,
      now(),
    )
    saveExcluded(id, input.excluded)
    log(id, 'create', by)
    touch(window.auction_id)
  })
  return id
}

// Before a lot has started, all of it can change. After that only what doesn't touch the bidding:
// the description and the deadline, and for a velg lot who does it.
export function updateLot(id: string, changes: Partial<LotInput>, by: string) {
  const lot = requireLot(id)
  const window = requireWindow(lot.window_id)
  const editable = lot.status === 'ready' || lot.status === 'unsold'
  if (!editable) {
    const locked = Object.keys(changes).filter(key => key !== 'description' && key !== 'deadline')
    if (locked.length > 0) throw conflict('Objektet har startet. Nå kan bare beskrivelsen og fristen endres.')
  }
  const next: LotInput = {
    kind: changes.kind ?? lot.kind,
    title: changes.title ?? lot.title,
    description: changes.description ?? lot.description,
    startPrice: changes.startPrice === undefined ? lot.start_price : changes.startPrice,
    minPrice: changes.minPrice === undefined ? lot.min_price : changes.minPrice,
    step: changes.step ?? lot.step,
    target: changes.target === undefined ? lot.target : changes.target,
    deadline: changes.deadline === undefined ? lot.deadline : changes.deadline,
    publishAt: changes.publishAt === undefined ? lot.publish_at : changes.publishAt,
    excluded: changes.excluded ?? excludedFrom(id),
  }
  // A velg lot only gets who does it when it has been sold
  if (next.kind === 'velg' && editable) next.target = null
  checkLot(window, next)
  transaction(() => {
    db.prepare(`
      UPDATE auction_lots SET kind = ?, title = ?, description = ?, start_price = ?, min_price = ?, step = ?, target = ?,
        deadline = ?, publish_at = ?
      WHERE id = ?
    `).run(
      next.kind,
      next.title,
      next.description,
      next.kind === 'innsalg' ? next.startPrice : null,
      next.kind === 'innsalg' ? null : next.minPrice,
      next.step,
      next.target,
      next.deadline,
      next.publishAt,
      id,
    )
    if (changes.excluded) saveExcluded(id, changes.excluded)
    log(id, 'edit', by, Object.keys(changes))
    touch(window.auction_id)
  })
}

export function deleteLot(id: string) {
  const lot = requireLot(id)
  const auctionId = auctionOfLot(lot)
  transaction(() => {
    assertDeletable([lot])
    db.prepare('DELETE FROM auction_lots WHERE id = ?').run(id)
    touch(auctionId)
  })
}

export function addImage(lotId: string, data: Buffer) {
  const lot = requireLot(lotId)
  const id = randomUUID()
  transaction(() => {
    const { count, position } = db
      .prepare('SELECT COUNT(*) AS count, COALESCE(MAX(position), -1) + 1 AS position FROM auction_images WHERE lot_id = ?')
      .get(lotId) as { count: number; position: number }
    if (count >= MAX_IMAGES) throw conflict(`Et objekt kan ha opptil ${MAX_IMAGES} bilder`)
    db.prepare('INSERT INTO auction_images (id, lot_id, position, data, created_at) VALUES (?, ?, ?, ?, ?)').run(
      id,
      lotId,
      position,
      data,
      now(),
    )
    touch(auctionOfLot(lot))
  })
  return id
}

export function deleteImage(lotId: string, imageId: string) {
  const lot = requireLot(lotId)
  transaction(() => {
    const { changes } = db.prepare('DELETE FROM auction_images WHERE id = ? AND lot_id = ?').run(imageId, lotId)
    if (changes === 0) throw notFound('Finner ikke bildet')
    touch(auctionOfLot(lot))
  })
}

export function orderImages(lotId: string, ids: string[]) {
  const lot = requireLot(lotId)
  transaction(() => {
    const own = new Set(imagesOf(lotId))
    if (ids.length !== own.size || ids.some(id => !own.has(id))) throw bad('Listen må ha alle bildene til objektet')
    ids.forEach((id, position) => db.prepare('UPDATE auction_images SET position = ? WHERE id = ?').run(position, id))
    touch(auctionOfLot(lot))
  })
}

// --- The live auction ---

// The lot that is open in the auction now, if any: only one at a time
export function openLotIn(auctionId: string) {
  return db
    .prepare(
      `SELECT l.* FROM auction_lots l JOIN auction_windows w ON w.id = l.window_id
       WHERE w.auction_id = ? AND l.status = 'open'`,
    )
    .get(auctionId) as LotRow | undefined
}

// Starts a lot, or runs one that went unsold again from scratch. Tells whether it was the first lot
// to start in its window, so the members can be told the window has begun.
export function startLot(id: string, by: string) {
  return transaction(() => {
    const lot = requireLot(id)
    if (lot.status !== 'ready' && lot.status !== 'unsold') throw conflict('Objektet er allerede solgt eller i gang')
    const window = requireWindow(lot.window_id)
    const open = openLotIn(window.auction_id)
    if (open) throw conflict(`Objekt ${open.number} pågår. Avslutt det først.`)
    const at = now()
    const firstInWindow = !db
      .prepare('SELECT 1 FROM auction_lots WHERE window_id = ? AND opened_at IS NOT NULL LIMIT 1')
      .get(window.id)
    if (lot.status === 'unsold') {
      db.prepare('UPDATE auction_bids SET removed_at = ?, removed_by = ? WHERE lot_id = ? AND removed_at IS NULL').run(at, by, id)
    }
    db.prepare(`
      UPDATE auction_lots SET status = 'open', opened_at = ?, closed_at = NULL,
        publish_at = CASE WHEN publish_at IS NOT NULL AND publish_at <= ? THEN publish_at ELSE ? END
      WHERE id = ?
    `).run(at, at, at, id)
    log(id, 'start', by)
    touch(window.auction_id)
    return { lot: requireLot(id), window, firstInWindow }
  })
}

export interface BidCheck {
  // For messages: the bidder's name
  name: string
}

// A bid the kjøpsmann heard in the room
export function placeBid(lotId: string, username: string, amount: number, by: string, { name }: BidCheck) {
  ensureAccount(username)
  return transaction(() => {
    const lot = requireLot(lotId)
    if (lot.status !== 'open') throw conflict('Objektet tar ikke imot bud nå')
    if (!Number.isInteger(amount) || amount < 0 || amount > MAX_PRICE) throw bad('Ugyldig bud')
    if (excludedFrom(lotId).includes(username)) throw new HTTPException(403, { message: `${name} kan ikke by på dette objektet` })

    const best = bestOf(lot, bidsOf(lotId))
    if (lot.kind === 'innsalg') {
      if (!best) {
        if (amount > lot.start_price!) throw bad(`Første bud kan være ${lot.start_price} ₮ på det meste`)
      } else {
        if (best.amount === 0) throw bad('Ingen kan by lavere enn 0 ₮')
        const most = Math.max(0, best.amount - lot.step)
        if (amount > most) throw bad(`Budet må være ${most} ₮ eller lavere`)
      }
    } else {
      const least = best ? best.amount + lot.step : lot.step
      if (amount < least) throw bad(`Budet må være minst ${least} ₮`)
      const balance = balanceOf(username)
      if (amount > balance) throw conflict(`${name} har bare ${balance} ₮`)
    }

    const id = randomUUID()
    db.prepare('INSERT INTO auction_bids (id, lot_id, username, amount, logged_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      id,
      lotId,
      username,
      amount,
      by,
      now(),
    )
    touch(auctionOfLot(lot))
    return id
  })
}

// A bid logged by mistake, while the lot is still open
export function removeBid(bidId: string, by: string) {
  transaction(() => {
    const bid = db.prepare('SELECT * FROM auction_bids WHERE id = ?').get(bidId) as BidRow | undefined
    if (!bid || bid.removed_at) throw notFound('Finner ikke budet')
    const lot = requireLot(bid.lot_id)
    if (lot.status !== 'open') throw conflict('Bud kan bare fjernes mens objektet pågår')
    db.prepare('UPDATE auction_bids SET removed_at = ?, removed_by = ? WHERE id = ?').run(now(), by, bidId)
    log(lot.id, 'remove-bid', by, { username: bid.username, amount: bid.amount })
    touch(auctionOfLot(lot))
  })
}

// Sold to the best bid. In an utkjøp the price is reserved from the winner at once; if they no
// longer have it, the kjøpsmann removes the bid and sells to the next one.
export function sellLot(lotId: string, by: string, { target, winnerName }: { target: string | null; winnerName: string }) {
  const before = bestOf(requireLot(lotId), bidsOf(lotId))
  if (before) ensureAccount(before.username)
  return transaction(() => {
    const lot = requireLot(lotId)
    if (lot.status !== 'open') throw conflict('Objektet pågår ikke')
    const best = bestOf(lot, bidsOf(lotId))
    if (!best) throw conflict('Ingen har budt. Velg Usolgt.')
    if (target !== null && lot.kind !== 'velg') throw bad('Bare et objekt der vinneren velger, får noen valgt ved salg')
    if (isUtkjop(lot)) {
      const balance = balanceOf(best.username)
      if (balance < best.amount) throw conflict(`${winnerName} har bare ${balance} ₮ nå. Fjern budet og selg til neste.`)
      ledger(best.username, -best.amount, 'auction-hold', lot.id)
    }
    db.prepare(`
      UPDATE auction_lots SET status = 'sold', winner = ?, price = ?, closed_at = ?, target = COALESCE(?, target) WHERE id = ?
    `).run(best.username, best.amount, now(), target, lotId)
    log(lotId, 'sell', by, { username: best.username, amount: best.amount })
    touch(auctionOfLot(lot))
    return requireLot(lotId)
  })
}

export function unsellLot(lotId: string, by: string) {
  transaction(() => {
    const lot = requireLot(lotId)
    if (lot.status !== 'open') throw conflict('Objektet pågår ikke')
    db.prepare("UPDATE auction_lots SET status = 'unsold', closed_at = ? WHERE id = ?").run(now(), lotId)
    log(lotId, 'unsold', by)
    touch(auctionOfLot(lot))
  })
}

// A sale undone before the challenge is marked: the reservation goes back and the bids stay
export function reopenLot(lotId: string, by: string) {
  transaction(() => {
    const lot = requireLot(lotId)
    if (lot.status !== 'sold') throw conflict('Bare et solgt objekt som ikke er markert, kan åpnes igjen')
    const auctionId = auctionOfLot(lot)
    const open = openLotIn(auctionId)
    if (open) throw conflict(`Objekt ${open.number} pågår. Avslutt det først.`)
    if (isUtkjop(lot)) ledger(lot.winner!, lot.price!, 'auction-refund', lot.id, 'reopened')
    db.prepare(`
      UPDATE auction_lots SET status = 'open', winner = NULL, price = NULL, closed_at = NULL,
        target = CASE WHEN kind = 'velg' THEN NULL ELSE target END
      WHERE id = ?
    `).run(lotId)
    log(lotId, 'reopen', by, { username: lot.winner, amount: lot.price })
    touch(auctionId)
  })
}

// Who does a velg lot, picked by the winner: at the sale or later, until it is marked
export function setTarget(lotId: string, target: string | null, by: string) {
  transaction(() => {
    const lot = requireLot(lotId)
    if (lot.kind !== 'velg') throw bad('Bare et objekt der vinneren velger, får noen valgt')
    if (lot.status !== 'sold') throw conflict('Den som skal gjøre det, velges når objektet er solgt')
    db.prepare('UPDATE auction_lots SET target = ? WHERE id = ?').run(target, lotId)
    log(lotId, 'target', by, { username: target })
    touch(auctionOfLot(lot))
  })
}

export interface Settlement {
  outcome: 'done' | 'failed'
  // Utkjøp that wasn't done: what the winner gets back. Leaving it out gives back all of it.
  refund?: number
  fine?: number
  // Who pays the fine. Leaving it out: the winner of an innsalg, or the one who should have done an utkjøp.
  fined?: string
  note?: string | null
}

// Marked done or not done. Done: an innsalg pays its price, an utkjøp's reserved coins are spent.
// Not done: an innsalg pays nothing, an utkjøp gives back what the kjøpsmann says, and either may
// fine someone, even below zero.
export function settleLot(lotId: string, by: string, settlement: Settlement) {
  const before = requireLot(lotId)
  for (const username of [before.winner, before.target, settlement.fined]) if (username) ensureAccount(username)
  return transaction(() => {
    const lot = requireLot(lotId)
    if (lot.status !== 'sold') throw conflict('Bare et solgt objekt kan markeres')
    const winner = lot.winner!
    const price = lot.price!
    const rows: string[] = []
    let refund: number | null = null
    let fine: number | null = null
    let fined: string | null = null

    if (settlement.outcome === 'done') {
      if (lot.kind === 'velg' && !lot.target) throw bad('Velg hvem som gjorde det først')
      if (lot.kind === 'innsalg' && price > 0) rows.push(ledger(winner, price, 'auction-payout', lot.id))
    } else {
      if (isUtkjop(lot)) {
        refund = settlement.refund ?? price
        if (!Number.isInteger(refund) || refund < 0 || refund > price) throw bad(`Tilbakebetalingen må være fra 0 til ${price} ₮`)
        if (refund > 0) rows.push(ledger(winner, refund, 'auction-refund', lot.id))
      }
      fine = settlement.fine ?? 0
      if (!Number.isInteger(fine) || fine < 0 || fine > MAX_PRICE) throw bad('Ugyldig bot')
      if (fine > 0) {
        fined = settlement.fined ?? (lot.kind === 'innsalg' ? winner : (lot.target ?? winner))
        rows.push(ledger(fined, -fine, 'auction-fine', lot.id))
      }
    }

    db.prepare(`
      UPDATE auction_lots SET status = ?, settled_at = ?, settled_by = ?, refund = ?, fine = ?, fined = ?, note = ?, settle_rows = ?
      WHERE id = ?
    `).run(settlement.outcome, now(), by, refund, fine, fined, settlement.note ?? null, JSON.stringify(rows), lotId)
    log(lotId, settlement.outcome, by, { refund, fine, fined })
    touch(auctionOfLot(lot))
    return requireLot(lotId)
  })
}

// An admin undoes a done or not-done mark: every coin it moved goes back with a correction row,
// and the lot waits to be marked again
export function reverseLot(lotId: string, by: string) {
  transaction(() => {
    const lot = requireLot(lotId)
    if (lot.status !== 'done' && lot.status !== 'failed') throw conflict('Bare et utført eller ikke utført objekt kan angres')
    const ids = JSON.parse(lot.settle_rows ?? '[]') as string[]
    for (const id of ids) {
      const row = db.prepare('SELECT username, amount FROM bet_ledger WHERE id = ?').get(id) as
        | { username: string; amount: number }
        | undefined
      if (row) ledger(row.username, -row.amount, 'auction-correction', lot.id)
    }
    db.prepare(`
      UPDATE auction_lots SET status = 'sold', settled_at = NULL, settled_by = NULL, refund = NULL, fine = NULL, fined = NULL,
        note = NULL, settle_rows = NULL
      WHERE id = ?
    `).run(lotId)
    log(lotId, 'reverse', by, { status: lot.status })
    touch(auctionOfLot(lot))
  })
}

// --- Favourites ---

export function setFavourite(lotId: string, username: string, on: boolean) {
  requireLot(lotId)
  if (on) {
    db.prepare('INSERT OR IGNORE INTO auction_favourites (lot_id, username, created_at) VALUES (?, ?, ?)').run(lotId, username, now())
  } else {
    db.prepare('DELETE FROM auction_favourites WHERE lot_id = ? AND username = ?').run(lotId, username)
  }
}

export const favouritesOf = (username: string) =>
  new Set((db.prepare('SELECT lot_id FROM auction_favourites WHERE username = ?').all(username) as { lot_id: string }[]).map(row => row.lot_id))

export const favouriteCounts = () =>
  new Map(
    (db.prepare('SELECT lot_id, COUNT(*) AS n FROM auction_favourites GROUP BY lot_id').all() as { lot_id: string; n: number }[]).map(row => [
      row.lot_id,
      row.n,
    ]),
  )

export const starredBy = (lotId: string) =>
  (db.prepare('SELECT username FROM auction_favourites WHERE lot_id = ?').all(lotId) as { username: string }[]).map(row => row.username)

// --- Suggestions ---

export interface SuggestionRow {
  id: string
  username: string
  kind: WindowKind
  title: string
  description: string
  status: 'new' | 'used' | 'dismissed'
  lot_id: string | null
  handled_by: string | null
  handled_at: string | null
  created_at: string
}

// So one member can't fill the kjøpsmann's list
export const MAX_OPEN_SUGGESTIONS = 20

export function suggest(username: string, input: { kind: WindowKind; title: string; description: string }) {
  const { open } = db
    .prepare("SELECT COUNT(*) AS open FROM auction_suggestions WHERE username = ? AND status = 'new'")
    .get(username) as { open: number }
  if (open >= MAX_OPEN_SUGGESTIONS) throw conflict(`Du har ${MAX_OPEN_SUGGESTIONS} forslag som venter. Vent til kjøpsmannen har sett på dem.`)
  const id = randomUUID()
  db.prepare('INSERT INTO auction_suggestions (id, username, kind, title, description, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    username,
    input.kind,
    input.title,
    input.description,
    now(),
  )
  return id
}

export const suggestionRow = (id: string) => db.prepare('SELECT * FROM auction_suggestions WHERE id = ?').get(id) as SuggestionRow | undefined

// For the kjøpsmann: everything waiting, and the last ones handled. For a member: their own.
export function listSuggestions(username: string | null) {
  if (username) {
    return db.prepare('SELECT * FROM auction_suggestions WHERE username = ? ORDER BY created_at DESC').all(username) as unknown as SuggestionRow[]
  }
  return db
    .prepare(
      `SELECT * FROM auction_suggestions WHERE status = 'new'
       UNION ALL SELECT * FROM (SELECT * FROM auction_suggestions WHERE status != 'new' ORDER BY handled_at DESC LIMIT 30)
       ORDER BY created_at DESC`,
    )
    .all() as unknown as SuggestionRow[]
}

export const newSuggestions = () =>
  (db.prepare("SELECT COUNT(*) AS n FROM auction_suggestions WHERE status = 'new'").get() as { n: number }).n

export function handleSuggestion(id: string, status: 'used' | 'dismissed' | 'new', by: string, lotId: string | null = null) {
  const row = suggestionRow(id)
  if (!row) throw notFound('Finner ikke forslaget')
  db.prepare('UPDATE auction_suggestions SET status = ?, lot_id = ?, handled_by = ?, handled_at = ? WHERE id = ?').run(
    status,
    lotId,
    status === 'new' ? null : by,
    status === 'new' ? null : now(),
    id,
  )
}

// A member takes back a suggestion the kjøpsmann hasn't handled
export function withdrawSuggestion(id: string, username: string) {
  const row = suggestionRow(id)
  if (!row || row.username !== username) throw notFound('Finner ikke forslaget')
  if (row.status !== 'new') throw conflict('Kjøpsmannen har allerede sett på forslaget')
  db.prepare('DELETE FROM auction_suggestions WHERE id = ?').run(id)
}
