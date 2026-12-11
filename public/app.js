import { replayFrames } from './replay-frames.mjs'

const $=id=>document.getElementById(id)
const fmt=n=>(n??0).toLocaleString('zh-CN')
const stages=['翻牌前','翻牌','转牌','河牌']
const labels={sb:'小盲',bb:'大盲',fold:'弃牌',call:'跟注',raise:'加注至',check:'过牌',refund:'退回',award:'分池'}
const suits={s:'♠',h:'♥',d:'♦',c:'♣'}
const defaultCloudflareModel='@cf/meta/llama-3.3-70b-instruct-fp8-fast'
const modelReasons={credentials:'尚未配置云端凭据',credentials_unreadable:'凭据无法读取，请重新保存',protection:'请配置本桌云端凭据',authorization:'云端凭据或权限无效',
  model:'模型不存在或已下线',model_access:'此账户无权访问该模型',paid_model:'当前套餐不支持此模型',
  timeout:'云端超时',rate_limit:'云端限流',cloud_quota:'Cloudflare 今日免费额度已用完',capacity:'模型繁忙，请稍后重试',
  network:'云端连接失败',upstream:'云端暂不可用',empty_output:'云端未返回出牌内容',output_limit:'模型输出达到上限',
  invalid_move:'返回动作无效',daily_limit:'今日调用上限已到',hand_limit:'本手调用上限已到',probe_limit:'今日测试次数已到'}
