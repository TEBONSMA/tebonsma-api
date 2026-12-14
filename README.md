# tebonsma-api

Small HTTP API for tebonsma.no. It lets logged-in members view and edit their own account
in LLDAP (the site's `/konto` page), keeps the scoreboards for the site's games, runs
the news feed (`/feed`), is the backend of TebBet, the members' betting site at
bet.tebonsma.no, and is the back end of the webmail on the site (`/mail`).

## How it works

- **Who is calling:** clients send the access token from their OIDC login as
  `Authorization: Bearer <token>`. The API asks the provider's userinfo endpoint who the
  token belongs to (`preferred_username`) and caches the answer for 60 seconds.
- **What it changes:** that user's own entry in LLDAP, through LLDAP's GraphQL API, logged
  in as a service account. The account being changed always comes from the token, never
  from the request body.
- **What it won't change:** only display name, first and last name, and profile picture
  are editable. Email is left alone because it doubles as the mail login, and passwords
  are changed through the login provider.

| Method | Path | Does |
|---|---|---|
| GET | `/health` | Liveness check |
| GET | `/version` | The running commit, when deployed by `deploy/deploy.sh` |
| GET | `/me` | Own profile: username, email, names, avatar, groups |
| PATCH | `/me` | Update `displayName`, `firstName`, `lastName` |
| PUT | `/me/avatar` | Set profile picture, body `{ "image": "<base64 JPEG>" }`, max 512 KB |
| DELETE | `/me/avatar` | Remove profile picture |
| POST | `/games/:game/runs` | Start a game run, returns `{ "runId": "…" }` |
| POST | `/games/:game/scores` | Submit a finished run, body `{ "runId": "…", "score": 12 }` |
| GET | `/games/:game/leaderboard` | Top 5, plus the caller's own best and rank |

`:game` is the game's slug on the site: `flappy-teb`, `snake-teb` or `2048-teb`. The older
`/flappy/runs`, `/flappy/scores` and `/flappy/leaderboard` still work and mean `flappy-teb`.

### News feed

Members write posts with text, pictures, files and an optional poll, and choose for each
post whether everyone can see it or only logged-in members. The read endpoints work without
a login and then return only public posts; everything else needs a member's token.

| Method | Path | Does |
|---|---|---|
| GET | `/feed/posts?sort=&offset=&limit=` | A page of posts, pinned ones first. `sort` is `new`, `old`, `likes` or `comments` |
| GET | `/feed/posts/:id` | One post. `canEdit` is true for the author and, on events, `event.organizers` |
| POST | `/feed/posts` | Write a post: `{ body, visibility, attachmentIds, pollOptions }`. With `event: { title, location, startsAt, endsAt }` the post is an event, and every member is notified. An event's poll also needs `pollQuestion`, since its text describes the event |
| PATCH | `/feed/posts/:id` | Edit own post, or an event you organize: `{ body, visibility, attachmentIds }`, and `event` when it is one. `event.organizers` is a list of member ids to share editing with (only the author can change it) |
| DELETE | `/feed/posts/:id` | Delete own post (admins: any post) |
| PUT, DELETE | `/feed/posts/:id/like` | Like or unlike |
| GET | `/feed/posts/:id/likes` | Who liked it |
| PUT | `/feed/posts/:id/vote` | Vote in the poll: `{ optionId }`, or `null` to take the vote back |
| PUT, DELETE | `/feed/posts/:id/pin` | Pin to the top or unpin (admins) |
| POST | `/feed/posts/:id/report` | Report a post: `{ reason }` |
| GET | `/feed/reports` | Reported posts (admins) |
| DELETE | `/feed/posts/:id/reports` | Dismiss the reports on a post (admins) |
| GET | `/feed/posts/:id/comments` | Comments, oldest first; replies carry `parentId` |
| POST | `/feed/posts/:id/comments` | Comment: `{ body, parentId, attachmentIds }`, with up to 4 files |
| DELETE | `/feed/comments/:id` | Delete own comment (admins: any comment) |
| PUT, DELETE | `/feed/comments/:id/like` | Like or unlike a comment |
| GET | `/feed/comments/:id/likes` | Who liked the comment |
| POST | `/feed/attachments` | Upload a file (multipart field `file`, max 10 MB) to attach to a post or comment |
| GET | `/feed/attachments/:id` | The file. Needs a login unless its post is public |
| GET | `/members` | The members (the `MEMBER_GROUP` group) except the caller, to pick organizers and mail recipients from |
| GET | `/members/:id/avatar` | Profile picture of a feed author |
| GET | `/notifications` | Own notifications and the number of unread ones |
| POST | `/notifications/read` | Mark as read: `{ ids }`, or everything without `ids` |
| GET | `/events?from=&to=` | Events in the order they take place, the ones without a date last. Visitors get the public ones |
| PUT | `/events/:id/rsvp` | Answer a closed (`members`) event: `{ answer }` is `yes`, `maybe`, `no`, or `null` to take it back |
| GET | `/events/:id/rsvps` | Who answered what |
| POST | `/events/:id/announcements` | Message from an organizer (the author or a member they shared the event with) to every member: `{ body }` |
| POST | `/events/:id/poll` | The organizer adds a poll to an event that has none: `{ question, pollOptions }` |
| GET | `/calendar.ics` | The public events as an iCalendar feed for calendar apps to subscribe to |
| GET | `/calendar/:secret.ics` | A member's feed, with the closed events too. No login; the secret in the address is the key |
| GET | `/me/calendar` | Where the caller's own feed is: `{ path }`. Made the first time it is asked for |
| POST | `/me/calendar` | Give the caller's feed a new address, so the old one stops working |

- **Admins** are members of the `ADMIN_GROUP` group. Only they can pin posts and see
  reports, and they can delete other members' posts and comments.
- **Names and pictures** come from LLDAP and are copied to the database for up to ten
  minutes. Members are identified by a random id in the feed, never by username.
- **Notifications** are made when someone comments on your post or replies to your comment.
  A new event, and a message from its organizer, is a notification for every other member.
- **Events** are posts with a title, a place and a time, so they are seen, commented on,
  edited and deleted like any post. Only closed (`members`) events have sign-up, and it
  closes when the event is over. Whether an event is planned, on or done follows from its
  times and isn't stored.
- **Calendar feeds** hold the dated events from the last year on. Calendar apps fetch them
  again on their own (Google roughly once or twice a day), so changes follow. A member's
  feed is checked against LLDAP, and stops answering when the account is gone.
- **Files** are stored in the database. JPEG, PNG, GIF and WebP are shown as pictures;
  anything else is only offered as a download. An upload that isn't put in a post within a
  day is deleted. A poll can't be changed once the post is published.

### TebBet

Members bet TEB coins, which are only for fun, on things that may happen at an event. Every
member starts with 1 000 coins the first time they open TebBet and gets 100 more every Monday
(Norwegian time). Everything under `/bet` needs a login.

A **market** is a question: yes/no, two to ten named outcomes of which one comes true, two to
ten of which several can (multi, like who ends up on the cleaning crew; every right pick wins),
or over/under, where members pick a line on a count (like 4,5 beers) and bet over or under it. Markets on an event are run
(opened, closed, decided, called off, reopened) by the event's organizer and admins; the
organizer can turn betting off for an event (`event.betting` on the post), which hides it from
TebBet. Markets that aren't about an event are in **groups**, like "Andre spill" and
"Sponsorer", which admins make, rename and run; admins also set the order of events and groups
on the front page. Groups like "Sport" and "Politikk" are filled by the bot (below). Whoever opens a market can
keep members out of it, typically the one it is about: they see it but can't play on it, and
bets they placed before stand. They don't see its odds or how the coins on it are spread, on the
market or in anyone's bets. A **slip** is one bet:
a stake on one outcome (single), or on outcomes in several markets that must all happen
(combination, odds multiplied). Odds are locked when a slip is played. When a market is
decided, slips are paid at once; when it is called off, or its event deleted, stakes are paid
back, and in a combination it counts as odds 1,00. Reopening a decided market takes what it
paid back out again. A market nobody played on is removed a day after it closed; until then it
can get a new closing time.

| Method | Path | Does |
|---|---|---|
| GET | `/bet/me` | Own balance, coins in play, the next Monday, and `gifts`: rounds on the house left in Sponsorjakten and Fyllekjøring (`{ left, stake }` per game; every member gets ten at 25 coins in each, for their launch), and `play`: `{ blocked, nudge }` from Spillepause |
| GET | `/bet/limits` | Spillepause, own: each limit (`stake` by `day`, `week` and `month` in coins, `time` by `day` and `week` in minutes) as `{ limit, pending, used, resetsAt }`, with `used` in coins or seconds; the break (`pause`), `blocked` and `nudge` |
| PUT | `/bet/limits` | Set limits: `{ stake?: { day?, week?, month? }, time?: { day?, week? } }`, each a whole number or `null` for none. A stricter one holds at once, a looser one after 24 hours (`pending`) |
| POST | `/bet/limits/pause` | A break, `{ length: 'rest-of-day' \| '24h' \| '7d' \| '30d' }`. It can't be cut short |
| POST | `/bet/limits/nudge` | Not now, to the question about a limit: not asked again today |
| GET | `/bet/members/:id/limits` | A member's limits (`{ amount, pending }` by kind and period) and break (`pause`), for admins |
| DELETE | `/bet/members/:id/limits` | Takes away all of a member's limits and their break at once (admins). The member gets a push, and `/bet/limits` shows `reset: { by, at }` for 30 days |
| POST | `/bet/play` | The app saying the member is using it, every 30 seconds while it is open, in sight and touched in the last two minutes: `{ blocked }` |
| GET | `/bet/events` | Coming events and past ones that had markets, with the markets still open or decided the last day, current odds, and `summary` of all of them (`markets`, `decided`, `lastDecidedAt`, `staked`) |
| GET | `/bet/events/:id` | One event, every market on it and the latest bets |
| GET | `/bet/groups` | Every group with its markets still open or decided the last day and `summary`, as for events, and `front`: where admins have put events and groups on the front page (`event:<id>`, `group:<id>`) |
| GET | `/bet/groups/:id` | One group, every market in it and the latest bets (`/bet/other` is "Andre spill", for the site before groups) |
| POST, PATCH, DELETE | `/bet/groups`, `/bet/groups/:id` | Make a group (`{ title }`, its id comes from the title), rename it, or delete one that has never had markets and no bot fills (admins) |
| GET | `/tebbet/groups/:id/image` | A group's picture for its tile, open to anyone like a profile picture; its address in `image` carries a `?v=` that changes with it |
| PUT, DELETE | `/tebbet/groups/:id/image` | Put up a picture for a group (`{ image }`, base64 JPEG up to 1 MB) or take it down (admins) |
| PUT | `/bet/front` | The order of the front page from the top: `{ items: ['group:sport', 'event:<id>', …] }`. Events left out go by date among the other events, groups at the end |
| GET | `/bet/members` | The members (`MEMBER_GROUP`), to keep out of a market or add as its outcomes |
| POST | `/bet/events/:id/markets` | Open a market: `{ question, kind, outcomes: [{ label, odds }], closesAt, excluded }` |
| POST | `/bet/groups/:id/markets` | Open a market in a group (admins), same body |
| POST | `/bet/groups/:id/import` | Import up to 30 markets (admins), all checked before any is made: `{ markets: [{ …a new market, section }] }`. `excluded` may name members by their display name |
| GET | `/bet/bot/claude` | The bot with Claude (admins): `{ on, model, monthlyUsd, spentUsd }`, what it may spend and has spent this month |
| POST | `/bet/bot/claude/plan` | Has Claude make markets now rather than on its days (admins): `{ created, skipped }` |
| POST | `/bet/bot/decide` | Decides the bot's markets whose answer is in now, rather than at the bot's next round (admins) |
| PATCH | `/bet/markets/:id` | Change `question`, `closesAt` or `excluded` of an undecided market |
| POST | `/bet/events/:id/sections`, `/bet/groups/:id/sections` | Add a section heading: `{ title }` |
| PATCH, DELETE | `/bet/sections/:id` | Rename a section (`{ title }`), or remove it; its markets stay, under no section |
| PUT | `/bet/events/:id/layout`, `/bet/groups/:id/layout` | Order sections and markets: `{ groups: [{ sectionId, marketIds }] }`, `sectionId` null for no section |
| POST | `/bet/markets/:id/close` | Stop betting now |
| POST | `/bet/markets/:id/settle` | Decide it: `{ outcomeId }`, `{ outcomeIds }` (every outcome that came true, maybe none) for multi, or `{ value }` for over/under |
| POST | `/bet/markets/:id/void` | Call it off and pay the stakes back |
| POST | `/bet/markets/:id/reopen` | Take the decision back |
| DELETE | `/bet/markets/:id` | Remove a market nobody has played on |
| POST | `/bet/slips` | Play: `{ slips: [{ stake, selections }] }`, all or none. A selection is `{ outcomeId, odds }`, or `{ marketId, side, line, odds }` for over/under. A combination may also hold one place on the roulette table, `{ roulette: { type, number? }, odds }`: the wheel is spun as the slip is played, and a miss loses the slip at once |
| GET | `/bet/slips?status=open\|settled` | Own slips |
| GET | `/bet/ledger` | Own account statement |
| GET | `/bet/activity` | Everything played and decided on TebBet, the newest first: every slip, every market decided or called off (with everyone who played on it: their pick, odds, whether it came true and what their slip won or lost), every scratch card scratched to the end, every roulette spin, every blackjack hand played out and every round of Sponsorjakten and Fyllekjøring that is over (free ones left out). `?kind=` one or more of `slip`, `result`, `ticket`, `spin`, `hand` and `round`, comma-separated; `?before=` the `next` of the previous page for older |
| GET | `/bet/leaderboard` | Everyone who has played, by coins in hand plus coins in play. Equal totals share a `rank` (1, 1, 1, 4) |
| GET | `/bet/markets/:id` | One market on its own page: the market, where it is, how its odds moved (the market maker replayed from the opening, one point per bet; over/under as over and under its line), every bet on it with names, the number of players, the biggest payout, who decided it, and whether the bot is looking now. A member kept out of it gets no odds and no history |
| POST | `/bet/markets/:id/check` | Admins: the bot looks for the answer to a market it decides that has closed, now instead of at its next round. It goes on in the background, within the bot's monthly budget |
| GET | `/bet/news` | The markets that have opened since the member last looked, newest first, still open and not their own. Before the first look, the last week's |
| POST | `/bet/news/seen` | The member has looked |
| GET | `/bet/members/:id/stats` | A member's statistics: slips won and lost, hit rate, staked, paid and net, the biggest win and loss and the longest odds that came in (each with its market), the longest winning streak, where and on what kind of market they play most, each game of luck, and the balance at the end of each day |
| GET | `/bet/stats` | Everyone's: totals and what the bank kept, the most played markets, the games of luck, records with who set them, and lists per category. Only TebBet's own play counts |
| GET | `/bet/members/:id?status=open\|settled` | A member's page: place on the leaderboard, coins and slips (not their account statement), rounds on the house left in each casino game (`gifts`), and with `settled` the scratch cards they have finished and their casino games (`spins`, `hands`, `rounds`) |
| GET | `/bet/flaks` | The scratch cards (price, prizes and odds, rules) and own tickets not scratched to the end |
| GET | `/bet/flaks/done` | Own tickets scratched to the end |
| POST | `/bet/flaks/:game/buy` | Buy a ticket; its outcome is drawn now |
| POST | `/bet/flaks/:game/try` | A free ticket to try the game, with every field at once; nothing is kept, taken or paid |
| POST | `/bet/flaks/tickets/:id/scratch` | Scratch `{ field }`, or `{}` for every field left; the last one pays the prize |
| POST | `/bet/casino/roulette/spin` | Roulette: `{ bets: [{ type, number?, numbers?, stake }] }`, settled at once. `numbers` is for the bets on the lines between the numbers: `split`, `street`, `corner` and `line` (see `src/roulette.ts`) |
| GET | `/bet/flaks/spins` | Own roulette spins |
| POST | `/bet/casino/roulette/try` | A free spin with the same bets as `/spin`; nothing is kept, taken or paid |
| GET | `/bet/casino/blackjack` | The blackjack hand being played, if any (`{ hand }`) |
| POST | `/bet/casino/blackjack/deal` | Deal a hand: `{ bet, trial? }`. A free one (`trial: true`) takes and pays nothing |
| POST | `/bet/casino/blackjack/:id/:action` | `hit`, `stand`, `double` or `split` the hand being played |
| GET | `/bet/flaks/hands` | Own blackjack hands played to the end |
| POST | `/bet/casino/sponsorjakten/spin` | Sponsorjakten, the collector slot (`src/slot.ts`): `{ stake, trial? }`, or `{ gift: true }` for a spin on the house (`src/gifts.ts`): no coins taken, the win paid. The whole spin comes back as `frames` to show, free spins included, with the four members who hunt the sponsors' goods |
| GET | `/bet/casino/fyllekjoring` | Fyllekjøring, the crash game (`src/crash.ts`): the own car on the road, if any (`{ flight }`) |
| POST | `/bet/casino/fyllekjoring/launch` | Start: `{ stake, target? }`, or `{ gift: true, target? }` for a drive on the house, where `target` takes out by itself at that multiplier (1.01 to 250). One drive at a time; the crash point stays secret until the round is over. A car that gets all the way (250x) pays that to everyone still in it |
| POST | `/bet/casino/fyllekjoring/:id/takeout` | Take out at the multiplier the car has reached by the server's clock, if it hasn't crashed |
| GET | `/bet/casino/fyllekjoring/:id/landing` | Answers when the round is over, at the latest when the car crashes |
| POST | `/bet/casino/fyllekjoring/try` | A free round: the crash point, for the site to fly alone |
| GET | `/bet/flaks/rounds` | Own rounds of Sponsorjakten and Fyllekjøring that are over |

`kind` is `yesno`, `choice`, `multi` or `overunder`. A multi market also takes `winners`,
about how many of its outcomes will come true (at least 1, fewer than the outcomes, like
`2.5`). An over/under market takes `line` (where over and
under start out even, like `4.5`), `lowest` and `highest` (the ends of the slider, `lowest`
0 if left out) and `spread` (`low`, `medium` or `high`) instead of `outcomes`.
`excluded` is a list of member ids from `/bet/members`; everyone sees who is kept out.
`sectionId` puts a new market at the end of a section. `closesAt` left out means when the
event starts; `null` means open until closed by hand.
The `odds` sent with a slip are the ones the member was shown. If the odds have moved since,
the slip is refused with 409 and the site shows the new ones.

**How the odds move** (`src/odds.ts`): the organizer's opening odds are turned into
probabilities, and from there a market maker using Hanson's logarithmic market scoring rule
(LMSR) moves them. Every coin played on an outcome makes it likelier, so its odds fall and the
others rise. A stake gets the average price over its own move, which is why a large stake gets
a little less than the odds shown, and why nobody can earn coins for sure by betting on every
side. The bank keeps 5 % of every payout. `DEFAULT_LIQUIDITY` (2 000 coins) sets how fast the
odds move. Coins only move through the ledger table, so a balance is the sum of its rows.

**Multi** markets price every outcome on its own, as a yes/no market of which only yes is
sold. The organizer's odds are turned into probabilities that add up to `winners` (none above
95 %), and from there each moves with what is played on it. A combination has one pick per
market, except on a multi market, where it can pick several outcomes (all must come true) and
their odds are multiplied like any other. Since only so many can come true, that is a little
less than a fair price, never more.

