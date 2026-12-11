import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { db, atomic, token, digest, openRoom, privateRow, privateParticipants, syncFunds, botFundProfile, lobbyStackProfile, PRIVATE_TABLE_NUMBER, PRIVATE_PLAYER_ID, RESET_FUNDS, save, journal, finishedHand, listHands, markHand, ownerReserved, resetPrivatePlayerData, lobbyTurnSeconds, setLobbyTurnSeconds, lobbyBotDelay, setLobbyBotDelay, lobbyAutoTurn, setLobbyAutoTurn, lobbyAutoSettle, setLobbyAutoSettle, lobbySeatOpen, setLobbySeatOpen, chipRules, setChipRules, lobbyBotFunds, botStyles, opponentMemory, strategyMemoryEnabled } from './storage.mjs'
import { visible, profiles, bots, play, valid, legal } from './poker.mjs'
import { config, begin, reset, dueAt, privateSettings } from './table.mjs'
import { botMove, cloudProviders, ModelError, probeModel, providers } from './opponents.mjs'
import { modelStatus, modelReady, runModel } from './model-runtime.mjs'
import { setCloudflareCredentials,clearCloudflareCredentials } from './cloudflare-credentials.mjs'
import { publicGet, publicAction, publicTick, publicHistory, publicReplay, lobbyPlayerStatus, removePublicPlayer, requestDeletePublicPlayers, lobbyDeletePlayersPending, lobbyTableStatus, requestLobbyRobotReset, requestLobbyBotReset } from './public-table.mjs'
import { lobbyDevice, lobbyPlayers, lobbyPlayerProfile, resetLobbyOwner, deleteLobbyPlayer, LOBBY_PLAYER_LIMIT } from './lobby-players.mjs'
import { botStylePresets } from './strategies/profiles.mjs'
import { strategyEngine, strategyOptions, trainingDecision } from './bot-strategies.mjs'
import { warmMetacap } from './strategies/metacap/index.mjs'

