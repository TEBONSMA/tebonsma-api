import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import {
  addImage,
  checkLot,
  favouriteCounts,
  favouritesOf,
  handleSuggestion,
  listSuggestions,
  newSuggestions,
  setFavourite,
  starredBy,
  suggest,
  suggestionRow,
  withdrawSuggestion,
  type SuggestionRow,
  auctionOfLot,
  bestOf,
  bidsOf,
  canManage,
  createAuction,
  createLot,
  createWindow,
  DEFAULT_STEP,
  deleteAuction,
  deleteImage,
  deleteLot,
  deleteWindow,
  excludedFrom,
  imagesOf,
  isPublished,
  listAuctions,
  LOT_KINDS,
  lotsOf,
  MAX_PRICE,
  openLotIn,
  orderImages,
  orderLots,
  orderWindows,
  placeBid,
  readImage,
  removeBid,
  reopenLot,
  requireAuction,
  requireLot,
  requireWindow,
  reverseLot,
  sellLot,
  setTarget,
  settleLot,
  startLot,
  unsellLot,
  updateAuction,
  updateLot,
  updateWindow,
  WINDOW_KINDS,
  windowsOf,
  type AuctionInput,
  type AuctionRow,
  type BidRow,
  type LotInput,
  type LotKind,
  type LotRow,
  type Settlement,
  type WindowInput,
  type WindowKind,
  type WindowRow,
} from './auction.ts'
import { isAdmin, requireCaller, type Env } from './auth.ts'
import { balanceOf, ensureAccount } from './bets.ts'
import { config } from './config.ts'
import { db } from './db.ts'
import { bad, readBody, readText } from './feedRoutes.ts'
import { listGroupMembers } from './lldap.ts'
import { readLine, readTime } from './marketInput.ts'
import { findByMemberId, getMembers, listMembers, type PublicMember } from './members.ts'
import { pushTo, pushToAll, type PushMessage } from './push.ts'

// The auction at auksjon.tebonsma.no (src/auction.ts). Everything needs a member's login, except
// the pictures, which anyone with their random address can fetch, like TebBet's group pictures.
export const auctionRoutes = new Hono<Env>()

const MAX_AUCTION_TITLE = 80
const MAX_WINDOW_TITLE = 80
const MAX_LOT_TITLE = 120
const MAX_DESCRIPTION = 5000
const MAX_NOTE = 500
const MAX_IMAGE_BYTES = 1024 * 1024

auctionRoutes.use('/auksjon/*', requireCaller, bodyLimit({ maxSize: 64 * 1024 }))
// For the members of TEBONSMA, like TebBet, and for whoever runs the auction
auctionRoutes.use('/auksjon/*', async (c, next) => {
  const caller = c.get('caller')
  if (!caller.groups.includes(config.memberGroup) && !canManage(caller)) {
    throw new HTTPException(403, { message: 'Auksjonen er bare for medlemmer av TEBONSMA' })
  }
  await next()
})

const manager = (c: Context<Env>) => {
  const caller = c.get('caller')
  if (!canManage(caller)) throw new HTTPException(403, { message: 'Bare kjøpsmannen kan gjøre dette' })
  return caller.username
}

const admin = (c: Context<Env>) => {
  const caller = c.get('caller')
  if (!isAdmin(caller)) throw new HTTPException(403, { message: 'Bare en admin kan angre et oppgjør' })
  return caller.username
}

// The members as LLDAP has them, read again every 15 seconds at most
const MEMBERS_MS = 15_000
let memberSet: { at: number; usernames: Set<string> } | null = null

async function members() {
  if (!memberSet || Date.now() - memberSet.at > MEMBERS_MS) {
    memberSet = { at: Date.now(), usernames: new Set(await listGroupMembers(config.memberGroup)) }
  }
  return memberSet.usernames
}

// A member chosen on the site, by their public id
async function memberOf(raw: unknown) {
  const username = typeof raw === 'string' ? findByMemberId(raw) : null
  if (!username || !(await members()).has(username)) throw bad('Ukjent medlem')
  return username
}

const optionalMember = async (raw: unknown) => (raw === null || raw === undefined ? null : memberOf(raw))

// --- What the site gets ---

const imageUrl = (id: string) => `/auksjon-bilder/${id}`

interface View {
  manager: boolean
  members: Map<string, PublicMember>
  // The lots the caller has starred, and how many have starred each lot
  starred: Set<string>
  stars: Map<string, number>
}

const person = (view: View, username: string | null) => (username ? (view.members.get(username) ?? null) : null)