**Over/under** is the same market maker over the numbers from `lowest` to `highest`, which
also stand for anything below and above them. Betting over 4,5 buys every number from 5 up at
once, so the odds on all lines hang together and can't be played against each other. The
opening chances follow a log-normal curve with the organizer's line in the middle, lopsided
the way counts and waits are: twice the line is as likely as half of it. `spread` sets how wide
it is (0,3, 0,6 or 1,0 on a log scale). Lines lie halfway between whole numbers, so a result is
always over or under.

**The bot** (`src/bots`) runs inside the API every ten minutes, as `tebbet-bot`, an admin that
never plays. What it found when it decided a market is kept with the market (`note`, `noteUrl`)
and shown with it, and so is how it decides (`autoRule`). If an admin reopens a market the bot
decided, the bot leaves it to them. `BOTS=off` keeps the bot from running. It used to make
markets on Norway's men's football matches as well, in the group Landslaget; those are in Sport
now, and one still undecided is left to the admins.

With an Anthropic API key (`ANTHROPIC_API_KEY`) the bot has **Claude** make markets on the
news (`src/bots/claude.ts`). On Mondays and Thursdays from nine in the morning, Norwegian time,
it asks Claude (`CLAUDE_MODEL`) with web search for eight to twelve new markets, spread over the
bot's groups (`src/bots/groups.ts`: Sport, Politikk, Utenriks, Trøndelag, Kultur og
underholdning, Økonomi og teknologi). A group admins have made with the same id or title is
used as it is; the others are made the first time a market goes in them. They are checked like an import and
against the bot's own rules (open at least an hour, the answer in within a month, a rule for how
it is decided) and opened at once; the ones that fail are left out and logged. Each keeps how it
is decided and when the answer should be in. From then on Claude looks the answer up, at most
every twelve hours and eight times in all, and decides the market with a note and a link, calls
it off, or leaves it to the admins. Every call is counted in dollars (table `claude_usage`), and
the bot stops for the month at `CLAUDE_MONTHLY_USD`. A question the model declines is run on
another model instead (server-side fallback). The tests stand in for Claude, so they never
reach Anthropic.

