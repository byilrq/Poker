// Port of Advit Arora's Fullhouse decision policy. See LICENSE and README.md.
import { readFileSync } from 'node:fs'
import { encode, aggregateTendency } from './features.mjs'
import { strategy } from './model.mjs'

const charts=Object.fromEntries(Object.entries(JSON.parse(readFileSync(new URL('./short-stack.json',import.meta.url),'utf8')))
  .map(([key,hands])=>[key,new Set(hands)]))
const ranks='23456789TJQKA'
const unopenedRanges=['tier3','tier3','call_wide','tier1','tier1','tier2']

// —— 剥削层开关（R2-1 实测：新权重 metacap 桌上 armA−armB=+12.99±2.65（t=4.90，三种子同向），
//     而旧权重同一消融 −0.18±1.77 ⇒ 劣化来自「新蓝图 + 剥削频率」叠加，不是翻后重训本身。留一个可回滚的钩子）——
// on（默认＝行为逐字节不变）| off（翻前表 + 翻后网络两处剥削都不叠）
// no-pf（只关翻前表那一处）| no-net（只关翻后网络那一处）——诊断用，两处常量是同一套
// 未知值直接抛错：宁可启动失败，也不要「以为关了其实没关」。与 features.mjs 的 POKER_OPP_PROFILE（画像 6 维归零）正交。
const EXPLOIT_MODE=(process.env.POKER_EXPLOIT||'on').toLowerCase()
if(!['on','off','no-pf','no-net'].includes(EXPLOIT_MODE))throw Error(`POKER_EXPLOIT="${process.env.POKER_EXPLOIT}" 不认识（可用 on|off|no-pf|no-net）`)
const exploitOn=where=>EXPLOIT_MODE==='on'||EXPLOIT_MODE==='no-'+(where==='pf'?'net':'pf')

// —— 翻前 CFR 蓝图查表（preflop-cfr.mjs 训练导出；POKER_PF_TABLE=off 可禁用回退网络） ——
let preflopNodes=null
if(process.env.POKER_PF_TABLE!=='off')try{preflopNodes=JSON.parse(readFileSync(new URL('./preflop.json',import.meta.url),'utf8')).nodes}catch{}
const cardIdx=c=>ranks.indexOf(c[0])*4+'shdc'.indexOf(c[1])
const classOf=(a,b)=>{const ra=a>>2,rb=b>>2;if(ra===rb)return ra;const hi=Math.max(ra,rb),lo=Math.min(ra,rb),t=hi*(hi-1)/2+lo;return (a&3)===(b&3)?13+t:91+t}
// 由事件流重建训练树的历史串。首个开池注映射到最近档位（机器人尺度普遍 2~2.5x）；
// 后续再加注若非格内尺度返回 null 回退网络（深层映射语义偏差大，不值得冒险）。
function preflopHistory(view){
  let h='',opened=false
  for(const e of view.events){
    if(e.street!==0||e.source==='blind')continue
    if(e.action==='fold')h+='f'
    else if(e.action==='check'||e.action==='call')h+='c'
    else if(e.to===50||e.to===60)h+=e.to===50?'5':'6',opened=true
    else if(e.to===150)h+='15',opened=true
    else if(e.to>=150&&view.stacks[e.seat]===0)h+='X',opened=true
    else if(!opened&&e.to>=30&&e.to<=90)h+=e.to<=55?'5':'6',opened=true
    else return null
  }
  return h
}
function preflopTableMove(view,random,tendencies){
  if(!preflopNodes)return null
  const key=preflopHistory(view),node=key===null?null:preflopNodes[key]
  if(!node||node.o!==(view.turn-view.button+3)%6)return null
  const probs=node.p[classOf(cardIdx(view.hole[view.turn][0]),cardIdx(view.hole[view.turn][1]))]
  if(!probs)return null
  let p=probs
  const agg=aggregateTendency(view,tendencies)
  if(agg&&exploitOn('pf')){ // foldToRaise 高 → 加注类 token 频率上调（与网络剥削层同一常量），只加不减后整体重归一
    const freq=1+agg.confidence*Math.max(0,Math.min(0.35,(agg.foldToRaise-0.55)*1.6))
    p=probs.map((x,i)=>node.a[i]==='f'||node.a[i]==='c'?x:x*freq)
  }
  const total=p.reduce((a,b)=>a+b,0)
  let roll=random()*total,idx=p.length-1
  for(let i=0;i<p.length;i++){roll-=p[i];if(roll<0){idx=i;break}}
  const t=node.a[idx],{legal,price}=view
  if(t==='f')return {action:'fold'}
  if(t==='c')return {action:legal.actions.includes('check')?'check':'call'}
  if(t==='X')return legal.actions.includes('raise')?{action:'raise',to:legal.max}:{action:legal.call?'call':'check'}
  if(!legal.actions.includes('raise'))return {action:legal.call?'call':'check'}
  const to=Math.min(legal.max,Math.max(legal.min,+t*10))
  return to>price?{action:'raise',to}:{action:legal.call?'call':'check'}
}