// Everyone a list of lots mentions, so their names and pictures can be looked up in one go
function peopleIn(lots: LotRow[], bids: Map<string, BidRow[]>) {
  const usernames = new Set<string>()
  for (const lot of lots) {
    for (const username of [lot.winner, lot.target, lot.fined]) if (username) usernames.add(username)
    for (const bid of bids.get(lot.id) ?? []) usernames.add(bid.username)
  }
  return usernames
}

async function viewFor(c: Context<Env>, lots: LotRow[], extra: string[] = []) {
  const bids = new Map(lots.map(lot => [lot.id, bidsOf(lot.id)]))
  const usernames = peopleIn(lots, bids)
  for (const username of extra) usernames.add(username)
  const caller = c.get('caller')
  const view: View = {
    manager: canManage(caller),
    members: await getMembers(usernames),
    starred: favouritesOf(caller.username),
    stars: favouriteCounts(),
  }
  return { view, bids }
}

function card(view: View, lot: LotRow, bids: BidRow[]) {
  const best = bestOf(lot, bids)
  const images = imagesOf(lot.id)
  return {
    id: lot.id,
    number: lot.number,
    windowId: lot.window_id,
    kind: lot.kind,
    title: lot.title,
    image: images[0] ? imageUrl(images[0]) : null,
    imageCount: images.length,
    status: lot.status,
    bids: bids.length,
    bidders: new Set(bids.map(bid => bid.username)).size,
    best: best ? { amount: best.amount, member: person(view, best.username) } : null,
    startPrice: lot.start_price,
    step: lot.step,
    // The minstepris itself is the kjøpsmann's; members only see whether the bids have reached it
    hasMinPrice: lot.min_price !== null,
    minReached: lot.min_price === null ? null : !!best && best.amount >= lot.min_price,
    winner: person(view, lot.winner),
    price: lot.price,
    target: person(view, lot.target),
    deadline: lot.deadline,
    publishAt: lot.publish_at,
    openedAt: lot.opened_at,
    closedAt: lot.closed_at,
    settledAt: lot.settled_at,
    refund: lot.refund,
    fine: lot.fine,
    fined: person(view, lot.fined),
    note: lot.note,
    favourite: view.starred.has(lot.id),
    favourites: view.stars.get(lot.id) ?? 0,
    ...(view.manager && { minPrice: lot.min_price }),
  }
}

async function detail(c: Context<Env>, lot: LotRow) {
  const excluded = excludedFrom(lot.id)
  const { view, bids } = await viewFor(c, [lot], excluded)
  const lotBids = bids.get(lot.id)!
  const window = requireWindow(lot.window_id)
  const auction = requireAuction(window.auction_id)
  return {
    ...card(view, lot, lotBids),
    description: lot.description,
    images: imagesOf(lot.id).map(id => ({ id, url: imageUrl(id) })),
    // Newest first, as on auksjonen.no
    history: lotBids
      .map(bid => ({ id: bid.id, member: person(view, bid.username), amount: bid.amount, at: bid.created_at }))
      .reverse(),
    excludedMe: excluded.includes(c.get('caller').username),
    window: { id: window.id, kind: window.kind, title: window.title, startsAt: window.starts_at },
    auction: { id: auction.id, title: auction.title },
    ...(view.manager && { excluded: excluded.map(username => person(view, username)).filter(Boolean) }),
  }
}

// What members may see of a lot: from its publish time. The kjøpsmann sees drafts too.
const visible = (view: { manager: boolean }, lot: LotRow) => view.manager || isPublished(lot)

function eventOf(auction: AuctionRow) {
  if (!auction.event_id) return null
  const row = db.prepare('SELECT post_id, title, starts_at FROM events WHERE post_id = ?').get(auction.event_id) as
    | { post_id: string; title: string; starts_at: string | null }
    | undefined
  return row ? { id: row.post_id, title: row.title, startsAt: row.starts_at } : null
}

// Every auction with its windows and the lots the caller can see, for the front page, the
// categories and the kjøpsmann's pages alike. There are never many.
auctionRoutes.get('/auksjon', async c => {
  const caller = c.get('caller')
  const auctions = listAuctions()
  const windows = new Map(auctions.map(auction => [auction.id, windowsOf(auction.id)]))
  const isManager = canManage(caller)
  const lots = new Map(
    [...windows.values()].flat().map(window => [window.id, lotsOf(window.id).filter(lot => visible({ manager: isManager }, lot))]),
  )
  const { view, bids } = await viewFor(c, [...lots.values()].flat(), [caller.username])
  if (caller.groups.includes(config.memberGroup)) ensureAccount(caller.username)
  return c.json({
    me: person(view, caller.username),
    balance: balanceOf(caller.username),
    canManage: view.manager,
    isAdmin: isAdmin(caller),
    suggestions: view.manager ? newSuggestions() : 0,
    auctions: auctions.map(auction => ({
      id: auction.id,
      title: auction.title,
      description: auction.description,
      event: eventOf(auction),
      createdAt: auction.created_at,
      changedAt: auction.changed_at,
      windows: windows.get(auction.id)!.map(window => ({
        id: window.id,
        kind: window.kind,
        title: window.title,
        startsAt: window.starts_at,
        lots: lots.get(window.id)!.map(lot => card(view, lot, bids.get(lot.id)!)),
      })),
    })),
  })
})

