import { randomInt, randomUUID } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { config } from './config.ts'
import { afterCommit, db, transaction } from './db.ts'
import { giftsGiven, giftsOf, giveGifts } from './gifts.ts'
import { assertCanPlay, playOf } from './limits.ts'
import { colorOf, ROULETTE_ODDS, spotLabel, wins, type RouletteSpot } from './roulette.ts'
import type { Viewer } from './feed.ts'
import { listGroupMembers } from './lldap.ts'
import { getMembers, usernameOf } from './members.ts'
import { pushTo } from './push.ts'
import { describeRule, type Rule } from './bots/rules.ts'
import {
  combine,
  DEFAULT_LIQUIDITY,
  countProbabilities,
  oddsAt,
  type Spread,
  oddsFor,
  openingShares,
  payoutFor,
  prices,
  probabilitiesFromOdds,
  severalProbabilities,
  sharesFor,
  yesPrice,
} from './odds.ts'

// TebBet (bet.tebonsma.no): members bet TEB coins on things that may happen at an event.
// No real money is involved. Every member gets coins to start with and more every Monday.
//
// Markets that aren't about an event are in groups, like "Andre spill" or one a bot fills
// (src/bots). Admins run the groups and the order of events and groups on the front page.
//
// A market is a question on an event with two or more outcomes, of which one comes true, or
// on a multi market any number. The organizer of the event and admins open markets and
// decide them. A slip is one bet: a stake on one outcome
// (single) or on outcomes in several markets that must all happen (combination). The odds
// are locked when the slip is played.
//
// Coins only move through the ledger, so a member's balance is the sum of their rows.

export const START_BALANCE = 1000
export const WEEKLY_ALLOWANCE = 100
// Mondays are counted in Norwegian time
const TIME_ZONE = 'Europe/Oslo'
// How long a decided market stays on the front page; on its event's or group's page it stays
const RECENT_MS = 24 * 60 * 60 * 1000
const BETS_SHOWN = 100
const SLIPS_SHOWN = 100
const LEDGER_SHOWN = 100

// multi: several outcomes can come true, like who ends up on the cleaning crew.
// overunder: how many of something, bet over or under a line the member picks.
export type MarketKind = 'yesno' | 'choice' | 'multi' | 'overunder'
export type Side = 'over' | 'under'
export type MarketState = 'open' | 'closed' | 'settled' | 'void'
export type SelectionResult = 'pending' | 'won' | 'lost' | 'void'

// event_id is the event's post. It has no foreign key, because a market outlives its event:
// when the event is deleted, the market is called off and the stakes paid back. Markets that
// aren't about an event are in a group instead, which only admins run.
const MARKET_COLUMNS = `
    id         TEXT PRIMARY KEY,
    event_id   TEXT,
    group_id   TEXT REFERENCES bet_groups (id),
    -- The section it is under, if any, and its place there
    section_id TEXT REFERENCES bet_sections (id) ON DELETE SET NULL,
    position   INTEGER NOT NULL DEFAULT 0,
    question   TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('yesno', 'choice', 'multi', 'overunder')),
    liquidity  INTEGER NOT NULL,
    -- Over/under: the organizer's line, where over and under start out even
    line       REAL,
    -- Betting stops at this time; without one it stays open until it is closed by hand
    closes_at  TEXT,
    status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'void')),
    -- The outcome that came true; missing on a multi market. The outcomes' won says it too.
    winner_id  TEXT,
    -- Over/under: the number it ended on. winner_id is its outcome, or the highest one.
    result_value INTEGER,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    settled_by TEXT,
    settled_at TEXT,
    -- Markets the bot decides: how (JSON, see src/bots/rules.ts), its own key so it makes each
    -- one once, and what it found when it decided, with a link to it
    rule       TEXT,
    bot_key    TEXT,
    note       TEXT,
    note_url   TEXT
`

// A pick of one outcome, or on an over/under market a side of a line, which covers every number
// above or below it. A slip has one per market, except on a multi market, where every outcome
// is a yes/no of its own and a combination can pick several.
const SELECTION_COLUMNS = `
    slip_id    TEXT NOT NULL REFERENCES bet_slips (id) ON DELETE CASCADE,
    market_id  TEXT NOT NULL REFERENCES bet_markets (id),
    outcome_id TEXT REFERENCES bet_outcomes (id),
    side       TEXT CHECK (side IN ('over', 'under')),
    line       REAL,
    odds       INTEGER NOT NULL,
    shares     REAL NOT NULL
`
// start: the coins every member begins with. allowance: the Monday coins, one row per Monday
// (period). stake: a slip played. payout, refund and correction: what a slip has paid back,
// kept equal to what it should pay as markets are decided or reopened. casino-stake and
// casino-payout: what a game of luck (src/flaks.ts) took and paid, with the game and what
// happened in it. auction-*: what the auction at auksjon.tebonsma.no (src/auction.ts) reserved,
// gave back, paid, fined and corrected, with the lot (lot_id). transfer-out and transfer-in: coins
// a member sent another in Tipps (src/tipps.ts), with what was sent (transfer_id).
const LEDGER_KINDS = [
  'start',
  'allowance',
  'stake',
  'payout',
  'refund',
  'correction',
  'casino-stake',
  'casino-payout',
  'auction-hold',
  'auction-refund',
  'auction-payout',
  'auction-fine',
  'auction-correction',
  'transfer-out',
  'transfer-in',
]
const LEDGER_COLUMNS = `
    id         TEXT PRIMARY KEY,
    username   TEXT NOT NULL,
    amount     INTEGER NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN (${LEDGER_KINDS.map(kind => `'${kind}'`).join(', ')})),
    slip_id    TEXT,
    period     TEXT,
    game       TEXT,
    detail     TEXT,
    created_at TEXT NOT NULL,
    lot_id     TEXT,
    transfer_id TEXT
`
const LEDGER_INDEXES = `
  CREATE INDEX IF NOT EXISTS bet_ledger_member ON bet_ledger (username, created_at);
  CREATE INDEX IF NOT EXISTS bet_ledger_slip ON bet_ledger (slip_id);
  CREATE UNIQUE INDEX IF NOT EXISTS bet_ledger_start ON bet_ledger (username) WHERE kind = 'start';
  CREATE UNIQUE INDEX IF NOT EXISTS bet_ledger_allowance ON bet_ledger (username, period) WHERE kind = 'allowance';
`

const SELECTION_INDEXES = `
  CREATE UNIQUE INDEX IF NOT EXISTS bet_selections_pick ON bet_selections (slip_id, market_id, COALESCE(outcome_id, ''));
  CREATE INDEX IF NOT EXISTS bet_selections_market ON bet_selections (market_id);
  CREATE INDEX IF NOT EXISTS bet_selections_outcome ON bet_selections (outcome_id);
`

db.exec(`
  -- Collections of markets that aren't about an event, like "Andre spill" or one a bot fills.
  -- The id is in the address (/gruppe/sport).
  CREATE TABLE IF NOT EXISTS bet_groups (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    -- The bot that fills it, if any
    bot        TEXT,
    created_at TEXT NOT NULL
  );

  -- A picture for a group's tile on the front page, as JPEG, which admins put up
  CREATE TABLE IF NOT EXISTS bet_group_images (
    group_id   TEXT PRIMARY KEY REFERENCES bet_groups (id) ON DELETE CASCADE,
    data       BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- Where admins have put events and groups on the front page; item is 'event:<post id>' or
  -- 'group:<id>'. Events nobody has placed go by date among the others.
  CREATE TABLE IF NOT EXISTS bet_front (
    item     TEXT PRIMARY KEY,
    position INTEGER NOT NULL
  );

  -- Headings the organizer groups an event's or a group's markets under, in the order they set
  CREATE TABLE IF NOT EXISTS bet_sections (
    id         TEXT PRIMARY KEY,
    event_id   TEXT,
    group_id   TEXT,
    title      TEXT NOT NULL,
    position   INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bet_sections_event ON bet_sections (event_id);

  CREATE TABLE IF NOT EXISTS bet_markets (${MARKET_COLUMNS});
  CREATE INDEX IF NOT EXISTS bet_markets_event ON bet_markets (event_id);

  CREATE TABLE IF NOT EXISTS bet_outcomes (
    id             TEXT PRIMARY KEY,
    market_id      TEXT NOT NULL REFERENCES bet_markets (id) ON DELETE CASCADE,
    position       INTEGER NOT NULL,
    label          TEXT NOT NULL,
    -- Over/under: the number this outcome stands for
    value          INTEGER,
    -- As the organizer set them, in hundredths
    opening_odds   INTEGER NOT NULL,
    -- Where the market maker starts; every selection adds the shares it bought
    opening_shares REAL NOT NULL,
    -- 1 when it came true
    won            INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS bet_outcomes_market ON bet_outcomes (market_id, position);

  -- Members who may not play on a market, typically the one it is about
  CREATE TABLE IF NOT EXISTS bet_exclusions (
    market_id TEXT NOT NULL REFERENCES bet_markets (id) ON DELETE CASCADE,
    username  TEXT NOT NULL,
    PRIMARY KEY (market_id, username)
  );

  CREATE TABLE IF NOT EXISTS bet_slips (
    id         TEXT PRIMARY KEY,
    username   TEXT NOT NULL,
    stake      INTEGER NOT NULL CHECK (stake > 0),
    -- All selections multiplied, in hundredths, as locked when the slip was played
    odds       INTEGER NOT NULL,
    status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'won', 'lost', 'void')),
    payout     INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    settled_at TEXT
  );
  CREATE INDEX IF NOT EXISTS bet_slips_member ON bet_slips (username, created_at DESC);

  CREATE TABLE IF NOT EXISTS bet_selections (${SELECTION_COLUMNS});
  ${SELECTION_INDEXES}

  -- A roulette pick in a combination. The wheel is spun when the slip is played, so where the
  -- ball landed is known from the start: the slip is lost at once, or waits on its markets.
  CREATE TABLE IF NOT EXISTS bet_roulette_legs (
    slip_id TEXT PRIMARY KEY REFERENCES bet_slips (id) ON DELETE CASCADE,
    type    TEXT NOT NULL,
    number  INTEGER,
    -- In hundredths, like the other odds
    odds    INTEGER NOT NULL,
    landed  INTEGER NOT NULL,
    won     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bet_ledger (${LEDGER_COLUMNS});
  ${LEDGER_INDEXES}
`)

// Sections came after the first markets were made; those start out under no section, in the
// order they were made
const marketColumns = db.prepare('PRAGMA table_info(bet_markets)').all() as { name: string }[]
if (!marketColumns.some(column => column.name === 'section_id')) {
  db.exec(`
    ALTER TABLE bet_markets ADD COLUMN section_id TEXT REFERENCES bet_sections (id) ON DELETE SET NULL;
    ALTER TABLE bet_markets ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
  `)
}

