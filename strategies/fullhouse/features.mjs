// Port of Advit Arora's 51-feature encoding, plus our own opponent features (C-M3).
// See LICENSE and README.md.
import { cardId, categoryUnit, evaluateFast } from '../hand-rank.mjs'
import { equity } from './model.mjs'

// —— 对手特征段（f[51..58]，特征 51→59）——
// 训练与推理共用 encode()：train/cfr-target 与线上 fullhouseMove 都只能经这里拿特征，
// 所以「线上怎么用画像」与「训练时喂进去什么」不可能漂移。三条硬约定：
//   1. 只在 f[51] 之后追加，f[0..50] 的语义与数值一律不动
//      （旧的 51 维 weights.bin 照样能跑，model.mjs 会按文件尺寸反解输入维并忽略尾部）
//   2. 画像类维度**以场上常态为中心、再乘置信度**：0 = 没有信息 = 按均衡打，
//      网络因此学到「没画像时别乱剥削」，而不是把「未知」误读成「很松/很怂」
//   3. 实时类维度只读 view（events/fold/stacks），线上与训练同值
export const INPUT_DIM = 59
export const OPP_START = 51
// 供 MODEL-META / README / Python 侧对照的名字与语义（顺序即维度顺序）
export const OPP_FEATURES = [
  'opp_vpip_dev',     // 51 置信度加权：对手群整体松紧偏差（正=偏松/跟注站多）
  'opp_fold_dev',     // 52 置信度加权：面对加注的弃牌偏差（正=易弃牌，剥削价值高）
  'opp_confidence',   // 53 min(1, Σfaced/60)：画像可信度，0 ⇒ 51/52/54/55 自动归零
  'opp_fold_max_dev', // 54 置信度加权：桌上最「易弃」目标的弃牌偏差（点对点施压）
  'opp_vpip_spread',  // 55 置信度加权：对手 vpip 极差（异质性：有鱼也有鲨鱼）
  'opp_known_ratio',  // 56 未弃牌对手里有画像的比例
  'opp_raises_handed',// 57 本手对手已加注次数 /2（跨街，含翻前 3bet 链）
  'opp_to_act_behind',// 58 本街在 hero 之后、仍未行动的活对手数 /4（被再加注风险）
]

// 消融开关：POKER_OPP_PROFILE=off ⇒ 画像 6 维（f[51..56]）强制归零，只留实时 2 维。
// 为什么需要它：train-l3.py --zero-profile 会训一版「训练时画像维全 0」的对照组权重，
// 推理时若照常喂真画像，等于拿没见过的输入去打分 ⇒ 消融结论无意义。默认不设 = 行为逐字节不变。
const PROFILE_OFF = process.env.POKER_OPP_PROFILE === 'off'

const windows=Array.from({length:9},(_,i)=>Array.from({length:5},(_,j)=>i+j))
windows.push([12,0,1,2,3])
const rank=card=>card>>2
const suit=card=>card&3

// eval7 stores the category followed by five zero-based rank nibbles.
function eval7Strength(board,a,b){
  const score=evaluateFast(board,a,b)
  const category=Math.floor(score/categoryUnit)
  let bits=category<<24
  for(let i=0;i<5;i++){
    const digit=Math.floor(score/15**(4-i))%15
    bits|=Math.max(0,digit-2)<<(16-i*4)
  }
  return bits/135004160
}

function drawFeatures(f,board,a,b){
  const suits=[[],[],[],[]]
  const cards=[...board,a,b]
  for(const card of cards)suits[suit(card)].push(rank(card))
  const flushSuit=suits.findIndex(ranks=>ranks.length===4)
  f[2]=Number(flushSuit>=0)
  if(flushSuit>=0){
    const high=Math.max(...suits[flushSuit])
    f[6]=Number([a,b].some(card=>suit(card)===flushSuit&&rank(card)===high))
  }
  const present=new Set(cards.map(rank)), outs=new Set()
  for(const window of windows){
    const missing=window.filter(r=>!present.has(r))
    if(missing.length===1)outs.add(missing[0])
  }
  f[3]=Number(outs.size>=2)
  f[4]=Number(outs.size===1)
  f[5]=(outs.size*4+(flushSuit<0?0:9-Math.min(outs.size,2)))/20
}

function streetAggression(view){
  const {street,events,bb,price}=view
  let count=0, last=-1, fullRaise=bb, previous=street===0?bb:0
  for(const e of events){
    if(e.street!==street||e.action!=='raise')continue
    if(e.to-previous>=fullRaise){
      fullRaise=e.to-previous
      count++
      last=e.seat
    }
    previous=e.to
  }
  if(count===0&&price>(street===0?bb:0))count=1
  return {count,last,fullRaise}
}