auctionRoutes.get('/auksjon/lots/:id', async c => {
  const lot = requireLot(c.req.param('id'))
  if (!visible({ manager: canManage(c.get('caller')) }, lot)) throw new HTTPException(404, { message: 'Finner ikke objektet' })
  return c.json(await detail(c, lot))
})

// What the live pages, the kjøpsmann's console and the big screen poll every couple of seconds:
// the lot that is on now, the last one that closed, the next ones up, and how it has gone so far
async function liveOf(c: Context<Env>, auction: AuctionRow) {
  const windows = windowsOf(auction.id)
  const lotsIn = new Map(windows.map(window => [window.id, lotsOf(window.id)]))
  const all = [...lotsIn.values()].flat()
  const open = openLotIn(auction.id) ?? null
  const closed = all
    .filter(lot => lot.closed_at && lot.status !== 'open' && lot.status !== 'ready')
    .sort((a, b) => b.closed_at!.localeCompare(a.closed_at!))
  const last = closed[0] ?? null
  // Only what members can see, also when the kjøpsmann is logged in on the big screen
  const next = all.filter(lot => lot.status === 'ready' && isPublished(lot)).slice(0, 6)
  const sold = all.filter(lot => lot.status === 'sold' || lot.status === 'done' || lot.status === 'failed')
  const recent = closed.slice(0, 5)
  // Sold but not marked yet, oldest first, for the big screen to keep an eye on
  const waiting = sold.filter(lot => lot.status === 'sold').sort((a, b) => a.closed_at!.localeCompare(b.closed_at!))

  // Who earned the most in the innsalg and spent the most in the utkjøp, sold lots that count
  const leader = (lots: LotRow[]) => {
    const sums = new Map<string, number>()
    for (const lot of lots) sums.set(lot.winner!, (sums.get(lot.winner!) ?? 0) + lot.price!)
    const [username, amount] = [...sums].sort((a, b) => b[1] - a[1])[0] ?? []
    return username ? { username, amount: amount! } : null
  }
  const innsalg = sold.filter(lot => lot.kind === 'innsalg' && lot.status !== 'failed')
  const utkjop = sold.filter(lot => lot.kind !== 'innsalg' && lot.status !== 'failed')
  const earner = leader(innsalg)
  const spender = leader(utkjop)
  const priciest = [...utkjop].sort((a, b) => b.price! - a.price!)[0] ?? null

  const shown = [...new Set([...(last ? [last] : []), ...next, ...recent, ...waiting, ...(priciest ? [priciest] : [])])]
  const extra = [earner?.username, spender?.username].filter((username): username is string => !!username)
  const { view, bids } = await viewFor(c, shown, extra)
  const cardOf = (lot: LotRow) => card(view, lot, bids.get(lot.id)!)
  const sum = (lots: LotRow[]) => lots.reduce((total, lot) => total + lot.price!, 0)

  return {
    changedAt: auction.changed_at,
    auction: { id: auction.id, title: auction.title },
    windows: windows.map(window => {
      const lots = lotsIn.get(window.id)!.filter(lot => isPublished(lot))
      return {
        id: window.id,
        kind: window.kind,
        title: window.title,
        startsAt: window.starts_at,
        lots: lots.length,
        left: lots.filter(lot => lot.status === 'ready').length,
        live: lots.some(lot => lot.status === 'open'),
      }
    }),
    open: open ? await detail(c, open) : null,
    last: last ? cardOf(last) : null,
    next: next.map(cardOf),
    stats: {
      sold: sold.length,
      done: sold.filter(lot => lot.status === 'done').length,
      failed: sold.filter(lot => lot.status === 'failed').length,
      waiting: sold.filter(lot => lot.status === 'sold').length,
      unsold: all.filter(lot => lot.status === 'unsold').length,
      upcoming: all.filter(lot => lot.status === 'ready' && isPublished(lot)).length,
      innsalgCoins: sum(innsalg),
      utkjopCoins: sum(utkjop),
      earner: earner ? { member: person(view, earner.username), amount: earner.amount } : null,
      spender: spender ? { member: person(view, spender.username), amount: spender.amount } : null,
      priciest: priciest ? cardOf(priciest) : null,
      recent: recent.map(cardOf),
      waitingLots: waiting.map(cardOf),
    },
  }
}