**Spillepause** (`src/limits.ts`) is each member's own limits on what they stake (coins, on
slips and in the casino) and how long they play (time in TebBet), by the day, week or month in
Norway, and breaks they take: for the rest of the day, 24 hours, 7 or 30 days, which can't be cut
short. A stricter limit holds at once, a looser one or none only after 24 hours. Every stake is
checked against the limits before it is taken, and a break or a time limit reached stops all
play, free tries and rounds on the house too, with `423` and when it ends; a round that has
begun can be played out. The time is counted from the app's heartbeat (`POST /bet/play`): each
counts for the time since the last one, at most 30 seconds, and nothing after a gap of a minute.
A member who has set no limits is asked once on a day they have played an hour or staked 300
coins (`nudge` in `/bet/me`). Only the member and the admins see it. An admin can take away all
of a member's limits and their break at once, as at a party everyone is at; the member gets a push
about it, and their page says who did it and when (`reset`).

**Flaks** (`src/flaks.ts`, `src/flaksGames.ts`) are games of pure luck that settle at once:
scratch cards and roulette. A scratch card's prize is drawn by its odds when it is bought, like
a real one, and its fields are laid out to show it; they stay on the server until scratched. The
cards follow Norsk Tipping's Flax cards of the same price (prices, top prizes and their odds,
how often a ticket wins) and pay back 55-59 % of the stakes. Coins move through the ledger as
`casino-stake` and `casino-payout`, with the game and what happened. Finished tickets and
roulette spins are kept, so they show among the settled bets.

