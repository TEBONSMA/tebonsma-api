import { db } from './db.ts'
import { hiddenFor } from './bets.ts'
import { getMembers, type PublicMember } from './members.ts'

// Statistics for TebBet, per member and for everyone, worked out from what is already stored:
// the slips and their picks, and the casino rows in the ledger. Only TebBet's own play counts,
// not the auction or Tipps.

const KIND_NAMES: Record<string, string> = { yesno: 'Ja/nei', choice: 'Ett valg', multi: 'Flere riktige', overunder: 'Over/under' }
// A member needs this many decided slips to be on the hit rate list
const MIN_FOR_RATE = 5

interface SlipRow {
  id: string
  username: string
  stake: number
  odds: number
  status: 'open' | 'won' | 'lost' | 'void'
  payout: number
  created_at: string
  settled_at: string | null
}

interface PickRow {
  slip_id: string
  market_id: string
  question: string
  kind: string
  place: string | null
}

const slipsOf = (username: string | null) =>
  db
    .prepare(`SELECT id, username, stake, odds, status, payout, created_at, settled_at FROM bet_slips ${username ? 'WHERE username = ?' : ''}`)
    .all(...(username ? [username] : [])) as unknown as SlipRow[]

function picksOf(slipIds: string[]) {
  if (slipIds.length === 0) return new Map<string, PickRow[]>()
  const rows: PickRow[] = []
  // In chunks, to stay under SQLite's limit on parameters
  for (let i = 0; i < slipIds.length; i += 500) {
    const chunk = slipIds.slice(i, i + 500)
    rows.push(
      ...(db
        .prepare(
          `SELECT s.slip_id, s.market_id, m.question, m.kind, COALESCE(e.title, g.title) AS place
           FROM bet_selections s JOIN bet_markets m ON m.id = s.market_id
           LEFT JOIN events e ON e.post_id = m.event_id LEFT JOIN bet_groups g ON g.id = m.group_id
           WHERE s.slip_id IN (${chunk.map(() => '?').join(', ')})`,
        )
        .all(...chunk) as unknown as PickRow[]),
    )
  }
  const bySlip = new Map<string, PickRow[]>()
  for (const row of rows) bySlip.set(row.slip_id, [...(bySlip.get(row.slip_id) ?? []), row])
  return bySlip
}

// A slip in a sentence, with the market it leads to: its one question, or the first and how many more
function slipSummary(slip: SlipRow, picks: PickRow[], hidden: Set<string> | null) {
  const first = picks[0]
  return {
    slipId: slip.id,
    marketId: first?.market_id ?? null,
    question: first ? (picks.length > 1 ? `${first.question} og ${picks.length - 1} til` : first.question) : 'Rulett',
    stake: slip.stake,
    // Hidden from a member kept out of one of its markets, as elsewhere
    odds: hidden && picks.some(pick => hidden.has(pick.market_id)) ? null : slip.odds / 100,
    payout: slip.payout,
    at: slip.settled_at ?? slip.created_at,
  }
}

const top = <T,>(list: T[], score: (item: T) => number) => list.reduce<T | null>((best, item) => (!best || score(item) > score(best) ? item : best), null)

function longestStreak(slips: SlipRow[]) {
  let best = 0
  let run = 0
  for (const slip of [...slips].filter(s => s.status === 'won' || s.status === 'lost').sort((a, b) => (a.settled_at ?? '').localeCompare(b.settled_at ?? ''))) {
    run = slip.status === 'won' ? run + 1 : 0
    best = Math.max(best, run)
  }
  return best
}