auctionRoutes.get('/auksjon/auctions/:id/live', async c => c.json(await liveOf(c, requireAuction(c.req.param('id')))))

// The same for whatever is going on now, for the big screen at one fixed address: the auction with
// a lot under the hammer, or else the one that changed last
auctionRoutes.get('/auksjon/live', async c => {
  const auctions = listAuctions()
  const current =
    auctions.find(auction => openLotIn(auction.id)) ?? [...auctions].sort((a, b) => b.changed_at.localeCompare(a.changed_at))[0]
  return c.json(current ? await liveOf(c, current) : null)
})

// The caller's own lots: what they won, what they must do, and fines
auctionRoutes.get('/auksjon/me', async c => {
  const { username } = c.get('caller')
  const rows = db
    .prepare(
      `SELECT * FROM auction_lots WHERE winner = ? OR target = ? OR fined = ?
       ORDER BY COALESCE(settled_at, closed_at, created_at) DESC`,
    )
    .all(username, username, username) as unknown as LotRow[]
  const isManager = canManage(c.get('caller'))
  const starred = [...favouritesOf(username)]
    .map(id => requireLot(id))
    .filter(lot => visible({ manager: isManager }, lot))
    .sort((a, b) => a.number - b.number)
  const { view, bids } = await viewFor(c, [...rows, ...starred], [username])
  ensureAccount(username)
  return c.json({
    me: person(view, username),
    balance: balanceOf(username),
    favourites: starred.map(lot => card(view, lot, bids.get(lot.id)!)),
    lots: rows
      .filter(lot => lot.status === 'sold' || lot.status === 'done' || lot.status === 'failed')
      .map(lot => ({ ...card(view, lot, bids.get(lot.id)!), auction: requireAuction(auctionOfLot(lot)).title })),
  })
})

// --- For the kjøpsmann ---

// The members to log bids for and pick from, with what each has in TebBet
auctionRoutes.get('/auksjon/members', async c => {
  manager(c)
  const list = await listMembers('')
  return c.json(
    list.map(member => {
      const username = findByMemberId(member.id)!
      ensureAccount(username)
      return { ...member, balance: balanceOf(username) }
    }),
  )
})

// Events in the calendar an auction can belong to: from two months back
auctionRoutes.get('/auksjon/events', c => {
  manager(c)
  const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
  const rows = db
    .prepare('SELECT post_id, title, starts_at FROM events WHERE starts_at IS NULL OR starts_at >= ? ORDER BY starts_at')
    .all(since) as { post_id: string; title: string; starts_at: string | null }[]
  return c.json(rows.map(row => ({ id: row.post_id, title: row.title, startsAt: row.starts_at })))
})

function readAuction(body: Record<string, unknown>, partial: boolean): Partial<AuctionInput> {
  const input: Partial<AuctionInput> = {}
  if (!partial || body.title !== undefined) {
    input.title = readLine(body.title, 'Navnet', MAX_AUCTION_TITLE)
    if (!input.title) throw bad('Gi auksjonen et navn')
  }
  if (!partial || body.description !== undefined) input.description = readText(body.description ?? '', 'Beskrivelsen', MAX_DESCRIPTION)
  if (!partial || body.eventId !== undefined) {
    const eventId = body.eventId ?? null
    if (eventId !== null && (typeof eventId !== 'string' || !db.prepare('SELECT 1 FROM events WHERE post_id = ?').get(eventId))) {
      throw bad('Finner ikke arrangementet')
    }
    input.eventId = eventId as string | null
  }
  return input
}

function readWindow(body: Record<string, unknown>, partial: boolean): Partial<WindowInput> {
  const input: Partial<WindowInput> = {}
  if (!partial) {
    if (!WINDOW_KINDS.includes(body.kind as WindowKind)) throw bad('Velg innsalg eller utkjøp')
    input.kind = body.kind as WindowKind
  }
  if (!partial || body.title !== undefined) {
    input.title = readLine(body.title, 'Navnet', MAX_WINDOW_TITLE)
    if (!input.title) throw bad('Gi vinduet et navn')
  }
  if (!partial || body.startsAt !== undefined) input.startsAt = body.startsAt == null ? null : readTime(body.startsAt)
  return input
}

