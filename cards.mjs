import { randomInt } from 'node:crypto'
export { evaluate, bestFive } from './public/hand-rank.mjs'

const ranks = '23456789TJQKA'
const suits = 'shdc'

export function deck() {
  const cards = [...ranks].flatMap(rank => [...suits].map(suit => rank + suit))
  for (let i = cards.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[cards[i], cards[j]] = [cards[j], cards[i]]
  }
  return cards
}