// SQLite can't change a table's constraints, so the table is made again and its rows copied
// over, with foreign keys off while the old one is dropped
function rebuild(table: string, columns: string, indexes: string) {
  const names = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name).join(', ')
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    transaction(() => {
      db.exec(`
        CREATE TABLE ${table}_new (${columns});
        INSERT INTO ${table}_new (${names}) SELECT ${names} FROM ${table};
        DROP TABLE ${table};
        ALTER TABLE ${table}_new RENAME TO ${table};
        ${indexes}
      `)
      if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error(`${table}: foreign keys broken by the copy`)
    })
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

const tableSql = (table: string) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql

// So did multi markets, and with them several picks from one market in a combination
if (!tableSql('bet_markets').includes("'multi'")) {
  rebuild('bet_markets', MARKET_COLUMNS, 'CREATE INDEX IF NOT EXISTS bet_markets_event ON bet_markets (event_id);')
}
if (tableSql('bet_selections').includes('PRIMARY KEY')) rebuild('bet_selections', SELECTION_COLUMNS, SELECTION_INDEXES)
// And the games of luck, with their own kinds of rows in the ledger
if (!tableSql('bet_ledger').includes('casino-stake')) rebuild('bet_ledger', LEDGER_COLUMNS, LEDGER_INDEXES)
// And the auction, with its kinds of rows and the lot each one is about
if (!tableSql('bet_ledger').includes('auction-hold')) rebuild('bet_ledger', LEDGER_COLUMNS, LEDGER_INDEXES)
db.exec('CREATE INDEX IF NOT EXISTS bet_ledger_lot ON bet_ledger (lot_id)')
// And Tipps, with what each transfer was
if (!tableSql('bet_ledger').includes('transfer-in')) rebuild('bet_ledger', LEDGER_COLUMNS, LEDGER_INDEXES)
db.exec('CREATE INDEX IF NOT EXISTS bet_ledger_transfer ON bet_ledger (transfer_id)')

// Which outcomes came true used to be only the market's winner_id
const outcomeColumns = db.prepare('PRAGMA table_info(bet_outcomes)').all() as { name: string }[]
if (!outcomeColumns.some(column => column.name === 'won')) {
  db.exec(`
    ALTER TABLE bet_outcomes ADD COLUMN won INTEGER NOT NULL DEFAULT 0;
    UPDATE bet_outcomes SET won = 1 WHERE id IN (SELECT winner_id FROM bet_markets WHERE status = 'settled');
  `)
}

// Groups and the bot came after the markets outside events, which all go in "Andre spill".
// "Sponsorer" came with them, for markets about TEBONSMA's sponsors.
export const DEFAULT_GROUP = 'andre-spill'
const hasColumn = (table: string, name: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(column => column.name === name)
if (!hasColumn('bet_sections', 'group_id')) db.exec('ALTER TABLE bet_sections ADD COLUMN group_id TEXT')
// A roulette pick on the lines between the numbers: the numbers it covers, "17,20"
if (!hasColumn('bet_roulette_legs', 'numbers')) db.exec('ALTER TABLE bet_roulette_legs ADD COLUMN numbers TEXT')
if (!hasColumn('bet_markets', 'group_id')) {
  db.exec(`
    ALTER TABLE bet_markets ADD COLUMN group_id TEXT REFERENCES bet_groups (id);
    ALTER TABLE bet_markets ADD COLUMN rule TEXT;
    ALTER TABLE bet_markets ADD COLUMN bot_key TEXT;
    ALTER TABLE bet_markets ADD COLUMN note TEXT;
    ALTER TABLE bet_markets ADD COLUMN note_url TEXT;
  `)
  db.prepare("INSERT OR IGNORE INTO bet_groups (id, title, bot, created_at) VALUES ('sponsorer', 'Sponsorer', NULL, ?)").run(
    new Date().toISOString(),
  )
}
if (
  db.prepare('SELECT 1 FROM bet_markets WHERE event_id IS NULL AND group_id IS NULL').get() ||
  db.prepare('SELECT 1 FROM bet_sections WHERE event_id IS NULL AND group_id IS NULL').get()
) {
  transaction(() => {
    db.prepare('INSERT OR IGNORE INTO bet_groups (id, title, bot, created_at) VALUES (?, ?, NULL, ?)').run(
      DEFAULT_GROUP,
      'Andre spill',
      new Date().toISOString(),
    )
    db.prepare('UPDATE bet_markets SET group_id = ? WHERE event_id IS NULL AND group_id IS NULL').run(DEFAULT_GROUP)
    db.prepare('UPDATE bet_sections SET group_id = ? WHERE event_id IS NULL AND group_id IS NULL').run(DEFAULT_GROUP)
  })
}
db.exec(`
  CREATE INDEX IF NOT EXISTS bet_markets_group ON bet_markets (group_id);
  CREATE UNIQUE INDEX IF NOT EXISTS bet_markets_bot_key ON bet_markets (bot_key) WHERE bot_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS bet_sections_group ON bet_sections (group_id);
`)

const now = () => new Date().toISOString()
const bad = (message: string) => new HTTPException(400, { message })
export const toOdds = (hundredths: number) => hundredths / 100

// --- Accounts ---

// The date in Norway, as YYYY-MM-DD
const localDate = (time: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: TIME_ZONE }).format(time)

const DAY_MS = 24 * 60 * 60 * 1000
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS
const dateOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10)

// The Mondays after one date, up to and including another
function mondaysBetween(after: string, upTo: string) {
  let day = dayNumber(after) + 1
  // Day 0 (1 January 1970) was a Thursday, so Mondays are the days where day % 7 is 4
  day += (4 - (day % 7) + 7) % 7
  const mondays: string[] = []
  for (; day <= dayNumber(upTo); day += 7) mondays.push(dateOf(day))
  return mondays
}

// Opens the account on the member's first visit and pays any Mondays that have passed
// since they were last here. Safe to call any number of times.
export function ensureAccount(username: string) {
  transaction(() => {
    const start = db.prepare("SELECT created_at FROM bet_ledger WHERE username = ? AND kind = 'start'").get(username) as
      | { created_at: string }
      | undefined
    const openedAt = start?.created_at ?? now()
    if (!start) {
      db.prepare("INSERT INTO bet_ledger (id, username, amount, kind, created_at) VALUES (?, ?, ?, 'start', ?)").run(
        randomUUID(),
        username,
        START_BALANCE,
        openedAt,
      )
    }

    const { period } = db
      .prepare("SELECT MAX(period) AS period FROM bet_ledger WHERE username = ? AND kind = 'allowance'")
      .get(username) as { period: string | null }
    for (const monday of mondaysBetween(period ?? localDate(new Date(openedAt)), localDate(new Date()))) {
      db.prepare(
        "INSERT OR IGNORE INTO bet_ledger (id, username, amount, kind, period, created_at) VALUES (?, ?, ?, 'allowance', ?, ?)",
      ).run(randomUUID(), username, WEEKLY_ALLOWANCE, monday, now())
    }
    giveGifts(username)
  })
}