function readCoins(raw: unknown, what: string, least = 0) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < least || raw > MAX_PRICE) {
    throw bad(`${what} må være et helt tall fra ${least} til ${MAX_PRICE} ₮`)
  }
  return raw
}

async function readLot(body: Record<string, unknown>, partial: boolean): Promise<Partial<LotInput>> {
  const input: Partial<LotInput> = {}
  const has = (key: string) => !partial || body[key] !== undefined
  if (has('kind')) {
    if (!LOT_KINDS.includes(body.kind as LotKind)) throw bad('Velg hva slags objekt det er')
    input.kind = body.kind as LotKind
  }
  if (has('title')) {
    input.title = readLine(body.title, 'Tittelen', MAX_LOT_TITLE)
    if (!input.title) throw bad('Gi objektet en tittel')
  }
  if (has('description')) input.description = readText(body.description ?? '', 'Beskrivelsen', MAX_DESCRIPTION)
  if (has('startPrice')) input.startPrice = body.startPrice == null ? null : readCoins(body.startPrice, 'Startprisen')
  if (has('minPrice')) input.minPrice = body.minPrice == null ? null : readCoins(body.minPrice, 'Minsteprisen', 1)
  if (has('step')) input.step = body.step == null ? DEFAULT_STEP : readCoins(body.step, 'Minste budendring', 1)
  if (has('target')) input.target = await optionalMember(body.target)
  if (has('deadline')) input.deadline = body.deadline == null ? null : readTime(body.deadline)
  if (has('publishAt')) input.publishAt = body.publishAt == null ? null : readTime(body.publishAt)
  if (has('excluded')) {
    const raw = body.excluded ?? []
    if (!Array.isArray(raw) || raw.length > 100) throw bad('Ugyldig liste over medlemmer')
    input.excluded = await Promise.all(raw.map(memberOf))
  }
  return input
}

auctionRoutes.post('/auksjon/auctions', async c => {
  const by = manager(c)
  const id = createAuction(readAuction(await readBody(c), false) as AuctionInput, by)
  return c.json({ id }, 201)
})

auctionRoutes.patch('/auksjon/auctions/:id', async c => {
  manager(c)
  updateAuction(c.req.param('id'), readAuction(await readBody(c), true))
  return c.json({ ok: true })
})

auctionRoutes.delete('/auksjon/auctions/:id', c => {
  manager(c)
  deleteAuction(c.req.param('id'))
  return c.json({ ok: true })
})

const readIds = (raw: unknown) => {
  if (!Array.isArray(raw) || raw.length > 500 || raw.some(id => typeof id !== 'string')) throw bad('Ugyldig rekkefølge')
  return raw as string[]
}

auctionRoutes.put('/auksjon/auctions/:id/order', async c => {
  manager(c)
  orderWindows(c.req.param('id'), readIds((await readBody(c)).ids))
  return c.json({ ok: true })
})

auctionRoutes.post('/auksjon/auctions/:id/windows', async c => {
  manager(c)
  const id = createWindow(c.req.param('id'), readWindow(await readBody(c), false) as WindowInput)
  return c.json({ id }, 201)
})

auctionRoutes.patch('/auksjon/windows/:id', async c => {
  manager(c)
  updateWindow(c.req.param('id'), readWindow(await readBody(c), true))
  return c.json({ ok: true })
})

auctionRoutes.delete('/auksjon/windows/:id', c => {
  manager(c)
  deleteWindow(c.req.param('id'))
  return c.json({ ok: true })
})

auctionRoutes.put('/auksjon/windows/:id/order', async c => {
  manager(c)
  orderLots(c.req.param('id'), readIds((await readBody(c)).ids))
  return c.json({ ok: true })
})

auctionRoutes.post('/auksjon/windows/:id/lots', async c => {
  const by = manager(c)
  const window = requireWindow(c.req.param('id'))
  const body = await readBody(c)
  const input = await readLot({ excluded: [], step: DEFAULT_STEP, ...body, kind: body.kind ?? (window.kind === 'innsalg' ? 'innsalg' : undefined) }, false)
  const suggestion = typeof body.suggestionId === 'string' ? suggestionRow(body.suggestionId) : undefined
  const id = createLot(window.id, input as LotInput, by)
  // Made from a member's suggestion: it is used now
  if (suggestion) handleSuggestion(suggestion.id, 'used', by, id)
  return c.json(await detail(c, requireLot(id)), 201)
})

auctionRoutes.patch('/auksjon/lots/:id', async c => {
  const by = manager(c)
  const id = c.req.param('id')
  updateLot(id, await readLot(await readBody(c), true), by)
  return c.json(await detail(c, requireLot(id)))
})

