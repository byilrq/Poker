import { bestFive } from './cards.mjs'

const names = ['高牌','一对','两对','三条','顺子','同花','葫芦','四条','同花顺']
const digits = score => Array.from({length:6},(_,i)=>Math.floor(score/15**(5-i))%15)
const rank = number => '23456789TJQKA'[number - 2]?.replace('T','10')

function label(score) {
  const [category,top,next] = digits(score)
  if(category===8 && top===14) return '皇家同花顺'
  if(category===2) return '两对 '+rank(top)+' 和 '+rank(next)
  if(category===6) return '葫芦 '+rank(top)+' 带 '+rank(next)
  if(category===4 || category===8) return rank(top)+' 高'+names[category]
  if(category===5) return rank(top)+' 高同花'
  return names[category]+' '+rank(top)
}

function describe(winner, runnerUp, ties) {
  const [category,...values] = digits(winner.score)
  const hand = label(winner.score)
  if(ties) return winner.holeCount===0 ? hand+' · 公共牌平分' : hand+' · 平分'
  if(!runnerUp) return hand+' · 本池唯一有资格'
  const [otherCategory,...otherValues] = digits(runnerUp.score)
  if(category!==otherCategory) return hand+' · 胜 '+label(runnerUp.score)
  const difference = values.findIndex((value,i)=>value!==otherValues[i])
  const madeRanks = [0,1,2,1,1,0,2,1,1][category]
  if([1,2,3,7].includes(category) && difference>=madeRanks) {
    return hand+' · '+rank(values[difference])+' 踢脚胜出'
  }
  if(category===0 || category===5) return hand+' · '+rank(values[difference])+' 大于 '+rank(otherValues[difference])
  return hand+' · 胜 '+label(runnerUp.score)
}

export function explainedResult(game) {
  if(!game?.result) return null
  const result = game.result
  const ranked = result.showdown
    ? game.hole.map((cards,seat)=>game.fold[seat]?null:bestFive([...game.board,...cards]))
    : []
  const pots = result.pots.map(pot=>{
    if(pot.refund) return pot
    if(!result.showdown) return {...pot, best:[], reason:'其余玩家弃牌'}
    const best = pot.winners.map(seat=>({seat,cards:ranked[seat].cards}))
    const closest = pot.eligible.filter(seat=>!pot.winners.includes(seat))
      .map(seat=>ranked[seat]).filter(Boolean).sort((a,b)=>b.score-a.score)[0]
    return {...pot,best,reason:describe(ranked[pot.winners[0]],closest,pot.winners.length>1)}
  })
  return {...result,pots}
}