// —— 对手画像聚合（原 index.mjs 的 liveTendency 整体搬来，聚合权重一字未改）——
// 剥削层与网络特征因此共用同一份统计，杜绝「两边算法不同」这种最阴的漂移。
const VPIP_CENTER = 0.30, FOLD_CENTER = 0.55, CONF_FACE = 60
// NaN 走不到任何一侧比较，会原样穿进网络并把整次前向污染成 NaN，
// 而 model.strategy() 遇到 NaN 概率会**静默退化成均匀随机打法**（不报错）。所以这里兜底成中性值 0。
const clamp = (x, lo, hi) => Number.isFinite(x) ? (x < lo ? lo : x > hi ? hi : x) : 0

// 隐含前提：**只在 6 人桌使用**（f[21..26] 座位 onehot、f[31..35] 对手筹码、f[45] 的 /6 都按 6 座写死）。
// 调用方已挡：bot-strategies 只在 `view.ids.length===6` 时走 fullhouse，train/env 不等 6 直接抛错。
// 这里刻意不再加 throw——决策链路上多一处异常不如让调用方回退到 weighted 预设。

// 与 bot-strategies.mjs 的 decisionTendencies() 同一条开关：该 bot 关掉 useMemory 就同样不给它画像。
// （features.mjs 不能反过来 import bot-strategies，会与 index.mjs 成环，故此处镜像同一规则。）
function viewTendencies(view) {
  const id = view.ids[view.turn]
  return view.strategies?.[id]?.useMemory === false ? undefined : view.tendencies
}

function tendencyStats(view, tendencies) {
  if (!tendencies) return null
  let fNum = 0, fDen = 0, vNum = 0, vHands = 0, profiled = 0, live = 0
  let vpipMax = 0, vpipMin = 1, foldMax = 0
  view.ids.forEach((id, seat) => {
    if (seat === view.turn || view.fold[seat] || view.stacks[seat] <= 0) return
    live++
    const t = tendencies[id]
    // 脏数据（缺字段/NaN）整条跳过：否则会算出 foldMax=0 这种「某人从不弃牌」的假信号，
    // 或把 NaN 带进特征——而 NaN 进网络后 strategy() 会静默退化成均匀随机打法。
    if (!t || !Number.isFinite(t.hands) || !Number.isFinite(t.vpip)) return
    if (t.opportunities && !(Number.isFinite(t.opportunities) && Number.isFinite(t.foldToRaise))) return
    profiled++
    vNum += t.vpip * t.hands; vHands += t.hands
    if (t.vpip > vpipMax) vpipMax = t.vpip
    if (t.vpip < vpipMin) vpipMin = t.vpip
    if (t.opportunities) {
      fNum += t.foldToRaise * t.opportunities; fDen += t.opportunities
      if (t.foldToRaise > foldMax) foldMax = t.foldToRaise
    }
  })
  return {
    // ready 保持搬来之前的判空条件（hands 与 faced 都要有样本），剥削层行为因此逐字节不变
    ready: vHands > 0 && fDen > 0,
    vpip: vHands ? vNum / vHands : 0,
    foldToRaise: fDen ? fNum / fDen : 0,
    confidence: Math.min(1, fDen / CONF_FACE),
    foldToRaiseMax: foldMax,
    vpipSpread: profiled > 1 ? vpipMax - vpipMin : 0,
    profiled, live,
  }
}

// 剥削层入口：沿用旧 liveTendency 的语义——样本不足返回 null（原样输出策略概率）
export function aggregateTendency(view, tendencies) {
  const stats = tendencyStats(view, tendencies)
  return stats && stats.ready ? stats : null
}

// 本手的实时施压情况（只用 view，不依赖任何跨手记忆）
function pressureFeatures(view) {
  const { turn, street, events, ids, fold, stacks } = view
  let raises = 0
  const acted = new Set()
  for (const e of events) {
    if (e.source === 'blind' || e.source === 'pot') continue
    if (e.seat !== turn && e.action === 'raise') raises++   // 跨街累计：翻前被 3bet 也算压力
    if (e.street === street) acted.add(e.seat)
  }
  let behind = 0
  for (let step = 1; step < ids.length; step++) {
    const seat = (turn + step) % ids.length
    // 只数「还在手、且本街还没行动」的座位：已弃牌与已 all-in 的死座位不可能再加注，绝不能算进来
    if (!fold[seat] && stacks[seat] > 0 && !acted.has(seat)) behind++
  }
  return [Math.min(1, raises / 2), Math.min(1, behind / 4)]
}