auctionRoutes.delete('/auksjon/lots/:id', c => {
  manager(c)
  deleteLot(c.req.param('id'))
  return c.json({ ok: true })
})

auctionRoutes.put('/auksjon/lots/:id/images/order', async c => {
  manager(c)
  orderImages(c.req.param('id'), readIds((await readBody(c)).ids))
  return c.json({ ok: true })
})

auctionRoutes.delete('/auksjon/lots/:id/images/:imageId', c => {
  manager(c)
  deleteImage(c.req.param('id'), c.req.param('imageId'))
  return c.json({ ok: true })
})

// --- Pushes ---

const push = (usernames: (string | null)[], message: PushMessage) =>
  pushTo('auksjon', [...new Set(usernames.filter((username): username is string => !!username))], message)

const lotUrl = (lot: LotRow) => `/objekt/${lot.id}`

async function nameOf(username: string) {
  return (await getMembers([username])).get(username)?.name ?? 'Et medlem'
}

async function pushSold(lot: LotRow) {
  const winner = lot.winner!
  if (lot.kind === 'innsalg') {
    push([winner], {
      title: 'Du vant innsalget',
      body: `«${lot.title}» er din for ${lot.price} ₮. Du får myntene når kjøpsmannen har markert den som utført.`,
      url: lotUrl(lot),
      tag: `objekt-${lot.id}`,
    })
    return
  }
  push([winner], {
    title: 'Du vant utkjøpet',
    body: `«${lot.title}» for ${lot.price} ₮. Myntene er holdt av til kjøpsmannen har markert det som utført.`,
    url: lotUrl(lot),
    tag: `objekt-${lot.id}`,
  })
  if (lot.target && lot.target !== winner) await pushTarget(lot)
}

async function pushTarget(lot: LotRow) {
  push([lot.target], {
    title: 'Du må gjøre noe',
    body: `${await nameOf(lot.winner!)} kjøpte «${lot.title}» for ${lot.price} ₮, og det er du som skal gjøre det.`,
    url: lotUrl(lot),
    tag: `objekt-${lot.id}-gjor`,
  })
}

function pushSettled(lot: LotRow) {
  const tag = `objekt-${lot.id}`
  const url = lotUrl(lot)
  const winner = lot.winner!
  if (lot.status === 'done') {
    push([winner], {
      title: 'Utført',
      body:
        lot.kind === 'innsalg'
          ? `«${lot.title}»: ${lot.price} ₮ er lagt til saldoen din.`
          : `«${lot.title}» er markert som utført, og de ${lot.price} myntene du hadde holdt av, er brukt.`,
      url,
      tag,
    })
    if (lot.target && lot.target !== winner) push([lot.target], { title: 'Utført', body: `«${lot.title}» er markert som utført.`, url, tag })
    return
  }
  const fine = lot.fine ? ` Bot: ${lot.fine} ₮.` : ''
  push([winner], {
    title: 'Ikke utført',
    body:
      lot.kind === 'innsalg'
        ? `«${lot.title}» ble ikke utført, så den betaler ingenting.${lot.fined === winner ? fine : ''}`
        : `«${lot.title}» ble ikke utført. Du fikk ${lot.refund ?? 0} ₮ tilbake.${lot.fined === winner ? fine : ''}`,
    url,
    tag,
  })
  if (lot.fined && lot.fined !== winner) {
    push([lot.fined], { title: 'Bot', body: `Du fikk ${lot.fine} ₮ i bot for «${lot.title}».`, url, tag: `${tag}-bot` })
  }
}

function pushWindowStarted(by: string, auction: AuctionRow, window: WindowRow, lot: LotRow) {
  pushToAll('auksjon', by, {
    title: window.kind === 'innsalg' ? 'Innsalget er i gang' : 'Utkjøpet er i gang',
    body: `${auction.title}, ${window.title}. Først ut: «${lot.title}».`,
    url: `/live/${auction.id}`,
    tag: `vindu-${window.id}`,
  })
}

// --- Running the live auction ---

auctionRoutes.post('/auksjon/lots/:id/start', async c => {
  const by = manager(c)
  const { lot, window, firstInWindow } = startLot(c.req.param('id'), by)
  // The first lot of a window is in the push to everyone, so those who starred it get no second one
  if (firstInWindow) pushWindowStarted(by, requireAuction(window.auction_id), window, lot)
  else {
    push(
      starredBy(lot.id).filter(username => username !== by),
      { title: 'Favoritten din er i gang', body: `«${lot.title}» er under hammeren nå.`, url: `/live/${window.auction_id}`, tag: `objekt-${lot.id}-start` },
    )
  }
  return c.json(await detail(c, lot))
})