Blackjack (`src/blackjack.ts`) is played against the dealer, one hand at a time, from an endlessly
shuffled shoe kept on the server, so the hole card can't be peeked at. Blackjack pays 3:2 (rounded
down), the dealer peeks for blackjack and stands on soft 17, any first two cards can be doubled,
and a pair can be split once (split aces get one card each). With good play it pays back about
99,5 % of the stakes.

### Game scoreboards

Each game has its own scoreboard, and each member has one entry per game: their best score
and the date they set it. The site fetches a run ticket when a game starts and submits the
score with it when the game ends. A ticket can be used once, only by the member and for the
game it was issued to, and the score has to be possible in the time since the ticket was
issued:

| Game | Most points possible |
|---|---|
| `flappy-teb` | 0.6 per second (a pipe at most every 100 steps at 60 steps per second) |
| `snake-teb` | 7.5 per second (a move at most every 8 frames, one bottle per move) |
| `2048-teb` | what 15 moves per second could earn by merging the tiles they add |

This stops casual cheating, not a determined player. To add a game, give it an entry in
`GAMES` in `src/scoreboard.ts`. Scores live in a SQLite database in `DATA_DIR`.

### Mail

Members read and write the mail in their own `@tebonsma.no` mailbox on the site. The API
is not a mail server: it talks to the one that is already there, Dovecot for reading and
filing mail and Postfix for sending, and it does so **as the member**, logging in to their
mailbox with the same access token the member uses for everything else (OAuth2, `XOAUTH2`).
Dovecot checks the token with the login provider, so these are the same LLDAP accounts as
before. The API never sees a password, and no master account exists. It can only open a
mailbox while the member is logged in on the site, or has given the permission described
under "Sending later".

Everything below needs a login. `:id` is a mail's id in the API (its folder, the folder's
UID validity and its UID, so an id stops working if the server rebuilds the folder).
Everything that changes mail takes a list of ids, so one mail and a selection are the same call.

