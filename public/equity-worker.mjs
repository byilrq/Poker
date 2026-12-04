import { evaluate } from './hand-rank.mjs'

const deck = [...'23456789TJQKA'].flatMap(rank=>[...'shdc'].map(suit=>rank+suit))

export function equitySamples({hole, board, opponents}, random=Math.random) {
  const blocked = new Set([...hole,...board])
  const unseen = deck.filter(card=>!blocked.has(card))
  const exact = board.length===5 && opponents===1
  const total = exact ? unseen.length*(unseen.length-1)/2 : 1600
  let samples = 0, wins = 0, ties = 0, share = 0, first = 0, second = 1
  const riverScore = board.length===5 ? evaluate([...board,...hole]) : null

  function record(hero, opponentScores) {
    let tied = 1
    for(const other of opponentScores) {
      if(other>hero) return
      if(other===hero) tied++
    }
    if(tied===1) wins++
    else ties++
    share += 1/tied
  }

  function sample() {
    if(exact) {
      record(riverScore,[evaluate([...board,unseen[first],unseen[second]])])
      if(++second===unseen.length) second=++first+1
      return
    }
    const pool = unseen.slice()
    const draw = () => {
      const index = Math.floor(random()*pool.length)
      const card = pool[index]
      pool[index] = pool.at(-1)
      pool.pop()
      return card
    }
    const completeBoard = [...board]
    while(completeBoard.length<5) completeBoard.push(draw())
    const hero = riverScore ?? evaluate([...completeBoard,...hole])
    const scores = []
    for(let seat=0;seat<opponents;seat++) {
      const other = evaluate([...completeBoard,draw(),draw()])
      if(other>hero) return
      scores.push(other)
    }
    record(hero,scores)
  }

  return {
    advance(count) {
      const end=Math.min(samples+count,total)
      for(;samples<end;samples++) sample()
      return {samples,win:wins/samples,tie:ties/samples,share:share/samples,exact,done:samples===total}
    },
  }
}

if(typeof WorkerGlobalScope!=='undefined' && self instanceof WorkerGlobalScope) {
  let pending
  self.onmessage = ({data}) => {
    clearTimeout(pending)
    const run = equitySamples(data)
    const emit = () => {
      const result = run.advance(160)
      if(result.samples>=320 || result.done) self.postMessage({key:data.key,...result})
      if(!result.done) pending=setTimeout(emit,0)
    }
    emit()
  }
}
