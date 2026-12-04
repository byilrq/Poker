const ranks = '23456789TJQKA'
const suits = 'shdc'
const combinations = []
for (let a = 0; a < 7; a++) {
  for (let b = a + 1; b < 7; b++) {
    combinations.push([...Array(7).keys()].filter(i => i !== a && i !== b))
  }
}

function scoreFive(cards) {
  const values = cards.map(card => ranks.indexOf(card[0]) + 2).sort((a, b) => b - a)
  const unique = [...new Set(values)]
  const flush = cards.every(card => card[1] === cards[0][1])
  let straight = 0
  if (unique.length === 5 && unique[0] - unique[4] === 4) straight = unique[0]
  if (unique.join(',') === '14,5,4,3,2') straight = 5
  const groups = unique.map(value => ({ value, count: values.filter(v => v === value).length }))
    .sort((a, b) => b.count - a.count || b.value - a.value)
  const [first, second] = groups
  const grouped = groups.map(group => group.value)
  if (flush && straight) return [8, straight]
  if (first.count === 4) return [7, ...grouped]
  if (first.count === 3 && second.count === 2) return [6, ...grouped]
  if (flush) return [5, ...values]
  if (straight) return [4, straight]
  if (first.count === 3) return [3, ...grouped]
  if (first.count === 2) return [second.count === 2 ? 2 : 1, ...grouped]
  return [0, ...values]
}

function fiveScore(cards) {
  return scoreFive(cards).reduce((sum, value, i) => sum + value * 15 ** (5 - i), 0)
}

function fiveCardSubsets(cards) {
  if (cards.length === 7) return combinations
  const indices = [...cards.keys()]
  return cards.length === 5 ? [indices] : indices.map(i => indices.filter(j => j !== i))
}

export function evaluate(cards) {
  if (cards.length === 5) return fiveScore(cards)
  return Math.max(...fiveCardSubsets(cards).map(indices => fiveScore(indices.map(i => cards[i]))))
}

// Cards are supplied board first, so equivalent combinations prefer public cards.
export function bestFive(cards) {
  let best = null
  for (const indices of fiveCardSubsets(cards)) {
    const five = indices.map(i => cards[i])
    const score = fiveScore(five)
    const holeCount = indices.filter(i => i >= 5).length
    if (!best || score > best.score || (score === best.score && holeCount < best.holeCount)) {
      best = { score, cards: five, holeCount }
    }
  }
  return best
}

