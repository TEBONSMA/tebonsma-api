import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { ACTIVITY_KINDS, listActivity, type ActivityKind } from './activity.ts'
import { requireCaller, type Env } from './auth.ts'
import { ACTIONS, act, deal, doneHands, doneHandsOfMember, openHand, type Action } from './blackjack.ts'
import {
  closeMarket,
  createGroup,
  createMarket,
  createSection,
  DEFAULT_GROUP,
  deleteGroup,
  deleteMarket,
  deleteSection,
  ensureAccount,
  getAccount,
  getEvent,
  getGroup,
  getLeaderboard,
  getMarketPage,
  getMemberPage,
  newMarkets,
  sawNewMarkets,
  getSlips,
  inGroup,
  type LayoutGroup,
  listEvents,
  listGroups,
  listLedger,
  listMembers,
  listSlips,
  type MarketInput,
  onEvent,
  placeSlips,
  readGroupImage,
  renameGroup,
  renameSection,
  reopenMarket,
  saveFront,
  saveLayout,
  sectionNamed,
  setGroupImage,
  settleMarket,
  type SlipInput,
  updateMarket,
  voidMarket,
} from './bets.ts'
import {
  buyTicket,
  doneTickets,
  doneTicketsOfMember,
  listGames,
  openTickets,
  scratch,
  tryTicket,
  spinRoulette,
  tryRoulette,
  spins,
  spinsOfMember,
} from './flaks.ts'
import { INSIDE_TYPES, isInsideBet, ROULETTE_TYPES, type RouletteBet, type RouletteSpot } from './roulette.ts'
import { currentFlight, launch, rounds, roundsOfMember, spinSlot, takeOut, tryFlight, waitForLanding } from './rounds.ts'
import { MAX_CRASH } from './crash.ts'
import { bad, readBody, viewerOf } from './feedRoutes.ts'
import { planClaude, spentThisMonth } from './bots/claude.ts'
import { checkNow, decideAll, isChecking } from './bots/index.ts'
import { memberStats, totalStats } from './betStats.ts'
import { config } from './config.ts'
import {
  assertCanPlay,
  dismissNudge,
  lastReset,
  limitsForAdmin,
  limitsOf,
  MAX_LIMIT,
  PAUSES,
  PERIODS,
  recordPlay,
  resetLimits,
  setLimits,
  startPause,
  type LimitChange,
  type LimitPeriod,
  type PauseLength,
} from './limits.ts'
import { getMembers, usernameOf } from './members.ts'
import { pushTo } from './push.ts'
import { MAX_OUTCOMES, MAX_QUESTION_LENGTH, readExcluded, readImport, readLine, readMarket, readSectionTitle, readTime } from './marketInput.ts'

const MAX_SLIPS = 20
const MAX_SELECTIONS = 10
const MAX_STAKE = 1_000_000
const MAX_GROUP_TITLE_LENGTH = 40
const MAX_LAYOUT_ITEMS = 500

// TebBet, the members' betting site at bet.tebonsma.no. Everything needs a login.
export const betRoutes = new Hono<Env>()

betRoutes.use('/bet/*', requireCaller, bodyLimit({ maxSize: 32 * 1024 }))
// TebBet is for the members of TEBONSMA (MEMBER_GROUP). Other accounts that can log in, like a
// board's or a service's, get no account and can't play.
betRoutes.use('/bet/*', async (c, next) => {
  if (!c.get('caller').groups.includes(config.memberGroup)) throw new HTTPException(403, { message: 'BetTeb er bare for medlemmer av TEBONSMA' })
  await next()
})

