import { preflopObservations } from './memory.mjs'

export function handStats(g,seat){
  const events=g.events.filter(event=>event.seat===seat)
  const preflop=events.filter(event=>event.street===0)
  const flop=g.board.length>=3&&!preflop.some(event=>event.action==='fold')
  const showdown=Boolean(g.result.showdown&&!g.fold[seat])
  const postflop=events.filter(event=>event.street>0)
  const aggression=postflop.filter(event=>event.action==='raise').length
  const faced=preflopObservations(g.events).faced.get(seat)
  return {
    hands:1,
    vpip:Number(preflop.some(event=>['call','raise'].includes(event.action))),
    pfr:Number(preflop.some(event=>event.action==='raise')),
    facedRaise:Number(faced!==undefined),
    foldedToRaise:Number(faced===true),
    flops:Number(flop),showdowns:Number(showdown),
    showdownWins:Number(showdown&&events.some(event=>event.action==='award')),
    aggression,
    aggressionActions:aggression+postflop.filter(event=>['call','fold'].includes(event.action)).length,
    netBB:(g.stacks[seat]-g.initial[seat])/g.bb,
  }
}