process.env.POKER_PRIVATE_ROUTE='1'
const botStyleOptions=Object.fromEntries(Object.entries(botStylePresets).map(([id,preset])=>[id,preset.style]))
const avatars=Object.values(profiles).flatMap(profile=>profile.avatar?[profile.avatar]:[])
const staticFiles=['index.html','app.js','style.css','hand-rank.mjs','equity-worker.mjs','replay-frames.mjs',...avatars]
const files=new Map(staticFiles.map(file=>[file==='index.html'?'/':'/'+file,readFileSync(new URL('public/'+file,import.meta.url))]))
const security={
  'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; worker-src 'self'",
}
function handNumber(value) {
  const number=Number(value)
  if(!Number.isSafeInteger(number)||number<1) throw Error('手牌编号无效')
  return number
}
function reply(res,status,data,extra={}) {
  const body=JSON.stringify(data)
  res.writeHead(status,{...security,'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(body),...extra})
  res.end(body)
}
// Polling the same action returns the same suggestion without re-sampling.
const trainingCache=new Map()
function trainingHint(s,room){
  const {game:g,settings:c}=s
  if(c.trainingEnabled&&c.trainingStyle==='metacap')warmMetacap()
  if(!c.trainingEnabled||!g||g.result||g.ids[g.turn]!=='hero')return null
  const key=g.hand+':'+g.events.length+':'+c.trainingStyle
  const previous=trainingCache.get(room)
  if(previous?.key===key)return previous.hint
  const actors=privateParticipants(g)
  const hint=trainingDecision(visible(g,g.turn),c.trainingStyle,room,
    ()=>opponentMemory.decision(g,actors,String(g.privatePlayer??'hero')),actors)
  trainingCache.set(room,{key,hint})
  return hint
}
const lobbyBotList=()=>{const funds=lobbyBotFunds();return bots.map(id=>({id,net:funds[id]?.net??0}))}
function snapshot(s,revision,room) {
  syncFunds(s)
  const g=s.game
  const setting=g&&!g.result?g:s.settings
  const owl=g?.ids.indexOf('owl')??-1
  const lastOwl=g&&!g.result&&owl>=0?g.events.findLast(e=>e.seat===owl&&e.source):null
  const owlAI=lastOwl?.source!=='fallback'&&modelReady(room,setting)
  return {mode:'private',tableNumber:PRIVATE_TABLE_NUMBER,resetFunds:RESET_FUNDS,owlAI,revision,
    settings:{...privateSettings(s.settings),adaptive:strategyMemoryEnabled()},
    lobbyTurnSeconds:lobbyTurnSeconds(),lobbyBotDelay:lobbyBotDelay(),lobbyAutoTurn:lobbyAutoTurn(),lobbyAutoSettle:lobbyAutoSettle(),lobbySeatOpen:lobbySeatOpen(),lobbyBots:lobbyBotList(),cfgVersion:s.cfgVersion||0,players:s.players,profiles,running:s.running,notice:s.notice,
    providers:providers(),cloudProtected:true,openaiModel:process.env.OPENAI_MODEL||'',botStyles:botStyles(),botStyleOptions,
    strategyEngine,strategyOptions,...lobbyTableStatus(),trainingHint:trainingHint(s,room),
    game:visible(s.game,s.game?.ids.indexOf('hero')??-1,true)}
}
function appendMove(room,s,move,source,reason,strategy) {
  const start=s.game.events.length, actor=s.game.ids[s.game.turn]
  play(s.game,move,source)
  const event=s.game.events[start]
  if(reason)event.reason=reason
  if(strategy){
    event.strategy=strategy
    opponentMemory.recordDecision('private:'+room,actor,strategy)
  }
  journal(room,s)
}
const inflight=new Set()
async function tick(row) {
  if(inflight.has(row.id)) return
  inflight.add(row.id)
  try {
    const s=JSON.parse(row.state), g=s.game
    const table='private:'+row.id
    const actors=g&&!g.result?privateParticipants(g):[]
    const turn=g&&!g.result?await botMove(g,(context,call)=>runModel(row.id,context,call),table,
      ()=>opponentMemory.decision(g,actors,g.ids[g.turn]),actors):null
    atomic(()=>{
      const current=db.prepare('SELECT version FROM rooms WHERE id=?').get(row.id)
      if(!current||current.version!==row.version) return
      if(turn) appendMove(row.id,s,turn.move,turn.source,turn.reason,turn.strategy)
      else s.running=false
      save(row,s,turn?'bot':'deal',turn||{hand:s.hand},dueAt(s))
    })
  } catch(e) { console.error('Table recovery:',e.message) }
  finally { inflight.delete(row.id) }
}
const worker=setInterval(()=>{
  try{publicTick()}catch(e){console.error('Public table:',e.message)}
  for(const row of db.prepare('SELECT id,version,state FROM rooms WHERE archived=0 AND due<=? ORDER BY due LIMIT 32').all(Date.now())) void tick(row)
},220)
worker.unref()
function setCookie(res,secret,name='xian_player',maxAge=31536000) {
  res.setHeader('Set-Cookie',name+'='+secret+'; Path='+ (process.env.COOKIE_PATH||'/') +'; HttpOnly; SameSite=Strict; Max-Age='+maxAge+(process.env.COOKIE_SECURE==='1'?'; Secure':''))
}
const playerCookie=req=>req.headers.cookie?.match(/(?:^|;\s*)xian_player=([a-f0-9]{48})(?:;|$)/)?.[1]
function playerAdmin(){
  const statuses=lobbyPlayerStatus()
  return {limit:LOBBY_PLAYER_LIMIT,deleting:lobbyDeletePlayersPending(),
    players:lobbyPlayers().map(player=>({...player,protected:player.id===PRIVATE_PLAYER_ID,status:player.id===PRIVATE_PLAYER_ID?(statuses.get(player.id)??'大厅未入座')+(ownerReserved('private')>0?' · 私人桌对局中':' · 管理员'):(statuses.get(player.id)??'未入座')}))}
}
async function body(req) {
  if(req.headers['content-type']?.split(';')[0]!=='application/json') throw Error('请求格式无效')
  let raw=''
  for await(const part of req) {
    raw+=part
    if(raw.length>7500) throw Error('数据过大')
  }
  return JSON.parse(raw)
}
const publicEndpoints=new Set(['public','lobby-profile','lobby-bot-profile','lobby-hand-logs'])
function validOrigin(req) {
  if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))return false
  const origin=req.headers.origin
  if(!origin)return true
  try{return new URL(origin).host===req.headers.host}catch{return false}
}
const server=createServer(async(req,res)=>{
  try {
    const url=new URL(req.url,'http://localhost')
    if(['GET','HEAD'].includes(req.method)&&['/Poker','/Poker/','/poker/'].includes(url.pathname)){
      res.writeHead(308,{...security,Location:'/poker'+url.search,'Content-Length':0})
      return res.end()
    }
    const privateRoute=url.pathname==='/poker'||url.pathname.startsWith('/poker/')||url.pathname.startsWith('/Poker/')
    const path=privateRoute?(url.pathname.slice('/poker'.length)||'/'):url.pathname
    if(!privateRoute&&['/health','/healthz'].includes(path))return reply(res,200,{status:'ok',schema:4})
    if(files.has(path)&&['GET','HEAD'].includes(req.method)) {
      const type=path==='/'?'text/html; charset=utf-8':path.endsWith('.css')?'text/css; charset=utf-8':
        path.endsWith('.png')?'image/png':'text/javascript; charset=utf-8'
      res.writeHead(200,{...security,'Content-Type':type,'Content-Length':files.get(path).length,
        'Cache-Control':type==='image/png'?'public, max-age=86400':security['Cache-Control']})
      return res.end(req.method==='HEAD'?undefined:files.get(path))
    }
    if(!['/api/table','/api/profile','/api/lobby-profile','/api/lobby-bot-profile','/api/private-bot-profile','/api/lobby-players','/api/opponent-memory','/api/lobby-rules','/api/chip-rules','/api/lobby-robot-reset','/api/hands','/api/hand-logs','/api/lobby-hand-logs','/api/ai','/api/cloudflare-credentials','/api/public'].includes(path)) return reply(res,404,{error:'页面不存在'})
    if(privateRoute===publicEndpoints.has(path.slice('/api/'.length)))return reply(res,404,{error:'页面不存在'})
    let session=privateRoute?privateRow():null
    if(privateRoute&&path==='/api/table'&&req.method==='GET'&&!session){
      session=atomic(()=>{const current=privateRow();if(current)return current;openRoom(token());return privateRow()})
    }
    if(path==='/api/public'){
      let player=playerCookie(req)
      if(req.method==='GET'){
        if(!player){player=token();setCookie(res,player,'xian_player')}
        return reply(res,200,publicGet(player))
      }
      if(req.method!=='POST'||!validOrigin(req))return reply(res,403,{error:'请求来源无效'})
      if(!player)return reply(res,401,{error:'请先打开公共桌'})
      return reply(res,200,publicAction(player,await body(req)))
    }
    if(req.method==='GET') {
      if(path==='/api/lobby-profile'||path==='/api/lobby-bot-profile'){
        const cookie=playerCookie(req),player=cookie&&lobbyDevice(digest(cookie))
        if(!player)return reply(res,401,{error:'请先输入昵称'})
        let profile
        if(path==='/api/lobby-bot-profile'){
          const id=url.searchParams.get('id')
          if(!bots.includes(id))throw Error('机器人无效')
          const period=url.searchParams.get('period')
          profile={...botFundProfile(id,'lobby'),botStyle:botStyleOptions[botStyles()[id]],
            tableStack:lobbyStackProfile(id,period===null?undefined:handNumber(period))}
        }else{
          if(url.searchParams.has('id'))return reply(res,403,{error:'大厅仅提供当前昵称的盈亏曲线'})
          profile=lobbyPlayerProfile(player)
        }
        const balances=lobbyBotFunds()
        const botOrder=bots.toSorted((a,b)=>balances[b].net-balances[a].net)
        return reply(res,200,{...profile,botOrder})
      }
      if(path==='/api/lobby-hand-logs'){
        const id=url.searchParams.get('id')
        if(id===null){
          const before=url.searchParams.get('before')
          return reply(res,200,publicHistory(before===null?Number.MAX_SAFE_INTEGER:handNumber(before)))
        }
        const replay=publicReplay(id==='current'?null:handNumber(id))
        return replay?reply(res,200,replay):reply(res,404,{error:'这手牌的记录不可用'})
      }
      if(path==='/api/opponent-memory'){
        if(!session)return reply(res,401,{error:'请先进入私人桌'})
        return reply(res,200,{epochs:opponentMemory.currentEpochs(),styles:botStyles(),profiles:opponentMemory.summary(),
          humans:lobbyPlayers().map(({id,nickname,tag})=>({id:String(id),nickname,tag})),tables:[
            {label:'大厅',usage:opponentMemory.decisions('lobby')},
            {label:'私人桌',usage:opponentMemory.decisions('private:'+session.id)}]})
      }
      if(path==='/api/lobby-players'){
        if(!session)return reply(res,401,{error:'请先进入私人桌'})
        const id=url.searchParams.get('id')
        return reply(res,200,id===null?playerAdmin():lobbyPlayerProfile(handNumber(id)))
      }
      if(path==='/api/cloudflare-credentials'||path==='/api/lobby-robot-reset')return reply(res,405,{error:'不支持此操作'})
      const row=session
      if(!row) return reply(res,200,{guest:true})
      if(path==='/api/private-bot-profile'){
        const id=url.searchParams.get('id')
        if(!bots.includes(id))throw Error('机器人无效')
        return reply(res,200,botFundProfile(id,'private',row.id))
      }
      if(path==='/api/ai') {
        const provider=url.searchParams.get('provider')
        if(!cloudProviders.includes(provider))throw Error('请选择云端服务')
        return reply(res,200,modelStatus(row.id,provider))
      }
      if(path==='/api/hands'){
        const hand=url.searchParams.get('hand')
        if(hand!==null){
          const number=handNumber(hand), archived=finishedHand(row.id,number)
          const live=JSON.parse(row.state).game
          const g=archived?.game??(live?.result&&live.hand===number?live:null)
          if(!g)return reply(res,404,{error:'这手牌尚未结算或不存在'})
          const hero=g.ids.indexOf('hero')
          const {ids,initial,bb,sb,button,watch,board,events,result}=visible(g,hero,true)
          return reply(res,200,{game:{ids,initial,bb,sb,button,watch,board,hole:g.hole,events,result,hand:g.hand},marked:archived?.marked??false,archived:Boolean(archived)})
        }
        const player=url.searchParams.get('player')
        if(player&&!Object.hasOwn(profiles,player))throw Error('身份无效')
        const before=url.searchParams.get('before')
        return reply(res,200,listHands(row.id,{before:before===null?Number.MAX_SAFE_INTEGER:handNumber(before),player,starred:url.searchParams.get('starred')==='1'}))
      }
      const s=JSON.parse(row.state)
      if(path==='/api/hand-logs'){
        const {hands}=listHands(row.id,{before:s.game?.hand??s.hand+1,player:null,starred:false})
        return reply(res,200,{hands:hands.map(({hand})=>({hand}))})
      }
      if(path==='/api/profile') {
        const id=url.searchParams.get('id')
        if(id!=='hero') return reply(res,403,{error:'私人桌仅提供自己的盈亏曲线'})
        return reply(res,200,{...lobbyPlayerProfile(PRIVATE_PLAYER_ID),id:'hero'})
      }
      return reply(res,200,snapshot(s,row.version,row.id))
    }
    if(req.method!=='POST'||!validOrigin(req)) return reply(res,403,{error:'请求来源无效'})
    const input=await body(req)
    const row=session
    if(!row) return reply(res,401,{error:'请刷新后重连牌桌'})
    if(path==='/api/lobby-robot-reset'){
      if(input.confirmed!==true)throw Error('请确认重置大厅机器人')
      const status=input.bot===undefined?requestLobbyRobotReset(input.session):requestLobbyBotReset(input.session,input.bot)
      return reply(res,200,status)
    }
    if(path==='/api/chip-rules'){
      return reply(res,200,atomic(()=>setChipRules(input)))
    }
    if(path==='/api/lobby-rules'){
      atomic(()=>{
        setLobbyTurnSeconds(input.seconds)
        if(input.botDelay!==undefined)setLobbyBotDelay(input.botDelay)
        if(input.autoTurn!==undefined)setLobbyAutoTurn(input.autoTurn)
        if(input.autoSettle!==undefined)setLobbyAutoSettle(input.autoSettle)
        if(input.seatOpen!==undefined)setLobbySeatOpen(input.seatOpen===true)
      })
      return reply(res,200,{seconds:lobbyTurnSeconds(),botDelay:lobbyBotDelay(),autoTurn:lobbyAutoTurn(),autoSettle:lobbyAutoSettle(),seatOpen:lobbySeatOpen()})
    }
    if(path==='/api/lobby-players'){
      if(input.action==='reset-owner'&&input.confirmed===true){
        atomic(()=>{
          if(ownerReserved('private')>0||ownerReserved('lobby')>0)throw Error('闲正在对局，请等待大厅和私人桌本手结算后再重置')
          removePublicPlayer(PRIVATE_PLAYER_ID,{ownerReset:true})
          resetLobbyOwner()
          resetPrivatePlayerData(row)
        })
        trainingCache.delete(row.id)
        return reply(res,200,playerAdmin())
      }
      if(input.action==='delete-all'&&input.confirmed===true){
        requestDeletePublicPlayers()
        return reply(res,200,playerAdmin())
      }
      if(input.action!=='delete'||!Number.isSafeInteger(input.id)||input.id<1)throw Error('玩家操作无效')
      atomic(()=>{removePublicPlayer(input.id);deleteLobbyPlayer(input.id)})
      return reply(res,200,playerAdmin())
    }
    if(path==='/api/cloudflare-credentials') {
      if(input.action==='save')setCloudflareCredentials(row.id,input)
      else if(input.action==='clear')clearCloudflareCredentials(row.id)
      else throw Error('凭据操作无效')
      return reply(res,200,modelStatus(row.id,'cloudflare'))
    }
    if(path==='/api/ai') {
      const {provider,model,timeout}=input
      if(!cloudProviders.includes(provider)||typeof model!=='string'||!model.trim()||model.length>160||
        !Number.isSafeInteger(timeout)||timeout<1||timeout>20)throw Error('模型或超时设置无效')
      const options={provider,model:model.trim(),timeout}
      const start=Date.now()
      try{
        const {move}=await runModel(row.id,options,credentials=>probeModel(options,credentials))
        return reply(res,200,{ok:true,action:move.action,elapsed:Date.now()-start})
      }catch(e){
        if(!(e instanceof ModelError))throw e
        return reply(res,200,{ok:false,reason:e.reason,detail:e.detail??null})
      }
    }
    if(path==='/api/hands'){
      if(typeof input.marked!=='boolean')throw Error('标记无效')
      const hand=handNumber(input.hand)
      if(!finishedHand(row.id,hand))return reply(res,404,{error:'这手牌尚未结算或不存在'})
      markHand(row.id,hand,input.marked)
      return reply(res,200,{hand,marked:input.marked})
    }
    if(path!=='/api/table')return reply(res,405,{error:'不支持此操作'})
    const s=JSON.parse(row.state)
    if(input.action==='pause')return reply(res,403,{error:'私人桌由玩家手动开始下一手'})
    if(input.action==='start'){
      const g=s.game
      const outdated=input.afterHand===undefined?input.revision!==row.version:input.afterHand!==(g?.hand??null)
      if(outdated||(g&&!g.result))return reply(res,200,snapshot(s,row.version,row.id))
    }else if(!['settings','reset','stop'].includes(input.action)&&input.revision!==row.version){
      return reply(res,409,{error:'牌局已更新'})
    }
    const revision=atomic(()=>{
      switch(input.action) {
        case 'settings': config(row.id,s,input); break
        case 'reset': reset(row.id,s,input.id,input.cfgVersion); break
        case 'stop': s.running=false; break
        case 'start':
          s.running=false
          begin(row.id,s)
          break
        default: {
          if(!s.game||s.game.result||s.game.ids[s.game.turn]!=='hero')throw Error('当前动作不可用')
          const move=input.action==='training'?trainingHint(s,row.id)?.move:input
          if(!move||!valid(legal(s.game),move))throw Error('当前动作不可用')
          appendMove(row.id,s,move,'human')
        }
      }
      return save(row,s,input.action,input.action==='start'?{hand:s.hand}:input,dueAt(s))
    })
    return reply(res,200,snapshot(s,revision,row.id))
  } catch(e) {
    if(e.status)return reply(res,e.status,{error:e.message})
    if(e.code || e instanceof TypeError) {console.error(e.message); return reply(res,500,{error:'服务器处理失败'})}
    return reply(res,400,{error:e.message||'请求无效'})
  }
})
server.requestTimeout=10000
server.listen(Number(process.env.PORT||8080),process.env.HOST||'127.0.0.1',()=>console.log('闲 Poker ready'))