// A group's picture: anyone may fetch it, like a profile picture, and the ?v= in its address
// changes with it. Admins put it up as JPEG (the site makes it smaller first) or take it down.
const MAX_GROUP_IMAGE_BYTES = 1024 * 1024
betRoutes.get('/tebbet/groups/:id/image', c => {
  const image = readGroupImage(c.req.param('id'))
  if (!image) throw new HTTPException(404, { message: 'Gruppen har ikke bilde' })
  return c.body(Buffer.from(image), 200, {
    'Content-Type': 'image/jpeg',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=31536000, immutable',
  })
})
betRoutes.put('/tebbet/groups/:id/image', requireCaller, bodyLimit({ maxSize: 2 * 1024 * 1024 }), async c => {
  const { image } = await readBody(c)
  if (typeof image !== 'string') throw bad('Mangler bilde')
  const bytes = Buffer.from(image, 'base64')
  if (!(bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw bad('Bildet må være JPEG')
  if (bytes.length > MAX_GROUP_IMAGE_BYTES) throw new HTTPException(413, { message: 'Bildet er for stort' })
  return c.json({ image: setGroupImage(viewerOf(c), c.req.param('id'), bytes) })
})
betRoutes.delete('/tebbet/groups/:id/image', requireCaller, c => c.json({ image: setGroupImage(viewerOf(c), c.req.param('id'), null) }))
// Opens the account on the first visit and pays the Mondays owed since the last one
betRoutes.use('/bet/*', async (c, next) => {
  ensureAccount(c.get('caller').username)
  await next()
})

const readGroupTitle = (raw: unknown) => {
  const title = readLine(raw, 'Gruppen', MAX_GROUP_TITLE_LENGTH)
  if (!title) throw bad('Gruppen trenger et navn')
  return title
}

// ['event:<id>', 'group:<id>', ...], from the top of the front page
function readFront(body: Record<string, unknown>) {
  const { items } = body
  if (!Array.isArray(items) || items.length > MAX_LAYOUT_ITEMS || items.some(item => typeof item !== 'string')) {
    throw bad('Ugyldig rekkefølge')
  }
  return items as string[]
}

// [{ sectionId, marketIds }], the groups in the order they are to be shown
function readLayout(body: Record<string, unknown>): LayoutGroup[] {
  const { groups } = body
  if (!Array.isArray(groups) || groups.length > MAX_LAYOUT_ITEMS) throw bad('Ugyldig rekkefølge')
  return groups.map(raw => {
    const { sectionId, marketIds } = (raw ?? {}) as Record<string, unknown>
    if (sectionId !== null && typeof sectionId !== 'string') throw bad('Ugyldig rekkefølge')
    if (!Array.isArray(marketIds) || marketIds.length > MAX_LAYOUT_ITEMS || marketIds.some(id => typeof id !== 'string')) {
      throw bad('Ugyldig rekkefølge')
    }
    return { sectionId, marketIds: marketIds as string[] }
  })
}

function readSlips(body: Record<string, unknown>): SlipInput[] {
  const { slips } = body
  if (!Array.isArray(slips) || slips.length === 0) throw bad('Kupongen er tom')
  if (slips.length > MAX_SLIPS) throw bad(`Du kan spille opptil ${MAX_SLIPS} spill om gangen`)
  return slips.map(raw => {
    const { stake, selections } = (raw ?? {}) as Record<string, unknown>
    if (typeof stake !== 'number' || !Number.isInteger(stake) || stake < 1 || stake > MAX_STAKE) {
      throw bad('Innsatsen må være et helt antall mynter')
    }
    if (!Array.isArray(selections) || selections.length === 0) throw bad('Kupongen er tom')
    if (selections.length > MAX_SELECTIONS) throw bad(`En kombinasjon kan ha opptil ${MAX_SELECTIONS} utfall`)
    return {
      stake,
      selections: selections.map(selection => {
        const { outcomeId, marketId, side, line, odds, roulette } = (selection ?? {}) as Record<string, unknown>
        if (typeof odds !== 'number') throw bad('Ugyldig kupong')
        // A place on the roulette table, in a combination
        if (roulette !== undefined) return { roulette: readSpot(roulette), odds }
        if (typeof outcomeId === 'string') return { outcomeId, odds }
        if (typeof marketId === 'string' && (side === 'over' || side === 'under') && typeof line === 'number') {
          return { marketId, side, line, odds }
        }
        throw bad('Ugyldig kupong')
      }),
    }
  })
}

// [{ type, number?, stake }], as the roulette table sends them
// A place on the roulette table: { type, number? }, the number for straight (0-36), dozen and
// column (1-3). A place on the lines between the numbers is { type, numbers }.
function readSpot(raw: unknown): RouletteSpot {
  const { type, number, numbers } = (raw ?? {}) as Record<string, unknown>
  if (typeof type !== 'string' || !ROULETTE_TYPES.includes(type as RouletteSpot['type'])) throw bad('Ugyldig innsats')
  if (INSIDE_TYPES.includes(type as RouletteSpot['type'])) {
    if (!Array.isArray(numbers) || !numbers.every(n => Number.isInteger(n))) throw bad('Ugyldige tall')
    const sorted = (numbers as number[]).toSorted((a, b) => a - b)
    if (!isInsideBet(type as RouletteSpot['type'], sorted)) throw bad('Det er ikke en plass på bordet')
    return { type: type as RouletteSpot['type'], numbers: sorted }
  }
  const highest = type === 'straight' ? 36 : type === 'dozen' || type === 'column' ? 3 : null
  if (highest === null) return { type: type as RouletteSpot['type'] }
  const lowest = type === 'straight' ? 0 : 1
  if (typeof number !== 'number' || !Number.isInteger(number) || number < lowest || number > highest) throw bad('Ugyldig tall')
  return { type: type as RouletteSpot['type'], number }
}

function readRouletteBets(body: Record<string, unknown>): RouletteBet[] {
  const { bets } = body
  if (!Array.isArray(bets) || bets.length === 0) throw bad('Legg på minst én innsats')
  if (bets.length > 50) throw bad('For mange innsatser')
  return bets.map(raw => {
    const { stake } = (raw ?? {}) as Record<string, unknown>
    if (typeof stake !== 'number' || !Number.isInteger(stake) || stake < 1 || stake > MAX_STAKE) {
      throw bad('Innsatsen må være et helt antall mynter')
    }
    return { ...readSpot(raw), stake }
  })
}

// A stake on one of the casino games: a whole number of coins
function readStake(raw: unknown) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_STAKE) throw bad('Innsatsen må være et helt antall mynter')
  return raw
}

