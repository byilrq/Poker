import { profiles, deal, bots } from './poker.mjs'
import { handStrategies, strategyEngine } from './bot-strategies.mjs'
import { capital, journal, BUY_IN, RESET_FUNDS, botFunds, reserveBots, privateKey, setBotFunds, resetBotFunds, syncFunds, botStyles, setBotStyles, strategyMemoryEnabled, setStrategyMemory } from './storage.mjs'
import { rememberedOpponents } from './memory.mjs'

export const buyin=()=>BUY_IN
const tableSizes=[2,3,4,5,6]
function integer(value,min,max,label) {
  if(!Number.isSafeInteger(value)||value<min||value>max) throw Error(label+'超出范围')
}
export function validate(c) {
  if(!c||!tableSizes.includes(c.seats)||typeof c.watch!=='boolean') throw Error('座位设置无效')
  if(c.adaptive!==undefined&&typeof c.adaptive!=='boolean')throw Error('对手记忆选项无效')
  integer(c.sb,1,10000,'小盲'); integer(c.bb,c.sb+1,100000,'大盲'); integer(c.depth,2,10000,'买入 BB')
  integer(c.timeout,1,20,'超时秒数')
  const cloudPerHand=c.cloudPerHand??2
  integer(cloudPerHand,1,8,'每手调用次数')
  if(!['local','cloudflare','openai'].includes(c.provider)) throw Error('鸮策略无效')
  if(typeof c.model!=='string'||c.model.length>160||!c.model.trim()) throw Error('模型名无效')
  if(!Array.isArray(c.lineup)||c.lineup.length!==6||new Set(c.lineup).size!==6||c.lineup.some(id=>!bots.includes(id))) throw Error('机器人名单无效')
  return {seats:c.seats,watch:c.watch,sb:c.sb,bb:c.bb,depth:100,lineup:c.lineup,provider:c.provider,model:c.model.trim(),timeout:c.timeout,cloudPerHand}
}
export function begin(room,s) {
  const c=s.settings, old=s.game
  if(old&&!old.result) throw Error('当前手牌尚未结束')
  const pool=botFunds()
  // Depleted or temporarily fully reserved animals sit out; later hands can bring them back.
  const candidates=c.lineup.filter(id=>pool[id].available>0)
  const ids=c.watch?candidates.slice(0,c.seats):['hero',...candidates.slice(0,c.seats-1)]
  if(ids.length<2){s.running=false;s.notice='可用机器人不足，请在设置中重置已破产的机器人。';return}
  const entering=s.newTable||!old
  const joining=ids.map(id=>entering||!old.ids.includes(id)||!old.stacks[old.ids.indexOf(id)]||s.reseat?.includes(id))
  const stacks=ids.map((id,i)=>{
    const target=joining[i]?BUY_IN:old.stacks[old.ids.indexOf(id)]
    return id==='hero'?target:Math.min(target,pool[id].available)
  })
  syncFunds(s)
  if(ids.includes('hero')&&s.players.hero.balance<stacks[ids.indexOf('hero')]){
    const delta=stacks[ids.indexOf('hero')]-s.players.hero.balance
    s.players.hero.balance+=delta;capital(room,s,'hero','rebuy',delta)
  }
  const priorButton=old?ids.indexOf(old.ids[old.button]):-1
  const button=(priorButton+1)%ids.length
  if(old) old.ids.forEach((id,i)=>{
    if(entering||s.reseat?.includes(id)) capital(room,s,id,'cashout',old.stacks[i])
  })
  s.game=deal({...c,ids,stacks,button,hand:++s.hand})
  s.game.strategyEngine=strategyEngine
  s.game.adaptive=strategyMemoryEnabled()
  s.game.strategies=handStrategies(ids,botStyles(),s.game.adaptive)
  s.game.cloudPerHand=c.cloudPerHand??2
  if(s.game.adaptive)s.game.tendencies=rememberedOpponents(s,ids.length,c.watch)
  reserveBots(privateKey(room),s.game)
  ids.forEach((id,i)=>{if(joining[i])capital(room,s,id,'buyin',stacks[i])})
  s.reseat=[]
  s.newTable=false
  s.notice=''
  journal(room,s,0)
}
export function config(room,s,req) {
  if((s.cfgVersion||0)!==req.cfgVersion) throw Error('设置已经更新，请重新打开')
  const c=validate(req.settings)
  if(req.botStyles!==undefined)setBotStyles(req.botStyles)
  if(req.strategyEngine!==undefined&&req.strategyEngine!==strategyEngine)throw Error('本地策略无效')
  if(req.settings.adaptive!==undefined)setStrategyMemory(req.settings.adaptive)
  syncFunds(s)
  const funds=Object.entries(req.funds||{})
  for(const [id,value] of funds) {
    if(bots.includes(id)&&req.fundsBefore?.[id]!==undefined&&req.fundsBefore[id]!==s.players[id].balance)throw Error('机器人资金已更新，请刷新设置后重试')
    if(!Object.hasOwn(profiles,id)) throw Error('身份无效')
    integer(value,0,1000000000,'总资金')
    if(s.game&&!s.game.result&&s.game.ids.includes(id)) throw Error('请在本手结束后调整入座玩家资金')
  }
  for(const [id,value] of funds) {
    if(bots.includes(id))setBotFunds(id,value)
    const delta=value-s.players[id].balance
    s.players[id].balance=value
    capital(room,s,id,'adjust',delta)
  }
  const changed=['seats','watch','bb','sb','depth'].some(k=>c[k]!==s.settings[k])||c.lineup.join()!==s.settings.lineup.join()
  s.newTable=s.newTable||changed||funds.length>0
  s.settings=c
  s.running=false
  s.notice=''
  s.cfgVersion=(s.cfgVersion||0)+1
}
export function reset(room,s,id,version) {
  if(version!==(s.cfgVersion||0)) throw Error('设置已变动，请刷新')
  if(id!=='all'&&!bots.includes(id)) throw Error('请选择要重置的机器人')
  syncFunds(s)
  const targets=id==='all'?Object.keys(s.players):[id]
  for(const player of targets){
    const p=s.players[player]
    if(bots.includes(player))resetBotFunds(player)
    const delta=RESET_FUNDS-p.balance
    p.epoch++;p.profit=0;p.balance=RESET_FUNDS
    capital(room,s,player,'reset',delta)
  }
  s.reseat=[...new Set([...(s.reseat||[]),...targets])]
  s.notice=''
  s.cfgVersion=(s.cfgVersion||0)+1
}
export function dueAt(s) {
  const g=s.game
  if(g&&!g.result && g.ids[g.turn]!=='hero') return Date.now()+750
  if(s.running && g?.result && s.settings.watch) return Date.now()+2200
  return null
}

