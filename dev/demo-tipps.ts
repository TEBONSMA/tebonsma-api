import { requestCoins, sendCoins, sendMessage } from '../src/tipps.ts'

// A few chats in Tipps for `npm run dev:mock:demo`: coins sent, a message, and a request waiting
// for Dev Bruker. Made again on every restart.

sendCoins('kari', 'dev', 150, 'Takk for pizzaen')
sendMessage('dev', 'kari', 'Bare hyggelig!')
sendMessage('kari', 'dev', 'Blir du med på julebordet?')
sendCoins('dev', 'ola', 50, 'Kinobillett')
requestCoins('ola', 'dev', 80, 'Taxi hjem fra byen')
sendMessage('petter', 'dev', 'Har du lest siste nummer av Times?')