// Fyllekjøring: take out by itself at this multiplier, 1,01 to the furthest the car goes, or not at all
function readTarget(raw: unknown) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw bad('Ugyldig mål')
  const target = Math.round(raw * 100)
  if (target < 101 || target > MAX_CRASH * 100) throw bad(`Målet må være mellom 1,01 og ${MAX_CRASH}`)
  return target
}

const id = (c: Context) => c.req.param('id') ?? ''

betRoutes.get('/bet/me', async c => c.json(await getAccount(viewerOf(c))))

// Spillepause, the member's own: limits on stakes (coins) and time (minutes) by the day, week or
// month, null for none, as { stake: { day, week, month }, time: { day, week } }, each one optional
function readLimits(body: Record<string, unknown>) {
  const changes: LimitChange[] = []
  for (const kind of ['stake', 'time'] as const) {
    const given = body[kind]
    if (given === undefined) continue
    if (!given || typeof given !== 'object' || Array.isArray(given)) throw bad('Ugyldige grenser')
    for (const [period, amount] of Object.entries(given)) {
      if (!PERIODS[kind].includes(period as LimitPeriod)) throw bad('Ugyldig periode')
      const max = MAX_LIMIT[kind][period as LimitPeriod]!
      if (amount !== null && !(Number.isInteger(amount) && amount >= 1 && amount <= max)) {
        throw bad(kind === 'stake' ? `Grensen for innsats må være et helt tall fra 1 til ${max}` : `Grensen for spilletid må være fra 1 til ${max} minutter`)
      }
      changes.push([kind, period as LimitPeriod, amount as number | null])
    }
  }
  return changes
}
// The member's own Spillepause, and who took their limits away last, if an admin did lately
async function ownLimits(username: string) {
  const reset = lastReset(username)
  const by = reset && (await getMembers([reset.by])).get(reset.by)
  return { ...limitsOf(username), reset: reset && { by: by?.name ?? 'En administrator', at: reset.at } }
}
betRoutes.get('/bet/limits', async c => c.json(await ownLimits(viewerOf(c).username)))
betRoutes.put('/bet/limits', async c => {
  const { username } = viewerOf(c)
  setLimits(username, readLimits(await readBody(c)))
  return c.json(await ownLimits(username))
})
// A break: { length: 'rest-of-day' | '24h' | '7d' | '30d' }
betRoutes.post('/bet/limits/pause', async c => {
  const { username } = viewerOf(c)
  const { length } = await readBody(c)
  if (typeof length !== 'string' || !Object.hasOwn(PAUSES, length)) throw bad('Velg hvor lang pausen skal være')
  startPause(username, length as PauseLength)
  return c.json(await ownLimits(username))
})
// Not now, to the question about a limit: not asked again today
betRoutes.post('/bet/limits/nudge', c => {
  dismissNudge(viewerOf(c).username)
  return c.json({ ok: true })
})
// For admins: a member's limits and break, and taking them all away at once, as at a party
// everyone is at. The member gets a push about it.
function limitedMember(c: Context) {
  if (!viewerOf(c).admin) throw new HTTPException(403, { message: 'Bare administratorer kan se og fjerne andres grenser' })
  const username = usernameOf(id(c))
  if (!username) throw new HTTPException(404, { message: 'Medlemmet finnes ikke' })
  return username
}
betRoutes.get('/bet/members/:id/limits', c => c.json(limitsForAdmin(limitedMember(c))))
betRoutes.delete('/bet/members/:id/limits', async c => {
  const username = limitedMember(c)
  const admin = viewerOf(c).username
  resetLimits(username, admin)
  const name = (await getMembers([admin])).get(admin)?.name ?? 'En administrator'
  pushTo('tebbet', [username], { title: 'Spillepause', body: `${name} har fjernet grensene og pausen din.`, url: '/spillepause', tag: 'spillepause' })
  return c.json(limitsForAdmin(username))
})
// The app saying the member is using it, every 30 seconds, for the time limits
betRoutes.post('/bet/play', c => c.json({ blocked: recordPlay(viewerOf(c).username) }))