| Method | Path | Does |
|---|---|---|
| GET | `/mail/folders` | Folders with unread counts, the member's labels, and the count of shared mail |
| POST | `/mail/folders` | New folder: `{ name }` |
| GET | `/mail/messages?folder=&q=&from=&to=&subject=&unread=&flagged=&attachment=&label=&since=&before=&sort=&offset=&limit=` | A page of mail. `folder` is a folder key (`inbox`, `sent`, `drafts`, `archive`, `junk`, `trash`, `snoozed`, `scheduled`, or one of the member's own), or `all`, `favorites`, `unread` or `shared`. `sort` is `new`, `old`, `sender`, `subject` or `size` |
| GET | `/mail/messages/:id` | One mail, cleaned for showing (marks it as read). `?images=1` keeps pictures from other sites |
| GET | `/mail/threads/:id` | The whole conversation the mail is part of, oldest first (marks it as read) |
| GET | `/mail/messages/:id/attachments/:n` | An attachment |
| GET | `/mail/messages/:id/compose?mode=` | What a new mail starts with: `reply`, `replyAll`, `forward` or `draft` |
| POST | `/mail/messages/flags` | `{ ids, seen?, flagged? }` |
| POST | `/mail/messages/labels` | `{ ids, add, remove }` |
| POST | `/mail/messages/move` | `{ ids, folder }`, or `{ ids, restore: true }` for mail in the bin |
| POST | `/mail/messages/snooze` | `{ ids, until }`, where `until: null` takes snoozing off |
| POST | `/mail/messages/delete` | Delete for good (only from the bin) |
| POST | `/mail/trash/empty` | Empty the bin |
| GET, POST, PATCH, DELETE | `/mail/labels[/:id]` | Labels: a name and a colour |
| POST | `/mail/uploads` | Attach a file to a mail being written (multipart field `file`, up to 25 MB) |
| GET, DELETE | `/mail/uploads/:id` | Read or remove such a file |
| PUT, DELETE | `/mail/drafts/:id` | Save or discard a draft. The id is made by the site |
| POST | `/mail/send` | `{ to, cc, bcc, subject, html, uploadIds, draftId?, replyTo?, forwardOf?, threading?, sendAt? }`. Each recipient is an address or `{ memberId }`. Returns `{ outboxId, sendAt, draftId }`, or `{ scheduledId, sendAt }` when `sendAt` is given |
| DELETE | `/mail/outbox/:id` | Take sending back while there is still time |
| PATCH, DELETE | `/mail/scheduled/:id` | New time for a scheduled mail, or take it back to Drafts. `:id` is its id in the Scheduled folder |
| GET, DELETE | `/mail/offline` | Whether the member has given the permission for sending later, or take it back |
| POST | `/mail/offline/start`, `/mail/offline/callback` | Give the permission (see below) |
| GET, PUT | `/mail/auto-reply` | The auto-reply |
| GET, PUT | `/mail/settings` | `{ signature, undoSeconds, conversations }` |
| POST | `/mail/messages/:id/share/member` | Share a copy with a member: `{ memberId, note }` |
| POST | `/mail/messages/:id/share/feed` | Quote the mail in a feed post: `{ comment, visibility }` |
| GET, DELETE | `/mail/shared[/:id]`, `/mail/shared/:id/attachments/:n` | Mail others have shared with the member |
| POST | `/mail/shared/delete` | `{ ids }` |
| GET | `/members` | The members (the `MEMBER_GROUP` group) except the caller, as random id, name and picture. Never usernames or addresses |
| GET | `/notifications` | Also returns `mailUnread`, and notifications about new mail (`mail`), shared mail (`mail_share`) and scheduled mail that could not be sent (`mail_failed`) |

- **Folders:** the standard ones are found through the server's special-use flags, or by
  name, and made when they are first needed. Snoozed and Scheduled are folders of our own.
- **Labels** are a keyword on the mail on the server (`$teb_<id>`), so other mail clients see
  them. Names and colours only exist here.
- **Reading** cleans every mail: no script, forms, frames or event handlers. Pictures from
  other sites are left out until the member asks for them, since loading them tells the
  sender the mail was opened. Pictures that came with the mail are shown. The site shows it
  in a sandboxed frame as a second wall.
- **Writing** is rich text (paragraphs, bold, italic, underline, lists, quotes, links). The
  HTML is cleaned again before sending, and every mail also gets a plain text version.
  Subjects can't carry line breaks, a mail has at most 50 recipients, and a member can send
  60 mails an hour. Blind copy is kept in the saved copy, never on what is sent.
- **Conversations** are put together here from the mails' own `Message-ID`, `In-Reply-To` and
  `References`, so they also work across folders (the replies in Sent). Replies with the same
  subject within 30 days count as one conversation even when the references are missing.
- **Snoozing** moves the mail to a folder and brings it back to the inbox, unread, at the
  time. The server has no timer for that, so it happens when the member is on the site, or
  at the time for members who gave the permission below.
- **The auto-reply** is a Sieve script (`tebonsma`) on the mail server, so it answers while
  the member is logged out. Its settings are written in a comment at the top of the script.
  If the member already had another active script, ours includes it, so their filters keep
  working, and it is brought back when the auto-reply is turned off.
- **Sharing** takes a copy of the mail (cleaned text, files and headers) into this API's
  database. The API can't write in anyone else's mailbox, so the member it is shared with
  sees the copy under "Delt med meg" and not as a mail of their own. Sharing to the feed
  quotes the mail in a post and copies its files, as far as the feed's limits allow.

#### Sending later

A mail that is to go at a certain time waits in the Scheduled folder on the mail server, where
other mail clients see it too, and a timer in the API sends it at the time. That means the API
needs a token for the member when they are not on the site, which is the one place the API
keeps a secret for a member:

- The member says yes once (`POST /mail/offline/start`, which gives an address at the login
  provider, and `/mail/offline/callback` when they come back). It uses a client of its own at
  the login provider, so it doesn't touch the refresh token the browser holds.
- The refresh token is stored encrypted (AES-256-GCM) with `MAIL_OFFLINE_KEY`, only for
  members who said yes, and is deleted when they take the permission back
  (`DELETE /mail/offline`) or the provider refuses it.
- If a scheduled mail can't be sent (the permission is gone, the mail server refuses it, or
  the hour's limit is used up) it goes to Drafts and the member gets a notification. It is
  never dropped quietly.

Without the three `MAIL_OFFLINE_*` variables the feature is off, and the rest of the mail works.

#### What the mail server needs

This is set up on the server, not in this repository:

1. **Dovecot:** an extra `passdb { driver = oauth2 }` next to the LDAP one, with
   `introspection_mode = auth`, `introspection_url = https://auth.tebonsma.no/api/oidc/userinfo`
   and `username_attribute` set to the field that matches the mail login (`email` or
   `preferred_username`). `auth_mechanisms` also gets `oauthbearer xoauth2`.
2. **Postfix** sends through Dovecot SASL on port 465, so sending comes with it. Check that
   `xoauth2` is offered in EHLO.
3. **Pigeonhole / ManageSieve** (port 4190) on, reachable from the API container, with the same
   oauth2 passdb. The API connects in plain text and switches to TLS with STARTTLS before it
   sends the token.
4. The API container must reach `mail.tebonsma.no` on ports 993, 465 and 4190.
5. For sending later: a confidential OIDC client in Authelia (for example `tebonsma-mail`) with
   the `authorization_code` and `refresh_token` grants, the scopes `openid profile email groups
   offline_access`, and `https://tebonsma.no/mail/tillatelse` as redirect URI. Its id and
   secret, and a 32-byte key, go in `.env`.

##### With docker-mailserver

Points 1 to 4 come with docker-mailserver's own settings, in its `compose.yaml`. Nothing is
patched by hand, and the LDAP password login stays, so phone mail apps keep working:

```yaml
    environment:
      # Logins with a website access token (XOAUTH2/OAUTHBEARER), checked with the login provider
      - ENABLE_OAUTH2=1
      - OAUTH2_INTROSPECTION_URL=https://auth.tebonsma.no/api/oidc/userinfo
      # Filters and the auto-reply (Sieve). Leave 4190 out of `ports:` so only Docker reaches it
      - ENABLE_MANAGESIEVE=1
    networks:
      lldap:
        # The API reaches the mail server inside Docker, under the name its certificate is for
        aliases:
          - mail.tebonsma.no
```

- `ENABLE_OAUTH2` adds docker-mailserver's oauth2 passdb next to the LDAP one, with
  `username_attribute = email` and the `oauthbearer xoauth2` mechanisms. The API and the mail
  server must share the network the alias is on. Restart with `docker compose up -d`; mail is
  away for under a minute.
- Check it afterwards: the IMAP capabilities on 993 and the SMTP `EHLO` answer on 465 list
  `XOAUTH2` and `OAUTHBEARER`, a made-up token is refused, and password logins keep appearing in
  the mail log (`imap-login: Login: user=<…>, method=PLAIN`).
- Authelia answers 401 without a body for a bad token, which Dovecot 2.3 reports as
  `NO [UNAVAILABLE] Temporary authentication failure` instead of as wrong credentials. The login
  is refused either way, but the API can't tell it from a mail server that is down, so a login
  that has run out shows as a server error on the mail page until the member logs in again.
  Pointing Dovecot at Authelia's token introspection endpoint instead would need a confidential
  client of its own and `active_attribute = active` in `dovecot-oauth2.conf.ext`.

### Push notifications

The sites (tebonsma.no, TebBet, the two papers, the auction and Tipps) can be installed on a phone or computer (as a PWA) and turn on push notifications
per browser. The site subscribes through the browser's push service and hands the subscription
in here; the API then pushes, end-to-end encrypted (Web Push with VAPID), through Google,
Apple, Mozilla or Microsoft. Tapping a notification opens `url` on the site that subscribed.

| Method | Path | What |
|---|---|---|
| GET | `/push/key` | The API's public VAPID key, which the browser subscribes with. `null` while push is off. No login needed |
| POST | `/push/subscriptions` | Turn notifications on for this browser: `{ site: 'teb' \| 'tebbet' \| 'times' \| 'tidsskrift' \| 'auksjon' \| 'tipps', subscription }`, where `subscription` is the browser's `PushSubscription` as JSON. A browser already handed in moves to the member asking |
| DELETE | `/push/subscriptions` | Turn them off: `{ endpoint }` |

What is pushed, after the change is saved:

| Site | When | To |
|---|---|---|
| `teb` | A comment on a post, or a reply to a comment | The same members the bell tells |
| `teb` | A new event, or an organizer's announcement | Every member with notifications on, but the one who made it |
| `tebbet` | A slip is decided: won, lost or voided | The member who played it. Not for a roulette miss as the slip is placed, which the member sees at once |
| `tebbet` | Once an hour, if markets have opened since the last look and are still open: one push per member about them all | Every member with notifications on, leaving out markets they are kept out of or made themselves |
| `auksjon` | The first lot in a window starts | Every member with notifications on, but the kjøpsmann |
| `auksjon` | A lot is sold, or the winner of a velg lot picks who does it | The winner, and the one who must do it |
| `auksjon` | A sold lot is marked done or not done | The winner, the one who did it or should have, and whoever was fined |
| `auksjon` | A starred lot starts, unless it is the first in its window, which everyone hears about | Those who starred it |
| `auksjon` | Every five minutes, if lots have been published since the last look: one push per member about them all | Every member with notifications on, leaving out lots they are kept out of or made themselves |
| `tipps` | A message, payment or request, or an answer to a request | The other member in the chat |
| `times`, `tidsskrift` | Every five minutes, if articles have come out in the paper since the last look: one push per member about them all. An article set for later is news when its time comes; one backdated to before the last look never is | Every member with notifications on for that paper, leaving out articles they wrote or published themselves |

Only addresses at the push services above are accepted, never one inside the network, since
the API posts to whatever address it is given. A subscription the push service says is gone
(404 or 410) is deleted. Nothing is pushed without keys, or in a trial run of a new version.

### Vedtekter

The vedtekter (the association's rules) are written in their own repo, which builds a PDF and
a JSON version of them on every change and publishes both here. Only members can read them.

| Method | Path | What |
|---|---|---|
| GET | `/vedtekter` | The vedtekter in force: the document as built (`tittel`, `vedtatt`, `versjon`, `dato`, `paragrafer` with number, title, text as HTML and as written, `fotnoter`, `kilder`), with `commit` and `publisert` |
| GET | `/vedtekter/pdf` | The same as PDF, for members or with a link from `/vedtekter/pdf/lenke`. `last-ned=1` downloads it instead of showing it |
| GET | `/vedtekter/pdf/lenke` | A link to the PDF that works without the login for an hour, so the browser opens it like any other PDF: `{ url, utloper }` |
| PUT | `/vedtekter` | Publish a build, from the vedtekter repo's workflow with `Authorization: Bearer <VEDTEKTER_PUBLISH_KEY>`: multipart `commit`, `dokument` (the JSON) and `pdf`. Every version is kept; a rerun of the same commit replaces the newest |

Members propose changes to the vedtekter on the website. A proposal holds one or more changes,
each to change (`endre`), add (`legge-til`, placed after a paragraph or first under one) or
delete (`slette`) a paragraph, with the text as written in the vedtekter repo. A change
remembers the paragraph as it read when it was written, so a later change to it shows. A
motforslag (`parent`) is another version of a proposal, voted against it; if that one is
withdrawn, it stands on its own (`withdrawnParent`). A proposal starts as a draft (`utkast`)
or is sent in (`innsendt`); its author can edit it until the deadline for the next årsmøte
(a week before, § 3) and withdraw it (`trukket`). The protocol group (`PROTOCOL_GROUP`) and the
admins set the next årsmøte, edit proposals after the deadline and record what the årsmøte
decided (`vedtatt`, `forkastet`). Two drafts are made the first time: the additions the
årsmøte on 20 December 2025 decided without a text.

| Method | Path | What |
|---|---|---|
| GET | `/vedtekter/forslag` | Every proposal in short, with `canManage` and the next `arsmote` (`startsAt`, `forslagFrist`, `sakslisteFrist`) |
| POST | `/vedtekter/forslag` | Make one: `{ title, reason, changes: [{ type: 'endre', target, title, text } \| { type: 'legge-til', parent, after, title, text } \| { type: 'slette', target }], parent?, submit? }` |
| GET, PATCH | `/vedtekter/forslag/:number` | One proposal with its changes, motforslag, comments and what the caller `can` do; change it (same body) |
| POST | `/vedtekter/forslag/:number/send-inn`, `/trekk` | Send a draft in, or withdraw a proposal |
| POST | `/vedtekter/forslag/:number/status` | What the årsmøte decided (protocol group): `{ status: 'vedtatt' \| 'forkastet' \| 'innsendt' }` |
| POST | `/vedtekter/forslag/:number/kommentarer` | Comment on it: `{ body }` |
| PUT | `/vedtekter/arsmote` | Set or move the next årsmøte (protocol group): `{ title, startsAt }`. It stays planned until started, also when the time has passed; once started its time stays, as the deadlines follow from it |

At the årsmøte members check in and vote on their phones, and the protocol group adds what was
counted by hand in the room. The agenda (`saker`) holds the proposals, those to the same
paragraphs as one case, and other cases the protocol group adds (`punkt`), in the order it puts
them. In a case, a proposal sent in after the deadline is first taken up or not by 3/4 of those
present (`opptak`, § 3; one not taken up goes on to the next årsmøte), a motforslag is voted
against its proposal and competing proposals against each other (`kontra`, the most votes), and
the one left against the vedtekter as they are (`endelig`, 2/3 of the votes cast, § 3.3). A tie
for the most votes leaves the vote `likt` until the protocol group has it voted on again
(`gjenvalg`, maybe without the options with the fewest votes) or puts in the lot drawn (§ 3). Anything else is put to a vote with its own question and options (`fri`). One vote is
open at a time; a member can change their vote until it closes, and only the protocol group sees
the count before that. Afterwards the vedtekter repo fetches what was adopted and writes it in.

| Method | Path | What |
|---|---|---|
| GET | `/vedtekter/arsmote/live` | The årsmøte going on or planned, or else the last: `arsmote` (with `state`), `canManage`, `present`, `attendees`, `voteringer` (with `options`, `mine`, `counts` for each option and blank, `result`, `byLot`, `present`, and the changes in full while open) and `saker` in order (with `next`, `current`, `done`, and `opptak` for each proposal) |
| POST | `/vedtekter/arsmote/start`, `/avslutt` | Start or end it (protocol group) |
| POST | `/vedtekter/arsmote/oppmote` | Check in, while it goes on |
| POST, DELETE | `/vedtekter/arsmote/oppmote/:memberId` | Check someone in or out (protocol group) |
| POST, DELETE | `/vedtekter/arsmote/saker`, `/saker/:id` | Add another case to the agenda, `{ title }`, or take it off (protocol group) |
| PUT | `/vedtekter/arsmote/saksliste` | The order of the cases (protocol group): `{ order: ['punkt:<id>', 'forslag:3', …] }`; any proposal in a case places it |
| POST | `/vedtekter/voteringer` | Open a vote (protocol group): `{ a, b }` for forslag a against b, or against the vedtekter when `b` is null; `{ a, opptak: true }`; or `{ title, options, rule: 'flertall' \| 'to-tredjedeler', sak? }` |
| POST | `/vedtekter/voteringer/:id/stem` | Vote, checked in: `{ choice }`, the option's index or `'blank'` |
| POST | `/vedtekter/voteringer/:id/lukk` | Close it with the hand count (protocol group): `{ hand: { options: [n, …], blank } }` |
| POST | `/vedtekter/voteringer/:id/loddtrekning` | After a tie (protocol group): `{ option }`, the lot drawn in the room, or `'tilfeldig'` to draw here |
| POST | `/vedtekter/voteringer/:id/gjenvalg` | After a tie (protocol group): `{ keep: [i, …] }`, the options to vote on again |
| GET | `/vedtekter/arsmote/vedtatt` | What the årsmøte going on or the last one adopted, for the vedtekter repo (with `VEDTEKTER_PUBLISH_KEY`) or the protocol group: `{ arsmote, vedtatt, forslag: [{ number, title, changes }] }` in the order adopted |

### The auction

The auction at auksjon.tebonsma.no (the `auksjonen-teb` repo) runs live at the julebord, paid in
TebBet's TEB coins. An auction has windows, each an innsalg or an utkjøp, and the windows have
lots. In an innsalg, members underbid each other to do a challenge, and the house pays the
lowest bid once it is done. In an utkjøp, members outbid each other to make someone do
something, or for a reward, and the coins go to the house. Bids are shouted in the room; the
kjøpsmann (`AUCTION_GROUP`, and the admins) logs each one here and closes the lot as sold or
unsold. One lot is open at a time in an auction.

- Each lot has a step: an innsalg bid must be at least a step under the best one, down to 0,
  and the first at most the start price. An utkjøp bid must be at least a step over the best
  one, and no more than the bidder has. An utkjøp may have a minstepris that only the kjøpsmann
  sees; members see whether it is reached, and the kjøpsmann can sell under it anyway.
- When an utkjøp is sold, its price leaves the winner's account at once (`auction-hold`), so it
  can't be played away while the challenge waits. An innsalg pays nothing until it is done.
- The kjøpsmann marks a sold lot done or not done. Done: an innsalg pays its price
  (`auction-payout`). Not done: an utkjøp gives back what the kjøpsmann says (`auction-refund`),
  and either may fine someone (`auction-fine`), even below zero. An admin can undo the mark with
  correction rows (`auction-correction`). These rows are in the account statement in every app,
  with the lot, and don't count toward Spillepause.
- A bid logged by mistake can be removed while the lot is open, and a sold lot that isn't
  marked yet can be opened again, which gives the reservation back.
- Members see a lot from its publish time. Pictures are JPEG, made smaller by the site, and
  anyone with their random address can fetch them.
- Members can star lots, to hear when one starts, and send the kjøpsmann suggestions for
  challenges, which the kjøpsmann can make into lots.
- The kjøpsmann can import many lots into a window at once as JSON, with members named as they
  are called on the sites. Either all of them go in or none does.
- An auction can belong to an event in the calendar; the event then lists it for members.

Everything needs a member's login, except the pictures.

| Method | Path | What |
|---|---|---|
| GET | `/auksjon` | Every auction with its windows and the lots the caller can see, the caller's balance, and whether they run the auction |
| GET | `/auksjon/lots/:id` | A lot with its pictures and bids, newest first, with names |
| GET | `/auksjon/auctions/:id/live` | What the live pages poll: the open lot, the last one that closed, the next ones up, and how it has gone so far (sold, done, coins, who earned and spent the most, what is sold but not done) |
| GET | `/auksjon/live` | The same for the auction with a lot open, or else the one that changed last, for the big screen at one fixed address. `null` before there are any auctions |
| GET | `/auksjon/me` | The caller's lots: won, to do, and fined |
| GET | `/auksjon-bilder/:id` | A lot's picture. No login needed |
| GET | `/auksjon/members` | The members with their balances, to log bids for (kjøpsmann) |
| GET | `/auksjon/events` | Events from two months back, to link an auction to (kjøpsmann) |
| POST, PATCH, DELETE | `/auksjon/auctions`, `/auksjon/auctions/:id` | Make, change or delete an auction: `{ title, description, eventId }` (kjøpsmann) |
| POST | `/auksjon/auctions/:id/windows` | A window: `{ kind: 'innsalg' \| 'utkjop', title, startsAt }` (kjøpsmann) |
| PATCH, DELETE | `/auksjon/windows/:id` | Change or delete one (kjøpsmann) |
| PUT | `/auksjon/auctions/:id/order`, `/auksjon/windows/:id/order` | The order of the windows, or of a window's lots: `{ ids }` (kjøpsmann) |
| POST | `/auksjon/windows/:id/lots` | A lot: `{ kind: 'innsalg' \| 'navngitt' \| 'velg' \| 'premie', title, description, startPrice, minPrice, step, target, deadline, publishAt, excluded }`. Members by their public id (kjøpsmann) |
| PATCH, DELETE | `/auksjon/lots/:id` | Change or delete one. Once started, only the description and deadline can change, and one that has moved coins can't be deleted (kjøpsmann) |
| POST | `/auksjon-bilder/lots/:id` | Add a picture: `{ image }`, JPEG as base64, up to 10 (kjøpsmann) |
| DELETE, PUT | `/auksjon/lots/:id/images/:imageId`, `/auksjon/lots/:id/images/order` | Remove a picture, or order them (kjøpsmann) |
| POST | `/auksjon/lots/:id/start` | Open a lot, or run an unsold one again without its old bids (kjøpsmann) |
| POST | `/auksjon/lots/:id/bids` | Log a bid: `{ member, amount }` (kjøpsmann) |
| DELETE | `/auksjon/bids/:id` | Remove a bid logged by mistake (kjøpsmann) |
| POST | `/auksjon/lots/:id/sell`, `/unsold`, `/reopen` | Sell to the best bid (`{ target }` for who does a velg lot, optional), close unsold, or open a sold lot again (kjøpsmann) |
| PUT | `/auksjon/lots/:id/target` | Who does a sold velg lot: `{ target }` (kjøpsmann) |
| POST | `/auksjon/lots/:id/settle` | `{ outcome: 'done' \| 'failed', refund, fine, fined, note }` (kjøpsmann) |
| POST | `/auksjon/lots/:id/reverse` | Undo the mark (admins) |
| PUT, DELETE | `/auksjon/lots/:id/favourite` | Star a lot, or take the star away |
| GET | `/auksjon/suggestions` | Suggestions: every one waiting and the last 30 handled for the kjøpsmann, a member's own for them |
| POST | `/auksjon/suggestions` | Suggest a challenge: `{ kind: 'innsalg' \| 'utkjop', title, description }`. Up to 20 waiting per member |
| DELETE | `/auksjon/suggestions/:id` | Take back one's own, while it waits |
| POST | `/auksjon/suggestions/:id/dismiss`, `/restore` | Put one aside, or back on the list (kjøpsmann). Making a lot with `suggestionId` marks it used |
| POST | `/auksjon/windows/:id/import` | Many lots at once: `{ lots: [{ title, kind, description, startPrice, minPrice, step, target, deadline, publishAt, excluded }], publishAt }`, up to 50. `target` and `excluded` name members («Johan») or give their public id. `publishAt` for the whole import applies to lots without their own; without either they are drafts (kjøpsmann) |

### Tipps

Tipps (tipps.tebonsma.no, the `tipps` repo) lets members send each other TEB coins, ask each
other for them, and write to each other. Every other member is a contact, and each pair has one
chat with the messages, payments and requests in it.

- A payment moves the coins at once, as a `transfer-out` and a `transfer-in` row in the account
  statement, with what was sent. Up to 1 000 coins at a time, and never more than the sender has.
- A request waits for the one asked to pay or decline it, for a week; the one asking can take it
  back until then. Paying moves the coins as above.
- The other member gets a push about each message, payment and request, and about a request
  being paid or declined.

| Method | Path | What |
|---|---|---|
| GET | `/tipps` | The caller's balance, every other member with the last thing in their chat and how much is unread, the latest chats first, and the requests waiting for the caller |
| GET | `/tipps/chat/:id` | The chat with a member, by their public id, oldest first |
| POST | `/tipps/chat/:id/read` | The caller has read it |
| POST | `/tipps/chat/:id/messages` | Write: `{ text }` |
| POST | `/tipps/chat/:id/payments` | Send coins: `{ amount, text }` |
| POST | `/tipps/chat/:id/requests` | Ask for coins: `{ amount, text }`. Up to five waiting from one member to another |
| POST | `/tipps/requests/:id/pay`, `/decline` | Answer a request (the one asked) |
| POST | `/tipps/requests/:id/withdraw` | Take a request back (the one asking) |

## Requirements

- Node.js 22.18 or newer, which runs the TypeScript sources directly (no build step), or Docker.
- An OIDC provider whose userinfo endpoint returns `preferred_username`, and optionally
  `groups`. Tested with Authelia 4.39.
- LLDAP 0.6 or newer, with a service account in the `lldap_admin` group. Admin rights are
  needed to edit other users' entries.
- For mail: Dovecot, Postfix and ManageSieve set up as described under "What the mail server needs".

## Configuration

| Variable | Default | Description |
|---|---|---|
| `LLDAP_USERNAME` | required | Service account username |
| `LLDAP_PASSWORD` | required | Service account password |
| `LLDAP_URL` | `http://lldap:17170` | LLDAP's HTTP address |
| `OIDC_USERINFO_URL` | `https://auth.tebonsma.no/api/oidc/userinfo` | Where tokens are checked |
| `SITE_URL` | `https://tebonsma.no` | Where the site is, for links to events in the calendar feeds |
| `ALLOWED_ORIGINS` | `https://tebonsma.no` | Comma-separated sites allowed to call the API (CORS). TebBet needs `https://bet.tebonsma.no` here too |
| `PORT` | `8080` | Port to listen on |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Folder for the SQLite database |
| `ADMIN_GROUP` | `lldap_admin` | Group whose members moderate the feed |
| `MEMBER_GROUP` | `medlemmer` | Group of the members of TEBONSMA. Only they can use TebBet (`403` for other accounts that can log in), and only they are on its list of members and its leaderboard |
| `BOTS` | on | `off` keeps TebBet's bot from running (it is off in `npm run dev:mock` unless started with `--bots`) |
| `ANTHROPIC_API_KEY` | none | Key for the Claude API. Without it the bot makes no markets with Claude |
| `CLAUDE_MODEL` | `claude-opus-5-5` | The model the bot asks |
| `CLAUDE_MONTHLY_USD` | `20` | What the bot may spend with Claude in a calendar month, by its own count |
| `CLAUDE_MIN_OPEN_SECONDS` | `3600` | How long a market Claude makes must stay open at least. Shorter lets you try it out |
| `PROTOCOL_GROUP` | `protokollforer` | Group whose members run the proposals to change the vedtekter and the årsmøte, like the admins. Read from LLDAP every 15 seconds, so a change there counts during the årsmøte without logging in again |
| `AUCTION_GROUP` | `kjopsmann` | Group whose members run the auction, like the admins. Read from LLDAP every 15 seconds |
| `VEDTEKTER_PUBLISH_KEY` | none (`mock` in `npm run dev:mock`) | The key the vedtekter repo publishes its builds with, a long random string kept as a secret there too. Without it publishing is off |
| `MAIL_IMAP_HOST`, `MAIL_IMAP_PORT` | `mail.tebonsma.no`, `993` | Where mail is read (TLS from the start) |
| `MAIL_SMTP_HOST`, `MAIL_SMTP_PORT` | `mail.tebonsma.no`, `465` | Where mail is sent |
| `MAIL_SIEVE_HOST`, `MAIL_SIEVE_PORT` | `mail.tebonsma.no`, `4190` | ManageSieve, for the auto-reply |
| `MAIL_OFFLINE_CLIENT_ID` | none | Client id at the login provider, for sending later |
| `MAIL_OFFLINE_CLIENT_SECRET` | none | Its secret |
| `MAIL_OFFLINE_KEY` | none | 32-byte key (64 hex characters or base64) that stored refresh tokens are encrypted with. Make one with `openssl rand -hex 32`, and keep it: tokens written with another key can't be read |
| `MAIL_OFFLINE_REDIRECT_URI` | `<first ALLOWED_ORIGINS>/mail/tillatelse` | Where the login provider sends the member back |
| `MAIL_OFFLINE_AUTHORIZE_URL`, `MAIL_OFFLINE_TOKEN_URL`, `MAIL_OFFLINE_REVOKE_URL` | the provider's `/api/oidc/...` endpoints, taken from `OIDC_USERINFO_URL` | Only needed if the provider uses other addresses |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | none | The key pair push notifications are signed with. Make one with `npx web-push generate-vapid-keys`, and keep it: browsers subscribed with one key won't take pushes signed with another. Without both, push is off |
| `VAPID_SUBJECT` | `https://tebonsma.no` | Where the push services can reach whoever runs the API (an `https:` or `mailto:` address) |
| `NEW_MARKETS_CHECK_SECONDS` | `3600` | How often TebBet's members hear about new markets. The first look after a fresh start of the database only starts the clock |
| `NEW_ARTICLES_CHECK_SECONDS` | `300` | How often the papers' readers hear about new articles, which the first look only starts the clock for, as above |
| `NEW_LOTS_CHECK_SECONDS` | `300` | How often the auction's members hear about newly published lots, the same way |
| `PLAY_TIME_SPEED` | `1` | How much faster time in TebBet counts for Spillepause. Only for the tests |
| `CRASH_SPEED` | `1` | How much faster Fyllekjøring's multiplier climbs than usual (2x after about 7 s). Only for trying it out and for the tests |

Put the credentials in `.env` (see `.env.example`). It is git-ignored and should never be
committed. That goes for `MAIL_OFFLINE_CLIENT_SECRET`, `MAIL_OFFLINE_KEY` and `VAPID_PRIVATE_KEY` too.

## Running with Docker Compose

1. In LLDAP, create the service account and add it to `lldap_admin`.
2. Copy `.env.example` to `.env` and fill in the password.
3. Check `docker-compose.yaml`. It joins an existing Docker network (`lldap_default`) so it
   can reach LLDAP by container name, and sets the URLs for tebonsma.no. Change these to
   match your setup.
4. Start it:

   ```bash
   docker compose up -d --build
   ```

The container doesn't publish a port. Put it behind a reverse proxy or tunnel that serves
it over HTTPS. The image has a healthcheck on `/health`.

The database, with the scoreboards, the feed and its files, and the mail features' own data
(labels, settings, shared mails, scheduled sends and stored permissions), is kept in the `data` volume,
so it survives rebuilds. To back it up, copy `tebonsma.db` out of that volume.

To update, get the new code in place and run `docker compose up -d --build` again. `.env`
and the data volume are left untouched.

`deploy/` has a script that does this by itself whenever `main` changes, with backups, checks
and a rollback, and records each deploy on GitHub. See `deploy/README.md`.

## Running locally

```bash
npm install
```

Set the variables from the table in your shell, then start it. It restarts on file changes:

```bash
npm run dev
```

`npm run typecheck` checks types without running anything. `npm test` starts the API against the
mock login, directory and mail server on spare ports and calls it the way the site does; CI runs
both on every pull request.

### Without Authelia and LLDAP (mock auth)

```bash
npm run dev:mock
```

This starts the API on port 8787 together with a mock server on `http://localhost:9091`
that stands in for both Authelia and LLDAP, so no credentials or environment variables are
needed. The API code in `src/` runs unchanged; it is only pointed at the mock. The port is
not 8080 because other local software often uses that, and the browser may then reach it
instead of the API. Set `PORT` to use another one, and `VITE_API_URL` in the site to match.

The mock's login page has no passwords. You pick who to log in as:

| User | Groups | For testing |
|---|---|---|
| `dev` | `medlemmer` | An ordinary member |
| `kari`, `ola` | `medlemmer` | More members, for TebBet and keeping members out of markets |
| `admin` | `lldap_admin` | What admins see |
| `kare` | `medlemmer`, `kjopsmann` | Running the auction |

Profile edits, scores and the feed are reset when the server restarts, which also happens
when you save a file. The same goes for mail: both users start with a few mails, including a
conversation of three, a mail with attachments, and one with a script, a form and a picture from
another site to check that none of it runs or loads. All mail is kept in memory, so there is no
mail server to set up, and mail between `dev` and `admin` is delivered, auto-replies included. They are kept in `./data/mock` while it runs; set `DATA_DIR` to
keep scores and the feed between restarts. Add or change users in `dev/mock-auth.ts`.

Push notifications work against the mock too. Without `VAPID_*` set, each run makes a key pair
of its own, so the sites can turn notifications on, and every push is printed in the terminal
(`[push] {...}`) instead of sent. Set both keys to have them really sent.

To use it from the site, run `npm run dev:mock` in the Tebonsma.no repo's `teb-app` folder
as well, and for TebBet in the tebbet repo (it runs on port 5174; both ports are allowed).

`npm run dev:mock:demo` does the same and adds three example events with TebBet markets and
a few bets: one coming up next week (with an over/under market Dev Bruker is kept out of and
a multi market), one
in two days, and one that is over, with a decided market and one waiting for its result. There
is also a market in the group "Andre spill", and a julebord auction with a lot under the
hammer, lots sold, done and unsold, and an utkjøp waiting to start. To call the API directly, the access token is `mock-access.<username>`:

```bash
curl -H "Authorization: Bearer mock-access.dev" http://localhost:8787/me
```

The mock lives in `dev/`, which is not copied into the Docker image. It only listens on
127.0.0.1 and refuses to start when `NODE_ENV` is `production`. Its user directory only
answers the GraphQL operations the API uses today (`User`, `Users` and `Update`); a new one
returns an error until it is added to `dev/mock-auth.ts`. Sending later works against it
too: the permission page lets you pick who to log in as, and the mail goes out at the time
even after you have logged out.

## Security

- The service account is an LLDAP admin, so keep `.env` private. The API only exposes the
  self-service endpoints above; don't add endpoints that act on other users.
- Any valid access token from the OIDC provider is accepted, so only register clients
  there that you trust.
- The mail endpoints don't change that: they only ever open the mailbox of the member whose
  token is on the request, and nothing here acts on someone else's mailbox. Sharing is a copy
  in this API's database, which the member it is shared with can read and nobody else.
- Push subscriptions are not secret on their own, but `VAPID_PRIVATE_KEY` lets whoever has it
  push to every member who has notifications on, so keep it with the other secrets.
- The one secret kept for a member is the encrypted refresh token for sending later, and only
  for members who have said yes. Keep `MAIL_OFFLINE_KEY` and the data volume private, and
  remember that whoever has both can send mail as those members until the tokens are revoked.
- Mails from others are untrusted: they are cleaned here, shown by the site in a sandboxed
  frame, and attachments are only ever offered as downloads, with `nosniff` and a CSP that
  allows nothing.
