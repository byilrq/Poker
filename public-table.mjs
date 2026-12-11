import { randomInt } from 'node:crypto'
import { db, atomic, defaults, digest, BUY_IN, chipRules, cashoutReached, buyInChanged, PRIVATE_PLAYER_ID, opponentMemory, lobbyTurnSeconds, lobbyBotDelay, lobbyAutoTurn, lobbyAutoSettle, lobbySeatOpen, lobbyBotFunds, settleLobbyBots, resetLobbyBotFunds, resetLobbyBotBalance, beginLobbyStackPeriod, recordLobbyStack, recordStats, playerStats, botStyles, strategyMemoryEnabled } from './storage.mjs'
import { deal, legal, valid, play, visible, profiles, bots } from './poker.mjs'
import { timedLocalMove, handStrategies, strategyEngine } from './bot-strategies.mjs'
import { archiveWorthy } from './poker-stats.mjs'
import { claimLobbyPlayer, lobbyNickname, firstLobbyBrowser, lobbyDevice, lobbyPlayer, migrateLobbyPlayer, playerTag, settleLobbyPlayer, deleteLobbyPlayer } from './lobby-players.mjs'

// One durable public table, independent of private rooms. No spectator rows.
const BASE=['bear','owl','eagle','turtle','fox','tiger']
// Archived hands and replays still name the retired seat by its old id; keep an
// icon so those records render instead of throwing.
const retiredIcons={shark:'🐯'}
const HUMAN=Array.from({length:6},(_,i)=>'human'+(i+1))
const lobbySettings=()=>({...defaults,...chipRules(),seats:6,watch:false,provider:'local'})
const publicProfiles={...profiles,...Object.fromEntries(HUMAN.map((id,i)=>[id,{icon:'👤'+(i+1),name:'玩家 '+(i+1),style:'公共桌玩家'}]))}
const lease=5*60*1000
const missedHandLimit=10
const seatCheckTime=30_000
const robotShuffleInterval=120
const replayPageSize=20
const initial=()=>({fundsVersion:1,hand:0,game:null,owners:Array(6).fill(null),active:Array(6).fill(null),slots:[...BASE],due:Date.now()})
db.exec('CREATE TABLE IF NOT EXISTS public_table(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,state TEXT NOT NULL)')
db.exec('CREATE TABLE IF NOT EXISTS public_hand_logs(hand INTEGER PRIMARY KEY,events TEXT NOT NULL,participants TEXT NOT NULL)')
db.exec(`CREATE TABLE IF NOT EXISTS public_replays(id INTEGER PRIMARY KEY AUTOINCREMENT,session INTEGER NOT NULL,
  hand INTEGER NOT NULL,events TEXT NOT NULL,participants TEXT NOT NULL,game TEXT,UNIQUE(session,hand))`)