betRoutes.get('/bet/events', async c => c.json(await listEvents(viewerOf(c))))
betRoutes.get('/bet/members', async c => c.json(await listMembers()))
betRoutes.get('/bet/events/:id', async c => c.json(await getEvent(viewerOf(c), id(c))))

betRoutes.post('/bet/events/:id/markets', async c => {
  const market = createMarket(viewerOf(c), onEvent(id(c)), readMarket(await readBody(c)))
  return c.json(market, 201)
})

// Groups of markets that aren't about an event, which admins run, and the order of events and
// groups on the front page
betRoutes.get('/bet/groups', c => c.json(listGroups(viewerOf(c))))
betRoutes.get('/bet/groups/:id', async c => c.json(await getGroup(viewerOf(c), id(c))))
betRoutes.post('/bet/groups', async c => c.json(createGroup(viewerOf(c), readGroupTitle((await readBody(c)).title)), 201))
betRoutes.patch('/bet/groups/:id', async c => c.json(renameGroup(viewerOf(c), id(c), readGroupTitle((await readBody(c)).title))))
betRoutes.delete('/bet/groups/:id', c => {
  deleteGroup(viewerOf(c), id(c))
  return c.json({ ok: true })
})
betRoutes.put('/bet/front', async c => {
  saveFront(viewerOf(c), readFront(await readBody(c)))
  return c.json({ ok: true })
})
betRoutes.post('/bet/groups/:id/markets', async c => c.json(createMarket(viewerOf(c), inGroup(id(c)), readMarket(await readBody(c))), 201))
// Several markets at once, all checked before any is made
betRoutes.post('/bet/groups/:id/import', async c => {
  const viewer = viewerOf(c)
  const container = inGroup(id(c))
  const entries = readImport(await readBody(c))
  const markets = entries.map(({ market, section }) =>
    createMarket(viewer, container, { ...market, sectionId: section && sectionNamed(viewer, container, section).id }),
  )
  return c.json({ created: markets.length }, 201)
})
// The bot with Claude, for admins: what it may spend and has spent this month, and a round now
// rather than on its days, making markets or deciding the bot's markets whose answer is out
const assertBotAdmin = (viewer: { admin: boolean }) => {
  if (!viewer.admin) throw new HTTPException(403, { message: 'Bare administratorer kan styre boten' })
}
betRoutes.get('/bet/bot/claude', c => {
  assertBotAdmin(viewerOf(c))
  const claude = config.claude
  return c.json(claude ? { on: true, model: claude.model, monthlyUsd: claude.monthlyUsd, spentUsd: spentThisMonth() } : { on: false })
})
betRoutes.post('/bet/bot/claude/plan', async c => {
  assertBotAdmin(viewerOf(c))
  if (!config.claude) throw bad('Claude-boten er ikke satt opp')
  const made = await planClaude(true)
  if (!made) throw bad('Boten lager spill akkurat nå, eller har brukt opp budsjettet for måneden')
  return c.json(made, 201)
})
betRoutes.post('/bet/bot/decide', async c => {
  assertBotAdmin(viewerOf(c))
  await decideAll()
  return c.json({ ok: true })
})
// Statistics: one member's on their page, and everyone's on the statistics page
betRoutes.get('/bet/members/:id/stats', c => {
  const username = usernameOf(id(c))
  if (!username) throw new HTTPException(404, { message: 'Medlemmet finnes ikke' })
  return c.json(memberStats(username, viewerOf(c).username))
})
betRoutes.get('/bet/stats', async c => c.json(await totalStats(viewerOf(c).username)))
// The markets that have opened since the member last looked, and that they have looked now
betRoutes.get('/bet/news', c => c.json(newMarkets(viewerOf(c))))
betRoutes.post('/bet/news/seen', c => {
  sawNewMarkets(viewerOf(c))
  return c.json({ ok: true })
})
// One market on its own page, with how its odds moved and every bet on it
betRoutes.get('/bet/markets/:id', async c => {
  const page = await getMarketPage(viewerOf(c), id(c))
  return c.json({ ...page, botChecking: isChecking(page.market.id) })
})
// An admin asks the bot to look for the answer to a market now. It goes on in the background.
betRoutes.post('/bet/markets/:id/check', async c => {
  const viewer = viewerOf(c)
  assertBotAdmin(viewer)
  const page = await getMarketPage(viewer, id(c))
  if (!page.botCanCheck) throw bad('Boten kan bare sjekke et spill den avgjør, som har stengt og ikke er avgjort')
  if (!config.claude) throw bad('Claude-boten er ikke satt opp')
  checkNow(page.market.id)
  return c.json({ ...page, botChecking: true }, 202)
})
// What the site before groups asked for: the markets outside events
betRoutes.get('/bet/other', async c => c.json(await getGroup(viewerOf(c), DEFAULT_GROUP)))