auctionRoutes.post('/auksjon/lots/:id/bids', async c => {
  const by = manager(c)
  const id = c.req.param('id')
  const body = await readBody(c)
  const username = await memberOf(body.member)
  const amount = readCoins(body.amount, 'Budet')
  placeBid(id, username, amount, by, { name: await nameOf(username) })
  return c.json(await detail(c, requireLot(id)), 201)
})

auctionRoutes.delete('/auksjon/bids/:id', async c => {
  const by = manager(c)
  const bid = db.prepare('SELECT lot_id FROM auction_bids WHERE id = ?').get(c.req.param('id')) as { lot_id: string } | undefined
  removeBid(c.req.param('id'), by)
  return c.json(bid ? await detail(c, requireLot(bid.lot_id)) : { ok: true })
})

auctionRoutes.post('/auksjon/lots/:id/sell', async c => {
  const by = manager(c)
  const id = c.req.param('id')
  const target = await optionalMember((await readBody(c)).target)
  const best = bestOf(requireLot(id), bidsOf(id))
  const lot = sellLot(id, by, { target, winnerName: best ? await nameOf(best.username) : '' })
  await pushSold(lot)
  return c.json(await detail(c, lot))
})

auctionRoutes.post('/auksjon/lots/:id/unsold', async c => {
  const by = manager(c)
  unsellLot(c.req.param('id'), by)
  return c.json(await detail(c, requireLot(c.req.param('id'))))
})

auctionRoutes.post('/auksjon/lots/:id/reopen', async c => {
  const by = manager(c)
  reopenLot(c.req.param('id'), by)
  return c.json(await detail(c, requireLot(c.req.param('id'))))
})

auctionRoutes.put('/auksjon/lots/:id/target', async c => {
  const by = manager(c)
  const id = c.req.param('id')
  const target = await optionalMember((await readBody(c)).target)
  setTarget(id, target, by)
  const lot = requireLot(id)
  if (target && target !== lot.winner) await pushTarget(lot)
  return c.json(await detail(c, lot))
})

auctionRoutes.post('/auksjon/lots/:id/settle', async c => {
  const by = manager(c)
  const body = await readBody(c)
  if (body.outcome !== 'done' && body.outcome !== 'failed') throw bad('Velg utført eller ikke utført')
  const settlement: Settlement = {
    outcome: body.outcome,
    ...(body.refund != null && { refund: readCoins(body.refund, 'Tilbakebetalingen') }),
    ...(body.fine != null && { fine: readCoins(body.fine, 'Boten') }),
    ...(body.fined != null && { fined: await memberOf(body.fined) }),
    note: body.note == null ? null : readText(body.note, 'Notatet', MAX_NOTE) || null,
  }
  const lot = settleLot(c.req.param('id'), by, settlement)
  pushSettled(lot)
  return c.json(await detail(c, lot))
})

auctionRoutes.post('/auksjon/lots/:id/reverse', async c => {
  const by = admin(c)
  reverseLot(c.req.param('id'), by)
  return c.json(await detail(c, requireLot(c.req.param('id'))))
})

// --- Pictures ---

auctionRoutes.get('/auksjon-bilder/:id', c => {
  const image = readImage(c.req.param('id'))
  if (!image) throw new HTTPException(404, { message: 'Finner ikke bildet' })
  return c.body(Buffer.from(image), 200, {
    'Content-Type': 'image/jpeg',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=31536000, immutable',
  })
})

// As JPEG, which the site makes smaller first
auctionRoutes.post('/auksjon-bilder/lots/:id', requireCaller, bodyLimit({ maxSize: 2 * MAX_IMAGE_BYTES }), async c => {
  manager(c)
  const { image } = await readBody(c)
  if (typeof image !== 'string') throw bad('Mangler bilde')
  const bytes = Buffer.from(image, 'base64')
  if (!(bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw bad('Bildet må være JPEG')
  if (bytes.length > MAX_IMAGE_BYTES) throw new HTTPException(413, { message: 'Bildet er for stort' })
  const lot = requireLot(c.req.param('id'))
  const id = addImage(lot.id, bytes)
  return c.json({ id, url: imageUrl(id) }, 201)
})

// --- Favourites ---

auctionRoutes.put('/auksjon/lots/:id/favourite', async c => {
  const lot = requireLot(c.req.param('id'))
  if (!visible({ manager: canManage(c.get('caller')) }, lot)) throw new HTTPException(404, { message: 'Finner ikke objektet' })
  setFavourite(lot.id, c.get('caller').username, true)
  return c.json(await detail(c, lot))
})

auctionRoutes.delete('/auksjon/lots/:id/favourite', async c => {
  const lot = requireLot(c.req.param('id'))
  setFavourite(lot.id, c.get('caller').username, false)
  return c.json(await detail(c, lot))
})

// --- Suggestions from the members ---

const MAX_SUGGESTION_TITLE = 120
const MAX_SUGGESTION_TEXT = 1000

async function suggestions(c: Context<Env>, rows: SuggestionRow[]) {
  const members = await getMembers(rows.map(row => row.username))
  return rows.map(row => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    status: row.status,
    lotId: row.lot_id,
    member: members.get(row.username) ?? null,
    createdAt: row.created_at,
  }))
}

