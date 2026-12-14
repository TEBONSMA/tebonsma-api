import {
  createAuction,
  createLot,
  createWindow,
  placeBid,
  sellLot,
  setFavourite,
  settleLot,
  suggest,
  startLot,
  unsellLot,
  type LotInput,
} from '../src/auction.ts'
import { createPost } from '../src/feed.ts'

// An example julebord auction for `npm run dev:mock:demo`: an innsalg with a lot under the hammer,
// lots sold, done and unsold, and an utkjøp waiting to start. Made again on every restart.

const HOUR = 60 * 60 * 1000
const at = (hoursFromNow: number) => new Date(Date.now() + hoursFromNow * HOUR).toISOString()
const kare = 'kare'
const names: Record<string, string> = { dev: 'Dev Bruker', kari: 'Kari Nordmann', ola: 'Ola Nordmann', petter: 'Petter Redaktør' }

const event = await createPost(
  { username: 'admin', admin: true },
  {
    body: 'Julebord med innsalg og utkjøp. Dette er et eksempel fra mock-oppsettet.',
    visibility: 'members',
    attachmentIds: [],
    event: { title: 'Julebord 2026', location: 'Egganvegen 16', startsAt: at(1), endsAt: at(8) },
  },
  null,
)

const auction = createAuction({ title: 'Julebord 2026', description: '', eventId: event.id }, kare)
const innsalg = createWindow(auction, { kind: 'innsalg', title: 'Innsalg', startsAt: at(-0.5) })
const utkjop = createWindow(auction, { kind: 'utkjop', title: 'Utkjøp', startsAt: at(2) })

const lot = (window: string, input: Partial<LotInput>) =>
  createLot(
    window,
    {
      kind: 'innsalg',
      description: '',
      startPrice: null,
      minPrice: null,
      step: 10,
      target: null,
      deadline: null,
      publishAt: at(-1),
      excluded: [],
      title: '',
      ...input,
    },
    kare,
  )

const bids = (id: string, list: [string, number][]) => {
  for (const [username, amount] of list) placeBid(id, username, amount, kare, { name: names[username] })
}

const sing = lot(innsalg, {
  title: 'Synge «Nordlys» stående på bordet',
  description: 'Hele første vers og refrenget, stående på langbordet. Publikum bestemmer om det holder.',
  startPrice: 150,
})
const speech = lot(innsalg, { title: 'Holde tale for kokken', description: 'Minst ett minutt, med skål til slutt.', startPrice: 100, deadline: at(3) })
const plates = lot(innsalg, { title: 'Bære ut alle tallerkenene alene', startPrice: 200 })
const handstand = lot(innsalg, { title: 'Stå på hendene i 20 sekunder', startPrice: 250 })
lot(innsalg, { title: 'Lese opp et dikt om Buran', description: 'Selvskrevet, minst fire linjer.', startPrice: 120 })
const jarritos = lot(innsalg, { title: 'Drikke en Jarritos på under ti sekunder', startPrice: 80 })

lot(utkjop, {
  kind: 'navngitt',
  title: 'Ola synger karaoke, sang etter vinnerens valg',
  target: 'ola',
  minPrice: 300,
  description: 'Vinneren velger sangen. Ola må synge den.',
})
lot(utkjop, { kind: 'velg', title: 'Velg hvem som må chugge en øl' })
lot(utkjop, { kind: 'premie', title: 'Første pick på dessertbordet', minPrice: 150 })
const dishes = lot(utkjop, { kind: 'premie', title: 'Slipper oppvasken', description: 'Vinneren slipper oppvasken etter julebordet.' })

// The innsalg so far: one sold and waiting, one done and paid, one unsold
startLot(speech, kare)
bids(speech, [['kari', 100], ['ola', 80], ['kari', 70], ['ola', 60]])
sellLot(speech, kare, { target: null, winnerName: names.ola })

startLot(plates, kare)
bids(plates, [['dev', 200], ['kari', 150], ['dev', 130], ['kari', 120]])
sellLot(plates, kare, { target: null, winnerName: names.kari })
settleLot(plates, kare, { outcome: 'done' })

startLot(jarritos, kare)
unsellLot(jarritos, kare)

// One utkjøp sold ahead of time, reserved and waiting
startLot(dishes, kare)
bids(dishes, [['ola', 50], ['dev', 120], ['petter', 200], ['dev', 240]])
sellLot(dishes, kare, { target: null, winnerName: names.dev })

// And one under the hammer now
startLot(sing, kare)
bids(sing, [['kari', 150], ['ola', 130], ['dev', 110]])

// Dev has starred a lot, and two members have suggestions waiting for the kjøpsmann
setFavourite(handstand, 'dev', true)
suggest('kari', { kind: 'innsalg', title: 'Lede allsangen under desserten', description: 'Minst to vers, og alle må synge med.' })
suggest('ola', { kind: 'utkjop', title: 'Kjøpsmannen serverer vinneren resten av kvelden', description: '' })