// Sections, and the order of markets and sections, on an event or in a group
betRoutes.post('/bet/events/:id/sections', async c =>
  c.json(createSection(viewerOf(c), onEvent(id(c)), readSectionTitle((await readBody(c)).title)), 201),
)
betRoutes.post('/bet/groups/:id/sections', async c =>
  c.json(createSection(viewerOf(c), inGroup(id(c)), readSectionTitle((await readBody(c)).title)), 201),
)
betRoutes.patch('/bet/sections/:id', async c => c.json(renameSection(viewerOf(c), id(c), readSectionTitle((await readBody(c)).title))))
betRoutes.delete('/bet/sections/:id', c => {
  deleteSection(viewerOf(c), id(c))
  return c.json({ ok: true })
})
betRoutes.put('/bet/events/:id/layout', async c => {
  saveLayout(viewerOf(c), onEvent(id(c)), readLayout(await readBody(c)))
  return c.json({ ok: true })
})
betRoutes.put('/bet/groups/:id/layout', async c => {
  saveLayout(viewerOf(c), inGroup(id(c)), readLayout(await readBody(c)))
  return c.json({ ok: true })
})

betRoutes.patch('/bet/markets/:id', async c => {
  const body = await readBody(c)
  const question = body.question === undefined ? undefined : readLine(body.question, 'Spørsmålet', MAX_QUESTION_LENGTH)
  if (question === '') throw bad('Skriv hva det skal spilles på')
  const closesAt = body.closesAt === undefined ? undefined : readTime(body.closesAt)
  const excluded = body.excluded === undefined ? undefined : readExcluded(body.excluded)
  return c.json(updateMarket(viewerOf(c), id(c), { question, closesAt, excluded }))
})