// The kjøpsmann sees every one waiting and the last ones handled; a member sees their own
auctionRoutes.get('/auksjon/suggestions', async c => {
  const caller = c.get('caller')
  return c.json(await suggestions(c, listSuggestions(canManage(caller) ? null : caller.username)))
})

auctionRoutes.post('/auksjon/suggestions', async c => {
  const body = await readBody(c)
  if (!WINDOW_KINDS.includes(body.kind as WindowKind)) throw bad('Velg innsalg eller utkjøp')
  const title = readLine(body.title, 'Tittelen', MAX_SUGGESTION_TITLE)
  if (!title) throw bad('Skriv hva utfordringen er')
  const description = readText(body.description ?? '', 'Beskrivelsen', MAX_SUGGESTION_TEXT)
  const id = suggest(c.get('caller').username, { kind: body.kind as WindowKind, title, description })
  return c.json(await suggestions(c, [suggestionRow(id)!]).then(list => list[0]), 201)
})

auctionRoutes.delete('/auksjon/suggestions/:id', c => {
  withdrawSuggestion(c.req.param('id'), c.get('caller').username)
  return c.json({ ok: true })
})

// The kjøpsmann puts one aside, or takes it back to the list
auctionRoutes.post('/auksjon/suggestions/:id/dismiss', c => {
  handleSuggestion(c.req.param('id'), 'dismissed', manager(c))
  return c.json({ ok: true })
})

auctionRoutes.post('/auksjon/suggestions/:id/restore', c => {
  handleSuggestion(c.req.param('id'), 'new', manager(c))
  return c.json({ ok: true })
})

// --- Import ---

const MAX_IMPORT = 50

// Many lots at once, as JSON: what the kjøpsmann pastes in, often made in a chat with Claude.
// Members are named as they are called on the sites («Johan»), or by their public id. Either
// every lot goes in or none does.
auctionRoutes.post('/auksjon/windows/:id/import', async c => {
  const by = manager(c)
  const window = requireWindow(c.req.param('id'))
  const body = await readBody(c)
  const raw = body.lots
  if (!Array.isArray(raw) || raw.length === 0) throw bad('Fant ingen objekter å importere')
  if (raw.length > MAX_IMPORT) throw bad(`Du kan importere opptil ${MAX_IMPORT} objekter om gangen`)
  const publishAt = body.publishAt == null ? null : readTime(body.publishAt)

  const byName = new Map((await listMembers('')).map(member => [member.name.toLocaleLowerCase('nb'), member.id]))
  const known = new Set(byName.values())
  const memberId = (name: unknown, i: number) => {
    if (typeof name !== 'string') throw bad(`Objekt ${i + 1}: ugyldig medlem`)
    const id = known.has(name) ? name : byName.get(name.trim().toLocaleLowerCase('nb'))
    if (!id) throw bad(`Objekt ${i + 1}: fant ikke medlemmet «${name}»`)
    return id
  }

  const inputs: LotInput[] = []
  for (const [i, entry] of raw.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw bad(`Objekt ${i + 1}: ugyldig`)
    const lot = entry as Record<string, unknown>
    const named: Record<string, unknown> = {
      ...lot,
      target: lot.target == null ? null : memberId(lot.target, i),
      excluded: Array.isArray(lot.excluded) ? lot.excluded.map(name => memberId(name, i)) : [],
    }
    try {
      const input = (await readLot(
        {
          description: '',
          step: DEFAULT_STEP,
          minPrice: null,
          startPrice: null,
          deadline: null,
          publishAt,
          ...named,
          kind: named.kind ?? (window.kind === 'innsalg' ? 'innsalg' : undefined),
        },
        false,
      )) as LotInput
      checkLot(window, input)
      inputs.push(input)
    } catch (err) {
      if (err instanceof HTTPException) throw bad(`Objekt ${i + 1}: ${err.message}`)
      throw err
    }
  }
  const ids = inputs.map(input => createLot(window.id, input, by))
  return c.json({ created: ids.length, ids }, 201)
})
