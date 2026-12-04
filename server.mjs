import { createServer } from 'node:http'
import { timingSafeEqual, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { db, atomic, token, digest, openRoom, privateRow, metaSecret, syncFunds, botFundProfile, lobbyStackProfile, playerStats, PRIVATE_TABLE_NUMBER, RESET_FUNDS, save, journal, curve, finishedHand, listHands, recentHandLogs, markHand, roomList, removeRoom, lobbyTurnSeconds, setLobbyTurnSeconds, lobbyBotDelay, setLobbyBotDelay, lobbyBotFunds, botStyles, strategyMemoryEnabled } from './storage.mjs'
import { visible, profiles, bots, play, valid, legal } from './poker.mjs'
import { config, begin, reset, dueAt } from './table.mjs'
import { botMove, cloudProviders, ModelError, probeModel, providers } from './opponents.mjs'
import { modelStatus, modelReady, runModel } from './model-runtime.mjs'
import { rememberedOpponents } from './memory.mjs'
import { setCloudflareCredentials,clearCloudflareCredentials } from './cloudflare-credentials.mjs'
import { publicGet, publicAction, publicTick, publicHistory, publicReplay, lobbyPlayerStatus, removePublicPlayer, lobbyRobotResetStatus, requestLobbyRobotReset } from './public-table.mjs'
import { lobbyDevice, lobbyPlayers, lobbyPlayerProfile, deleteLobbyPlayer } from './lobby-players.mjs'
import { botStylePresets } from './strategies/profiles.mjs'
import { strategyEngine, strategyOptions } from './bot-strategies.mjs'

// All private endpoints and environment-based AI credentials are protected by the server-side PIN session.
process.env.PRIVATE_PIN_PROTECTED='1'
const sessionSecret=metaSecret()
const sessionLifetime=12*60*60
const botStyleOptions=Object.fromEntries(Object.entries(botStylePresets).map(([id,preset])=>[id,preset.style]))
const pausedRooms=new Set()
const canPause=s=>Boolean(s.game&&!s.game.watch&&s.game.ids.includes('hero'))
const sign=value=>createHmac('sha256',sessionSecret).update(value).digest('hex')
function sessionFor(id){const value=id+'.'+(Math.floor(Date.now()/1000)+sessionLifetime)+'.'+token();return value+'.'+sign(value)}
function privateSession(req){
  const value=req.headers.cookie?.match(/(?:^|;\s*)xian_private=([0-9a-f.]+)(?:;|$)/)?.[1];if(!value)return undefined
  const parts=value.split('.');if(parts.length!==4||!/^\d+$/.test(parts[0])||!/^\d+$/.test(parts[1])||! /^[a-f0-9]{48}$/.test(parts[2])||! /^[a-f0-9]{64}$/.test(parts[3]))return undefined
  if(Number(parts[1])<=Math.floor(Date.now()/1000)||!timingSafeEqual(Buffer.from(parts[3]),Buffer.from(sign(parts.slice(0,3).join('.')))))return undefined
  const row=privateRow();return row&&row.id===Number(parts[0])?row:undefined
}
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
  res.writeHead(status,{...security,'Content-Type':'application/json; charset=utf-8',...extra})
  res.end(JSON.stringify(data))
}
function snapshot(s,revision,room) {
  syncFunds(s)
  const g=s.game
  const setting=g&&!g.result?g:s.settings
  const owl=g?.ids.indexOf('owl')??-1
  const lastOwl=g&&!g.result&&owl>=0?g.events.findLast(e=>e.seat===owl&&e.source):null
  const owlAI=lastOwl?.source!=='fallback'&&modelReady(room,setting)
  return {mode:'private',tableNumber:PRIVATE_TABLE_NUMBER,resetFunds:RESET_FUNDS,owlAI,revision,
    settings:{...s.settings,adaptive:strategyMemoryEnabled()},
    paused:pausedRooms.has(room),canPause:canPause(s),lobbyTurnSeconds:lobbyTurnSeconds(),lobbyBotDelay:lobbyBotDelay(),cfgVersion:s.cfgVersion||0,players:s.players,profiles,running:s.running,notice:s.notice,
    providers:providers(),cloudProtected:true,openaiModel:process.env.OPENAI_MODEL||'',botStyles:botStyles(),botStyleOptions,
    strategyEngine,strategyOptions,lobbyRobotReset:lobbyRobotResetStatus(),
    memoryReady:Object.keys(rememberedOpponents(s,s.settings.seats,s.settings.watch)).length,
    game:visible(s.game,s.game?.ids.indexOf('hero')??-1,true)}
}
function appendMove(room,s,move,source,reason) {
  const start=s.game.events.length
  play(s.game,move,source)
  if(reason)s.game.events[start].reason=reason
  journal(room,s,start)
}
const inflight=new Set()
async function tick(row) {
  if(inflight.has(row.id)||pausedRooms.has(row.id)) return
  inflight.add(row.id)
  try {
    const s=JSON.parse(row.state), g=s.game
    const turn=g&&!g.result?await botMove(g,(context,call)=>runModel(row.id,context,call),'private:'+row.id):null
    atomic(()=>{
      const current=db.prepare('SELECT version FROM rooms WHERE id=?').get(row.id)
      if(!current||current.version!==row.version||pausedRooms.has(row.id)) return
      if(turn) appendMove(row.id,s,turn.move,turn.source,turn.reason)
      else if(s.running&&s.settings.watch) begin(row.id,s)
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
  return {players:lobbyPlayers().map(player=>({...player,status:statuses.get(player.id)??'未入座'}))}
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
let pinFailures=0,pinWindow=0
function checkPin(pin) {
  const now=Date.now();if(now>=pinWindow){pinWindow=now+60000;pinFailures=0}
  if(pinFailures>=5)throw Object.assign(Error('PIN 尝试过多，请一分钟后再试'),{status:429})
  const expected=Buffer.from(process.env.PRIVATE_PIN||process.env.PRIVATE_DELETE_PIN||'0819'),given=Buffer.from(typeof pin==='string'?pin:'')
  if(given.length!==expected.length||!timingSafeEqual(given,expected)){pinFailures++;throw Error('PIN 错误')}
  pinFailures=0
}
const server=createServer(async(req,res)=>{
  try {
    const url=new URL(req.url,'http://localhost'),path=url.pathname
    if(path==='/health') return reply(res,200,{status:'ok',schema:4})
    if(files.has(path)&&['GET','HEAD'].includes(req.method)) {
      const type=path==='/'?'text/html; charset=utf-8':path.endsWith('.css')?'text/css; charset=utf-8':
        path.endsWith('.png')?'image/png':'text/javascript; charset=utf-8'
      res.writeHead(200,{...security,'Content-Type':type,'Cache-Control':type==='image/png'?'public, max-age=86400':security['Cache-Control']})
      return res.end(req.method==='HEAD'?undefined:files.get(path))
    }
    if(!['/api/table','/api/profile','/api/lobby-profile','/api/lobby-bot-profile','/api/private-bot-profile','/api/lobby-players','/api/lobby-rules','/api/lobby-robot-reset','/api/access','/api/hands','/api/hand-logs','/api/lobby-hand-logs','/api/ai','/api/cloudflare-credentials','/api/public','/api/rooms'].includes(path)) return reply(res,404,{error:'页面不存在'})
    const session=privateSession(req)
    if(path==='/api/public'){
      let player=playerCookie(req)
      if(req.method==='GET'){
        if(!player){player=token();setCookie(res,player,'xian_player')}
        return reply(res,200,publicGet(player))
      }
      if(req.method!=='POST'||(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site'])))return reply(res,403,{error:'请求来源无效'})
      if(!player)return reply(res,401,{error:'请先打开公共桌'})
      return reply(res,200,publicAction(player,await body(req)))
    }
    if(path==='/api/rooms'&&req.method==='GET')return reply(res,200,roomList(session?.id))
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
          if(url.searchParams.has('id'))return reply(res,403,{error:'大厅仅提供当前昵称的资金曲线'})
          profile=lobbyPlayerProfile(player)
        }
        const balances=lobbyBotFunds()
        const botOrder=bots.toSorted((a,b)=>balances[b].balance-balances[a].balance)
        return reply(res,200,{...profile,botOrder})
      }
      if(path==='/api/lobby-hand-logs'){
        const id=url.searchParams.get('id')
        if(id===null)return reply(res,200,{hands:publicHistory()})
        const replay=publicReplay(id==='current'?null:handNumber(id))
        return replay?reply(res,200,replay):reply(res,404,{error:'这手牌的记录不可用'})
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
          const archived=finishedHand(row.id,handNumber(hand))
          if(!archived)return reply(res,404,{error:'这手牌尚未结算或不存在'})
          const g=archived.game, hero=g.ids.indexOf('hero')
          const {ids,initial,bb,sb,button,watch,board,events,result}=visible(g,hero,true)
          return reply(res,200,{game:{ids,initial,bb,sb,button,watch,board,hole:g.hole,events,result,hand:g.hand},marked:archived.marked})
        }
        const player=url.searchParams.get('player')
        if(player&&!Object.hasOwn(profiles,player))throw Error('身份无效')
        const before=url.searchParams.get('before')
        return reply(res,200,listHands(row.id,{before:before===null?Number.MAX_SAFE_INTEGER:handNumber(before),player,starred:url.searchParams.get('starred')==='1'}))
      }
      const s=JSON.parse(row.state)
      if(path==='/api/hand-logs')return reply(res,200,{hands:recentHandLogs(row.id,s.game?.hand??s.hand+1)})
      if(path==='/api/profile') {
        const id=url.searchParams.get('id')
        if(id!=='hero') return reply(res,403,{error:'私人桌仅提供自己的资金曲线'})
        return reply(res,200,{id,player:s.players[id],stats:playerStats('private',row.id,id),points:curve(row.id,id,s.players[id])})
      }
      return reply(res,200,snapshot(s,row.version,row.id))
    }
    if(req.method!=='POST'||(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))) return reply(res,403,{error:'请求来源无效'})
    const input=await body(req)
    const row=privateSession(req)
    if(path==='/api/rooms'){
      if(input.action!=='delete'||!Number.isSafeInteger(input.id)||input.id<1)throw Error('私人桌操作无效')
      checkPin(input.pin)
      atomic(()=>removeRoom(input.id))
      pausedRooms.delete(input.id)
      if(session?.id===input.id)setCookie(res,'','xian_private',0)
      return reply(res,200,roomList(session?.id))
    }
    if(path==='/api/access') {
      if(input.action==='logout'){setCookie(res,'','xian_private',0);return reply(res,200,{ok:true})}
      if(input.action!=='open')throw Error('私人桌统一使用 PIN 进入，不再使用恢复码')
      checkPin(input.pin)
      const fresh=atomic(()=>{const current=privateRow();if(current)return current;openRoom(token());return privateRow()})
      setCookie(res,sessionFor(fresh.id),'xian_private',sessionLifetime)
      return reply(res,200,snapshot(JSON.parse(fresh.state),fresh.version,fresh.id))
    }
    if(!row) return reply(res,401,{error:'请刷新后重连牌桌'})
    if(path==='/api/lobby-robot-reset'){
      if(input.confirmed!==true)throw Error('请确认重置大厅机器人')
      return reply(res,200,requestLobbyRobotReset(input.session))
    }
    if(path==='/api/lobby-rules'){
      atomic(()=>{
        setLobbyTurnSeconds(input.seconds)
        if(input.botDelay!==undefined)setLobbyBotDelay(input.botDelay)
      })
      return reply(res,200,{seconds:lobbyTurnSeconds(),botDelay:lobbyBotDelay()})
    }
    if(path==='/api/lobby-players'){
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
    if(input.action==='start'){
      const g=s.game
      const outdated=input.afterHand===undefined?input.revision!==row.version:input.afterHand!==(g?.hand??null)
      if(outdated||(g&&!g.result)||pausedRooms.has(row.id))return reply(res,200,snapshot(s,row.version,row.id))
    }else if(!['settings','reset','stop','pause'].includes(input.action)&&input.revision!==row.version){
      return reply(res,409,{error:'牌局已更新'})
    }
    if(input.action==='pause'){
      if(!canPause(s))return reply(res,403,{error:'请先落座'})
      if(typeof input.paused!=='boolean')throw Error('暂停状态无效')
      if(input.paused===pausedRooms.has(row.id))return reply(res,200,snapshot(s,row.version,row.id))
      const revision=atomic(()=>save(row,s,'pause',{paused:input.paused},dueAt(s)))
      if(input.paused)pausedRooms.add(row.id)
      else pausedRooms.delete(row.id)
      return reply(res,200,snapshot(s,revision,row.id))
    }
    if(pausedRooms.has(row.id)&&!['settings','reset','stop'].includes(input.action))throw Error('私人牌局已暂停')
    const revision=atomic(()=>{
      switch(input.action) {
        case 'settings': config(row.id,s,input); break
        case 'reset': reset(row.id,s,input.id,input.cfgVersion); break
        case 'stop': s.running=false; break
        case 'start':
          s.running=s.settings.watch
          begin(row.id,s); break
        default:
          if(!s.game||s.game.result||s.game.ids[s.game.turn]!=='hero'||!valid(legal(s.game),input)) throw Error('当前动作不可用')
          appendMove(row.id,s,input,'human')
      }
      return save(row,s,input.action,input,dueAt(s))
    })
    return reply(res,200,snapshot(s,revision,row.id))
  } catch(e) {
    if(e.status)return reply(res,e.status,{error:e.message})
    if(e.code || e instanceof TypeError) {console.error(e.message); return reply(res,500,{error:'服务器处理失败'})}
    return reply(res,400,{error:e.message||'请求无效'})
  }
})
server.requestTimeout=10000
server.listen(Number(process.env.PORT||8787),process.env.HOST||'127.0.0.1',()=>console.log('闲 Poker ready'))