betRoutes.post('/bet/markets/:id/close', c => c.json(closeMarket(viewerOf(c), id(c))))

// The winning outcome, every outcome that came true on a multi market, or for over/under the
// number it ended on
betRoutes.post('/bet/markets/:id/settle', async c => {
  const { outcomeId, outcomeIds, value } = await readBody(c)
  if (typeof outcomeId === 'string') return c.json(settleMarket(viewerOf(c), id(c), { outcomeId }))
  if (Array.isArray(outcomeIds) && outcomeIds.length <= MAX_OUTCOMES && outcomeIds.every(o => typeof o === 'string')) {
    return c.json(settleMarket(viewerOf(c), id(c), { outcomeIds: outcomeIds as string[] }))
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_STAKE) {
    return c.json(settleMarket(viewerOf(c), id(c), { value }))
  }
  throw bad('Velg hva som skjedde')
})

betRoutes.post('/bet/markets/:id/void', c => c.json(voidMarket(viewerOf(c), id(c))))
betRoutes.post('/bet/markets/:id/reopen', c => c.json(reopenMarket(viewerOf(c), id(c))))

betRoutes.delete('/bet/markets/:id', c => {
  deleteMarket(viewerOf(c), id(c))
  return c.json({ ok: true })
})

betRoutes.post('/bet/slips', async c => {
  const viewer = viewerOf(c)
  const ids = placeSlips(viewer, readSlips(await readBody(c)))
  return c.json({ slips: getSlips(viewer, ids), account: await getAccount(viewer) }, 201)
})

betRoutes.get('/bet/slips', c => c.json(listSlips(viewerOf(c), c.req.query('status') === 'settled')))

