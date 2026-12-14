import { settleMarket, voidMarket } from '../bets.ts'
import { db } from '../db.ts'
import { BOT } from './bot.ts'
import { judgeClaude, planClaude } from './claude.ts'
import type { Rule } from './rules.ts'

// TebBet's bot: has Claude make markets on the news, and decides every market that has a rule
// once the answer is in.

const ROUND_MS = 10 * 60 * 1000

interface OpenRow {
  id: string
  kind: string
  rule: string
}

// Decides one market if Claude finds the answer: now, when an admin asks, whatever the wait
async function decideMarket(market: OpenRow, now = false) {
  const verdict = await judgeClaude(market.id, JSON.parse(market.rule) as Rule, now)
  if (!verdict) return false
  const finding = { note: verdict.note, url: verdict.url }
  const outcomeAt = (position: number) =>
    (db.prepare('SELECT id FROM bet_outcomes WHERE market_id = ? AND position = ?').get(market.id, position) as { id: string }).id
  if ('void' in verdict) voidMarket(BOT, market.id, finding)
  else if ('value' in verdict) settleMarket(BOT, market.id, { value: verdict.value }, finding)
  else if ('outcomes' in verdict) settleMarket(BOT, market.id, { outcomeIds: verdict.outcomes.map(outcomeAt) }, finding)
  else {
    const outcome = outcomeAt(verdict.outcome)
    settleMarket(BOT, market.id, market.kind === 'multi' ? { outcomeIds: [outcome] } : { outcomeId: outcome }, finding)
  }
  return true
}

// Every market the bot can decide that has closed: the ones whose answer is in are decided
export async function decideAll() {
  const open = db
    .prepare("SELECT id, kind, rule FROM bet_markets WHERE status = 'open' AND rule IS NOT NULL AND closes_at <= ?")
    .all(new Date().toISOString()) as unknown as OpenRow[]
  for (const market of open) {
    try {
      await decideMarket(market)
    } catch (err) {
      console.error(`bot: could not decide market ${market.id}:`, err)
    }
  }
}

// Markets the bot is looking at now because an admin asked, so the page can say so. Looking can
// take a minute or two, longer than a request may last, so it goes on after the answer.
const checking = new Set<string>()
export const isChecking = (marketId: string) => checking.has(marketId)

export function checkNow(marketId: string) {
  const market = db
    .prepare("SELECT id, kind, rule FROM bet_markets WHERE id = ? AND status = 'open' AND rule IS NOT NULL")
    .get(marketId) as OpenRow | undefined
  if (!market || checking.has(marketId)) return
  checking.add(marketId)
  decideMarket(market, true)
    .catch(err => console.error(`bot: could not decide market ${marketId}:`, err))
    .finally(() => checking.delete(marketId))
}

let running = false

export async function runBots() {
  if (running) return
  running = true
  try {
    for (const [what, step] of [
      ['plan with Claude', () => planClaude()],
      ['decide markets', decideAll],
    ] as const) {
      try {
        await step()
      } catch (err) {
        console.error(`bot: could not ${what}:`, err)
      }
    }
  } finally {
    running = false
  }
}

// BOTS=off leaves the bot out, as in local development unless asked for
export function startBots() {
  if (process.env.BOTS === 'off') return
  setTimeout(() => void runBots(), 20_000)
  setInterval(() => void runBots(), ROUND_MS)
  console.log('bot: started')
}