export function encode(view){
  const {turn,street,button,ids,pot,bb,stacks,fold,bets,contrib,price,legal}=view
  const [a,b]=view.hole[turn].map(cardId)
  const board=view.board.map(cardId)
  const high=Math.max(rank(a),rank(b)), low=Math.min(rank(a),rank(b)), suited=suit(a)===suit(b)
  const f=new Float32Array(INPUT_DIM)
  f[0]=high===low?equity.paired[high]:(suited?equity.suited:equity.offsuit)[high*13+low]
  if(board.length){
    f[1]=eval7Strength(board,a,b)
    if(street<3)drawFeatures(f,board,a,b)
    const ranks=board.map(rank), present=new Set(ranks)
    f[12]=Number(present.size<board.length)
    f[13]=Number(board.every(card=>suit(card)===suit(board[0])))
    f[14]=ranks.filter(r=>r>high).length/5
    let close=0
    for(let i=0;i<ranks.length;i++)for(let j=0;j<i;j++)if(Math.abs(ranks[i]-ranks[j])<=2)close++
    f[15]=2*close/(ranks.length*(ranks.length-1))
    f[16]=Number(windows.some(window=>window.filter(r=>present.has(r)).length>=3))
  }
  f[7]=high/12
  f[8]=low/12
  f[9]=Number(suited)
  f[10]=Number(high===low)
  f[11]=high===low?0:(high-low-1)/12
  f[17+street]=1
  f[21+(turn-button+ids.length)%ids.length]=1

  const scale=100*bb, potFloor=Math.max(pot,bb/100)
  const owed=Math.max(0,price-bets[turn])
  const myStack=stacks[turn]
  const opponents=stacks.flatMap((stack,i)=>i!==turn&&!fold[i]?[{stack,bet:bets[i],paid:contrib[i]}]:[])
    .sort((x,y)=>y.stack-x.stack)
  f[27]=pot/scale
  f[28]=myStack/scale
  f[29]=Math.min(10,Math.min(myStack,...opponents.map(player=>player.stack))/potFloor)/10
  f[30]=owed>0?owed/(pot+owed):0
  opponents.forEach((player,i)=>{f[31+i]=player.stack/scale})
  const {count,last,fullRaise}=streetAggression(view)
  f[36]=Math.min(count,4)/4
  f[37]=Number(count>0)
  f[38]=Number(last===turn)
  f[39]=bets[turn]/scale
  f[40]=contrib[turn]/scale
  f[41]=price/potFloor
  f[42]=owed/Math.max(myStack,bb/100)
  f[43]=Math.max(0,...opponents.map(player=>player.bet))/scale
  f[44]=Math.max(0,...opponents.map(player=>player.paid))/scale
  f[45]=(1+opponents.length)/6

  const effective=Math.min(myStack,opponents[0]?.stack||myStack)
  const canRaise=legal.actions.includes('raise')
  const potAfterCall=pot+owed
  const betRoom=myStack-owed
  const mask=[Boolean(legal.call),true,
    canRaise&&potAfterCall/2>=fullRaise&&betRoom>potAfterCall/2,
    canRaise&&potAfterCall>=fullRaise&&betRoom>potAfterCall,
    canRaise&&effective/potFloor<4]
  f.set(mask.map(Number),46)

  // —— 对手特征段 f[51..58]（语义见文件头 OPP_FEATURES）——
  // 门槛与剥削层完全一致：aggregateTendency 只认 ready 的统计，这里也只喂 ready 的统计，
  // 否则会出现「剥削层判断没画像、网络却被喂进一桌极紧/极松」的口径分叉。
  const rawStats=tendencyStats(view,viewTendencies(view))
  const stats=rawStats&&rawStats.ready?rawStats:null
  const conf=stats?stats.confidence:0
  // 画像类：先减场上常态、再乘置信度 ⇒ 没画像/样本不足时严格为 0（=按均衡打）
  f[51]=stats?clamp(conf*(stats.vpip-VPIP_CENTER)*2.5,-1,1):0
  f[52]=stats?clamp(conf*(stats.foldToRaise-FOLD_CENTER)*2,-1,1):0
  f[53]=conf
  f[54]=stats?clamp(conf*(stats.foldToRaiseMax-FOLD_CENTER)*2,-1,1):0
  f[55]=stats?clamp(conf*stats.vpipSpread,0,1):0
  f[56]=stats&&stats.live?stats.profiled/stats.live:0
  if(PROFILE_OFF)f[51]=f[52]=f[53]=f[54]=f[55]=f[56]=0     // 消融对照组（与 train-l3.py --zero-profile 同口径）
  // 实时类：与画像无关，任何一手都能算，训练/线上同值
  const [raises,behind]=pressureFeatures(view)
  f[57]=raises
  f[58]=behind
  return {features:f,mask,effective,owed,potAfterCall}
}