db.prepare('INSERT OR IGNORE INTO public_table VALUES(1,0,?)').run(JSON.stringify(initial()))
// The uploaded original has no public table; discard only pre-release public states lacking shared accounting.
const previous=JSON.parse(db.prepare('SELECT state FROM public_table WHERE id=1').get().state)
if(!previous.fundsVersion)db.prepare('UPDATE public_table SET version=version+1,state=? WHERE id=1').run(JSON.stringify(initial()))
function read(){const row=db.prepare('SELECT version,state FROM public_table WHERE id=1').get();return {version:row.version,s:JSON.parse(row.state)}}
function write(row,increment=true){if(increment)row.version++;db.prepare('UPDATE public_table SET version=?,state=? WHERE id=1').run(row.version,JSON.stringify(row.s));return row}
const gameSession=s=>s.game?.session??s.session??0
const resetStatus=s=>({session:s.session??0,pending:Boolean(s.robotResetPending),bots:[...(s.robotResetBots??[])]})
function applyBotBalanceResets(s){
  for(const id of s.robotResetBots??[])if(bots.includes(id))resetLobbyBotBalance(id)
  delete s.robotResetBots
}
function applyRobotReset(s,now=Date.now()){
  const g=s.game
  if(g&&g.ids.some(human)){
    const {ids,stacks,button,buyIn}=g
    s.carryAfterReset={ids,stacks,button,buyIn}
  }
  s.game=null
  s.settledAt=null
  s.due=now+(g?settlementDelay(g):0)
  resetLobbyBotFunds()
  opponentMemory.resetRobots(botStyles())
  // 2026-12-11：重置大厅机器人**不再清真人数据**（原来这里调 resetLobbyPlayerHistory()，
  // 会把每个真人的 hands/refills/net、盈亏曲线点和 lobby-human 统计一起抹掉，而弹窗文案承诺的是「保留」）。
  // 真人数据只能由「删除玩家」(deleteLobbyPlayer) / 「删除其他真人玩家」(clearPublicPlayers) 清除。
  db.exec('DELETE FROM public_replays; DELETE FROM public_hand_logs')
  s.robotHands=0
  delete s.robotShufflePending
  s.session=(s.session??0)+1
  s.hand=0
  delete s.robotResetPending
  delete s.robotResetBots
  delete s.robotSeats
  planRobotSeats(s)
}
export function lobbyTableStatus(){
  const {s}=read()
  return {lobbyRobotReset:resetStatus(s),lobbyHumanCount:s.active.filter(player=>player&&!player.released).length}
}
export function lobbyRobotResetStatus(){return lobbyTableStatus().lobbyRobotReset}
export function requestLobbyRobotReset(session){
  if(!Number.isSafeInteger(session)||session<0)throw Error('大厅重置请求无效')
  return atomic(()=>{
    const row=read(),s=row.s
    if(session!==(s.session??0)||s.robotResetPending||(s.hand===0&&!s.game))return resetStatus(s)
    if(s.game&&!s.game.result)s.robotResetPending=true
    else applyRobotReset(s)
    write(row)
    return resetStatus(s)
  })
}
export function requestLobbyBotReset(session,id){
  if(!bots.includes(id))throw Error('机器人无效')
  if(!Number.isSafeInteger(session)||session<0)throw Error('大厅重置请求无效')
  return atomic(()=>{
    const row=read(),s=row.s
    if(session!==(s.session??0)||s.robotResetPending)return resetStatus(s)
    const pending=new Set(s.robotResetBots??[])
    if(s.game&&!s.game.result&&s.game.ids.includes(id))pending.add(id)
    else resetLobbyBotBalance(id)
    if(pending.size)s.robotResetBots=[...pending]
    else delete s.robotResetBots
    write(row)
    return resetStatus(s)
  })
}
const handParticipants=(s,ids)=>ids.map(id=>human(id)?s.active[HUMAN.indexOf(id)]?.key??null:id)
function replayGame(g){
  const {hand,ids,initial,bb,sb,button,board,result,events}=visible(g,-1,true)
  return {hand,ids,initial,bb,sb,button,board,result,events,hole:g.hole}
}
function recordHand(s){
  const g=s.game
  if(gameSession(s)!==(s.session??0)||!archiveWorthy(g,chipRules().archiveThreshold))return
  db.prepare(`INSERT INTO public_replays(session,hand,events,participants,game) VALUES(?,?,?,?,?)
    ON CONFLICT(session,hand) DO UPDATE SET game=excluded.game`)
    .run(gameSession(s),g.hand,JSON.stringify(g.events),JSON.stringify(handParticipants(s,g.ids)),JSON.stringify(replayGame(g)))
}
const human=id=>HUMAN.includes(id)
function restoreStackCurves(s){
  if(!db.prepare("INSERT OR IGNORE INTO app_meta VALUES('lobby-stack-curves-v1','1')").run().changes)return
  let previous=null
  for(const row of db.prepare('SELECT game,participants FROM public_replays WHERE session=? AND game IS NOT NULL ORDER BY hand').iterate(s.session??0)){
    const game=JSON.parse(row.game), participants=JSON.parse(row.participants)
    recoverStartingStacks(game,participants)
    const stacks=[...game.initial]
    for(const event of game.events){
      if(['sb','bb','call','raise'].includes(event.action))stacks[event.seat]-=event.amount
      if(event.action==='award'||event.action==='refund')stacks[event.seat]+=event.amount
    }
    game.ids.forEach((id,i)=>{if(!human(id))recordLobbyStack(id,stacks[i])})
    previous={hand:game.hand,participants,stacks:new Map(game.ids.map((id,i)=>[id,stacks[i]]))}
  }
  if(s.game&&!s.game.result&&gameSession(s)===(s.session??0))
    recoverStartingStacks(s.game,handParticipants(s,s.game.ids))

  function recoverStartingStacks(game,participants){
    const linked=previous&&previous.hand+1===game.hand
    const entered=linked&&participants.some(id=>typeof id==='number'&&!previous.participants.includes(id))
    game.ids.forEach((id,i)=>{
      if(human(id))return
      const chips=game.initial[i]
      if(linked&&!entered&&previous.stacks.get(id)===chips)return
      const opening=!linked&&game.hand>1?BUY_IN:chips
      beginLobbyStackPeriod(id,opening)
      if(chips!==opening)recordLobbyStack(id,chips)
    })
  }
}
atomic(()=>{
  const row=read()
  if(!row.s.playerAccounts){
    for(const list of [row.s.active,row.s.owners])for(const entry of list)if(entry){
      const player=migrateLobbyPlayer(entry.key,entry.name||'玩家')
      entry.key=player
      entry.name=lobbyPlayer(player).nickname
    }
    row.s.playerAccounts=true
  }
  for(const player of [...row.s.owners,...row.s.active])if(player&&!player.browser)
    player.browser=firstLobbyBrowser(player.key)??null
  if(row.s.stopped){delete row.s.stopped;row.s.due=Date.now()}
  db.prepare(`INSERT OR IGNORE INTO public_replays(session,hand,events,participants)
    SELECT ?,hand,events,participants FROM public_hand_logs ORDER BY hand`).run(row.s.session??0)
  db.exec('DELETE FROM public_hand_logs')
  if(row.s.game?.result){
    recordHand(row.s)
    if(row.s.robotResetPending)applyRobotReset(row.s)
    else{applyBotBalanceResets(row.s);planRobotSeats(row.s)}
    if(!row.s.settledAt)row.s.due=nextDue(row.s,Date.now())
    else row.s.due=Math.min(row.s.due,row.s.settledAt+settlementDelay(row.s.game))
  }else if(!row.s.game)planRobotSeats(row.s)
  else if(row.s.game.clockwiseLobby)row.s.robotSeats??=row.s.game.ids
  restoreStackCurves(row.s)
  if(db.prepare("INSERT OR IGNORE INTO app_meta VALUES('lobby-selective-replays-v1','1')").run().changes){
    const remove=db.prepare('DELETE FROM public_replays WHERE id=?')
    const update=db.prepare('UPDATE public_replays SET game=? WHERE id=?')
    for(const {id,game} of db.prepare('SELECT id,game FROM public_replays').all()){
      const replay=game&&JSON.parse(game)
      if(!replay||!archiveWorthy(replay)){remove.run(id);continue}
      if(replay.hideHoleUntilShowdown){
        delete replay.hideHoleUntilShowdown
        update.run(JSON.stringify(replay),id)
      }
    }
  }
  row.s.robotHands??=0
  const now=Date.now()
  if(row.s.game&&!row.s.game.result&&human(row.s.game.ids[row.s.game.turn])&&
    (row.s.due<=now||row.s.readyAt>now))row.s.due=now+lobbyTurnSeconds()*1000
  delete row.s.readyAt
  write(row)
})
const hash=key=>key?digest(key):null
const identity=o=>({name:o.name||'玩家',tag:playerTag(o.key)})
const occupant=(key,browser,seen)=>({key,browser,seen,name:lobbyPlayer(key).nickname,missedHands:0})
const seatOf=(arr,key,browser)=>key?arr.findIndex(o=>o?.key===key&&(browser===undefined||o.browser===browser)):-1
const activeSeat=(s,key,browser)=>key?s.active.findIndex(o=>o?.key===key&&o.browser===browser&&!o.released):-1
const pendingSeatCheck=s=>s.owners.some(owner=>owner?.checkUntil)
function keepingSeat(s,i){
  const active=s.active[i],owner=s.owners[i]
  return Boolean(active&&owner&&!active.released&&active.key===owner.key&&active.browser===owner.browser)
}
function humanWait(s){return Boolean((s.game?.result||s.carryAfterReset)&&s.active.some((_,i)=>keepingSeat(s,i)))}
function settlementDelay(game){
  if(!game.ids.some(human))return Math.round(lobbyAutoSettle()*1000)
  return game.result.showdown?6_000:2_000
}
function nextDue(s,now){
  const g=s.game
  s.settledAt=g?.result?now:null
  if(!g)return s.due
  if(g.result)return now+settlementDelay(g)
  if(human(g.ids[g.turn]))return now+lobbyTurnSeconds()*1000
  const hasHuman=s.active.some(player=>player&&!player.released)
  return now+(hasHuman?Math.round(lobbyBotDelay()*1000):Math.round(lobbyAutoTurn()*1000))
}
// Seating and ranking follow the cumulative won/lost total, not the balance: a robot
// that busted is topped back up to RESET_FUNDS, so its balance no longer shows who lost.
function nextLobbySeat(s,funds=lobbyBotFunds()){
  const free=s.slots.flatMap((_,i)=>!s.owners[i]&&(!s.active[i]||s.active[i].released)?[i]:[])
  const robots=free.filter(i=>BASE.includes(s.slots[i]))
  if(!robots.length)return free[0]
  return robots.reduce((seat,i)=>funds[s.slots[i]].net<funds[s.slots[seat]].net?i:seat)
}
function bankrollOrder(slots,funds){
  return slots.filter(id=>Object.hasOwn(funds,id)).sort((a,b)=>funds[b].net-funds[a].net)
}
function planRobotSeats(s,funds=lobbyBotFunds(),shuffle=false){
  const ranked=bankrollOrder(s.slots,funds)
  if(ranked.length!==BASE.length){
    delete s.robotSeats
    return null
  }
  const bottom=ranked.at(-1)
  const previous=s.robotSeats??(s.game?.clockwiseLobby&&gameSession(s)===(s.session??0)?s.game.ids:null)
  if(previous&&!shuffle&&previous[0]===bottom)return s.robotSeats=previous
  if(previous&&s.game?.clockwiseLobby&&gameSession(s)===(s.session??0))s.robotShufflePending=true
  const middle=s.slots.filter(id=>id!==bottom)
  const prior=previous?.filter(id=>id!==bottom)
  do {
    for(let i=middle.length-1;i>0;i--){
      const j=randomInt(i+1)
      ;[middle[i],middle[j]]=[middle[j],middle[i]]
    }
  } while(prior&&middle.every((id,i)=>id===prior[i]))
  s.robotSeats=[bottom,...middle]
  return s.robotSeats
}
function resetRobotDealer(s){
  return !s.game?.clockwiseLobby||gameSession(s)!==(s.session??0)||Boolean(s.robotShufflePending)
}
function settle(s,now){
  const g=s.game
  settleLobbyBots(g)
  opponentMemory.settle('lobby',gameSession(s),g,handParticipants(s,g.ids))
  for(const [i,id] of g.ids.entries())if(human(id)){
    const slot=HUMAN.indexOf(id),player=s.active[slot].key
    settleLobbyPlayer(player,g.stacks[i]-g.initial[i])
    recordStats('lobby-human',0,player,g,i)
    if(keepingSeat(s,slot)){
      const owner=s.owners[slot]
      const actions=g.events.filter(event=>event.seat===i)
      if(actions.some(event=>event.source==='human'))owner.missedHands=0
      else if(actions.some(event=>event.action==='fold'&&event.source==='timeout')){
        owner.missedHands=(owner.missedHands??0)+1
        if(owner.missedHands>=missedHandLimit)owner.checkUntil=now+seatCheckTime
      }
    }
  }
  recordHand(s)
  if(s.deletePlayersPending)clearPublicPlayers(s)
  if(s.robotResetPending)applyRobotReset(s,now)
  else{
    applyBotBalanceResets(s)
    if(g.clockwiseLobby)s.robotHands=(s.robotHands??0)+1
    const shuffle=g.clockwiseLobby&&s.robotHands%robotShuffleInterval===0
    if(shuffle)s.robotShufflePending=true
    planRobotSeats(s,lobbyBotFunds(),shuffle)
  }
}
function start(s,now){
  s.owners=s.owners.map((o,i)=>o&&(keepingSeat(s,i)||now-o.seen<lease)?o:null)
  const settings=lobbySettings()
  const old=s.game??s.carryAfterReset, oldSlots=s.slots, oldOwners=s.active
  s.active=s.owners.map(o=>o?{key:o.key,browser:o.browser,name:o.name||'玩家'}:null)
  // Cash out all seats only after the previous hand is settled. Account balances
  // already include its P/L, so starting a new stack must not credit it twice.
  const resetStacks=s.active.some(player=>player&&!oldOwners.some(owner=>owner?.key===player.key&&!owner.released))||
    cashoutReached(old,settings)||buyInChanged(old,settings)
  const resetRobotStacks=Boolean(s.carryAfterReset)||gameSession(s)!==(s.session??0)
  delete s.carryAfterReset
  const pool=lobbyBotFunds()
  s.slots=BASE.map((base,slot)=>s.active[slot]?HUMAN[slot]:base)
  const pure=!s.active.some(Boolean)
  const stacksBySlot=s.slots.map((id,slot)=>{
    const isHuman=human(id)
    const i=old?.ids.indexOf(id)??-1
    const same=i>=0&&(!isHuman||oldOwners[slot]?.key===s.active[slot]?.key)
    const freshStack=resetStacks||(resetRobotStacks&&!isHuman)
    const carry=!freshStack&&same&&old.stacks[i]>0
    // Every seat opens a hand with at least one buy-in. Balances are bookkeeping that
    // may go negative, so the stack is no longer capped by them.
    const requested=carry?old.stacks[i]:settings.buyIn
    const chips=Math.max(requested,settings.buyIn)
    if(!isHuman&&(!carry||chips!==old.stacks[i]))beginLobbyStackPeriod(id,chips)
    return chips
  })
  const ids=planRobotSeats(s,pool)??s.slots
  const stacks=pure?ids.map(id=>stacksBySlot[s.slots.indexOf(id)]):stacksBySlot
  const lastSlot=old?oldSlots.indexOf(old.ids[old.button]):-1
  const button=pure?
    (resetRobotDealer(s)?0:(old.button+1)%ids.length):
    (lastSlot+1)%ids.length
  delete s.robotShufflePending
  s.game=deal({...settings,ids,stacks,button,hand:++s.hand})
  s.game.buyIn=settings.buyIn
  s.game.cashoutMultiple=settings.cashoutMultiple
  if(pure)s.game.clockwiseLobby=true
  s.game.session=s.session??0
  s.game.strategyEngine=strategyEngine
  s.game.adaptive=strategyMemoryEnabled()
  s.game.strategies=handStrategies(ids,botStyles(),s.game.adaptive)
  s.game.opponentEpochs=opponentMemory.currentEpochs()
  if(s.game.adaptive)s.game.tendencies=opponentMemory.tendencies(ids,handParticipants(s,ids),s.game.opponentEpochs)
  if(s.game.result)settle(s,now)
  s.due=nextDue(s,now)
}
function snapshot(row,key,browser){
  const s=row.s,active=activeSeat(s,key,browser),reserved=seatOf(s.owners,key,browser)
  const observer=active<0?-1:s.game?.ids.indexOf(HUMAN[active])??-1
  const roster={...publicProfiles}
  for(let i=0;i<6;i++)if(s.active[i]){
    const p=identity(s.active[i]);roster[HUMAN[i]]={icon:'👤',name:p.name,tag:p.tag,style:'公共桌真人'}
  }
  const member=key?lobbyPlayer(key):null,funds=lobbyBotFunds(),available=nextLobbySeat(s,funds)
  const ranked=bankrollOrder(s.slots,funds),robotSeats=s.robotSeats??null
  const bankrollLeader=ranked[0]??null,bankrollLast=ranked.at(-1)??null
  const now=Date.now(),waiting=humanWait(s),checking=pendingSeatCheck(s)
  const replayAvailable=Boolean(s.game?.result&&gameSession(s)===(s.session??0))
  const replayId=replayAvailable?db.prepare('SELECT id FROM public_replays WHERE session=? AND hand=?').get(gameSession(s),s.game.hand)?.id:null
  const game=visible(s.game,observer,true)
  if(game&&observer<0)game.hole=s.game.hole.map(cards=>[...cards])
  if(game)delete game.tendencies
  const nextRobotDealer=game?.result&&robotSeats&&resetRobotDealer(s)&&
    !s.owners.some(owner=>owner&&now-owner.seen<lease)?robotSeats[0]:null
  return {mode:'public',tableNumber:1,session:s.session??0,hand:s.hand,revision:row.version,
    settings:{...lobbySettings(),adaptive:strategyMemoryEnabled()},profiles:roster,players:{},running:true,notice:'',
    bankrollLeader,bankrollLast,robotSeats,nextRobotDealer,lobbySeatOpen:lobbySeatOpen(),
    canNext:!checking&&waiting&&active>=0&&keepingSeat(s,active),waiting,replayId,replayAvailable,seatChecksPending:checking,
    seatCheck:reserved>=0&&s.owners[reserved].checkUntil?{deadline:s.owners[reserved].checkUntil}:null,
    viewerIdentity:member?identity({key,name:member.nickname}):null,
    game,publicSlots:s.slots.map((id,i)=>({id,available:i===available,pending:!!s.owners[i]&&s.owners[i].key!==s.active[i]?.key,
      leaving:!!s.active[i]&&!keepingSeat(s,i),
      pendingIdentity:s.owners[i]&&s.owners[i].key!==s.active[i]?.key?identity(s.owners[i]):null})),
    viewerSlot:active>=0?active:reserved,joined:active>=0,reserved:reserved>=0,deadline:s.due,serverNow:Date.now()}
}
export function publicHistory(before=Number.MAX_SAFE_INTEGER){
  const rows=db.prepare('SELECT id,session,hand FROM public_replays WHERE id<? ORDER BY id DESC LIMIT ?')
    .all(before,replayPageSize+1)
  return {hands:rows.slice(0,replayPageSize),nextBefore:rows.length>replayPageSize?rows[replayPageSize-1].id:null}
}
export function publicReplay(id){
  const s=read().s
  const current=id===null&&s.game?.result&&gameSession(s)===(s.session??0)
  const archived=id===null?null:db.prepare('SELECT * FROM public_replays WHERE id=?').get(id)
  if(!current&&!archived)return null
  const participants=current?handParticipants(s,s.game.ids):JSON.parse(archived.participants)
  const labels=participants.map(player=>typeof player==='string'?profiles[player]?.icon??retiredIcons[player]??'?':player===null?'玩家':lobbyPlayer(player)?.nickname??'玩家')
  return {game:current?replayGame(s.game):JSON.parse(archived.game),labels,session:current?gameSession(s):archived.session}
}
export function lobbyPlayerStatus(){
  const {active,owners}=read().s,status=new Map()
  for(const player of owners)if(player)status.set(player.key,player.checkUntil?'待确认留席':'已预约')
  for(const player of active)if(player&&!player.released&&status.get(player.key)!=='待确认留席')
    status.set(player.key,status.has(player.key)?'已落座':'本手后下桌')
  return status
}
function leaveSeat(s,i,confirmed=false){
  if(confirmed&&keepingSeat(s,i))s.active[i].released=true
  s.owners[i]=null
}
function expireSeatChecks(s,now){
  let expired=false
  for(const [i,owner] of s.owners.entries())if(owner?.checkUntil&&now>=owner.checkUntil){
    leaveSeat(s,i,true)
    expired=true
  }
  return expired
}
export function publicGet(secret){
  return atomic(()=>{
    const row=read(),browser=hash(secret),key=lobbyDevice(browser),i=seatOf(row.s.owners,key,browser),now=Date.now()
    if(i>=0&&now-row.s.owners[i].seen>=15000){row.s.owners[i].seen=now;write(row,false)}
    return snapshot(row,key,browser)
  })
}
export function publicAction(secret,input){
  if(input.action==='pause')throw Object.assign(Error('大厅牌局持续运行'),{status:403})
  if(input.action==='join'&&!lobbySeatOpen())throw Object.assign(Error('管理员已暂停大厅上桌，请稍后再试'),{status:403})
  return atomic(()=>{
  const row=read(),s=row.s,browser=hash(secret),now=Date.now()
  if(!browser)throw Error('请刷新大厅')
  let key=lobbyDevice(browser)
  if(input.action==='join'||input.action==='nickname'){
    if(s.deletePlayersPending)throw Object.assign(Error('大厅正在清理真人账号，请等本手结束'),{status:409})
    const name=lobbyNickname(input.name)
    if(name!==undefined){
      const prior=key
      key=claimLobbyPlayer(browser,name)
      const oldSeat=seatOf(s.owners,prior,browser)
      if(prior!==key&&oldSeat>=0)s.owners[oldSeat]=null
    }
    if(input.action==='join'&&key){
      const otherBrowser=player=>player?.key===key&&player.browser!==browser
      if(s.owners.some(otherBrowser)||s.active.some(player=>!player?.released&&otherBrowser(player)))
        throw Object.assign(Error('这个昵称已在牌桌上或已预约，请等当前玩家下桌'),{status:409})
    }
  }
  const active=activeSeat(s,key,browser),reserved=seatOf(s.owners,key,browser)
  if(input.action==='nickname'){
    if(!key)throw Error('请输入昵称')
  }else if(input.action==='join'){
    if(reserved>=0){s.owners[reserved].seen=now;return snapshot(write(row),key,browser)}
    if(active>=0){if(s.owners[active])throw Error('该席位已被预约');s.owners[active]=occupant(key,browser,now)}
    else{
      if(!key)throw Error('请先输入昵称')
      const i=nextLobbySeat(s)
      if(i===undefined)throw Error('公共桌已满')
      s.owners[i]=occupant(key,browser,now)
    }
  }else if(input.action==='seat-check'){
    if(typeof input.keep!=='boolean'||!Number.isSafeInteger(input.deadline))throw Error('留席确认无效')
    const expired=expireSeatChecks(s,now)
    const owner=s.owners[reserved]
    if(!owner?.checkUntil||owner.checkUntil!==input.deadline)return snapshot(expired?write(row):row,key,browser)
    if(input.keep){
      delete owner.checkUntil
      owner.missedHands=0
      owner.seen=now
    }else leaveSeat(s,reserved,true)
  }else if(input.action==='leave'){
    if(reserved>=0)leaveSeat(s,reserved)
    else return snapshot(row,key,browser)
  }else{
    const g=s.game
    if(input.action==='start'){
      // An automatic deal or another player may already have opened the requested hand.
      const outdated=input.afterHand===undefined?input.revision!==row.version:
        input.afterHand!==(g?.hand??null)||input.afterSession!==gameSession(s)
      if(outdated)return snapshot(row,key,browser)
      if(!(g?.result||s.carryAfterReset)||active<0||!keepingSeat(s,active))throw Object.assign(Error('只有已上桌的真人可开启下一手'),{status:403})
      if(pendingSeatCheck(s))return snapshot(row,key,browser)
      s.owners[active].seen=now
      start(s,now)
    }else{
        if(input.revision!==row.version)throw Object.assign(Error('牌局已更新，请重试'),{status:409})
      if(!g||g.result||active<0||g.ids[g.turn]!==HUMAN[active]||now>=s.due||!valid(legal(g),input))throw Error('当前动作不可用或已超时')
      play(g,input,'human');if(g.result)settle(s,now);s.due=nextDue(s,now)
      if(reserved>=0)s.owners[reserved].seen=now
    }
  }
  return snapshot(write(row),key,browser)
  })
}
export function publicTick(now=Date.now()){
  return atomic(()=>{
    const row=read(),s=row.s
    const expired=expireSeatChecks(s,now)
    if(pendingSeatCheck(s)||s.due>now){
      if(expired)write(row)
      return
    }
    if(!s.game||s.game.result)start(s,now)
    else{
      const g=s.game,id=g.ids[g.turn]
      if(human(id))play(g,{action:'fold'},'timeout')
      else{
        const session=gameSession(s), players=handParticipants(s,g.ids)
        const offset=g.events.length
        let strategy
        const move=timedLocalMove(g,visible(g,g.turn),Math.random,{
          table:'lobby',session,players,
          profile:()=>opponentMemory.decision(g,players,id),
          record:report=>{strategy=report}
        })
        play(g,move,'local')
        if(strategy){
          g.events[offset].strategy=strategy
          opponentMemory.recordDecision('lobby',id,strategy)
        }
      }
      if(g.result)settle(s,now)
      s.due=nextDue(s,now)
    }
    write(row)
  })
}
function detachPlayers(s,ids){
  if(!ids.length)return
  const removing=new Set(ids)
  s.owners=s.owners.map(player=>removing.has(player?.key)?null:player)
  s.active=s.active.map((player,i)=>{
    if(!removing.has(player?.key))return player
    s.slots[i]=null
    if(s.game?.tendencies)delete s.game.tendencies[HUMAN[i]]
    return null
  })
  opponentMemory.forgetHumans(ids)
  const list=JSON.stringify(ids)
  db.prepare(`UPDATE public_replays SET participants=(SELECT json_group_array(
    CASE WHEN type='integer' AND value IN (SELECT value FROM json_each(?)) THEN NULL ELSE value END)
    FROM json_each(public_replays.participants))
    WHERE EXISTS(SELECT 1 FROM json_each(public_replays.participants)
      WHERE type='integer' AND value IN (SELECT value FROM json_each(?)))`).run(list,list)
}