// Flaks: scratch cards and roulette, settled at once
betRoutes.get('/bet/flaks', c => c.json({ games: listGames(), tickets: openTickets(viewerOf(c)) }))
// Own tickets scratched to the end
betRoutes.get('/bet/flaks/done', c => c.json(doneTickets(viewerOf(c))))
betRoutes.post('/bet/flaks/:game/buy', async c => {
  const viewer = viewerOf(c)
  const ticket = buyTicket(viewer, c.req.param('game') ?? '')
  return c.json({ ticket, account: await getAccount(viewer) }, 201)
})
// A free ticket to try the game, with every field; no coins move
betRoutes.post('/bet/flaks/:game/try', c => {
  assertCanPlay(viewerOf(c).username)
  return c.json(tryTicket(c.req.param('game') ?? ''))
})
// { field } scratches one field, {} all that are left
betRoutes.post('/bet/flaks/tickets/:id/scratch', async c => {
  const viewer = viewerOf(c)
  const { field } = await readBody(c)
  if (field !== undefined && typeof field !== 'number') throw bad('Ugyldig felt')
  const ticket = scratch(viewer, id(c), field as number | undefined)
  return c.json({ ticket, account: await getAccount(viewer) })
})
// Own roulette spins, and blackjack hands played to the end
betRoutes.get('/bet/flaks/spins', c => c.json(spins(viewerOf(c))))
betRoutes.get('/bet/flaks/hands', c => c.json(doneHands(viewerOf(c))))
betRoutes.get('/bet/flaks/rounds', c => c.json(rounds(viewerOf(c))))
// Blackjack: the hand being played, if any; a new one ({ bet, trial? }); and the moves on it
betRoutes.get('/bet/casino/blackjack', c => c.json({ hand: openHand(viewerOf(c)) }))
betRoutes.post('/bet/casino/blackjack/deal', async c => {
  const viewer = viewerOf(c)
  const { bet, trial } = await readBody(c)
  if (typeof bet !== 'number' || !Number.isInteger(bet) || bet < 1 || bet > MAX_STAKE) throw bad('Innsatsen må være et helt antall mynter')
  return c.json({ hand: deal(viewer, bet, trial === true), account: await getAccount(viewer) }, 201)
})
betRoutes.post('/bet/casino/blackjack/:id/:action', async c => {
  const action = c.req.param('action') ?? ''
  if (!ACTIONS.includes(action as Action)) throw bad('Ugyldig trekk')
  const viewer = viewerOf(c)
  return c.json({ hand: act(viewer, id(c), action as Action), account: await getAccount(viewer) })
})
// A free spin with the same bets; no coins move and nothing is kept
betRoutes.post('/bet/casino/roulette/try', async c => {
  const bets = readRouletteBets(await readBody(c))
  assertCanPlay(viewerOf(c).username)
  return c.json(tryRoulette(bets))
})
betRoutes.post('/bet/casino/roulette/spin', async c => {
  const viewer = viewerOf(c)
  const spin = spinRoulette(viewer, readRouletteBets(await readBody(c)))
  return c.json({ ...spin, account: await getAccount(viewer) })
})
// Sponsorjakten: { stake, trial? } or { gift: true } for a spin on the house. The whole spin comes
// back as frames to show, free spins included.
betRoutes.post('/bet/casino/sponsorjakten/spin', async c => {
  const body = await readBody(c)
  const viewer = viewerOf(c)
  const gift = body.gift === true && body.trial !== true
  const spin = spinSlot(viewer, gift ? 0 : readStake(body.stake), body.trial === true, gift)
  return c.json({ ...spin, account: await getAccount(viewer) })
})
// Fyllekjøring: the own car on the road, if any; start { stake, target? } or { gift: true, target? }
// for a drive on the house;
// take out; and wait for the landing, which answers when the round is over (at the latest when
// the car crashes)
betRoutes.get('/bet/casino/fyllekjoring', c => c.json({ flight: currentFlight(viewerOf(c)) }))
betRoutes.post('/bet/casino/fyllekjoring/launch', async c => {
  const body = await readBody(c)
  const viewer = viewerOf(c)
  const gift = body.gift === true
  const flight = launch(viewer, gift ? 0 : readStake(body.stake), readTarget(body.target), gift)
  return c.json({ flight, account: await getAccount(viewer) }, 201)
})
// A free round: the crash point comes along and the site flies it alone
betRoutes.post('/bet/casino/fyllekjoring/try', c => {
  assertCanPlay(viewerOf(c).username)
  return c.json(tryFlight())
})
betRoutes.post('/bet/casino/fyllekjoring/:id/takeout', async c => {
  const viewer = viewerOf(c)
  return c.json({ flight: takeOut(viewer, id(c)), account: await getAccount(viewer) })
})
betRoutes.get('/bet/casino/fyllekjoring/:id/landing', async c => {
  const viewer = viewerOf(c)
  const flight = await waitForLanding(viewer, id(c))
  return c.json({ flight, account: await getAccount(viewer) })
})
betRoutes.get('/bet/ledger', async c => c.json(await listLedger(viewerOf(c))))
// Everything played and decided on TebBet, the newest first: ?before=<next> for older, ?kind= one
// or more of slip, result, ticket, spin and hand, comma-separated
betRoutes.get('/bet/activity', async c => {
  const before = c.req.query('before')
  if (before !== undefined && Number.isNaN(Date.parse(before))) throw bad('Ugyldig tidspunkt')
  const kind = c.req.query('kind')
  const kinds = kind === undefined ? ACTIVITY_KINDS : (kind.split(',') as ActivityKind[])
  if (kinds.some(k => !ACTIVITY_KINDS.includes(k))) throw bad('Ugyldig type')
  return c.json(await listActivity(viewerOf(c), before === undefined ? null : new Date(before).toISOString(), kinds))
})
betRoutes.get('/bet/leaderboard', async c => c.json(await getLeaderboard()))
// Another member's page: their place, coins and slips (?status=open|settled)
// With the scratch cards they have finished and their roulette spins among the settled
betRoutes.get('/bet/members/:id', async c => {
  const settled = c.req.query('status') === 'settled'
  const page = await getMemberPage(viewerOf(c), id(c), settled)
  return c.json({
    ...page,
    tickets: settled ? doneTicketsOfMember(id(c)) : [],
    spins: settled ? spinsOfMember(id(c)) : [],
    hands: settled ? doneHandsOfMember(id(c)) : [],
    rounds: settled ? roundsOfMember(id(c)) : [],
  })
})