export const balanceOf = (username: string) =>
  (db.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM bet_ledger WHERE username = ?').get(username) as { n: number }).n

const inPlayOf = (username: string) =>
  (
    db.prepare("SELECT COALESCE(SUM(stake), 0) AS n FROM bet_slips WHERE username = ? AND status = 'open'").get(username) as {
      n: number
    }
  ).n

// What a game of luck took from or paid to a member. Call inside a transaction with the rest
// of the game's changes.
export function addCasinoRow(username: string, amount: number, game: string, detail: string | null) {
  db.prepare('INSERT INTO bet_ledger (id, username, amount, kind, game, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    randomUUID(),
    username,
    amount,
    amount < 0 ? 'casino-stake' : 'casino-payout',
    game,
    detail,
    now(),
  )
}

export async function getAccount(viewer: Viewer) {
  const members = await getMembers([viewer.username])
  const today = localDate(new Date())
  return {
    member: members.get(viewer.username)!,
    admin: viewer.admin,
    balance: balanceOf(viewer.username),
    inPlay: inPlayOf(viewer.username),
    weeklyAllowance: WEEKLY_ALLOWANCE,
    nextAllowance: mondaysBetween(today, dateOf(dayNumber(today) + 7))[0],
    // Rounds on the house left in the casino games
    gifts: giftsOf(viewer.username),
    // Spillepause: whether the member may play now, and whether to ask them about a limit
    play: playOf(viewer.username),
  }
}

// --- Events and markets ---

interface EventRow {
  id: string
  title: string
  location: string
  starts_at: string | null
  ends_at: string | null
  betting: number
  author: string
}

interface MarketRow {
  id: string
  event_id: string | null
  group_id: string | null
  section_id: string | null
  question: string
  kind: MarketKind
  liquidity: number
  line: number | null
  closes_at: string | null
  status: 'open' | 'settled' | 'void'
  winner_id: string | null
  result_value: number | null
  created_at: string
  settled_by: string | null
  settled_at: string | null
  rule: string | null
  bot_key: string | null
  note: string | null
  note_url: string | null
}

interface GroupRow {
  id: string
  title: string
  bot: string | null
  created_at: string
}

// Where markets live: on an event, or in a group of markets that aren't about one. Exactly one
// of the two is set, so queries can match both columns with IS.
export type Container = { eventId: string; groupId: null } | { eventId: null; groupId: string }
export const onEvent = (eventId: string): Container => ({ eventId, groupId: null })
export const inGroup = (groupId: string): Container => ({ eventId: null, groupId })
const containerOf = (row: { event_id: string | null; group_id: string | null }) =>
  row.event_id !== null ? onEvent(row.event_id) : inGroup(row.group_id!)

interface OutcomeRow {
  id: string
  label: string
  value: number | null
  opening_odds: number
  opening_shares: number
  shares: number
  won: number
  staked: number
  bets: number
}

const EVENT_SELECT = `
  SELECT e.post_id AS id, e.title, e.location, e.starts_at, e.ends_at, e.betting, p.author
  FROM events e JOIN feed_posts p ON p.id = e.post_id
`

function findEvent(id: string) {
  const row = db.prepare(`${EVENT_SELECT} WHERE e.post_id = ?`).get(id) as EventRow | undefined
  if (!row) throw new HTTPException(404, { message: 'Arrangementet finnes ikke' })
  return row
}

function findMarket(id: string) {
  const row = db.prepare('SELECT * FROM bet_markets WHERE id = ?').get(id) as MarketRow | undefined
  if (!row) throw new HTTPException(404, { message: 'Spillet finnes ikke' })
  return row
}

function findGroup(id: string) {
  const row = db.prepare('SELECT * FROM bet_groups WHERE id = ?').get(id) as GroupRow | undefined
  if (!row) throw new HTTPException(404, { message: 'Gruppen finnes ikke' })
  return row
}

const canManage = (viewer: Viewer, event: EventRow) =>
  viewer.admin ||
  event.author === viewer.username ||
  !!db.prepare('SELECT 1 FROM event_organizers WHERE post_id = ? AND username = ?').get(event.id, viewer.username)

const assertAdmin = (viewer: Viewer) => {
  if (!viewer.admin) throw new HTTPException(403, { message: 'Bare administratorer kan styre spill utenom arrangementer' })
}

// Markets on an event are run by its organizer and admins, the groups by admins
function assertCanManage(viewer: Viewer, container: Container) {
  if (container.groupId !== null) {
    findGroup(container.groupId)
    assertAdmin(viewer)
    return null
  }
  const event = findEvent(container.eventId)
  if (!canManage(viewer, event)) {
    throw new HTTPException(403, { message: 'Bare arrangøren og administratorer kan styre spillene' })
  }
  return event
}

function stateOf(market: MarketRow): MarketState {
  if (market.status !== 'open') return market.status
  return market.closes_at && market.closes_at <= now() ? 'closed' : 'open'
}

// Whether a selection covers an outcome: it picked it, or it is a side of a line the
// outcome's number is on
const COVERS = `(s.outcome_id = o.id OR (s.side = 'over' AND o.value > s.line) OR (s.side = 'under' AND o.value < s.line))`

// Each outcome with the shares the market maker holds in it, what has been staked on it and
// how many slips picked it. A combination counts its whole stake on every selection.
const outcomesOf = (marketId: string) =>
  db
    .prepare(
      `SELECT o.id, o.label, o.value, o.opening_odds, o.opening_shares, o.won,
         o.opening_shares + COALESCE((SELECT SUM(s.shares) FROM bet_selections s WHERE s.market_id = o.market_id AND ${COVERS}), 0) AS shares,
         COALESCE((SELECT SUM(sl.stake) FROM bet_selections s JOIN bet_slips sl ON sl.id = s.slip_id WHERE s.outcome_id = o.id), 0) AS staked,
         (SELECT COUNT(*) FROM bet_selections s WHERE s.outcome_id = o.id) AS bets
       FROM bet_outcomes o
       WHERE o.market_id = ?
       ORDER BY o.position`,
    )
    .all(marketId) as unknown as OutcomeRow[]

// What each outcome costs right now, as a probability. On a multi market each is priced on
// its own, so they add up to about as many as will come true.
const pricesOf = (market: MarketRow, outcomes: OutcomeRow[]) =>
  market.kind === 'multi'
    ? outcomes.map(o => yesPrice(o.shares, o.opening_shares, market.liquidity))
    : prices(
        outcomes.map(o => o.shares),
        market.liquidity,
      )

// "Over 4,5"
const lineLabel = (side: Side, line: number) => `${side === 'over' ? 'Over' : 'Under'} ${String(line).replace('.', ',')}`

// The chance of the outcomes a pick covers, from the outcomes' prices in order
function chanceOf(outcomes: { id: string; value: number | null }[], current: number[], pick: Pick) {
  let chance = 0
  outcomes.forEach((o, i) => {
    const covered =
      pick.outcomeId !== null
        ? o.id === pick.outcomeId
        : o.value !== null && (pick.side === 'over' ? o.value > pick.line! : o.value < pick.line!)
    if (covered) chance += current[i]
  })
  return chance
}

const isExcluded = (marketId: string, username: string) =>
  !!db.prepare('SELECT 1 FROM bet_exclusions WHERE market_id = ? AND username = ?').get(marketId, username)

// The members kept out of a market
const excludedFrom = (marketId: string) =>
  db
    .prepare(
      `SELECT m.id, m.display_name AS name FROM bet_exclusions x JOIN members m ON m.username = x.username
       WHERE x.market_id = ? ORDER BY m.display_name`,
    )
    .all(marketId) as { id: string; name: string }[]

// The markets a member is kept out of. They see them, but not the odds or how the coins on them
// are spread, there or in anyone's bets.
export const hiddenFor = (username: string) =>
  new Set(
    (db.prepare('SELECT market_id FROM bet_exclusions WHERE username = ?').all(username) as { market_id: string }[]).map(
      row => row.market_id,
    ),
  )

function toMarket(market: MarketRow, viewer: Viewer) {
  const blocked = isExcluded(market.id, viewer.username)
  const outcomes = outcomesOf(market.id)
  const rule = market.rule ? (JSON.parse(market.rule) as Rule) : null
  const current = pricesOf(market, outcomes)
  // What the viewer still has riding on it: a combination already lost on another market, or
  // a slip already paid or called off, no longer counts
  const mine = db
    .prepare(
      `SELECT s.outcome_id, s.side, s.line, SUM(sl.stake) AS stake FROM bet_selections s JOIN bet_slips sl ON sl.id = s.slip_id
       WHERE s.market_id = ? AND sl.username = ? AND sl.status = 'open' GROUP BY s.outcome_id, s.side, s.line`,
    )
    .all(market.id, viewer.username) as { outcome_id: string | null; side: Side | null; line: number | null; stake: number }[]
  const totals = db
    .prepare(
      `SELECT COALESCE(SUM(stake), 0) AS staked, COUNT(*) AS bets
       FROM bet_slips WHERE id IN (SELECT slip_id FROM bet_selections WHERE market_id = ?)`,
    )
    .get(market.id) as { staked: number; bets: number }

  return {
    id: market.id,
    // Missing when the market isn't about an event; then it is in a group
    eventId: market.event_id,
    groupId: market.group_id,
    // Missing when it is under no section
    sectionId: market.section_id,
    question: market.question,
    kind: market.kind,
    state: stateOf(market),
    closesAt: market.closes_at,
    liquidity: market.liquidity,
    winnerId: market.winner_id,
    // Every outcome that came true: one, or on a multi market any number
    winners: outcomes.filter(o => o.won).map(o => o.id),
    createdAt: market.created_at,
    settledAt: market.settled_at,
    // Over/under: the organizer's line, the lowest and highest numbers, and what it ended on
    line: market.line,
    lowest: market.kind === 'overunder' ? outcomes[0].value : null,
    highest: market.kind === 'overunder' ? outcomes[outcomes.length - 1].value : null,
    result: market.result_value,
    outcomes: outcomes.map((o, i) => ({
      id: o.id,
      label: o.label,
      value: o.value,
      // What the market maker thinks the chance is; the site works out a stake's odds from it.
      // These are null for a member kept out of the market.
      price: blocked ? null : current[i],
      odds: blocked ? null : toOdds(oddsAt(current[i])),
      openingOdds: blocked ? null : toOdds(o.opening_odds),
      staked: blocked ? null : o.staked,
      bets: blocked ? null : o.bets,
    })),
    staked: totals.staked,
    bets: totals.bets,
    // What the viewer has on it: by outcome id, or "over:4.5" for a side of a line
    mine: Object.fromEntries(mine.map(row => [row.outcome_id ?? `${row.side}:${row.line}`, row.stake])),
    // The viewer is kept out of this market
    blocked,
    excluded: excludedFrom(market.id),
    // The bot decides it: how, in words, and what it found when it did
    autoRule: rule && describeRule(rule),
    note: market.note,
    noteUrl: market.note_url,
  }
}

export type Market = ReturnType<typeof toMarket>

// The markets of an event or a group in order: all of them, or for the front page the undecided
// ones and those decided lately
const marketsOf = (container: Container, all: boolean) =>
  db
    .prepare(
      `SELECT * FROM bet_markets WHERE event_id IS ? AND group_id IS ? ${all ? '' : "AND (status = 'open' OR settled_at >= ?)"}
       ORDER BY position, created_at`,
    )
    .all(container.eventId, container.groupId, ...(all ? [] : [recently()])) as unknown as MarketRow[]

// All the markets of an event or a group, also those the front page leaves out: how many, how
// many are decided and when the last one was, and what has been staked on each, added up
function summaryOf(container: Container) {
  const counts = db
    .prepare(
      `SELECT COUNT(*) AS markets, COALESCE(SUM(status != 'open'), 0) AS decided, MAX(settled_at) AS lastDecidedAt
       FROM bet_markets WHERE event_id IS ? AND group_id IS ?`,
    )
    .get(container.eventId, container.groupId) as { markets: number; decided: number; lastDecidedAt: string | null }
  const { staked } = db
    .prepare(
      `SELECT COALESCE(SUM(sl.stake), 0) AS staked
       FROM (SELECT DISTINCT s.slip_id, s.market_id FROM bet_selections s JOIN bet_markets m ON m.id = s.market_id
             WHERE m.event_id IS ? AND m.group_id IS ?) picked
       JOIN bet_slips sl ON sl.id = picked.slip_id`,
    )
    .get(container.eventId, container.groupId) as { staked: number }
  return { ...counts, staked }
}

// The sections of an event or a group, in order
const sectionsOf = (container: Container) =>
  db
    .prepare('SELECT id, title FROM bet_sections WHERE event_id IS ? AND group_id IS ? ORDER BY position, created_at')
    .all(container.eventId, container.groupId) as { id: string; title: string }[]

// The event's picture: the first one on its post on tebonsma.no, as the site shows it there. It is
// fetched with the member's login, since the post may be for members only.
function eventImage(postId: string) {
  const row = db
    .prepare('SELECT id FROM feed_attachments WHERE post_id = ? AND is_image = 1 ORDER BY position LIMIT 1')
    .get(postId) as { id: string } | undefined
  return row ? `/feed/attachments/${row.id}` : null
}

async function toEvents(rows: EventRow[], viewer: Viewer, all = false) {
  const members = await getMembers(rows.map(row => row.author))
  return rows.map(row => {
    const manage = canManage(viewer, row)
    return {
      id: row.id,
      title: row.title,
      location: row.location,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      // A path on the API, or null when the post has no picture
      image: eventImage(row.id),
      // The organizer can turn betting off on tebonsma.no
      betting: row.betting === 1,
      organizer: members.get(row.author)!,
      canManage: manage,
      sections: sectionsOf(onEvent(row.id)),
      markets: marketsOf(onEvent(row.id), all).map(market => toMarket(market, viewer)),
      summary: summaryOf(onEvent(row.id)),
    }
  })
}

const recently = () => new Date(Date.now() - RECENT_MS).toISOString()

// Events open for betting that are coming up or going on, and past ones that had markets, which
// the site shows among the finished games. Soonest first, the ones without a date last.
export function listEvents(viewer: Viewer) {
  const rows = db
    .prepare(
      `${EVENT_SELECT}
       WHERE e.betting = 1 AND (
         e.ends_at IS NULL OR e.ends_at >= ?
         OR EXISTS (SELECT 1 FROM bet_markets m WHERE m.event_id = e.post_id)
       )
       ORDER BY e.starts_at IS NULL, e.starts_at, p.created_at`,
    )
    .all(now()) as unknown as EventRow[]
  return toEvents(rows, viewer)
}

// The latest bets on the markets that match the condition, without the odds on markets the
// viewer is kept out of
async function latestBets(viewer: Viewer, condition: string, ...params: string[]) {
  const hidden = hiddenFor(viewer.username)
  const rows = db
    .prepare(
      `SELECT s.slip_id, s.market_id, s.outcome_id, s.side, s.line, s.odds, sl.username, sl.stake, sl.created_at, o.label,
         (SELECT COUNT(*) FROM bet_selections x WHERE x.slip_id = s.slip_id)
           + (SELECT COUNT(*) FROM bet_roulette_legs r WHERE r.slip_id = s.slip_id) AS legs
       FROM bet_selections s
       JOIN bet_slips sl ON sl.id = s.slip_id
       JOIN bet_markets m ON m.id = s.market_id
       LEFT JOIN bet_outcomes o ON o.id = s.outcome_id
       WHERE ${condition}
       ORDER BY sl.created_at DESC LIMIT ?`,
    )
    .all(...params, BETS_SHOWN) as {
    slip_id: string
    market_id: string
    outcome_id: string | null
    side: Side | null
    line: number | null
    label: string | null
    odds: number
    username: string
    stake: number
    created_at: string
    legs: number
  }[]
  const members = await getMembers(rows.map(row => row.username))
  return rows.map(row => ({
    id: `${row.slip_id}:${row.market_id}:${row.outcome_id ?? ''}`,
    member: members.get(row.username)!,
    marketId: row.market_id,
    outcomeId: row.outcome_id,
    label: labelOf(row),
    stake: row.stake,
    odds: hidden.has(row.market_id) ? null : toOdds(row.odds),
    combination: row.legs > 1,
    createdAt: row.created_at,
  }))
}

// One event with every market on it and the latest bets
export async function getEvent(viewer: Viewer, id: string) {
  const [event] = await toEvents([findEvent(id)], viewer, true)
  return { ...event, bets: await latestBets(viewer, 'm.event_id = ?', id) }
}

// A group's picture, for anyone to fetch like a profile picture; the address changes with it
function groupImage(id: string) {
  const row = db.prepare('SELECT updated_at FROM bet_group_images WHERE group_id = ?').get(id) as { updated_at: string } | undefined
  return row ? `/tebbet/groups/${encodeURIComponent(id)}/image?v=${encodeURIComponent(row.updated_at)}` : null
}

export const readGroupImage = (id: string) =>
  (db.prepare('SELECT data FROM bet_group_images WHERE group_id = ?').get(id) as { data: Uint8Array } | undefined)?.data ?? null

// Puts up a picture for the group (JPEG), or takes it down (null). Admins only.
export function setGroupImage(viewer: Viewer, id: string, jpeg: Uint8Array | null) {
  assertAdmin(viewer)
  findGroup(id)
  if (jpeg) {
    db.prepare(
      `INSERT INTO bet_group_images (group_id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (group_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    ).run(id, jpeg, now())
  } else {
    db.prepare('DELETE FROM bet_group_images WHERE group_id = ?').run(id)
  }
  return groupImage(id)
}

// A group with its markets in the admins' order: all of them on its page, the undecided ones and
// those decided lately on the front page
function toGroup(group: GroupRow, viewer: Viewer, all = false) {
  return {
    id: group.id,
    title: group.title,
    // A path on the API, or null until an admin puts one up
    image: groupImage(group.id),
    // The bot that fills it, if any
    bot: group.bot,
    canManage: viewer.admin,
    sections: sectionsOf(inGroup(group.id)),
    markets: marketsOf(inGroup(group.id), all).map(market => toMarket(market, viewer)),
    summary: summaryOf(inGroup(group.id)),
  }
}

// Every group, and where admins have put events and groups on the front page
export function listGroups(viewer: Viewer) {
  const groups = db.prepare('SELECT * FROM bet_groups ORDER BY created_at').all() as unknown as GroupRow[]
  const front = db.prepare('SELECT item FROM bet_front ORDER BY position').all() as { item: string }[]
  return { canManage: viewer.admin, front: front.map(row => row.item), groups: groups.map(group => toGroup(group, viewer)) }
}

// One group with every market in it and the latest bets
export async function getGroup(viewer: Viewer, id: string) {
  return { ...toGroup(findGroup(id), viewer, true), bets: await latestBets(viewer, 'm.group_id = ?', id) }
}

// Lowercase letters, digits and dashes, from the title: "Trondheim by" is trondheim-by
function slugOf(title: string) {
  const slug = title
    .toLowerCase()
    .replace(/æ/g, 'ae')
    .replace(/ø/g, 'o')
    .replace(/å/g, 'a')
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  return slug || 'gruppe'
}

export function createGroup(viewer: Viewer, title: string) {
  assertAdmin(viewer)
  const base = slugOf(title)
  let id = base
  for (let n = 2; db.prepare('SELECT 1 FROM bet_groups WHERE id = ?').get(id); n++) id = `${base}-${n}`
  db.prepare('INSERT INTO bet_groups (id, title, bot, created_at) VALUES (?, ?, NULL, ?)').run(id, title, now())
  return toGroup(findGroup(id), viewer)
}

// For a bot: its group, made the first time
export function ensureBotGroup(id: string, title: string, bot: string) {
  db.prepare('INSERT OR IGNORE INTO bet_groups (id, title, bot, created_at) VALUES (?, ?, ?, ?)').run(id, title, bot, now())
}

export function renameGroup(viewer: Viewer, id: string, title: string) {
  assertAdmin(viewer)
  findGroup(id)
  db.prepare('UPDATE bet_groups SET title = ? WHERE id = ?').run(title, id)
  return toGroup(findGroup(id), viewer)
}

// Only a group that has never had markets, and that no bot fills, can go
export function deleteGroup(viewer: Viewer, id: string) {
  assertAdmin(viewer)
  const group = findGroup(id)
  if (group.bot) throw bad('Gruppen fylles av boten og kan ikke slettes')
  if (db.prepare('SELECT 1 FROM bet_markets WHERE group_id = ?').get(id)) {
    throw bad('Gruppen har hatt spill og kan ikke slettes. Gi den heller et nytt navn.')
  }
  transaction(() => {
    db.prepare('DELETE FROM bet_sections WHERE group_id = ?').run(id)
    db.prepare('DELETE FROM bet_front WHERE item = ?').run(`group:${id}`)
    db.prepare('DELETE FROM bet_groups WHERE id = ?').run(id)
  })
}

// The order of events and groups on the front page, from the top. Items left out go by date
// (events) or after the rest (groups).
export function saveFront(viewer: Viewer, items: string[]) {
  assertAdmin(viewer)
  if (new Set(items).size !== items.length) throw bad('Noe står to ganger')
  for (const item of items) {
    const [kind, id] = [item.slice(0, item.indexOf(':')), item.slice(item.indexOf(':') + 1)]
    if (kind === 'event') findEvent(id)
    else if (kind === 'group') findGroup(id)
    else throw bad('Ugyldig rekkefølge')
  }
  transaction(() => {
    db.prepare('DELETE FROM bet_front').run()
    items.forEach((item, position) => db.prepare('INSERT INTO bet_front (item, position) VALUES (?, ?)').run(item, position))
  })
}

export const hasOpenMarkets = (eventId: string) =>
  !!db.prepare("SELECT 1 FROM bet_markets WHERE event_id = ? AND status = 'open'").get(eventId)

// The members of TEBONSMA: everyone who can be kept out of a market, or added as outcomes.
// The member group leaves out LLDAP's own admin, the API's service account and other accounts.
export async function listMembers() {
  const members = await getMembers(await listGroupMembers(config.memberGroup))
  return [...members.values()].sort((a, b) => a.name.localeCompare(b.name, 'nb'))
}

function usernamesOf(memberIds: string[]) {
  return [...new Set(memberIds)].map(id => {
    const username = usernameOf(id)
    if (!username) throw bad('Et av medlemmene finnes ikke')
    return username
  })
}

function setExclusions(marketId: string, usernames: string[]) {
  db.prepare('DELETE FROM bet_exclusions WHERE market_id = ?').run(marketId)
  for (const username of usernames) {
    db.prepare('INSERT INTO bet_exclusions (market_id, username) VALUES (?, ?)').run(marketId, username)
  }
}

export interface MarketInput {
  question: string
  kind: MarketKind
  // Not for over/under, which gets one outcome per number
  outcomes: { label: string; odds: number }[]
  // Multi: about how many of the outcomes will come true
  winners?: number
  // Over/under: the line where over and under start out even, the lowest and highest numbers,
  // and how far from the line the count may well end up
  line?: number
  lowest?: number
  highest?: number
  spread?: Spread
  // Missing: when the event starts (or ends, if it is already going on)
  closesAt?: string | null
  // Members who may not play on it, by their public id
  excluded: string[]
  // The section to put it under, at the end; missing or null for none
  sectionId?: string | null
  // For the bot: how it decides the market, its key for it, and over/under opening chances
  // of its own (one per number from the lowest to the highest)
  rule?: Rule
  botKey?: string
  chances?: number[]
}

export function createMarket(viewer: Viewer, container: Container, input: MarketInput) {
  const event = assertCanManage(viewer, container)
  const time = now()
  if (event && !event.betting) throw bad('Arrangøren har slått av spill på dette arrangementet')
  if (event?.ends_at && event.ends_at <= time) throw bad('Arrangementet er over')

  let closesAt = input.closesAt
  if (closesAt === undefined) {
    closesAt = [event?.starts_at, event?.ends_at].find(t => t && t > time) ?? null
  }
  if (closesAt && closesAt <= time) throw bad('Stengetiden har allerede vært')

  const excluded = usernamesOf(input.excluded)
  const sectionId = input.sectionId ?? null
  if (sectionId !== null) findSection(sectionId, container)
  const overUnder = input.kind === 'overunder'
  // Over/under has an outcome per number; the lowest one stands for it or fewer, the highest
  // for it or more
  const lowest = input.lowest ?? 0
  const highest = input.highest!
  if (input.chances && input.chances.length !== highest - lowest + 1) throw bad('Feil antall sjanser')
  const outcomes = overUnder
    ? (input.chances ?? countProbabilities(input.line!, lowest, highest, input.spread ?? 'medium')).map((chance, i) => {
        const value = lowest + i
        const label =
          value === highest ? `${value} eller mer` : value === lowest && lowest > 0 ? `${value} eller færre` : String(value)
        return { label, value, chance }
      })
    : (() => {
        const odds = input.outcomes.map(o => o.odds)
        const chances = input.kind === 'multi' ? severalProbabilities(odds, input.winners!) : probabilitiesFromOdds(odds)
        return input.outcomes.map((o, i) => ({ label: o.label, value: null, chance: chances[i] }))
      })()
  const id = randomUUID()
  transaction(() => {
    db.prepare(
      `INSERT INTO bet_markets (id, event_id, group_id, section_id, position, question, kind, liquidity, line, closes_at,
         created_by, created_at, rule, bot_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      container.eventId,
      container.groupId,
      sectionId,
      nextMarketPosition(container, sectionId),
      input.question,
      input.kind,
      DEFAULT_LIQUIDITY,
      overUnder ? input.line! : null,
      closesAt,
      viewer.username,
      time,
      input.rule ? JSON.stringify(input.rule) : null,
      input.botKey ?? null,
    )
    outcomes.forEach((outcome, position) => {
      db.prepare(
        'INSERT INTO bet_outcomes (id, market_id, position, label, value, opening_odds, opening_shares) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        randomUUID(),
        id,
        position,
        outcome.label,
        outcome.value,
        oddsAt(outcome.chance),
        openingShares(outcome.chance, DEFAULT_LIQUIDITY),
      )
    })
    setExclusions(id, excluded)
  })
  return toMarket(findMarket(id), viewer)
}

function managedMarket(viewer: Viewer, id: string) {
  const market = findMarket(id)
  assertCanManage(viewer, containerOf(market))
  return market
}

export interface MarketChanges {
  question?: string
  closesAt?: string | null
  excluded?: string[]
}

// The question, the closing time and who is kept out can change while the market is
// undecided. Bets already placed by someone who is kept out stand.
export function updateMarket(viewer: Viewer, id: string, changes: MarketChanges) {
  const market = managedMarket(viewer, id)
  if (market.status !== 'open') throw bad('Spillet er allerede avgjort')
  if (changes.closesAt && changes.closesAt <= now()) throw bad('Stengetiden må være frem i tid. Bruk «Steng nå» for å stenge.')
  const excluded = changes.excluded && usernamesOf(changes.excluded)

  transaction(() => {
    db.prepare('UPDATE bet_markets SET question = ?, closes_at = ? WHERE id = ?').run(
      changes.question ?? market.question,
      changes.closesAt === undefined ? market.closes_at : changes.closesAt,
      id,
    )
    if (excluded) setExclusions(id, excluded)
  })
  return toMarket(findMarket(id), viewer)
}

export function closeMarket(viewer: Viewer, id: string) {
  const market = managedMarket(viewer, id)
  if (stateOf(market) !== 'open') throw bad('Spillet er allerede stengt')
  db.prepare('UPDATE bet_markets SET closes_at = ? WHERE id = ?').run(now(), id)
  return toMarket(findMarket(id), viewer)
}

// Brings every slip on the market up to date: what it should pay now and the ledger
// rows that make the member's balance match
function settleSlipsOn(marketId: string) {
  const slips = db.prepare('SELECT DISTINCT slip_id FROM bet_selections WHERE market_id = ?').all(marketId) as {
    slip_id: string
  }[]
  for (const { slip_id } of slips) settleSlip(slip_id)
}

export interface LegResultRow {
  outcome_id: string | null
  side: Side | null
  line: number | null
  status: string
  // Whether the picked outcome came true
  won: number | null
  // Over/under: the number the market ended on
  result_value: number | null
}

export function resultOf(leg: LegResultRow): SelectionResult {
  if (leg.status === 'void') return 'void'
  if (leg.status !== 'settled') return 'pending'
  if (leg.side) {
    const over = leg.result_value! > leg.line!
    return (leg.side === 'over') === over ? 'won' : 'lost'
  }
  return leg.won ? 'won' : 'lost'
}

// tell: whether the member gets a push notification when the slip is decided. Not for a
// roulette miss as the slip is placed, which the member sees at once.
function settleSlip(slipId: string, tell = true) {
  const slip = db.prepare('SELECT username, stake, status, settled_at FROM bet_slips WHERE id = ?').get(slipId) as {
    username: string
    stake: number
    status: string
    settled_at: string | null
  }
  const legs = db
    .prepare(
      `SELECT s.outcome_id, s.side, s.line, s.odds, m.status, o.won, m.result_value
       FROM bet_selections s JOIN bet_markets m ON m.id = s.market_id LEFT JOIN bet_outcomes o ON o.id = s.outcome_id
       WHERE s.slip_id = ?`,
    )
    .all(slipId) as unknown as (LegResultRow & { odds: number })[]
  // A roulette pick is settled from the start: right or wrong, at its odds
  const roulette = db.prepare('SELECT odds, won FROM bet_roulette_legs WHERE slip_id = ?').get(slipId) as
    | { odds: number; won: number }
    | undefined
  if (roulette) legs.push({ outcome_id: 'roulette', side: null, line: null, status: 'settled', won: roulette.won, result_value: null, odds: roulette.odds })
  const results = legs.map(resultOf)

  let status: 'open' | 'won' | 'lost' | 'void'
  let payout = 0
  if (results.includes('lost')) status = 'lost'
  else if (results.includes('pending')) status = 'open'
  else if (results.every(result => result === 'void')) {
    status = 'void'
    payout = slip.stake
  } else {
    status = 'won'
    // A void selection in a combination counts as odds 1,00
    payout = payoutFor(slip.stake, combine(legs.filter((_, i) => results[i] === 'won').map(leg => leg.odds)))
  }

  const time = now()
  const { paid } = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS paid FROM bet_ledger WHERE slip_id = ? AND kind != 'stake'")
    .get(slipId) as { paid: number }
  if (payout !== paid) {
    const kind = paid !== 0 ? 'correction' : status === 'void' ? 'refund' : 'payout'
    db.prepare('INSERT INTO bet_ledger (id, username, amount, kind, slip_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      randomUUID(),
      slip.username,
      payout - paid,
      kind,
      slipId,
      time,
    )
  }
  if (status !== slip.status || payout !== paid) {
    db.prepare('UPDATE bet_slips SET status = ?, payout = ?, settled_at = ? WHERE id = ?').run(
      status,
      payout,
      status === 'open' ? null : time,
      slipId,
    )
  }
  if (tell && slip.status === 'open' && status !== 'open') {
    const message = decidedMessage(slipId, status, payout, slip.stake)
    afterCommit(() => pushTo('tebbet', [slip.username], message))
  }
}

const coinFormat = new Intl.NumberFormat('nb-NO')

// The push notification for a slip that has just been decided
function decidedMessage(slipId: string, status: 'won' | 'lost' | 'void', payout: number, stake: number) {
  const legs = db
    .prepare(
      `SELECT o.label, s.side, s.line, m.question FROM bet_selections s
       JOIN bet_markets m ON m.id = s.market_id LEFT JOIN bet_outcomes o ON o.id = s.outcome_id
       WHERE s.slip_id = ?`,
    )
    .all(slipId) as { label: string | null; side: Side | null; line: number | null; question: string }[]
  const roulette = db.prepare('SELECT 1 FROM bet_roulette_legs WHERE slip_id = ?').get(slipId) !== undefined
  const count = legs.length + (roulette ? 1 : 0)
  const what = count === 1 ? `${labelOf(legs[0])} · ${legs[0].question}` : `Kombinasjon med ${count} spill`
  const title = {
    won: `Du vant ${coinFormat.format(payout)} T`,
    lost: 'Spillet ditt tapte',
    void: `Spillet ditt ble annullert, ${coinFormat.format(stake)} T tilbake`,
  }[status]
  return { title, body: what, url: '/mine-spill?vis=avgjorte', tag: `slip:${slipId}` }
}

// What the bot found when it decided a market, with a link to it
export interface Finding {
  note: string
  url?: string
}

// Deciding a market also stops the betting on it, so it stays closed if it is reopened.
// winners are the outcomes that came true; winner_id is the one, except on a multi market.
function decide(
  viewer: Viewer | null,
  id: string,
  status: 'settled' | 'void',
  winners: string[],
  value: number | null = null,
  finding: Finding | null = null,
) {
  const time = now()
  const multi = findMarket(id).kind === 'multi'
  db.prepare(
    `UPDATE bet_markets SET status = ?, winner_id = ?, result_value = ?, settled_by = ?, settled_at = ?,
       closes_at = CASE WHEN closes_at IS NULL OR closes_at > ? THEN ? ELSE closes_at END, note = ?, note_url = ?
     WHERE id = ?`,
  ).run(
    status,
    multi ? null : (winners[0] ?? null),
    value,
    viewer?.username ?? null,
    time,
    time,
    time,
    finding?.note ?? null,
    finding?.url ?? null,
    id,
  )
  db.prepare('UPDATE bet_outcomes SET won = 0 WHERE market_id = ?').run(id)
  for (const winner of winners) db.prepare('UPDATE bet_outcomes SET won = 1 WHERE id = ?').run(winner)
  settleSlipsOn(id)
}

// What happened: the winning outcome, on a multi market every outcome that came true (maybe
// none), or for over/under the number it ended on
export type Decision = { outcomeId: string } | { outcomeIds: string[] } | { value: number }

export function settleMarket(viewer: Viewer, id: string, decision: Decision, finding: Finding | null = null) {
  const market = managedMarket(viewer, id)
  if (market.status !== 'open') throw bad('Spillet er allerede avgjort. Gjør om avgjørelsen først.')

  let winners: string[]
  let value: number | null = null
  const isOutcome = (outcomeId: string) => !!db.prepare('SELECT 1 FROM bet_outcomes WHERE id = ? AND market_id = ?').get(outcomeId, id)
  if (market.kind === 'overunder') {
    if (!('value' in decision)) throw bad('Skriv inn tallet det endte på')
    value = decision.value
    // Anything above the highest number is the highest outcome, and anything below the
    // lowest the lowest
    const outcome = db
      .prepare('SELECT id FROM bet_outcomes WHERE market_id = ? ORDER BY ABS(value - ?) LIMIT 1')
      .get(id, value) as { id: string }
    winners = [outcome.id]
  } else if (market.kind === 'multi') {
    if (!('outcomeIds' in decision)) throw bad('Velg hva som ble riktig')
    winners = [...new Set(decision.outcomeIds)]
    if (!winners.every(isOutcome)) throw bad('Ukjent utfall')
  } else {
    if (!('outcomeId' in decision)) throw bad('Velg hva som skjedde')
    if (!isOutcome(decision.outcomeId)) throw bad('Ukjent utfall')
    winners = [decision.outcomeId]
  }
  transaction(() => decide(viewer, id, 'settled', winners, value, finding))
  return toMarket(findMarket(id), viewer)
}

// Calls the market off: every stake on it is paid back, and in a combination it counts as 1,00
export function voidMarket(viewer: Viewer, id: string, finding: Finding | null = null) {
  const market = managedMarket(viewer, id)
  if (market.status !== 'open') throw bad('Spillet er allerede avgjort. Gjør om avgjørelsen først.')
  transaction(() => decide(viewer, id, 'void', [], null, finding))
  return toMarket(findMarket(id), viewer)
}

// Takes a decision back, for when the wrong outcome was picked. What it paid out is taken
// back from the members again, which can leave someone below zero. The bot doesn't decide a
// market again after that: it is up to whoever runs it.
export function reopenMarket(viewer: Viewer, id: string) {
  const market = managedMarket(viewer, id)
  if (market.status === 'open') throw bad('Spillet er ikke avgjort')
  transaction(() => {
    db.prepare(
      `UPDATE bet_markets SET status = 'open', winner_id = NULL, result_value = NULL, settled_by = NULL, settled_at = NULL,
         rule = NULL, note = ?, note_url = NULL
       WHERE id = ?`,
    ).run(market.rule ? 'Avgjørelsen fra boten er gjort om, så spillet avgjøres nå for hånd.' : null, id)
    db.prepare('UPDATE bet_outcomes SET won = 0 WHERE market_id = ?').run(id)
    settleSlipsOn(id)
  })
  return toMarket(findMarket(id), viewer)
}

// Only a market nobody has played on can be removed; others are called off instead
export function deleteMarket(viewer: Viewer, id: string) {
  managedMarket(viewer, id)
  if (db.prepare('SELECT 1 FROM bet_selections WHERE market_id = ?').get(id)) {
    throw bad('Noen har spilt på dette. Annuller spillet i stedet, så får de myntene tilbake.')
  }
  db.prepare('DELETE FROM bet_markets WHERE id = ?').run(id)
}

// A market nobody played on is removed a day after it closed. Until then the organizer can
// still give it a new closing time, if it closed too early.
const UNPLAYED_KEPT_MS = 24 * 60 * 60 * 1000

export function removeUnplayedMarkets() {
  const closedBefore = new Date(Date.now() - UNPLAYED_KEPT_MS).toISOString()
  const { changes } = db
    .prepare(
      `DELETE FROM bet_markets
       WHERE closes_at IS NOT NULL AND closes_at <= ?
         AND NOT EXISTS (SELECT 1 FROM bet_selections WHERE market_id = bet_markets.id)`,
    )
    .run(closedBefore)
  return Number(changes)
}

// Called in the same transaction that deletes an event: its undecided markets are called
// off, so nobody loses the coins they had on them
export function voidEventMarkets(eventId: string) {
  const markets = db.prepare("SELECT id FROM bet_markets WHERE event_id = ? AND status = 'open'").all(eventId) as {
    id: string
  }[]
  for (const { id } of markets) decide(null, id, 'void', [])
  db.prepare('DELETE FROM bet_sections WHERE event_id = ?').run(eventId)
}

// --- Sections ---

function findSection(id: string, container?: Container) {
  const row = db.prepare('SELECT id, event_id, group_id FROM bet_sections WHERE id = ?').get(id) as
    | { id: string; event_id: string | null; group_id: string | null }
    | undefined
  if (!row || (container && (row.event_id !== container.eventId || row.group_id !== container.groupId))) {
    throw new HTTPException(404, { message: 'Seksjonen finnes ikke' })
  }
  return row
}

const nextMarketPosition = (container: Container, sectionId: string | null) =>
  (
    db
      .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM bet_markets WHERE event_id IS ? AND group_id IS ? AND section_id IS ?')
      .get(container.eventId, container.groupId, sectionId) as { n: number }
  ).n

export function createSection(viewer: Viewer, container: Container, title: string) {
  assertCanManage(viewer, container)
  const { n } = db
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM bet_sections WHERE event_id IS ? AND group_id IS ?')
    .get(container.eventId, container.groupId) as { n: number }
  const id = randomUUID()
  db.prepare('INSERT INTO bet_sections (id, event_id, group_id, title, position, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    container.eventId,
    container.groupId,
    title,
    n,
    now(),
  )
  return { id, title }
}

// The section with this title, made if there is none; for the bot and imports
export function sectionNamed(viewer: Viewer, container: Container, title: string) {
  const row = db
    .prepare('SELECT id, title FROM bet_sections WHERE event_id IS ? AND group_id IS ? AND title = ?')
    .get(container.eventId, container.groupId, title) as { id: string; title: string } | undefined
  return row ?? createSection(viewer, container, title)
}

export function renameSection(viewer: Viewer, id: string, title: string) {
  const section = findSection(id)
  assertCanManage(viewer, containerOf(section))
  db.prepare('UPDATE bet_sections SET title = ? WHERE id = ?').run(title, id)
  return { id, title }
}

// Its markets stay, under no section, after the ones already there
export function deleteSection(viewer: Viewer, id: string) {
  const section = findSection(id)
  const container = containerOf(section)
  assertCanManage(viewer, container)
  transaction(() => {
    const markets = db.prepare('SELECT id FROM bet_markets WHERE section_id = ? ORDER BY position, created_at').all(id) as {
      id: string
    }[]
    let position = nextMarketPosition(container, null)
    for (const market of markets) {
      db.prepare('UPDATE bet_markets SET section_id = NULL, position = ? WHERE id = ?').run(position++, market.id)
    }
    db.prepare('DELETE FROM bet_sections WHERE id = ?').run(id)
  })
}

// One group of markets in the order they are to be shown: under a section, or under none (null)
export interface LayoutGroup {
  sectionId: string | null
  marketIds: string[]
}

// Puts markets and sections in the given order. The sections come in the order of their
// groups. Markets and sections left out keep their place, so a page that only shows some
// of them can still reorder those.
export function saveLayout(viewer: Viewer, container: Container, groups: LayoutGroup[]) {
  assertCanManage(viewer, container)
  const marketIds = groups.flatMap(group => group.marketIds)
  const sectionIds = groups.flatMap(group => (group.sectionId ? [group.sectionId] : []))
  if (new Set(marketIds).size !== marketIds.length || new Set(sectionIds).size !== sectionIds.length) {
    throw bad('Et spill eller en seksjon står to ganger')
  }
  for (const sectionId of sectionIds) findSection(sectionId, container)
  for (const marketId of marketIds) {
    const market = findMarket(marketId)
    if (market.event_id !== container.eventId || market.group_id !== container.groupId) {
      throw new HTTPException(404, { message: 'Spillet finnes ikke' })
    }
  }

  transaction(() => {
    sectionIds.forEach((sectionId, position) => {
      db.prepare('UPDATE bet_sections SET position = ? WHERE id = ?').run(position, sectionId)
    })
    for (const group of groups) {
      group.marketIds.forEach((marketId, position) => {
        db.prepare('UPDATE bet_markets SET section_id = ?, position = ? WHERE id = ?').run(group.sectionId, position, marketId)
      })
    }
  })
}

// --- Playing ---

// One outcome, or on an over/under market a side of a line
export type Pick = { outcomeId: string; side: null; line: null } | { outcomeId: null; side: Side; line: number }

export interface SlipInput {
  stake: number
  // odds is what the member saw on the pick, so a change since then is noticed. A combination may
  // also have one place on the roulette table.
  selections: (({ outcomeId: string } | { marketId: string; side: Side; line: number } | { roulette: RouletteSpot }) & { odds: number })[]
}

type MarketSelection = Exclude<SlipInput['selections'][number], { roulette: RouletteSpot }>
const isRoulette = (selection: SlipInput['selections'][number]): selection is { roulette: RouletteSpot; odds: number } =>
  'roulette' in selection

interface Target {
  market_id: string
  pick: Pick
}

// The chance of a pick right now, from the market maker's prices
const priceOf = (marketId: string, pick: Pick) => {
  const market = findMarket(marketId)
  const outcomes = outcomesOf(marketId)
  return { market, price: chanceOf(outcomes, pricesOf(market, outcomes), pick) }
}

function targetOf(selection: MarketSelection): Target {
  if ('outcomeId' in selection) {
    const row = db.prepare('SELECT market_id FROM bet_outcomes WHERE id = ?').get(selection.outcomeId) as
      | { market_id: string }
      | undefined
    if (!row) throw bad('Et av utfallene finnes ikke lenger')
    return { market_id: row.market_id, pick: { outcomeId: selection.outcomeId, side: null, line: null } }
  }
  const market = db.prepare('SELECT kind FROM bet_markets WHERE id = ?').get(selection.marketId) as { kind: MarketKind } | undefined
  if (!market) throw bad('Et av spillene finnes ikke lenger')
  if (market.kind !== 'overunder') throw bad('Ugyldig kupong')
  const { lowest, highest } = db
    .prepare('SELECT MIN(value) AS lowest, MAX(value) AS highest FROM bet_outcomes WHERE market_id = ?')
    .get(selection.marketId) as { lowest: number; highest: number }
  // Lines lie halfway between two numbers, so the result is always over or under
  if (selection.line % 1 !== 0.5 || selection.line < lowest + 0.5 || selection.line > highest - 0.5) throw bad('Ugyldig linje')
  return { market_id: selection.marketId, pick: { outcomeId: null, side: selection.side, line: selection.line } }
}

// Plays the slips together: all of them or, if any can't be played, none
export function placeSlips(viewer: Viewer, slips: SlipInput[]) {
  return transaction(() => {
    const total = slips.reduce((sum, slip) => sum + slip.stake, 0)
    assertCanPlay(viewer.username, total)
    if (total > balanceOf(viewer.username)) throw bad('Du har ikke nok TEB-mynter')

    const targets = slips.map(slip => {
      const spins = slip.selections.filter(isRoulette)
      const picks = slip.selections.filter((selection): selection is MarketSelection => !isRoulette(selection))
      if (spins.length > 1) throw bad('En kupong kan ha bare ett rulettspill')
      if (spins.length === 1 && picks.length === 0) throw bad('Rulett kan bare spilles i kombinasjon med et odds-spill')
      const roulette = spins[0]?.roulette ?? null
      if (roulette && Math.round(spins[0].odds * 100) !== ROULETTE_ODDS[roulette.type] * 100) throw bad('Ugyldig odds på rulett')
      const legs = picks.map(selection => {
        const target = targetOf(selection)
        const { market, price } = priceOf(target.market_id, target.pick)
        if (stateOf(market) !== 'open') throw bad(`«${market.question}» er stengt for spill`)
        if (isExcluded(market.id, viewer.username)) throw bad(`Du kan ikke spille på «${market.question}»`)
        if (oddsAt(price) !== Math.round(selection.odds * 100)) {
          throw new HTTPException(409, { message: 'Oddsen har endret seg. Se over kupongen og spill igjen.' })
        }
        // Every outcome of a multi market is a yes/no of its own, so a combination can pick several
        return { target, key: market.kind === 'multi' ? `${market.id}:${target.pick.outcomeId}` : market.id }
      })
      if (new Set(legs.map(leg => leg.key)).size !== legs.length) {
        throw bad('En kombinasjon kan bare ha ett utfall fra hvert spill')
      }
      return { legs: legs.map(leg => leg.target), roulette }
    })

    // Each stake moves the odds for the ones after it, so they are worked out one by one
    const time = now()
    return slips.map((slip, i) => {
      const id = randomUUID()
      const legs = targets[i].legs.map(target => {
        const { market, price } = priceOf(target.market_id, target.pick)
        return {
          ...target,
          odds: oddsFor(slip.stake, price, market.liquidity),
          shares: sharesFor(slip.stake, price, market.liquidity),
        }
      })
      const { roulette } = targets[i]
      const rouletteOdds = roulette ? ROULETTE_ODDS[roulette.type] * 100 : null
      const odds = combine([...legs.map(leg => leg.odds), ...(rouletteOdds ? [rouletteOdds] : [])])
      db.prepare('INSERT INTO bet_slips (id, username, stake, odds, created_at) VALUES (?, ?, ?, ?, ?)').run(
        id,
        viewer.username,
        slip.stake,
        odds,
        time,
      )
      for (const leg of legs) {
        db.prepare(
          'INSERT INTO bet_selections (slip_id, market_id, outcome_id, side, line, odds, shares) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(id, leg.market_id, leg.pick.outcomeId, leg.pick.side, leg.pick.line, leg.odds, leg.shares)
      }
      db.prepare("INSERT INTO bet_ledger (id, username, amount, kind, slip_id, created_at) VALUES (?, ?, ?, 'stake', ?, ?)").run(
        randomUUID(),
        viewer.username,
        -slip.stake,
        id,
        time,
      )
      if (roulette) {
        // The wheel goes now: a miss loses the slip at once
        const landed = randomInt(37)
        db.prepare('INSERT INTO bet_roulette_legs (slip_id, type, number, numbers, odds, landed, won) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          id,
          roulette.type,
          roulette.number ?? null,
          roulette.numbers?.join(',') ?? null,
          rouletteOdds,
          landed,
          wins(roulette, landed) ? 1 : 0,
        )
        settleSlip(id, false)
      }
      return id
    })
  })
}

export interface SlipRow {
  id: string
  stake: number
  odds: number
  status: 'open' | 'won' | 'lost' | 'void'
  payout: number
  created_at: string
  settled_at: string | null
}

interface LegRow extends LegResultRow {
  slip_id: string
  market_id: string
  odds: number
  question: string
  event_id: string | null
  event_title: string | null
  group_id: string | null
  group_title: string | null
  label: string | null
}

// What a selection is on, as members read it: "Ja", "Lag 2" or "Over 4,5"
export const labelOf = (row: { label: string | null; side: Side | null; line: number | null }) =>
  row.side ? lineLabel(row.side, row.line!) : row.label!

function legsOf(slipIds: string[]) {
  if (slipIds.length === 0) return []
  return db
    .prepare(
      `SELECT s.slip_id, s.market_id, s.outcome_id, s.side, s.line, s.odds, m.question, m.status, o.won,
         m.result_value, m.event_id, e.title AS event_title, m.group_id, g.title AS group_title, o.label
       FROM bet_selections s
       JOIN bet_markets m ON m.id = s.market_id
       LEFT JOIN bet_outcomes o ON o.id = s.outcome_id
       LEFT JOIN events e ON e.post_id = m.event_id
       LEFT JOIN bet_groups g ON g.id = m.group_id
       WHERE s.slip_id IN (${slipIds.map(() => '?').join(', ')})
       ORDER BY m.created_at`,
    )
    .all(...slipIds) as unknown as LegRow[]
}

// hidden: markets whose odds the viewer may not see (hiddenFor); a slip with a leg on one shows
// neither that leg's odds nor its own
interface RouletteLegRow {
  slip_id: string
  type: RouletteSpot['type']
  number: number | null
  numbers: string | null
  odds: number
  landed: number
  won: number
}

// The roulette picks on the slips, by slip
function rouletteLegsOf(slipIds: string[]) {
  if (slipIds.length === 0) return new Map<string, RouletteLegRow>()
  const rows = db
    .prepare(`SELECT * FROM bet_roulette_legs WHERE slip_id IN (${slipIds.map(() => '?').join(', ')})`)
    .all(...slipIds) as unknown as RouletteLegRow[]
  return new Map(rows.map(row => [row.slip_id, row]))
}

const rouletteLabel = (leg: RouletteLegRow) =>
  spotLabel({ type: leg.type, number: leg.number ?? undefined, numbers: leg.numbers?.split(',').map(Number) })

export function toSlips(rows: SlipRow[], hidden: Set<string> = new Set()) {
  const legs = legsOf(rows.map(row => row.id))
  const spins = rouletteLegsOf(rows.map(row => row.id))
  return rows.map(row => {
    const ours = legs.filter(leg => leg.slip_id === row.id)
    const spin = spins.get(row.id)
    const secret = ours.some(leg => hidden.has(leg.market_id))
    return {
      id: row.id,
      stake: row.stake,
      odds: secret ? null : toOdds(row.odds),
      potentialPayout: secret ? null : payoutFor(row.stake, row.odds),
      status: row.status,
      payout: row.payout,
      createdAt: row.created_at,
      settledAt: row.settled_at,
      selections: [
        ...ours.map(leg => ({
        marketId: leg.market_id as string | null,
        eventId: leg.event_id,
        // Missing for markets that aren't about an event, or when the event has been deleted
        eventTitle: leg.event_title,
        // Or the group it is in
        groupId: leg.group_id,
        groupTitle: leg.group_title,
        question: leg.question,
        outcomeId: leg.outcome_id,
        label: labelOf(leg),
        odds: hidden.has(leg.market_id) ? null : toOdds(leg.odds),
        result: resultOf(leg),
        // Set on a roulette pick: where the ball landed
        roulette: null as { landed: number; color: 'red' | 'black' | 'green' } | null,
      })),
        // The roulette pick, with where the ball landed, after the markets
        ...(spin
          ? [
              {
                marketId: null,
                eventId: null,
                eventTitle: null,
                groupId: null,
                groupTitle: null,
                question: 'Rulett',
                outcomeId: null,
                label: rouletteLabel(spin),
                odds: toOdds(spin.odds) as number | null,
                result: (spin.won ? 'won' : 'lost') as SelectionResult,
                roulette: { landed: spin.landed, color: colorOf(spin.landed) },
              },
            ]
          : []),
      ],
    }
  })
}

export type Slip = ReturnType<typeof toSlips>[number]

export function getSlips(viewer: Viewer, ids: string[]) {
  if (ids.length === 0) return []
  const rows = db
    .prepare(`SELECT * FROM bet_slips WHERE username = ? AND id IN (${ids.map(() => '?').join(', ')}) ORDER BY created_at DESC`)
    .all(viewer.username, ...ids) as unknown as SlipRow[]
  return toSlips(rows)
}

// A member's slips: the ones still running, or the ones that are done
function slipsOf(username: string, settled: boolean, hidden?: Set<string>) {
  const rows = db
    .prepare(
      `SELECT * FROM bet_slips WHERE username = ? AND (status = 'open') = ?
       ORDER BY COALESCE(settled_at, created_at) DESC LIMIT ?`,
    )
    .all(username, settled ? 0 : 1, SLIPS_SHOWN) as unknown as SlipRow[]
  return toSlips(rows, hidden)
}

export const listSlips = (viewer: Viewer, settled: boolean) => slipsOf(viewer.username, settled)

// --- Ledger and leaderboard ---

// The latest movements on the member's account, newest first, with the balance after each
export async function listLedger(viewer: Viewer) {
  const rows = db
    .prepare(
      `SELECT id, amount, kind, slip_id, period, game, detail, created_at, lot_id, transfer_id FROM bet_ledger WHERE username = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(viewer.username, LEDGER_SHOWN) as {
    id: string
    amount: number
    kind: string
    slip_id: string | null
    period: string | null
    game: string | null
    detail: string | null
    created_at: string
    lot_id: string | null
    transfer_id: string | null
  }[]
  const slipIds = [...new Set(rows.flatMap(row => (row.slip_id ? [row.slip_id] : [])))]
  const legs = legsOf(slipIds)
  const spins = rouletteLegsOf(slipIds)
  // The auction's lots (src/auction.ts), for rows about one
  const lotIds = [...new Set(rows.flatMap(row => (row.lot_id ? [row.lot_id] : [])))]
  const lots = new Map(
    lotIds.length === 0
      ? []
      : (
          db
            .prepare(`SELECT id, number, title, kind, status FROM auction_lots WHERE id IN (${lotIds.map(() => '?').join(', ')})`)
            .all(...lotIds) as { id: string; number: number; title: string; kind: string; status: string }[]
        ).map(lot => [lot.id, lot]),
  )

  // What was sent in Tipps (src/tipps.ts), and to or from whom
  const transferIds = [...new Set(rows.flatMap(row => (row.transfer_id ? [row.transfer_id] : [])))]
  const transfers = new Map(
    transferIds.length === 0
      ? []
      : (
          db
            .prepare(`SELECT id, from_user, to_user, text FROM tipps_items WHERE id IN (${transferIds.map(() => '?').join(', ')})`)
            .all(...transferIds) as { id: string; from_user: string; to_user: string; text: string }[]
        ).map(item => [item.id, item]),
  )
  const others = new Map(
    [...transfers.values()].map(item => [item.id, item.from_user === viewer.username ? item.to_user : item.from_user]),
  )
  const people = await getMembers(others.values())

  let balance = balanceOf(viewer.username)
  return rows.map(row => {
    const entry = {
      id: row.id,
      amount: row.amount,
      kind: row.kind,
      period: row.period,
      createdAt: row.created_at,
      balance,
      slip: row.slip_id
        ? {
            id: row.slip_id,
            selections: [
              ...legs
                .filter(leg => leg.slip_id === row.slip_id)
                .map(leg => ({ question: leg.question, label: labelOf(leg), eventTitle: leg.event_title ?? leg.group_title })),
              ...(spins.has(row.slip_id) ? [{ question: 'Rulett', label: rouletteLabel(spins.get(row.slip_id)!), eventTitle: null }] : []),
            ],
          }
        : null,
      // A game of luck instead of a slip
      casino: row.game ? { game: row.game, detail: row.detail } : null,
      // Or a lot in the auction at auksjon.tebonsma.no; reopened is a reservation given back
      // because the kjøpsmann opened the lot again
      auction: row.lot_id
        ? {
            lotId: row.lot_id,
            number: lots.get(row.lot_id)?.number ?? null,
            title: lots.get(row.lot_id)?.title ?? null,
            kind: lots.get(row.lot_id)?.kind ?? null,
            status: lots.get(row.lot_id)?.status ?? null,
            reopened: row.detail === 'reopened',
          }
        : null,
      // Or coins sent in Tipps: to or from whom, and the message with them
      transfer: row.transfer_id
        ? {
            id: row.transfer_id,
            counterpart: people.get(others.get(row.transfer_id) ?? '') ?? null,
            message: transfers.get(row.transfer_id)?.text || null,
          }
        : null,
    }
    balance -= row.amount
    return entry
  })
}

// Everyone who has played, by what they are worth: coins in hand and coins in play
export async function getLeaderboard() {
  // Only those who are members now: an account that got in without being one, or someone who has
  // left, isn't on it
  const current = new Set(await listGroupMembers(config.memberGroup))
  const usernames = (db.prepare('SELECT DISTINCT username FROM bet_ledger').all() as { username: string }[])
    .map(row => row.username)
    .filter(username => current.has(username))
  // Members who haven't been here for a while are owed their Mondays too
  for (const username of usernames) ensureAccount(username)

  const balances = db.prepare('SELECT username, SUM(amount) AS n FROM bet_ledger GROUP BY username').all() as {
    username: string
    n: number
  }[]
  const slips = db
    .prepare(
      `SELECT username,
         COALESCE(SUM(CASE WHEN status = 'open' THEN stake END), 0) AS in_play,
         COUNT(*) AS played,
         COUNT(CASE WHEN status = 'won' THEN 1 END) AS won
       FROM bet_slips GROUP BY username`,
    )
    .all() as { username: string; in_play: number; played: number; won: number }[]
  const members = await getMembers(usernames)

  const rows = balances
    .filter(row => current.has(row.username))
    .map(row => {
      const stats = slips.find(s => s.username === row.username)
      const inPlay = stats?.in_play ?? 0
      return {
        member: members.get(row.username)!,
        balance: row.n,
        inPlay,
        total: row.n + inPlay,
        played: stats?.played ?? 0,
        won: stats?.won ?? 0,
      }
    })
    .sort((a, b) => b.total - a.total || a.member.name.localeCompare(b.member.name, 'nb'))
  // Equal fortunes share a place, and the next place comes after all of them: 1, 1, 1, 4
  return rows.map(row => ({ ...row, rank: 1 + rows.filter(other => other.total > row.total).length }))
}

// A member's page, by their public id: where they stand on the leaderboard and their slips.
// Bets are open to every member anyway; the account statement stays the member's own.
// --- New markets, since the member last looked ---

db.exec(`
  -- When each member last opened the list of new markets
  CREATE TABLE IF NOT EXISTS bet_news_seen (
    username TEXT PRIMARY KEY,
    seen_at  TEXT NOT NULL
  );
`)

// A member who has never looked sees the last week's
const NEWS_FIRST_DAYS = 7

// The markets that have opened since the member last looked, newest first: still open, and not
// ones they made themselves
export function newMarkets(viewer: Viewer) {
  const seen = (db.prepare('SELECT seen_at FROM bet_news_seen WHERE username = ?').get(viewer.username) as { seen_at: string } | undefined)
    ?.seen_at
  const since = seen ?? new Date(Date.now() - NEWS_FIRST_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const rows = db
    .prepare(
      `SELECT m.id, m.question, m.closes_at, m.created_at, m.event_id, m.group_id,
         COALESCE(e.title, g.title) AS place
       FROM bet_markets m LEFT JOIN events e ON e.post_id = m.event_id LEFT JOIN bet_groups g ON g.id = m.group_id
       WHERE m.created_at > ? AND m.status = 'open' AND (m.closes_at IS NULL OR m.closes_at > ?) AND m.created_by != ?
       ORDER BY m.created_at DESC LIMIT 50`,
    )
    .all(since, now(), viewer.username) as {
    id: string
    question: string
    closes_at: string | null
    created_at: string
    event_id: string | null
    group_id: string | null
    place: string | null
  }[]
  return {
    since,
    markets: rows.map(row => ({
      id: row.id,
      question: row.question,
      closesAt: row.closes_at,
      createdAt: row.created_at,
      where: row.place ? { kind: row.event_id ? ('event' as const) : ('group' as const), id: (row.event_id ?? row.group_id)!, title: row.place } : null,
    })),
  }
}

export function sawNewMarkets(viewer: Viewer) {
  db.prepare(
    'INSERT INTO bet_news_seen (username, seen_at) VALUES (?, ?) ON CONFLICT (username) DO UPDATE SET seen_at = excluded.seen_at',
  ).run(viewer.username, now())
}

// --- One market on its own page ---

interface HistoryRow {
  outcome_id: string | null
  side: Side | null
  line: number | null
  shares: number
  created_at: string
}

// How the odds have moved: the market maker replayed from the opening, one bet at a time. An
// over/under market is told as over and under its opening line, since its numbers are many.
function historyOf(market: MarketRow, outcomes: OutcomeRow[]) {
  const picks = db
    .prepare(
      `SELECT s.outcome_id, s.side, s.line, s.shares, sl.created_at FROM bet_selections s JOIN bet_slips sl ON sl.id = s.slip_id
       WHERE s.market_id = ? ORDER BY sl.created_at, s.rowid`,
    )
    .all(market.id) as unknown as HistoryRow[]
  const shares = outcomes.map(o => o.opening_shares)
  const lines =
    market.kind === 'overunder'
      ? [lineLabel('over', market.line!), lineLabel('under', market.line!)]
      : outcomes.map(o => o.label)
  const odds = () => {
    const current = pricesOf(market, outcomes.map((o, i) => ({ ...o, shares: shares[i] })))
    if (market.kind !== 'overunder') return current.map(p => toOdds(oddsAt(p)))
    const over = outcomes.reduce((sum, o, i) => sum + (o.value! > market.line! ? current[i] : 0), 0)
    return [toOdds(oddsAt(over)), toOdds(oddsAt(1 - over))]
  }
  const points = [{ at: market.created_at, odds: odds() }]
  for (const pick of picks) {
    outcomes.forEach((o, i) => {
      const covered =
        pick.outcome_id !== null
          ? pick.outcome_id === o.id
          : o.value !== null && (pick.side === 'over' ? o.value > pick.line! : o.value < pick.line!)
      if (covered) shares[i] += pick.shares
    })
    points.push({ at: pick.created_at, odds: odds() })
  }
  return { lines, points }
}

interface MarketBetRow {
  slip_id: string
  username: string
  stake: number
  status: 'open' | 'won' | 'lost' | 'void'
  payout: number
  created_at: string
  outcome_id: string | null
  side: Side | null
  line: number | null
  odds: number
  legs: number
}

// A market with everything about it: how the odds moved, every bet on it, and who decided it.
// A member kept out of it sees the bets, but no odds, as elsewhere.
export async function getMarketPage(viewer: Viewer, id: string) {
  const row = findMarket(id)
  const market = toMarket(row, viewer)
  const outcomes = outcomesOf(row.id)
  const labels = new Map(outcomes.map(o => [o.id, o.label]))
  const bets = db
    .prepare(
      `SELECT sl.id AS slip_id, sl.username, sl.stake, sl.status, sl.payout, sl.created_at, s.outcome_id, s.side, s.line, s.odds,
         (SELECT COUNT(*) FROM bet_selections x WHERE x.slip_id = sl.id) +
         (SELECT COUNT(*) FROM bet_roulette_legs r WHERE r.slip_id = sl.id) AS legs
       FROM bet_selections s JOIN bet_slips sl ON sl.id = s.slip_id
       WHERE s.market_id = ? ORDER BY sl.created_at DESC`,
    )
    .all(row.id) as unknown as MarketBetRow[]
  const people = await getMembers([...bets.map(bet => bet.username), ...(row.settled_by && row.settled_by !== 'tebbet-bot' ? [row.settled_by] : [])])
  const where = row.event_id
    ? (db.prepare('SELECT post_id AS id, title FROM events WHERE post_id = ?').get(row.event_id) as { id: string; title: string } | undefined)
    : (db.prepare('SELECT id, title FROM bet_groups WHERE id = ?').get(row.group_id) as { id: string; title: string } | undefined)

  return {
    market,
    where: where ? { kind: row.event_id ? ('event' as const) : ('group' as const), id: where.id, title: where.title } : null,
    history: market.blocked ? null : historyOf(row, outcomes),
    bets: bets.map(bet => ({
      slipId: bet.slip_id,
      member: people.get(bet.username) ?? null,
      stake: bet.stake,
      pick: bet.outcome_id ? (labels.get(bet.outcome_id) ?? '') : lineLabel(bet.side!, bet.line!),
      odds: market.blocked ? null : toOdds(bet.odds),
      // A combination: the slip has other picks too, and its payout is for all of them
      combination: bet.legs > 1,
      status: bet.status,
      payout: bet.payout,
      at: bet.created_at,
    })),
    players: new Set(bets.map(bet => bet.username)).size,
    biggestPayout: bets.reduce((most, bet) => Math.max(most, bet.payout), 0),
    // Who decided it: the bot, or a member
    settledBy: !row.settled_by ? null : row.settled_by === 'tebbet-bot' ? { bot: true, member: null } : { bot: false, member: people.get(row.settled_by) ?? null },
    // An admin can ask the bot to look now, on a market it decides that has closed and is open
    botCanCheck: viewer.admin && !!row.rule && row.status === 'open' && stateOf(row) === 'closed',
  }
}

export async function getMemberPage(viewer: Viewer, id: string, settled: boolean) {
  const username = usernameOf(id)
  if (!username) throw new HTTPException(404, { message: 'Medlemmet finnes ikke' })
  const leaderboard = await getLeaderboard()
  const row = leaderboard.find(entry => entry.member.id === id)
  const [member] = (await getMembers([username])).values()
  return {
    member,
    // Missing until they have opened TebBet
    rank: row?.rank ?? null,
    balance: row?.balance ?? 0,
    inPlay: row?.inPlay ?? 0,
    total: row?.total ?? 0,
    played: row?.played ?? 0,
    won: row?.won ?? 0,
    // Without the odds on markets the viewer is kept out of, unless they are the viewer's own
    slips: slipsOf(username, settled, username === viewer.username ? undefined : hiddenFor(viewer.username)),
    // Rounds on the house in the casino games, used up or not; none until they have opened TebBet
    gifts: giftsGiven(username),
  }
}