let localNickname;try{localNickname=localStorage.getItem('poker.publicNickname')}catch{}
function rememberNickname(name){localNickname=name;try{localStorage.setItem('poker.publicNickname',name)}catch{}}
let state,page='home',busy=false,reading=false,draft,profile,viewEpoch=0,receivedAt=0
const isPublic=()=>state?.mode==='public'
const tablePath=()=>isPublic()?'public':'table'
let potValue=0,potTarget=0,potFrame,shownHand,showingResult=false
let lobbyRanking=null,lobbyPayout=null
let equityWorker,equityKey,equityResult,equityUnavailable=false,potOddsResult=null,lastPotOdds=null,lastPotOddsKey=''
let livePot=0,replay,libraryPlayer=null,libraryBefore=null,libraryRequest=0,libraryFromReplay=false
let cloudStatus=null,modelStatusRequest=0,credentialBusy=false,probeBusy=false
let resetTarget=null,deletePlayerTarget=null,profileRequest=0,profileBack='home',playerAdminTimer
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)')
function el(tag,txt,cls) {
  const n=document.createElement(tag); if(txt!=null)n.textContent=txt; if(cls)n.className=cls;return n
}
function button(txt,fn,cls) {
  const b=el('button',txt,cls); b.type='button'; b.onclick=fn; return b
}
function profileAvatar(profile,cls='robot-avatar'){
  const avatar=el('span',null,cls)
  avatar.setAttribute('aria-hidden','true')
  if(profile.avatar){
    const portrait=el('img')
    portrait.alt=''
    portrait.src='/'+profile.avatar+'?v='+(profile.avatarVersion??2)
    portrait.onerror=()=>portrait.replaceWith(cls==='seat-avatar'?profile.name:'')
    avatar.append(portrait)
  }else avatar.textContent=profile.name
  return avatar
}
function avatarName(profile,suffix=''){
  const label=el('span',null,'avatar-label')
  label.append(profileAvatar(profile),profile.name+suffix)
  return label
}
function playerLabel(id,recordedName){
  const profile=state.profiles[id]
  return profile?.avatar?avatarName(profile):recordedName??profile?.name??'玩家'
}
function error(e) {
  const dialog=document.querySelector('dialog[open]')
  if(dialog) {
    let notice=dialog.querySelector('.dialog-error')
    if(e&&!notice) {
      notice=el('p',null,'dialog-error')
      notice.setAttribute('role','alert')
      dialog.append(notice)
    }
    if(notice) { notice.hidden=!e; notice.textContent=e?.message||'' }
    return
  }
  $('error').hidden=!e
  $('error').textContent=e?.message||''
}
const privatePage=location.pathname==='/poker'
async function api(path,data){
  const opts=data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{}
  const prefix=privatePage?'/poker/api/':'/api/'
  const res=await fetch(prefix+path,{...opts,cache:'no-store'})
  const json=await res.json()
  if(!res.ok) throw Error(json.error||'连接失败')
  return json
}
function route(to) {
  if(to!=='preferences')$('cfToken').value=''
  page=to
  for(const id of ['home','preferences','profile']) $(id).hidden=id!==to
  error(null);window.scrollTo(0,0)
}
function accept(s,force=false) {
  if(s.mode==='private'){
    const count=String(s.lobbyHumanCount??0), counter=$('lobbyHumanCount')
    if(counter.textContent!==count){
      counter.textContent=count
      $('switchTable').setAttribute('aria-label','返回大厅，大厅桌有 '+count+' 位真人')
    }
  }
  if(!force && state && state.mode===s.mode && state.revision>=s.revision)return
  state=s;receivedAt=Date.now()
  $('switchTable').hidden=isPublic()
  $('settings').hidden=isPublic()
  if(page==='home')draw()
  if($('historyDialog').open)drawHistory()
  updateSeatCheck()
}
async function refresh(){
  if(reading||busy)return
  reading=true
  const epoch=viewEpoch
  try{const s=await api(tablePath());if(epoch!==viewEpoch)return;accept(s)}catch(e){if(epoch===viewEpoch)error(e)}finally{reading=false}
}
async function send(data,done,onError=error){
  if(busy)return
  busy=true;error(null)
  try{
    accept(await api(tablePath(),{...data,revision:state.revision}),true)
    if(done)done()
  }catch(e){onError(e)}finally{busy=false}
}
function nextHand(){
  const g=state.game
  const target={action:'start',afterHand:g?.hand??null}
  if(isPublic())target.afterSession=g?.session??state.session
  return send(target)
}
function card(code,kind='',large=false) {
  if(!code)return el('span',kind==='cover'?'♠':'·','card '+kind)
  const rank=code[0]==='T'?'10':code[0], suit=suits[code[1]]
  const tile=el('span',large?null:rank+suit,'card '+(kind==='dark'?'dark':'hd'.includes(code[1])?'red':''))
  if(large)tile.append(el('b',rank),el('span',suit,'pip'))
  tile.dataset.card=code
  return tile
}
function actionText(e) {
  const amount=e.action==='raise'?e.to:e.amount
  const source={timeout:' · 超时弃牌',fallback:' · 本地接手'+(modelReasons[e.reason]?'（'+modelReasons[e.reason]+'）':''),
    cloudflare:' · CF',openai:' · GPT'}[e.source]||''
  return labels[e.action]+(amount?' '+fmt(amount):'')+source
}
function historyEvents(events,label){
  const groups=[]
  for(const e of events){
    const stage=['award','refund'].includes(e.action)?'结算':stages[e.street]
    if(groups.at(-1)?.stage!==stage)groups.push({stage,list:el('ol')})
    const line=el('li')
    line.append(label(e.seat),' ',actionText(e))
    groups.at(-1).list.append(line)
  }
  return groups.length?groups.flatMap(({stage,list})=>[el('h4',stage),list]):[el('p','尚未发牌')]
}
function drawHistory() {
  const g=state?.game,current=$('logCurrent')
  $('historyTitle').textContent=g?'本手记录 · 第 '+g.hand+' 手':'本手记录'
  $('replayCurrent').hidden=isPublic()?!state.replayAvailable:!g?.result
  const key=viewEpoch+':'+(state?.session??0)+':'+g?.hand
  const detail=key+':'+(g?.events.length??0)
  if(current.dataset.detail!==detail){
    current.dataset.detail=detail
    current.replaceChildren(...historyEvents(g?.events??[],seat=>playerLabel(g.ids[seat])))
  }
}
const percent = ratio=>Math.round(ratio*100)+'%'
function showOdds() {
  const odds=equityResult
  $('equity').textContent=odds?'胜率 '+(odds.exact?'':'≈')+percent(odds.win):'胜率 …'
  const lines=odds?[['独赢',percent(odds.win)],['平局',percent(odds.tie)],['平均分池份额',percent(odds.share)]]:[]
  if(potOddsResult){
    const p=potOddsResult
    lines.push(['底池赔率',p.ratio.toFixed(2)+':1'],['最低跟注胜率',(p.requiredEquity*100).toFixed(1)+'%'],['可争夺底池 / 跟注',fmt(p.pot)+' / '+fmt(p.call)])
  }else lines.push(['底池赔率','—'])
  $('odds').replaceChildren(...lines.map(([label,value])=>{
    const tile=el('div',label)
    tile.append(el('b',value))
    return tile
  }))
  let note='按剩余对手随机持牌并打到摊牌估算。分池份额包含平局，边池按各自资格单独结算。'
  if(odds)note+=(odds.exact?' 已穷举河牌后所有对手底牌。':' 已模拟 '+fmt(odds.samples)+' 次。')
  note+=' 底池赔率 = 当前可争夺底池 ÷ 跟注成本；最低跟注胜率不考虑未来下注，非行动时或无需跟注时显示 —。'
  $('oddsNote').textContent=equityUnavailable?'当前浏览器无法进行后台计算。':
    !equityKey?'本手已结束或你的座位已弃牌。':note
}
function updateOdds(g,hero) {
  const publicTable=isPublic()
  const active=!publicTable&&g&&!g.result&&hero>=0&&!g.fold[hero]
  $('equity').hidden=!active
  $('potOdds').hidden=!active
  if(active){
    const key=g.hand+':'+g.street
    if(g.potOdds){potOddsResult=g.potOdds;lastPotOdds=g.potOdds;lastPotOddsKey=key}
    else if(g.turn!==hero&&lastPotOdds&&lastPotOddsKey===key){potOddsResult=lastPotOdds}
    else{potOddsResult=null}
  }else{potOddsResult=null;lastPotOdds=null}
  $('potOdds').textContent=potOddsResult?'赔率 '+potOddsResult.ratio.toFixed(1)+':1':'赔率 —'
  $('potOdds').title=potOddsResult?'底池 '+fmt(potOddsResult.pot)+' / 跟注 '+fmt(potOddsResult.call)+' · 最低胜率 '+(potOddsResult.requiredEquity*100).toFixed(1)+'%':'等待对手下注后更新'
  if(publicTable&&equityWorker){equityWorker.terminate();equityWorker=null}
  const count=active?g.ids.filter((_,i)=>i!==hero&&!g.fold[i]).length:0
  const key=count?[state.session??0,g.hand,g.hole[hero].join(''),g.board.join(''),count].join('/'):''
  if(key===equityKey){if($('equityDialog').open)showOdds();return}
  equityKey=key
  equityResult=null
  equityUnavailable=false
  showOdds()
  if(!key)return
  try {
    if(!equityWorker) {
      equityWorker=new Worker(new URL('./equity-worker.mjs',import.meta.url),{type:'module'})
      equityWorker.onmessage=({data})=>{
        if(data.key!==equityKey)return
        equityResult=data
        showOdds()
      }
      equityWorker.onerror=()=>{
        equityWorker.terminate()
        equityWorker=null
        equityUnavailable=true
        showOdds()
      }
    }
    equityWorker.postMessage({key,hole:g.hole[hero],board:g.board,opponents:count})
  }catch{
    equityUnavailable=true
    showOdds()
  }
}
function resultPots(g) {return g?.result?.pots.filter(p=>!p.refund)||[]}
function paintBest(root,pot) {
  const publicCards=new Set(pot?.best?.flatMap(entry=>entry.cards)||[])
  const winning=new Map(pot?.best?.map(entry=>[entry.seat,new Set(entry.cards)]))
  for(const tile of root.querySelectorAll('[data-combo] [data-card]')) {
    const row=tile.closest('[data-combo]')
    const best=row.dataset.combo==='board'?publicCards:winning.get(Number(row.dataset.seat))
    tile.classList.toggle('best',Boolean(best?.has(tile.dataset.card)))
  }
}
function showResult(root,controls,reason,g,index,onChange) {
  const pots=resultPots(g)
  controls.replaceChildren(...(pots.length>1?pots.map((pot,i)=>{
    const control=button((i?'边池 '+i:'主池')+' · '+fmt(pot.amount),()=>onChange(i))
    control.setAttribute('aria-pressed',String(i===index))
    return control
  }):[]))
  const selected=pots[index]
  reason.textContent=selected?[selected.reason,selected.rank].filter(Boolean).join(' · '):''
  paintBest(root,selected)
}
function drawLiveResult(g) {
  showResult($('home'),$('livePots'),$('liveReason'),g,livePot,i=>{
    livePot=i
    drawLiveResult(g)
  })
}
function countPot(target,{from=potValue,delay=0}={}) {
  cancelAnimationFrame(potFrame)
  potTarget=target
  function show(value) {
    potValue=value
    $('pot').textContent=fmt(value)
  }
  $('pot').parentElement.setAttribute('aria-label','底池 '+fmt(target))
  if(reducedMotion.matches||from===target) {
    show(target)
    return
  }
  if(target>from) $('potMotion').replaceChildren(...Array.from({length:3},()=>el('i',null,'pot-chip incoming')))
  show(from)
  const start=performance.now()+delay
  function step(time) {
    const progress=Math.min(1,Math.max(0,(time-start)/440))
    show(Math.round(from+(target-from)*(1-(1-progress)**3)))
    if(progress<1)potFrame=requestAnimationFrame(step)
  }
  potFrame=requestAnimationFrame(step)
}
function flyPayouts(awards) {
  if(reducedMotion.matches||!awards.size)return []
  const layer=$('payout'), bounds=layer.getBoundingClientRect()
  const center=box=>({x:box.left+box.width/2-bounds.left,y:box.top+box.height/2-bounds.top})
  const start=center($('pot').parentElement.getBoundingClientRect())
  const targets=[...awards].flatMap(([seat,amount])=>{
    const winner=$('home').querySelector('.seat[data-game-seat="'+seat+'"]')
    return winner?[{amount,goal:center(winner.getBoundingClientRect())}]:[]
  })
  const flights=[]
  for(const {amount,goal} of targets) {
    const chips=Math.min(5,Math.max(2,Math.ceil(Math.log10(amount+1))))
    for(let i=0;i<chips;i++){
      const chip=el('i',null,'pot-chip flying')
      layer.append(chip)
      const at=(x,y,scale)=>`translate(${x}px,${y}px) translate(-50%,-50%) scale(${scale})`
      const arc=14*(i-(chips-1)/2)
      const flight=chip.animate([
        {transform:at(start.x,start.y,.85),opacity:0},
        {offset:.13,transform:at(start.x,start.y,1),opacity:1},
        {offset:.53,transform:at((start.x+goal.x)/2+arc,(start.y+goal.y)/2-18,1.15),opacity:1},
        {offset:.9,transform:at(goal.x,goal.y,.9),opacity:1},
        {transform:at(goal.x,goal.y,.58),opacity:0},
      ],{duration:590,delay:65+i*62,easing:'ease-out'})
      flight.onfinish=()=>chip.remove()
      flights.push(flight)
    }
  }
  return flights
}
function activeIds(c){return ['hero',...c.lineup.slice(0,c.seats-1)]}
function dealerChip(){
  const marker=el('span',null,'dealer-chip')
  marker.setAttribute('role','img')
  marker.setAttribute('aria-label','庄家')
  marker.title='庄家'
  return marker
}
function labelSeat(seat,profile,leader){
  const anchor=seat.querySelector('.crown-anchor')
  const crowned=Boolean(anchor&&leader),marker=anchor?.querySelector('.seat-crown')
  if(crowned&&!marker){
    const crown=el('span',null,'seat-crown')
    crown.setAttribute('aria-hidden','true')
    crown.title='机器人累计盈亏第一'
    anchor.append(crown)
  }else if(!crowned)marker?.remove()
  const dealer=seat.querySelector('.dealer'),bet=seat.querySelector('.bet')
  seat.setAttribute('aria-label',profile.name+(crowned?'，机器人累计盈亏第一':'')+
    (dealer?'，'+dealer.title:'')+(bet?'，'+bet.title:'')+(seat.classList.contains('active')?'，当前行动':''))
}
function seatNode(id,i,g,ids,c,award,celebrate,pos=i,visualCount=ids.length,own=id==='hero',onClick=()=>openProfile(id),leader=state.bankrollLeader) {
  const n=button('',onClick,'seat table-'+visualCount+' p'+pos)
  n.dataset.gameSeat=i
  const p=state.profiles[id]
  const dealer=g?.button===i
  if(!onClick)n.setAttribute('aria-disabled','true')
  if(g?.turn===i)n.classList.add('active')
  if(g?.fold[i])n.classList.add('folded')
  if(award){
    n.classList.add('won')
    if(celebrate)n.classList.add('celebrating')
  }
  const head=el('span',!p.tag&&own?'我':null,'head')
  const identity=p.tag?el('span',p.name,'nickname'):own?null:profileAvatar(p,'seat-avatar')
  if(isPublic()&&!p.tag&&!own){
    const anchor=el('span',null,'crown-anchor')
    anchor.append(identity)
    head.append(anchor)
  }else if(identity)head.append(identity)
  if(id==='owl'&&!isPublic()&&state.owlAI)head.append(el('small','AI','ai-badge'))
  const chips=g?g.stacks[i]:2000
  head.append(el('span',fmt(chips),'stack'))
  n.append(head)
  if(dealer){
    const marker=dealerChip()
    marker.classList.add('dealer')
    marker.setAttribute('aria-hidden','true')
    n.append(marker)
  }
  if(g){
    const hole=el('span',null,'cards'), shown=g.hole[i]
    if(!own){
      hole.dataset.combo='hole'
      hole.dataset.seat=i
      const grey=g.watch || g.fold[g.ids.indexOf('hero')]
      for(let k=0;k<2;k++)hole.append(card(shown[k],shown.length?(grey&&!award?'dark':''):'cover',Boolean(award)))
      n.append(hole)
    }
  }
  const bet=g&&!g.result?g.bets[i]:undefined
  if(bet!==undefined){
    const amount=fmt(bet), badge=el('span',null,bet===0?'bet zero':'bet')
    badge.title='本轮已下注 '+amount
    badge.append(el('span',null,'pot-chip'),amount)
    n.append(badge)
  }
  if(award)n.append(el('span','+'+fmt(award),'award'))
  labelSeat(n,p,leader===id)
  return n
}
function sizeValue(){
  const o=state.game.legal
  return Math.min(o.max,o.min+Number($('slider').value)*o.step)
}
function showSize(){
  const value=sizeValue(),all=value===state.game.legal.max
  $('amount').textContent=(all?'ALL IN ':'')+fmt(value)
  $('less').disabled=Number($('slider').value)<=0
  $('more').disabled=Number($('slider').value)>=Number($('slider').max)
  if($('raiseBtn'))$('raiseBtn').textContent=all?'全下 '+fmt(value):'加注 '+fmt(value)
}
function lobbyRobotRanking(slots){
  return slots&&state.robotSeats?{leader:state.bankrollLeader,last:state.robotSeats[0],seats:state.robotSeats}:null
}
function lobbySeatPositions(slots,bottom,ranking){
  return slots.map(({id},i)=>ranking?ranking.seats.indexOf(id):(i-bottom+slots.length)%slots.length)
}
function markNextLobbyDealer(slots,ranking){
  const id=state.nextRobotDealer
  if(!id||id!==ranking?.last)return
  const area=$('seats'),marker=area.querySelector('.dealer')
  if(!marker)return
  const former=marker.parentElement
  const next=area.children[slots.findIndex(slot=>slot.id===id)]
  if(!next)return
  marker.title='下一手庄家'
  marker.setAttribute('aria-label',marker.title)
  next.append(marker)
  for(const seat of new Set([former,next])){
    const player=slots[[...area.children].indexOf(seat)].id
    labelSeat(seat,state.profiles[player],player===ranking.leader)
  }
}
function moveLobbyRanks(slots,previous,next){
  const seats=[...$('seats').children]
  const before=lobbySeatPositions(slots,0,previous),after=lobbySeatPositions(slots,0,next)
  const animate=!reducedMotion.matches&&!document.hidden
  const moving=seats.flatMap((seat,i)=>before[i]===after[i]?[]:[{
    seat,i,from:animate?seat.getBoundingClientRect():null
  }])
  for(const {seat,i} of moving)seat.classList.replace('p'+before[i],'p'+after[i])
  if(previous.leader!==next.leader)for(const id of [previous.leader,next.leader]){
    labelSeat(seats[slots.findIndex(slot=>slot.id===id)],state.profiles[id],id===next.leader)
  }
  markNextLobbyDealer(slots,next)
  if(animate){
    const shifts=moving.map(({seat,from})=>{
      const to=seat.getBoundingClientRect()
      return {seat,x:from.left+from.width/2-to.left-to.width/2,y:from.top+from.height/2-to.top-to.height/2}
    })
    for(const {seat,x,y} of shifts)seat.animate([
      {translate:x+'px '+y+'px'},{translate:'0 0'}
    ],{duration:200,easing:'ease-out'})
  }
}
function drawTrainingHint(game){
  const hint=state.trainingHint
  $('trainingHint').hidden=!hint
  if(!hint)return
  const {action,to}=hint.move
  $('trainingModel').textContent=hint.style
  const label=action==='raise'?(to===game.legal.max?'全下 ':'加注至 ')+fmt(to):
    action==='call'?'跟注 '+fmt(game.legal.call):labels[action]
  $('trainingMove').textContent=label
  $('trainingHint').setAttribute('aria-label','执行'+hint.style+'建议，'+label)
}
$('trainingHint').onclick=()=>{if(state?.trainingHint)void send({action:'training'})}
function draw() {
  const c=state.settings,g=state.game,ids=g?.ids||(isPublic()?state.publicSlots.map(s=>s.id).filter(Boolean):activeIds(c)),a=$('actions')
  const awards=new Map()
  if(g?.result)for(const event of g.events){
    if(event.action==='award'&&event.amount)awards.set(event.seat,(awards.get(event.seat)||0)+event.amount)
  }
  const shownKey=g?(state.session??0)+':'+g.hand:undefined
  const newHand=shownHand!==shownKey
  const celebrate=Boolean(g?.result&&shownHand!==undefined&&(newHand||!showingResult))
  if(newHand){
    livePot=0
    $('payout').replaceChildren()
    $('potMotion').replaceChildren()
  }
  const handNumber=isPublic()?state.hand??g?.hand:g?.hand
  const hand=handNumber===undefined?'':'第 '+handNumber+' 手'
  const limits=(g?.sb||c.sb)+'/'+(g?.bb||c.bb)
  $('hand').textContent=hand
  $('limits').textContent=isPublic()?'盲注 '+limits:limits
  $('blinds').title='盲注 '+limits
  $('street').textContent=g&&!g.result?stages[g.street]:''
  $('board').replaceChildren(...Array.from({length:5},(_,k)=>card(g?.board[k],'empty',true)))
  const slots=isPublic()?state.publicSlots:null
  const nextRanking=lobbyRobotRanking(slots)
  if(newHand||!nextRanking)lobbyPayout=null
  const deferRanking=celebrate&&!newHand&&nextRanking&&lobbyRanking&&!reducedMotion.matches&&
    (nextRanking.leader!==lobbyRanking.leader||nextRanking.seats.some((id,i)=>id!==lobbyRanking.seats[i]))
  if(!lobbyPayout&&!deferRanking)lobbyRanking=nextRanking
  const bottom=slots?(state.viewerSlot>=0?state.viewerSlot:Math.max(0,slots.findIndex(s=>s.available))):0
  const hero=slots?(state.joined?ids.indexOf(slots[bottom]?.id):-1):ids.indexOf('hero')
  $('heroSpot').hidden=hero<0
  drawTrainingHint(g)
  $('pocket').dataset.seat=hero
  $('pocket').replaceChildren(...(hero<0?[]:[0,1].map(i=>card(g?.hole[hero]?.[i],'empty',true))))
  $('heroSeat').replaceChildren(...(hero<0?[]:[seatNode(ids[hero],hero,g,ids,c,awards.get(hero),celebrate,0,slots?6:ids.length,true,slots?openMyLobbyCurve:()=>openProfile('hero'))]))
  if(slots?.[bottom]?.leaving)$('heroSeat').firstElementChild?.classList.add('leaving')
  if(slots){
    const positions=lobbySeatPositions(slots,bottom,lobbyRanking)
    $('seats').replaceChildren(...slots.flatMap((slot,slotIndex)=>{
      const pos=positions[slotIndex],i=ids.indexOf(slot.id)
      if(hero>=0&&i===hero)return []
      const canJoin=state.running&&slot.available&&!state.joined&&!state.reserved&&state.lobbySeatOpen!==false
      const join=canJoin?joinPublic:null
      if(!slot.id){const n=button(slot.pending?'已预约':'空位',join,'seat table-6 p'+pos+' vacant');if(slot.pendingIdentity)n.title=slot.pendingIdentity.name;n.disabled=!canJoin;return [n]}
      const n=seatNode(slot.id,i,g,ids,c,awards.get(i),celebrate,pos,6,false,join,lobbyRanking?.leader??state.bankrollLeader)
      if(slot.leaving)n.classList.add('leaving')
      n.title=canJoin?'点击上桌':slot.pending?'已预约，下手生效':state.profiles[slot.id].name
      if(slot.pending)n.append(el('small','已预约','seat-note'));if(slot.pendingIdentity)n.title=slot.pendingIdentity.name+' · 下手入座'
      return [n]
    }))
    if(!lobbyPayout&&!deferRanking)markNextLobbyDealer(slots,lobbyRanking)
  }else $('seats').replaceChildren(...ids.flatMap((id,i)=>i===hero?[]:[seatNode(id,i,g,ids,c,awards.get(i),celebrate,i,ids.length,false,null)]))
  a.replaceChildren(); $('sizing').hidden=true; $('status').textContent=''
  if(!g||g.result){
    if(isPublic()){
      if(state.canNext)a.append(button('下一手',nextHand,'primary'))
    }else{
      $('status').textContent=state.notice||''
      a.append(button(!g?'发牌':'下一手',nextHand,'primary'))
    }
  }else if(g.legal){
    const o=g.legal
    for(const action of o.actions){
      const txt=action==='call'?(o.call===g.stacks[g.turn]?'全下跟注 ':'跟注 ')+fmt(o.call):labels[action]
      const b=button(txt,()=>send({action,...(action==='raise'?{to:sizeValue()}:{})}),action==='raise'?'primary':'')
      if(action==='raise')b.id='raiseBtn'
      a.append(b)
    }
    if(o.actions.includes('raise')){
      $('sizing').hidden=false
      $('slider').max=Math.ceil((o.max-o.min)/o.step)
      $('slider').value=0;showSize()
    }
  }
  $('leaveSeat').hidden=!isPublic()||!state.joined
  if(isPublic()){
    if(!state.joined&&!state.reserved){
      const seatOpen=state.lobbySeatOpen!==false,available=slots.some(s=>s.available)
      const join=button(!seatOpen?'暂停上桌':available?'上桌':'大厅已满',joinPublic,'primary')
      join.disabled=!seatOpen||!available
      if(!seatOpen)join.title='管理员已暂停大厅上桌，请稍后再试'
      a.append(join)
    }else if(!state.joined&&state.reserved){
      $('status').textContent='已预约座位 · 下一手自动入座';a.append(button('取消预约',()=>send({action:'leave'})))
    }else{
      $('leaveSeat').textContent=state.reserved?'下桌':'取消下桌'
      $('leaveSeat').title=state.reserved?'本手结束后下桌':'保留席位'
    }
  }
  updateClock()
  drawLiveResult(g)
  if(celebrate){
    const flights=flyPayouts(awards)
    countPot(0,{from:[...awards.values()].reduce((sum,amount)=>sum+amount,0),delay:190})
    if(deferRanking){
      const payout=Promise.allSettled(flights.map(flight=>flight.finished))
      lobbyPayout=payout
      void payout.then(()=>{
        if(lobbyPayout!==payout)return
        lobbyPayout=null
        if(page!=='home'||!isPublic()||state.game?.hand!==g.hand)return
        const current=lobbyRobotRanking(state.publicSlots)
        if(!current)return
        moveLobbyRanks(state.publicSlots,lobbyRanking,current)
        lobbyRanking=current
      })
    }
  }else if(newHand||potTarget!==(g?.pot||0)){
    countPot(g?.pot||0,newHand?{from:0}:undefined)
  }
  shownHand=shownKey
  showingResult=Boolean(g?.result)
  updateOdds(g,hero)
}
function previewBuy(){
  const buyIn=Number($('buyIn').value),multiple=Number($('cashoutMultiple').value),bb=Number($('bb').value)
  $('buyIn').min=String(Math.max(2,bb||2))
  $('bb').min=String(Math.max(2,Number($('sb').value)+1))
  $('buyPreview').textContent=buyIn>0&&multiple>0?'上桌筹码 '+fmt(buyIn)+'；落袋门槛 '+fmt(buyIn*multiple)+'。任一玩家达到门槛，本手结算后下一手全桌重新按买入额上桌，累计盈亏保留；资金不足时沿用原有补充或限额入座规则。':'请输入有效的筹码数量与倍数。'
}
function providerLabel(changed=false){
  const p=$('provider').value
  cloudStatus=null
  modelStatusRequest++
  $('cfToken').value=''
  $('aiOpts').hidden=p==='local'
  $('cfCredentials').hidden=p!=='cloudflare'
  if(changed) $('model').value=p===draft.settings.provider?draft.settings.model:p==='openai'?state.openaiModel||'':defaultCloudflareModel
  $('probeStatus').textContent=''
  $('useDefaultCloudflare').hidden=true
  $('modelStats').textContent=''
  renderModelStatus()
  if(p!=='local')void loadModelStats(p)
}
function renderModelStatus() {
  const provider=$('provider').value
  const status=cloudStatus
  $('connection').textContent=!status?'正在读取连接状态…':!status.configured?'等待配置凭据':
    !status.protected?'请配置本桌云端凭据':'凭据已配置，可测试连接'
  $('credentialStatus').textContent=status?.saved?'本桌凭据已加密保存。替换时可重新粘贴。':'Account ID 和 Token 保存在当前牌桌。'
  for(const id of ['cfAccount','cfToken'])$(id).placeholder=status?.saved?'***':''
  $('saveCloudflare').disabled=credentialBusy||probeBusy
  $('clearCloudflare').hidden=provider!=='cloudflare'||!status?.saved
  $('clearCloudflare').disabled=credentialBusy||probeBusy
  $('testModel').disabled=probeBusy||credentialBusy||!status?.configured||!status.protected
}
async function loadModelStats(provider) {
  const request=++modelStatusRequest
  try{
    const stats=await api('ai?provider='+encodeURIComponent(provider))
    if(page!=='preferences'||$('provider').value!==provider||request!==modelStatusRequest)return
    cloudStatus=stats
    renderModelStatus()
    const row='本桌今日 '+fmt(stats.attempts)+' 次调用，成功 '+fmt(stats.successes)+' 次'
    const average=stats.averageMs===null?'':' · 平均 '+fmt(stats.averageMs)+' 毫秒'
    $('modelStats').textContent=row+average+' · '+fmt(stats.inputTokens+stats.outputTokens)+' Token'+
      (stats.dailyLimit==null?'':' · 服务器今日 '+fmt(stats.usedToday)+' / '+fmt(stats.dailyLimit)+' 次调用')
  }catch(e){if(page==='preferences'&&$('provider').value===provider)error(e)}
}
async function updateCredentials(action) {
  if(credentialBusy||probeBusy||$('provider').value!=='cloudflare')return
  const accountId=$('cfAccount').value.trim(),token=$('cfToken').value.trim()
  if(action==='save'&&(!/^[a-f0-9]{32}$/i.test(accountId)||!token)){
    error(Error('请填写 32 位 Account ID 和完整的 API Token'))
    return
  }
  if(action==='clear'&&!confirm('从本桌移除 Cloudflare 凭据？'))return
  const request=++modelStatusRequest
  credentialBusy=true
  $('cfToken').value=''
  $('probeStatus').textContent=''
  $('useDefaultCloudflare').hidden=true
  renderModelStatus()
  error(null)
  try{
    const result=await api('cloudflare-credentials',action==='save'?{action,accountId,token}:{action})
    if(page!=='preferences'||$('provider').value!=='cloudflare'||request!==modelStatusRequest)return
    cloudStatus=result
    $('cfAccount').value=''
    return true
  }catch(e){if(page==='preferences'&&$('provider').value==='cloudflare')error(e)}
  finally{credentialBusy=false;renderModelStatus()}
}
async function saveAndTest(){
  if(cloudStatus?.saved&&!$('cfAccount').value.trim()&&!$('cfToken').value.trim()){
    await testModel()
    return
  }
  if(await updateCredentials('save'))await testModel()
}
async function testModel() {
  const control=$('testModel'),provider=$('provider').value,model=$('model').value.trim(),timeout=Number($('timeout').value)
  if(control.disabled)return
  if(!model||!Number.isSafeInteger(timeout)||timeout<1||timeout>20){
    $('probeStatus').textContent='请输入模型和 1–20 秒的超时值'
    return
  }
  probeBusy=true
  $('useDefaultCloudflare').hidden=true
  renderModelStatus()
  $('probeStatus').textContent='正在测试…（最长 '+timeout+' 秒）'
  try{
    const result=await api('ai',{provider,model,timeout})
    if(page!=='preferences'||$('provider').value!==provider||$('model').value.trim()!==model)return
    $('probeStatus').textContent=result.ok?'已返回合法出牌动作 · '+fmt(result.elapsed)+' 毫秒':(modelReasons[result.reason]||'连接测试失败')+(result.detail?'（HTTP '+result.detail.http+(result.detail.code?' / CF '+result.detail.code:'')+'）':'')
    $('useDefaultCloudflare').hidden=provider!=='cloudflare'||model===defaultCloudflareModel||
      !['paid_model','model_access','model','empty_output','output_limit','invalid_move'].includes(result.reason)
    void loadModelStats(provider)
  }catch(e){if(page==='preferences'&&$('provider').value===provider)error(e)}
  finally{probeBusy=false;renderModelStatus()}
}
function order(){
  $('lineup').replaceChildren(...draft.settings.lineup.map((id,i)=>{
    const row=el('div',null,'order'),p=state.profiles[id]
    const up=button('上移',()=>{const a=draft.settings.lineup;[a[i-1],a[i]]=[a[i],a[i-1]];order()})
    up.disabled=i===0
    row.append(avatarName(p),up)
    return row
  }))
}
function renderBotStyles(){
  $('botStyles').replaceChildren(...draft.settings.lineup.map(id=>{
    const p=draft.profiles[id],label=el('label',null,'bot-style-row'),select=el('select')
    select.append(...Object.entries(draft.botStyleOptions).map(([value,name])=>new Option(name,value)))
    select.value=draft.botStyles[id]
    select.onchange=()=>{draft.botStyles[id]=select.value}
    label.append(avatarName(p,'牌风'),select)
    return label
  }))
}
async function settings(){
  if(!state||isPublic())return
  try{accept(await api('table'),true)}catch(e){error(e);return}
  draft=structuredClone(state); route('preferences')
  $('owlProviderLegend').replaceChildren(avatarName(draft.profiles.owl,'的出牌方式 · 仅私人桌'))
  void loadPlayerAdmin()
  void loadOpponentProfiles()
  const c=draft.settings
  $('lobbyTurnSeconds').value=draft.lobbyTurnSeconds
  $('lobbyBotDelay').value=draft.lobbyBotDelay
  $('lobbyAutoTurn').value=draft.lobbyAutoTurn??1
  $('lobbyAutoSettle').value=draft.lobbyAutoSettle??3
  $('lobbySeatOpen').checked=draft.lobbySeatOpen!==false
  $('lobbyRuleStatus').textContent=''
  const lobbyReset=draft.lobbyRobotReset
  $('resetLobbyRobots').disabled=Boolean(lobbyReset?.pending)
  $('lobbyRobotResetStatus').textContent=lobbyReset?.pending?'将在本手结算后重置。':''
  $('lobbyBotFunds').replaceChildren(...(draft.lobbyBots??[]).toSorted((a,b)=>b.net-a.net).map(({id,net})=>{
    const row=el('div',null,'fundrow')
    const pending=Boolean(lobbyReset?.pending)||Boolean(lobbyReset?.bots?.includes(id))
    const reset=button('重置',()=>openLobbyRobotReset(id))
    reset.disabled=pending
    row.append(avatarName(state.profiles[id]),el('b',(net>=0?'+':'')+fmt(net),'bankroll-value'),reset)
    if(pending)row.append(el('small','待本手结算','muted'))
    return row
  }))
  for(const k of ['sb','bb','buyIn','cashoutMultiple','archiveThreshold','model','timeout','provider'])$(k).value=c[k]
  $('chipRuleStatus').textContent=''
  $('cloudPerHand').value=c.cloudPerHand??2
  // 对手记忆已改为恒开（2026-12-11 删掉「使用对手记忆」勾选框）⇒ 这里不再回填 adaptive
  $('trainingEnabled').checked=c.trainingEnabled===true
  $('trainingStyle').replaceChildren(...Object.entries(draft.botStyleOptions).map(([id,name])=>new Option(name,id)))
  $('trainingStyle').value=c.trainingStyle??'balanced'
  $('cfAccount').value=''
  $('count').value=c.seats;order();providerLabel();previewBuy()
  renderBotStyles()
  $('funds').replaceChildren(...Object.entries(draft.players).filter(([id])=>id!=='hero').toSorted((a,b)=>(b[1].net??0)-(a[1].net??0)).map(([id,p])=>{
    const row=el('div',null,'fundrow')
    const curve=button(null,()=>openProfile(id))
    curve.append(avatarName(state.profiles[id]))
    curve.setAttribute('aria-label',state.profiles[id].name+'的私人桌盈亏曲线')
    row.append(curve,el('b',((p.net??0)>=0?'+':'')+fmt(p.net??0),'bankroll-value'))
    row.append(button('重置',()=>openReset(id)))
    return row
  }))
}
function openReset(id){
  resetTarget=id
  const name=id==='all'?'全体玩家':state.profiles[id].name
  $('resetMessage').textContent='重置私人桌'+name+'的盈亏记录，盈亏曲线将从第 1 手重新开始。'
  error(null)
  $('resetDialog').showModal()
}
$('resetAll').onclick=()=>openReset('all')
$('cancelReset').onclick=()=>$('resetDialog').close()
$('confirmReset').onclick=()=>{
  void send({action:'reset',id:resetTarget,cfgVersion:draft.cfgVersion},()=>{$('resetDialog').close();void settings()})
}
let lobbyResetTarget='all'
function openLobbyRobotReset(id){
  lobbyResetTarget=id??'all'
  $('lobbyRobotResetMessage').textContent=id
    ?state.profiles[id].name+'的盈亏记录将在本手结算后清零，盈亏曲线重新开始。只重置这一只机器人，它的牌局统计和对手画像都会保留，其他五只不受影响。'
    :'六只大厅机器人的盈亏记录将清零，两桌共用的机器人画像也会清空，大厅牌谱清空、大厅手数归零（下一手为第 1 手）。真人玩家的余额、累计盈亏、盈亏曲线、牌局统计和手数都不受影响——要清真人数据请到「玩家数据与状态」删除玩家或删除其他真人玩家。管理员的共享盈亏曲线与统计也会保留。本手会先结算。'
  error(null)
  $('lobbyRobotResetDialog').showModal()
}
$('resetLobbyRobots').onclick=()=>openLobbyRobotReset(null)
$('cancelLobbyRobotReset').onclick=()=>$('lobbyRobotResetDialog').close()
$('confirmLobbyRobotReset').onclick=async()=>{
  const control=$('confirmLobbyRobotReset'),epoch=viewEpoch,target=lobbyResetTarget
  if(control.disabled)return
  control.disabled=true
  error(null)
  try{
    const status=await api('lobby-robot-reset',{confirmed:true,session:draft.lobbyRobotReset.session,
      ...(target==='all'?{}:{bot:target})})
    if(epoch!==viewEpoch||page!=='preferences')return
    draft.lobbyRobotReset=status
    $('lobbyRobotResetDialog').close()
    if(target==='all'){
      $('resetLobbyRobots').disabled=status.pending
      $('lobbyRobotResetStatus').textContent=status.pending?'将在本手结算后重置。':'已重置。大厅下一手为第 1 手。'
    }else void settings()
  }catch(e){if(epoch===viewEpoch)error(e)}
  finally{control.disabled=false}
}
$('form').onsubmit=e=>{
  e.preventDefault()
  const c={...draft.settings,seats:Number($('count').value),watch:false,provider:$('provider').value,model:$('model').value.trim()||draft.settings.model,timeout:+$('timeout').value,trainingEnabled:$('trainingEnabled').checked,trainingStyle:$('trainingStyle').value,cloudPerHand:+$('cloudPerHand').value}
  delete c.adaptive   // 对手记忆恒开，服务端已不再接受该字段（draft.settings 里可能还带着旧值）
  void send({action:'settings',cfgVersion:draft.cfgVersion,settings:c,botStyles:draft.botStyles},()=>{route('home');draw()})
}
$('chipRules').onsubmit=async e=>{
  e.preventDefault()
  const control=$('saveChipRules'),epoch=viewEpoch
  control.disabled=true;error(null)
  $('chipRuleStatus').textContent=''
  try{
    const rules=await api('chip-rules',Object.fromEntries(['sb','bb','buyIn','cashoutMultiple','archiveThreshold'].map(k=>[k,Number($(k).value)])))
    if(epoch!==viewEpoch||page!=='preferences')return
    Object.assign(draft.settings,rules)
    Object.assign(state.settings,rules)
    for(const [k,v] of Object.entries(rules))$(k).value=v
    previewBuy()
    $('chipRuleStatus').textContent='已保存 · 大厅和私人桌从下一手生效；修改买入额会重新分配桌面筹码。'
  }catch(e){if(epoch===viewEpoch)error(e)}finally{control.disabled=false}
}
$('lobbyRules').onsubmit=async e=>{
  e.preventDefault()
  const control=$('saveLobbyRules'),epoch=viewEpoch
  control.disabled=true
  error(null)
  $('lobbyRuleStatus').textContent=''
  try{
    const {seconds,botDelay,autoTurn,autoSettle,seatOpen}=await api('lobby-rules',{
      seconds:Number($('lobbyTurnSeconds').value),botDelay:Number($('lobbyBotDelay').value),
      autoTurn:Number($('lobbyAutoTurn').value),autoSettle:Number($('lobbyAutoSettle').value),seatOpen:$('lobbySeatOpen').checked===true
    })
    if(epoch!==viewEpoch)return
    state.lobbyTurnSeconds=seconds
    state.lobbyBotDelay=botDelay
    state.lobbyAutoTurn=autoTurn
    state.lobbyAutoSettle=autoSettle
    state.lobbySeatOpen=seatOpen
    if(draft){draft.lobbyTurnSeconds=seconds;draft.lobbyBotDelay=botDelay;draft.lobbyAutoTurn=autoTurn;draft.lobbyAutoSettle=autoSettle;draft.lobbySeatOpen=seatOpen}
    $('lobbyRuleStatus').textContent='已保存 · 时限与间隔从下一次行动生效 · '+(seatOpen?'大厅已开放上桌':'大厅已暂停上桌')
  }catch(e){if(epoch===viewEpoch)error(e)}finally{control.disabled=false}
}
function chart(){
  if(!profile)return
  const points=profile.points,canvas=$('chart'),ctx=canvas.getContext('2d')
  const w=canvas.width,h=canvas.height,pad=36
  ctx.clearRect(0,0,w,h)
  // All curves show cumulative P&L; a zero line appears when a subject goes negative.
  const signed=v=>(v>=0?'+':'')+fmt(v)
  $('chartTitle').textContent='累计盈亏曲线'+(profile.windowHands?`（最近 ${profile.windowHands} 手）`:'')
  if(!points.length){$('chartCaption').textContent='等待积累盈亏';return}
  let min=Infinity,max=-Infinity
  for(const point of points){min=Math.min(min,point.balance);max=Math.max(max,point.balance)}
  min=Math.min(min,0);max=Math.max(max,0)
  const range=max-min||1
  const start=points[0].hand,end=points.at(-1).hand
  const x=p=>pad+(w-pad*2)*(p.hand-start)/(end-start||1),y=p=>max===min?h/2:h-pad-(p.balance-min)/range*(h-2*pad)
  ctx.strokeStyle='#3a5143';ctx.beginPath();ctx.moveTo(pad,h-pad);ctx.lineTo(w-pad,h-pad);ctx.stroke()
  if(min<0&&max>0){
    const zero=h-pad+(min/range)*(h-2*pad)
    ctx.strokeStyle='#8a7345';ctx.setLineDash([4,6]);ctx.beginPath();ctx.moveTo(pad,zero);ctx.lineTo(w-pad,zero);ctx.stroke();ctx.setLineDash([])
  }
  ctx.strokeStyle='#eac77d';ctx.lineWidth=4;ctx.beginPath();points.forEach((p,i)=>i?ctx.lineTo(x(p),y(p)):ctx.moveTo(x(p),y(p)));ctx.stroke()
  const last=points.at(-1);ctx.fillStyle='#eac77d';ctx.beginPath();ctx.arc(x(last),y(last),5,0,Math.PI*2);ctx.fill()
  // 窗口模式下「累计盈亏」仍是全历史净值（末点 balance=net），另给窗口内变化量。
  $('chartCaption').textContent='累计盈亏 '+signed(last.balance)+(profile.windowHands
    ?(points.length>1?' · 近'+profile.windowHands+'手 '+signed(last.balance-points[0].balance):'')
    :(points[0].balance?' · 起点 '+signed(points[0].balance):''))
}
async function loadLibrary(append=false) {
  const request=++libraryRequest
  const params=new URLSearchParams()
  if(libraryPlayer)params.set('player',libraryPlayer)
  if($('onlyMarked').checked)params.set('starred','1')
  if(append&&libraryBefore)params.set('before',libraryBefore)
  const list=$('library')
  if(!append)list.replaceChildren(el('li','正在读取…'))
  $('moreHands').hidden=true
  error(null)
  try {
    const lobby=isPublic()
    const {hands,nextBefore}=await api((lobby?'lobby-hand-logs?':'hands?')+params)
    if(request!==libraryRequest)return
    if(!Array.isArray(hands))throw Error('请先打开牌桌')
    libraryBefore=nextBefore
    if(!append)list.replaceChildren()
    if(!hands.length&&!append)list.append(el('li',$('onlyMarked').checked?'还没有已标记的手牌':'还没有已结算的手牌'))
    for(const hand of hands) {
      const row=el('li')
      if(lobby){
        const session=hand.session===state.session?'':'场 '+hand.session+' · '
        row.append(button(session+'第 '+hand.hand+' 手',()=>openReplay(hand.id,'library')))
        list.append(row)
        continue
      }
      const label=(hand.marked?'★ ':'')+'第 '+hand.hand+' 手 · '+hand.seats+' 人'
      const link=button(label,()=>openReplay(hand.hand,'library'))
      const detail=el('small')
      if(hand.delta!==null)detail.append((hand.delta>0?'+':'')+fmt(hand.delta)+' · ')
      for(const [i,id] of hand.winners.entries()){
        if(i>0)detail.append('、')
        detail.append(playerLabel(id))
      }
      detail.append(' 获胜')
      link.append(detail)
      row.append(link)
      list.append(row)
    }
    $('moreHands').hidden=!nextBefore
  }catch(e){if(request===libraryRequest)error(e)}
}
function openLibrary(id=null,keepFilter=false) {
  libraryPlayer=id
  $('markedFilter').hidden=isPublic()
  libraryBefore=null
  if(!keepFilter)$('onlyMarked').checked=false
  $('libraryThresholdNote').textContent='单手有玩家净赢或净输至少 '+fmt(state.settings?.archiveThreshold??100)+' 个大盲。'
  $('historyDialog').close()
  $('replayDialog').close()
  if(!$('libraryDialog').open)$('libraryDialog').showModal()
  void loadLibrary()
}
async function openReplay(hand,origin='current') {
  error(null)
  try {
    const lobby=isPublic()
    const endpoint=lobby?'lobby-hand-logs?id=':'hands?hand='
    const {game,marked,archived,labels:replayLabels,session}=await api(endpoint+encodeURIComponent(hand))
    if(!game)throw Error('这手牌尚未结算')
    const steps=game.legacy?[{kind:'deal'},...game.events.map(event=>({kind:'action',event})),{kind:'result'}]:replayFrames(game)
    replay={game,marked,archived,labels:replayLabels,session,lobby,steps,index:0,pot:0,origin}
    libraryFromReplay=origin==='library'
    $('historyDialog').close()
    $('libraryDialog').close()
    if(!$('replayDialog').open)$('replayDialog').showModal()
    drawReplay()
  }catch(e){error(e)}
}
function drawReplay() {
  const {game,index,steps,marked,archived,pot,labels:players,lobby,session}=replay,frame=steps[index]
  $('replayTitle').textContent=(lobby&&session!==state.session?'场 '+session+' · ':'')+'第 '+game.hand+' 手'
  const settled=frame.kind==='result'
  const street=stages[frame.street??frame.event?.street??0]
  $('replayStage').textContent=(settled?'结算':street)+(game.legacy?' · 过程记录':' · 底池 '+fmt(frame.pot))
  $('replayBoard').replaceChildren(...(game.legacy?[]:Array.from({length:5},(_,i)=>card(frame.board[i],'empty',true))))
  $('replayPlayers').replaceChildren(...(game.legacy?[]:game.ids.map((id,i)=>{
    const box=el('div',null,'replay-player')
    if(frame.folded[i])box.classList.add('folded')
    if(frame.event?.seat===i)box.classList.add('selected')
    const chips=fmt(frame.stacks[i])
    const label=el('strong')
    label.append(playerLabel(id,players?.[i]))
    if(i===game.button)label.append(dealerChip())
    label.append(' '+chips)
    box.append(label)
    const hole=el('div',null,'cards')
    hole.dataset.combo='hole'
    hole.dataset.seat=i
    hole.append(...[0,1].map(k=>card(frame.hole[i][k],'cover')))
    box.append(hole)
    return box
  })))
  const move=$('replayMove')
  if(frame.event){
    const seat=frame.event.seat
    move.replaceChildren(playerLabel(game.ids[seat],players?.[seat]),' ',actionText(frame.event))
  }else move.textContent=settled?'本手结束':frame.kind==='deal'?'发牌':street
  showResult($('replayView'),$('replayPots'),$('replayReason'),settled?game:null,pot,i=>{
    replay.pot=i
    drawReplay()
  })
  $('replayProgress').textContent=(index+1)+' / '+steps.length
  $('previousStep').disabled=index===0
  $('nextStep').disabled=index===steps.length-1
  $('replayMark').textContent=marked?'★ 已标记':'☆ 标记这手'
  $('replayMark').setAttribute('aria-pressed',String(marked))
  $('replayMark').hidden=lobby||!archived
}
function nextReplayStep(move) {
  replay.index=Math.max(0,Math.min(replay.steps.length-1,replay.index+move))
  drawReplay()
}
async function setReplayMark() {
  const current=replay, control=$('replayMark')
  if(!current||control.disabled)return
  control.disabled=true
  try {
    const updated=await api('hands',{hand:current.game.hand,marked:!current.marked})
    current.marked=updated.marked
    if(current===replay)drawReplay()
  }catch(e){error(e)}finally{control.disabled=false}
}
async function openProfile(id,admin=false,period){
  if(!state)return
  const request=++profileRequest,epoch=viewEpoch,lobby=isPublic()
  try{
    const myLobby=lobby&&!id,personal=!lobby&&!admin&&id==='hero'
    const endpoint=myLobby?'lobby-profile':lobby?'lobby-bot-profile':admin?'lobby-players':personal?'profile':'private-bot-profile'
    const query=period===undefined?'':'&period='+encodeURIComponent(period)
    const selected=await api(myLobby?endpoint:endpoint+'?id='+encodeURIComponent(id)+query)
    if(epoch!==viewEpoch||request!==profileRequest)return
    profile=selected
    if(!profile.player)throw Error('请重新打开牌桌')
    if(page!=='profile')profileBack=page==='preferences'?'preferences':'home'
    route('profile')
    const p=profile.player,s=profile.stats
    const ratio=(value,total)=>total?(100*value/total).toFixed(1)+'%':'—'
    const heading=$('who')
    if(personal||myLobby||admin)heading.textContent=personal?'闲 #0001 · 两桌共享战绩':selected.nickname+' #'+selected.tag
    else{
      const botStyle=selected.botStyle??state.botStyleOptions?.[state.botStyles?.[id]]
      heading.replaceChildren(avatarName(state.profiles[id]))
      if(botStyle)heading.append(el('small','（'+botStyle+'）','profile-style'))
    }
    $('profileLibrary').hidden=!personal
    const data={
      '累计盈亏':p.profit===undefined?'—':(p.profit>=0?'+':'')+fmt(p.profit),
      '总手数':fmt(p.hands??s?.hands??0),
      'VPIP 入池率':ratio(s?.vpip,s?.hands),'PFR 翻前加注率':ratio(s?.pfr,s?.hands),
      'WTSD 见翻牌后摊牌':ratio(s?.showdowns,s?.flops),'W$SD 摊牌赢池率':ratio(s?.showdownWins,s?.showdowns),
      'AFq 翻后攻击频率':ratio(s?.aggression,s?.aggressionActions),
      'bb/100':s?.hands?(100*s.netBB/s.hands).toFixed(1):'—',
    }
    $('metrics').replaceChildren(...Object.entries(data).map(([k,v])=>{const div=el('div',k);div.append(el('b',v));return div}))
    const chooser=$('robotProfiles')
    chooser.hidden=admin
    if(!admin){
      const own=button('我的曲线',()=>openProfile(lobby?undefined:'hero'))
      own.setAttribute('aria-pressed',String(personal||myLobby))
      const order=lobby?selected.botOrder:Object.keys(state.profiles).filter(bot=>bot!=='hero')
        .toSorted((a,b)=>(state.players?.[b]?.net??0)-(state.players?.[a]?.net??0))
      chooser.replaceChildren(own,...order.map(bot=>{
        const person=state.profiles[bot]
        const choice=button(null,()=>openProfile(bot))
        choice.append(avatarName(person))
        choice.setAttribute('aria-pressed',String(bot===id))
        return choice
      }))
    }
    chart()
  }catch(e){error(e)}
}
function openMyLobbyCurve(){
  if(!isPublic())return
  if(state.viewerIdentity){void openProfile();return}
  error(null)
  $('nicknameChart').value=localNickname||''
  $('nicknameChartDialog').showModal()
  $('nicknameChart').focus()
}
$('cancelNicknameChart').onclick=()=>$('nicknameChartDialog').close()
$('nicknameChartForm').onsubmit=e=>{
  e.preventDefault()
  const name=$('nicknameChart').value.trim()
  if(!name){error(Error('请输入昵称'));return}
  void send({action:'nickname',name},()=>{rememberNickname(name);$('nicknameChartDialog').close();void openProfile()})
}
$('profileBack').onclick=()=>{
  profileRequest++
  if(profileBack==='preferences'){void settings();return}
  route('home');draw();void refresh()
}
$('provider').onchange=()=>providerLabel(true);for(const id of ['sb','bb','buyIn','cashoutMultiple','archiveThreshold'])$(id).oninput=previewBuy;$('slider').oninput=showSize
$('testModel').onclick=testModel
$('saveCloudflare').onclick=saveAndTest
$('useDefaultCloudflare').onclick=()=>{
  $('model').value=defaultCloudflareModel
  void testModel()
}
$('model').oninput=()=>{
  $('probeStatus').textContent=''
  $('useDefaultCloudflare').hidden=true
}
$('clearCloudflare').onclick=()=>updateCredentials('clear')
for(const id of ['cfAccount','cfToken'])$(id).onkeydown=event=>{
  if(event.key==='Enter'){event.preventDefault();void saveAndTest()}
}
$('stats').onclick=()=>isPublic()?openMyLobbyCurve():openProfile('hero');$('settings').onclick=settings
$('leaveSeat').onclick=()=>send({action:state.reserved?'leave':'join'})
function answerSeatCheck(keep){
  const deadline=state?.seatCheck?.deadline
  if(deadline&&remainingSeconds(deadline)>0)void send({action:'seat-check',deadline,keep})
}
$('keepSeat').onclick=()=>answerSeatCheck(true)
$('giveUpSeat').onclick=()=>answerSeatCheck(false)
$('seatCheckDialog').addEventListener('cancel',event=>event.preventDefault())
function remainingSeconds(deadline){return Math.max(0,Math.ceil((deadline-state.serverNow-(Date.now()-receivedAt))/1000))}
function updateSeatCheck(){
  const dialog=$('seatCheckDialog'),check=isPublic()&&state.seatCheck
  if(!check){
    if(dialog.open)dialog.close()
    return
  }
  if(!dialog.open)dialog.showModal()
  const seconds=remainingSeconds(check.deadline)
  if($('seatCheckTime').textContent!==String(seconds))$('seatCheckTime').textContent=seconds
  $('keepSeat').disabled=$('giveUpSeat').disabled=busy||seconds===0
}
function openHistory(){
  $('replayDialog').close()
  if(!$('historyDialog').open)$('historyDialog').showModal()
  drawHistory()
  if(state)void refresh()
}
$('history').onclick=openHistory
$('closeHistory').onclick=()=>$('historyDialog').close()
$('historyDialog').addEventListener('close',()=>{$('log').scrollTop=0})
$('equity').onclick=$('potOdds').onclick=()=>{if(!$('equityDialog').open)$('equityDialog').showModal();showOdds()}
$('closeEquity').onclick=()=>$('equityDialog').close()
$('openLibrary').onclick=()=>openLibrary()
$('profileLibrary').onclick=()=>openLibrary(profile.id)
$('closeLibrary').onclick=()=>{$('libraryDialog').close();libraryRequest++}
$('onlyMarked').onchange=()=>loadLibrary()
$('moreHands').onclick=()=>loadLibrary(true)
$('replayCurrent').onclick=()=>openReplay(isPublic()?state.replayId??'current':state.game.hand)
$('previousStep').onclick=()=>nextReplayStep(-1)
$('nextStep').onclick=()=>nextReplayStep(1)
$('replayMark').onclick=setReplayMark
$('closeReplay').onclick=()=>{if(libraryFromReplay)openLibrary(libraryPlayer,true);else openHistory()}
$('replayList').onclick=()=>openLibrary(libraryFromReplay?libraryPlayer:null,libraryFromReplay)
for(const [id,step] of [['less',-1],['more',1]])$(id).onclick=()=>{const input=$('slider');input.value=Number(input.value)+step;showSize()}
for(const b of document.querySelectorAll('.back'))b.onclick=()=>{route('home');draw();void refresh()}
function updateClock(){
  const g=state?.game,clock=$('turnClock'),next=$('nextHandClock')
  const show=isPublic()&&!state.seatChecksPending
  clock.hidden=!show||!g?.legal
  next.hidden=!show||!g?.result
  if(clock.hidden&&next.hidden)return
  const seconds=remainingSeconds(state.deadline)
  if(!clock.hidden){
    clock.textContent=seconds
    clock.classList.toggle('urgent',seconds<=5)
  }
  if(!next.hidden)next.textContent=seconds
}
$('switchTable').onclick=()=>location.assign('/')
function joinPublic(){
  $('joinNickname').value=state.viewerIdentity?.name||localNickname||''
  $('joinTag').textContent='再次输入同一昵称，可继续使用之前的余额和战绩。'
  $('joinBuyIn').textContent='下一手自动入座，初始筹码 '+fmt(state.settings.buyIn)+'（余额不足时按可用余额入座）。'
  error(null);$('joinDialog').showModal();$('joinNickname').focus()
}
$('cancelJoin').onclick=()=>$('joinDialog').close()
$('confirmJoin').onclick=()=>{
  const name=$('joinNickname').value.trim();if(!name){error(Error('请输入昵称'));return}
  void send({action:'join',name},()=>{rememberNickname(name);$('joinDialog').close()})
}
function showPlayerAdmin({players,limit,deleting}){
  $('lobbyPlayerCount').textContent=players.length+' / '+limit+' 个注册账号'
  $('deleteAllLobbyPlayers').disabled=deleting||players.every(p=>p.protected)
  $('lobbyPlayerCleanup').textContent=deleting?'将在本手结算后删除其他真人账号。':''
  clearTimeout(playerAdminTimer)
  if(deleting)playerAdminTimer=setTimeout(()=>{if(page==='preferences')void loadPlayerAdmin()},2500)
  $('lobbyPlayerAdmin').replaceChildren(...(players.length?players.map(p=>{
    const row=el('div',null,'room-row'),data=el('div')
    data.append(el('b',p.nickname+' #'+p.tag+(p.protected?' · 管理员':'')),el('small',p.status+' · 盈亏 '+((p.net??0)>=0?'+':'')+fmt(p.net??0)+' · '+fmt(p.hands)+' 手'))
    const actions=el('div',null,'player-admin-actions')
    actions.append(button('盈亏曲线',()=>openProfile(p.id,true)),button(p.protected?'重置':'删除',()=>{
      if(p.protected){
        openPlayerOperation({action:'reset-owner',confirmed:true},'重置闲 #0001','确认重置',
          '重置闲 #0001 在大厅和私人桌的共享余额、盈亏曲线、统计和共享画像，并清空私人桌牌谱与战绩。请先结束两桌中闲正在参与的手牌。私人桌将从第 1 手重新开始。')
      }else openPlayerOperation({action:'delete',id:p.id},'删除真人玩家','永久删除',
        '删除 '+p.nickname+' #'+p.tag+' 的余额、手数、盈亏曲线、设备记录和两桌共用的画像，释放编号？')
    },'danger'))
    row.append(data,actions)
    return row
  }):[el('small','暂无已登记的真人玩家')]))
}
async function loadOpponentProfiles(){
  const cards=$('opponentProfiles'), usage=$('metacapUsage'), epoch=viewEpoch
  try{
    const {epochs,styles,profiles,humans,tables}=await api('opponent-memory')
    if(epoch!==viewEpoch||page!=='preferences')return
    const profileLine=data=>{
      const parts=[]
      if(data.style)parts.push(draft.botStyleOptions[data.style]??data.style)
      if(data.hands===data.weightedHands)parts.push(fmt(data.hands)+' 手')
      else parts.push('Metacap '+fmt(data.hands)+' 手 / 加权 '+fmt(data.weightedHands)+' 手')
      const tableName=data.table==='lobby'?'大厅':'私人桌'
      if(data.hand!==null)parts.push('最近 '+tableName+'第 '+fmt(data.hand)+' 手')
      return el('small',parts.join(' · '))
    }
    const list=el('section',null,'opponent-profile-list')
    list.append(el('strong','大厅与私人桌共用'))
    for(const id of Object.keys(styles)){
      const active=epochs[id]??0, saved=profiles.filter(p=>p.id===id)
      const data=saved.find(p=>p.epoch===active)??{style:styles[id],hands:0,weightedHands:0,hand:null}
      const row=el('div',null,'opponent-profile-row')
      row.append(avatarName(draft.profiles[id]),profileLine(data))
      const older=saved.filter(p=>p.epoch!==active)
      if(older.length){
        const details=el('details')
        details.append(el('summary','旧画像'),...older.map(profileLine))
        row.append(details)
      }
      list.append(row)
    }
    if(humans.length){
      const humansDetail=el('details')
      humansDetail.append(el('summary','真人画像'))
      for(const p of humans){
        const row=el('div',null,'opponent-profile-row')
        row.append(el('b',p.nickname+' #'+p.tag),profileLine(profiles.find(data=>data.id===p.id)??{hands:0,weightedHands:0,hand:null}))
        humansDetail.append(row)
      }
      list.append(humansDetail)
    }
    cards.replaceChildren(list)
    const engines={metacap:'Metacap','weighted-tight':'加权紧凶',budget:'预算兜底'}
    const reasons={timeout:'等待超时','not-ready':'引擎未就绪',busy:'引擎忙',invalid:'动作无效',budget:'预算耗尽'}
    usage.replaceChildren(...tables.map(table=>{
      const list=el('section',null,'opponent-profile-list')
      list.append(el('strong',table.label))
      if(!table.usage.length)list.append(el('small','暂无记录'))
      for(const row of table.usage){
        const entry=el('small')
        entry.append(playerLabel(row.player),' · '+engines[row.engine]+(row.reason?'（'+reasons[row.reason]+'）':'')+
          ' · '+fmt(row.count)+' 次 · 平均 '+row.avgMs+' ms · 最大 '+row.maxMs+' ms')
        list.append(entry)
      }
      return list
    }))
  }catch(e){if(epoch===viewEpoch)cards.replaceChildren(el('small',e.message))}
}
async function loadPlayerAdmin(){
  const epoch=viewEpoch
  try{const result=await api('lobby-players');if(epoch===viewEpoch)showPlayerAdmin(result)}
  catch(e){if(epoch===viewEpoch)error(e)}
}
$('reloadLobbyPlayers').onclick=loadPlayerAdmin
function openPlayerOperation(operation,title,confirm,message){
  deletePlayerTarget=operation
  $('playerDeleteTitle').textContent=title
  $('confirmPlayerDelete').textContent=confirm
  $('playerDeleteMessage').textContent=message
  $('playerDeleteError').textContent=''
  $('playerDeleteDialog').showModal()
}
$('deleteAllLobbyPlayers').onclick=()=>openPlayerOperation({action:'delete-all',confirmed:true},
  '删除其他真人玩家','永久删除','删除 #0002（含）及以后所有真人账号和画像，并释放编号。管理员闲 #0001 保留。正在进行的对局会先结算。')
$('cancelPlayerDelete').onclick=()=>$('playerDeleteDialog').close()
$('confirmPlayerDelete').onclick=async()=>{
  const control=$('confirmPlayerDelete')
  control.disabled=true
  try{
    const result=await api('lobby-players',deletePlayerTarget)
    $('playerDeleteDialog').close()
    if(deletePlayerTarget.action==='reset-owner')await settings()
    else {showPlayerAdmin(result);void loadOpponentProfiles()}
  }catch(e){$('playerDeleteError').textContent=e.message}finally{control.disabled=false}
}
async function init(){
  try{accept(await api(privatePage?'table':'public'),true)}
  catch(e){error(e);setTimeout(init,2500)}
}
void init()
setInterval(()=>{if(state&&!document.hidden)void refresh()},650)
setInterval(()=>{updateClock();updateSeatCheck()},200)
document.addEventListener('visibilitychange',()=>{if(state&&!document.hidden)void refresh()})