function clearPublicPlayers(s){
  const ids=db.prepare('SELECT id FROM lobby_players WHERE id>=2').all().map(row=>row.id)
  detachPlayers(s,ids)
  for(const id of ids){
    db.prepare("DELETE FROM poker_stats WHERE scope='lobby-human' AND room=0 AND player=?").run(String(id))
    db.prepare("DELETE FROM lobby_opponent_memory WHERE scope='lobby-human' AND player=?").run(String(id))
  }
  db.prepare('DELETE FROM lobby_players WHERE id>=2').run()
  delete s.deletePlayersPending
}
export function lobbyDeletePlayersPending(){return Boolean(read().s.deletePlayersPending)}
export function requestDeletePublicPlayers(){
  return atomic(()=>{
    const row=read(),s=row.s
    if(s.game&&!s.game.result&&s.active.some(player=>player&&player.key>=2))s.deletePlayersPending=true
    else clearPublicPlayers(s)
    write(row)
  })
}

export function removePublicPlayer(id,{ownerReset=false}={}){
  if(id===PRIVATE_PLAYER_ID&&!ownerReset)throw Error('闲 #0001 是私人桌固定账号，只能重置')
  const row=read(),s=row.s
  if(seatOf(s.active,id)>=0&&s.game&&!s.game.result)throw Error('该玩家正在大厅对局，请等本手结束')
  detachPlayers(s,[id])
  write(row)
}