function shortStackAction(view,effective){
  const {turn,button,pot,bb,legal}=view
  const [a,b]=view.hole[turn].slice().sort((x,y)=>ranks.indexOf(y[0])-ranks.indexOf(x[0]))
  const hand=a[0]+b[0]+(a[0]===b[0]?'':a[1]===b[1]?'s':'o')
  if(!legal.call)return charts[unopenedRanges[(turn-button+6)%6]].has(hand)?4:1
  if(charts.tier1.has(hand))return 4
  const odds=legal.call/(pot+legal.call)
  const range=effective<=6*bb?(odds<0.35?'call_medium':'call_tight'):
    effective<=10*bb&&odds>=0.35?'call_medium':'call_wide'
  return charts[range].has(hand)?1:0
}

// 对手倾向剥削：面对弃牌偏多的对手提高加注(含 squeeze)频率，面对跟注站把加注质量向大尺度推。
// tendencies 为 opponent-memory 的 {id:{hands,vpip,opportunities,foldToRaise}}，无画像时策略原样输出。
// 聚合统计本身已搬到 features.mjs 的 aggregateTendency()——网络特征（f[51..55]）与这里的剥削层
// 必须共用同一份口径，否则「训练时看到的画像」和「线上剥削用的画像」会各说各话。
function exploitProbabilities(probabilities,view,tendencies){
  const agg=aggregateTendency(view,tendencies)
  if(!agg)return null
  const p=Array.from(probabilities)
  const clamp=(x,lo,hi)=>Math.max(lo,Math.min(hi,x))
  // 常量由 h2h.mjs 对拍调定：对手平均 foldToRaise>0.55 时最高加 35% 加注频率（只加不减）；
  // vpip>0.38（真人跟注站）时才把加注尺度质量向大注推移，机器人画像普遍 ~0.32 不触发。
  const freq=1+agg.confidence*clamp((agg.foldToRaise-0.55)*1.6,0,0.35)
  const shift=agg.confidence*clamp((agg.vpip-0.38)*2,0,0.35)
  p[2]*=freq;p[3]*=freq;p[4]*=freq
  if(shift>0){const m=p[2]*shift;p[2]-=m;p[3]+=m;const m2=p[3]*shift;p[3]-=m2;p[4]+=m2}
  const total=p.reduce((a,b)=>a+b,0)
  return total>0?p.map(x=>x/total):null
}

export function fullhouseMove(view,random,report,tendencies){
  const {legal,street,bb,price}=view
  const {features,mask,effective,potAfterCall}=encode(view)
  let selected
  if(street===0&&effective<=12*bb){selected=shortStackAction(view,effective);if(report)report.mode='chart'}
  else{
    if(street===0){
      const tabled=preflopTableMove(view,random,tendencies)
      if(tabled){if(report)report.mode='preflop-table';return tabled}
    }
    if(report)report.mode='net'
    let probabilities=strategy(features,mask)
    const adjusted=exploitOn('net')?exploitProbabilities(probabilities,view,tendencies):null
    if(adjusted){probabilities=adjusted;if(report)report.mode='exploit'}
    let roll=random()
    selected=1
    for(let i=0;i<probabilities.length;i++){
      if(probabilities[i]<=0)continue
      selected=i
      roll-=probabilities[i]
      if(roll<0)break
    }
  }
  return tokenMove(view,selected,potAfterCall)
}

// 5 档 token → 真实动作。训练侧（train/）import 同一个函数，杜绝训练/推理映射漂移。
// token：0 fold 1 call/check 2 半池 3 满池 4 allin（与 features.mjs 的 mask 顺序一致）。
// potAfterCall 与 features.mjs 的定义一致：view.pot + 需要补的钱。
export function tokenToMove(view,selected){
  return tokenMove(view,selected,view.pot+Math.max(0,view.price-view.bets[view.turn]))
}
function tokenMove(view,selected,potAfterCall){
  const {legal,price}=view
  if(selected===0)return {action:'fold'}
  if(selected===1||!legal.actions.includes('raise'))return {action:legal.call?'call':'check'}
  if(selected===4)return {action:'raise',to:legal.max}
  const target=price+potAfterCall*(selected===2?0.5:1)
  const rounded=Math.round(target/legal.step)*legal.step
  return {action:'raise',to:Math.min(legal.max,Math.max(legal.min,rounded))}
}