// The odds part for one member, or for everyone added together
function oddsStats(slips: SlipRow[], picks: Map<string, PickRow[]>, hidden: Set<string> | null) {
  const decided = slips.filter(slip => slip.status === 'won' || slip.status === 'lost')
  const won = slips.filter(slip => slip.status === 'won')
  const settled = slips.filter(slip => slip.status !== 'open')
  const staked = slips.reduce((sum, slip) => sum + slip.stake, 0)
  const paid = slips.reduce((sum, slip) => sum + slip.payout, 0)
  const biggestWin = top(won, slip => slip.payout - slip.stake)
  const biggestLoss = top(
    slips.filter(slip => slip.status === 'lost'),
    slip => slip.stake,
  )
  const longestOdds = top(won, slip => slip.odds)

  // Where and on what kind of market the coins go: a slip counts once per place and kind
  const places = new Map<string, number>()
  const kinds = new Map<string, number>()
  for (const slip of slips) {
    for (const place of new Set((picks.get(slip.id) ?? []).map(pick => pick.place ?? 'Andre spill'))) places.set(place, (places.get(place) ?? 0) + slip.stake)
    for (const kind of new Set((picks.get(slip.id) ?? []).map(pick => pick.kind))) kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  const favouritePlace = top([...places], ([, stake]) => stake)
  const favouriteKind = top([...kinds], ([, count]) => count)

  return {
    slips: slips.length,
    won: won.length,
    lost: decided.length - won.length,
    open: slips.length - settled.length,
    // Share of the decided slips that won, from 0 to 1
    hitRate: decided.length ? won.length / decided.length : null,
    staked,
    paid,
    // What the decided slips came to: paid out minus staked
    net: settled.reduce((sum, slip) => sum + slip.payout - slip.stake, 0),
    biggestWin: biggestWin && { ...slipSummary(biggestWin, picks.get(biggestWin.id) ?? [], hidden), gain: biggestWin.payout - biggestWin.stake },
    biggestLoss: biggestLoss && slipSummary(biggestLoss, picks.get(biggestLoss.id) ?? [], hidden),
    longestOdds: longestOdds && slipSummary(longestOdds, picks.get(longestOdds.id) ?? [], hidden),
    longestStreak: longestStreak(slips),
    favouritePlace: favouritePlace && { title: favouritePlace[0], staked: favouritePlace[1] },
    favouriteKind: favouriteKind && { kind: KIND_NAMES[favouriteKind[0]] ?? favouriteKind[0], slips: favouriteKind[1] },
  }
}

interface CasinoRow {
  username: string
  game: string
  amount: number
}

const casinoRowsOf = (username: string | null) =>
  db
    .prepare(
      `SELECT username, game, amount FROM bet_ledger WHERE kind IN ('casino-stake', 'casino-payout') AND game IS NOT NULL ${
        username ? 'AND username = ?' : ''
      }`,
    )
    .all(...(username ? [username] : [])) as unknown as CasinoRow[]

// The games of luck, one line per game, the most played first
function casinoStats(rows: CasinoRow[]) {
  const games = new Map<string, { game: string; rounds: number; staked: number; won: number; biggestWin: number }>()
  for (const row of rows) {
    const game = games.get(row.game) ?? { game: row.game, rounds: 0, staked: 0, won: 0, biggestWin: 0 }
    if (row.amount < 0) {
      game.rounds += 1
      game.staked += -row.amount
    } else {
      game.won += row.amount
      game.biggestWin = Math.max(game.biggestWin, row.amount)
    }
    games.set(row.game, game)
  }
  const list = [...games.values()].map(game => ({ ...game, net: game.won - game.staked })).sort((a, b) => b.rounds - a.rounds)
  return {
    games: list,
    rounds: list.reduce((sum, game) => sum + game.rounds, 0),
    staked: list.reduce((sum, game) => sum + game.staked, 0),
    won: list.reduce((sum, game) => sum + game.won, 0),
    net: list.reduce((sum, game) => sum + game.net, 0),
    favourite: list[0]?.game ?? null,
  }
}

// The balance at the end of each day the member's account moved, in Norwegian time
function balanceOverTime(username: string) {
  const rows = db.prepare('SELECT amount, created_at FROM bet_ledger WHERE username = ? ORDER BY created_at, rowid').all(username) as {
    amount: number
    created_at: string
  }[]
  const days = new Map<string, number>()
  let balance = 0
  for (const row of rows) {
    balance += row.amount
    days.set(new Date(row.created_at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' }), balance)
  }
  return [...days].map(([date, value]) => ({ date, balance: value }))
}

// One member's statistics, for their page. The odds of markets the viewer is kept out of stay hidden.
export function memberStats(username: string, viewer: string) {
  const slips = slipsOf(username)
  const picks = picksOf(slips.map(slip => slip.id))
  const hidden = username === viewer ? null : hiddenFor(viewer)
  return {
    odds: oddsStats(slips, picks, hidden),
    casino: casinoStats(casinoRowsOf(username)),
    balance: balanceOverTime(username),
  }
}

// Everyone's statistics, for the statistics page: totals, the most played markets, records with
// who set them, and lists per category
export async function totalStats(viewer: string) {
  const slips = slipsOf(null)
  const picks = picksOf(slips.map(slip => slip.id))
  const hidden = hiddenFor(viewer)
  const casinoRows = casinoRowsOf(null)
  const usernames = [...new Set([...slips.map(slip => slip.username), ...casinoRows.map(row => row.username)])]
  const people = await getMembers(usernames)
  const who = (username: string): PublicMember | null => people.get(username) ?? null

  const odds = oddsStats(slips, picks, hidden)
  const casino = casinoStats(casinoRows)

  // Per member, for the records and the lists
  const perMember = usernames.map(username => {
    const own = slips.filter(slip => slip.username === username)
    const theirs = oddsStats(own, picks, hidden)
    const luck = casinoStats(casinoRows.filter(row => row.username === username))
    return { username, member: who(username), odds: theirs, casino: luck }
  })

  const recordOf = (pick: (entry: (typeof perMember)[number]) => { value: number } | null) => {
    const best = top(
      perMember.filter(entry => pick(entry)),
      entry => pick(entry)!.value,
    )
    return best ? { member: best.member, ...pick(best)! } : null
  }
  const list = (score: (entry: (typeof perMember)[number]) => number | null, length = 5) =>
    perMember
      .filter(entry => score(entry) !== null)
      .sort((a, b) => score(b)! - score(a)!)
      .slice(0, length)
      .map(entry => ({ member: entry.member, value: score(entry)! }))

  // The markets with the most coins on them; a combination counts its whole stake on each
  const mostPlayed = db
    .prepare(
      `SELECT m.id, m.question, COALESCE(SUM(sl.stake), 0) AS staked, COUNT(*) AS bets
       FROM bet_selections s JOIN bet_slips sl ON sl.id = s.slip_id JOIN bet_markets m ON m.id = s.market_id
       GROUP BY m.id ORDER BY staked DESC LIMIT 10`,
    )
    .all() as { id: string; question: string; staked: number; bets: number }[]

  const markets = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(status != 'open'), 0) AS decided FROM bet_markets").get() as {
    n: number
    decided: number
  }

  return {
    totals: {
      players: usernames.length,
      markets: markets.n,
      decided: markets.decided,
      slips: odds.slips,
      staked: odds.staked,
      paid: odds.paid,
      // What the bank has kept on decided slips: staked minus paid out
      bank: -odds.net,
      casinoRounds: casino.rounds,
      casinoStaked: casino.staked,
      casinoPaid: casino.won,
      casinoBank: -casino.net,
    },
    mostPlayed,
    casinoGames: casino.games.map(({ game, rounds, staked, won }) => ({ game, rounds, staked, won })),
    records: {
      biggestWin: recordOf(entry => entry.odds.biggestWin && { value: entry.odds.biggestWin.gain, slip: entry.odds.biggestWin }),
      biggestLoss: recordOf(entry => entry.odds.biggestLoss && { value: entry.odds.biggestLoss.stake, slip: entry.odds.biggestLoss }),
      longestOdds: recordOf(entry => entry.odds.longestOdds && entry.odds.longestOdds.odds !== null ? { value: entry.odds.longestOdds.odds, slip: entry.odds.longestOdds } : null),
      longestStreak: recordOf(entry => (entry.odds.longestStreak ? { value: entry.odds.longestStreak } : null)),
      biggestCasinoWin: recordOf(entry => {
        const best = top(entry.casino.games, game => game.biggestWin)
        return best && best.biggestWin ? { value: best.biggestWin, game: best.game } : null
      }),
    },
    lists: {
      net: list(entry => (entry.odds.won + entry.odds.lost > 0 ? entry.odds.net : null)),
      hitRate: list(entry => (entry.odds.won + entry.odds.lost >= MIN_FOR_RATE ? entry.odds.hitRate : null)),
      slips: list(entry => entry.odds.slips || null),
      casinoNet: list(entry => (entry.casino.rounds ? entry.casino.net : null)),
      casinoRounds: list(entry => entry.casino.rounds || null),
    },
    minForRate: MIN_FOR_RATE,
  }
}
