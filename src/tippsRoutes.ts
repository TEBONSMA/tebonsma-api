import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { requireCaller, type Env } from './auth.ts'
import { balanceOf, ensureAccount } from './bets.ts'
import { config } from './config.ts'
import { bad, readBody, readText } from './feedRoutes.ts'
import { listGroupMembers } from './lldap.ts'
import { findByMemberId, getMembers, listMembers, type PublicMember } from './members.ts'
import { pushTo } from './push.ts'
import {
  chatsOf,
  declineRequest,
  markRead,
  MAX_TEXT,
  MAX_TRANSFER,
  payRequest,
  readAmount,
  requestCoins,
  sendCoins,
  sendMessage,
  statusOf,
  threadOf,
  waitingFor,
  withdrawRequest,
  type ItemRow,
} from './tipps.ts'

// Tipps at tipps.tebonsma.no (src/tipps.ts). For the members of TEBONSMA, who are each other's
// contacts; everything needs a login.
export const tippsRoutes = new Hono<Env>()

tippsRoutes.use('/tipps/*', requireCaller, bodyLimit({ maxSize: 16 * 1024 }))
tippsRoutes.use('/tipps', requireCaller)
const membersOnly = async (c: Context<Env>, next: () => Promise<void>) => {
  if (!c.get('caller').groups.includes(config.memberGroup)) throw new HTTPException(403, { message: 'Tipps er bare for medlemmer av TEBONSMA' })
  await next()
}
tippsRoutes.use('/tipps/*', membersOnly)
tippsRoutes.use('/tipps', membersOnly)

// The members as LLDAP has them, read again every 15 seconds at most
const MEMBERS_MS = 15_000
let memberSet: { at: number; usernames: Set<string> } | null = null

async function members() {
  if (!memberSet || Date.now() - memberSet.at > MEMBERS_MS) {
    memberSet = { at: Date.now(), usernames: new Set(await listGroupMembers(config.memberGroup)) }
  }
  return memberSet.usernames
}

// The other member in a chat, by their public id
async function contact(c: Context<Env>) {
  const username = findByMemberId(c.req.param('id') ?? '')
  if (!username || !(await members()).has(username)) throw new HTTPException(404, { message: 'Finner ikke medlemmet' })
  if (username === c.get('caller').username) throw bad('Du kan ikke sende til deg selv')
  return username
}

const readMessage = (raw: unknown) => readText(raw ?? '', 'Meldingen', MAX_TEXT)

// An item as the caller sees it: mine is what they sent, wrote or asked for
function itemFor(me: string, item: ItemRow) {
  return {
    id: item.id,
    kind: item.kind,
    mine: item.from_user === me,
    amount: item.amount,
    text: item.text,
    status: statusOf(item),
    createdAt: item.created_at,
    answeredAt: item.answered_at,
    expiresAt: item.expires_at,
  }
}

// The front page: the caller's balance, every other member as a contact with the last thing in
// their chat, and the requests waiting for an answer
tippsRoutes.get('/tipps', async c => {
  const me = c.get('caller').username
  ensureAccount(me)
  const list = await listMembers(me)
  const { last, unread } = chatsOf(me)
  const people = await getMembers([me])
  const contacts = list.map(member => {
    const username = findByMemberId(member.id)!
    const item = last.get(username)
    return { member, last: item ? itemFor(me, item) : null, unread: unread.get(username) ?? 0 }
  })
  // The latest chats first, then everyone else by name
  contacts.sort((a, b) => (b.last?.createdAt ?? '').localeCompare(a.last?.createdAt ?? '') || a.member.name.localeCompare(b.member.name, 'nb'))
  const byUsername = new Map(list.map(member => [findByMemberId(member.id)!, member]))
  return c.json({
    me: people.get(me) ?? null,
    balance: balanceOf(me),
    maxTransfer: MAX_TRANSFER,
    contacts,
    waiting: waitingFor(me).map(item => ({ ...itemFor(me, item), member: byUsername.get(item.from_user) ?? null })),
  })
})

async function chat(c: Context<Env>, other: string) {
  const me = c.get('caller').username
  const people = await getMembers([other])
  return {
    member: people.get(other) as PublicMember,
    balance: balanceOf(me),
    items: threadOf(me, other).map(item => itemFor(me, item)),
  }
}

tippsRoutes.get('/tipps/chat/:id', async c => c.json(await chat(c, await contact(c))))

tippsRoutes.post('/tipps/chat/:id/read', async c => {
  markRead(c.get('caller').username, await contact(c))
  return c.json({ ok: true })
})

// --- Pushes, to the other member's phone ---

const coins = (n: number) => `${n.toLocaleString('nb-NO')} ₮`

async function tell(c: Context<Env>, to: string, title: (name: string) => string, body: string) {
  const me = c.get('caller').username
  const people = await getMembers([me])
  const sender = people.get(me)
  pushTo('tipps', [to], {
    title: title(sender?.name ?? 'Et medlem'),
    body,
    url: sender ? `/chat/${sender.id}` : '/',
    tag: `tipps-${sender?.id ?? me}`,
  })
}

tippsRoutes.post('/tipps/chat/:id/messages', async c => {
  const other = await contact(c)
  const text = readMessage((await readBody(c)).text)
  sendMessage(c.get('caller').username, other, text)
  await tell(c, other, name => name, text)
  return c.json(await chat(c, other), 201)
})

tippsRoutes.post('/tipps/chat/:id/payments', async c => {
  const other = await contact(c)
  const body = await readBody(c)
  const amount = readAmount(body.amount)
  const text = readMessage(body.text)
  sendCoins(c.get('caller').username, other, amount, text)
  await tell(c, other, name => `${name} sendte deg ${coins(amount)}`, text || 'Uten melding')
  return c.json(await chat(c, other), 201)
})

tippsRoutes.post('/tipps/chat/:id/requests', async c => {
  const other = await contact(c)
  const body = await readBody(c)
  const amount = readAmount(body.amount)
  const text = readMessage(body.text)
  requestCoins(c.get('caller').username, other, amount, text)
  await tell(c, other, name => `${name} ber om ${coins(amount)}`, text || 'Uten melding')
  return c.json(await chat(c, other), 201)
})

// Answering a request, or taking one's own back. The answer is the chat it is in.
async function answered(c: Context<Env>, item: ItemRow) {
  const me = c.get('caller').username
  return c.json(await chat(c, item.from_user === me ? item.to_user : item.from_user))
}

tippsRoutes.post('/tipps/requests/:itemId/pay', async c => {
  const item = payRequest(c.req.param('itemId'), c.get('caller').username)
  await tell(c, item.from_user, name => `${name} betalte ${coins(item.amount!)}`, item.text || 'Forespørselen din er betalt')
  return answered(c, item)
})

tippsRoutes.post('/tipps/requests/:itemId/decline', async c => {
  const item = declineRequest(c.req.param('itemId'), c.get('caller').username)
  await tell(c, item.from_user, name => `${name} avslo forespørselen`, `${coins(item.amount!)}${item.text ? `: ${item.text}` : ''}`)
  return answered(c, item)
})

tippsRoutes.post('/tipps/requests/:itemId/withdraw', async c => {
  const item = withdrawRequest(c.req.param('itemId'), c.get('caller').username)
  return answered(c, item)
})
