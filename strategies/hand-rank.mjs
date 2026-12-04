const ranks='23456789TJQKA', suits='shdc'
export const cardId=card=>(ranks.indexOf(card[0])<<2)+suits.indexOf(card[1])
export const categoryUnit=15**5

const top=new Uint8Array(8192), count=new Uint8Array(8192), straight=new Uint8Array(8192)
for(let mask=1;mask<top.length;mask++){
  top[mask]=33-Math.clz32(mask)
  count[mask]=count[mask&(mask-1)]+1
  for(let high=12;high>=4;high--){
    if(((mask>>>(high-4))&31)===31){straight[mask]=high+2;break}
  }
  if(!straight[mask]&&(mask&0x100f)===0x100f)straight[mask]=5
}

const without=(mask,rank)=>mask&~(1<<(rank-2))
function kickers(mask,n,unit){
  let score=0
  for(let i=0;i<n;i++){
    const rank=top[mask]
    score+=rank*unit
    mask=without(mask,rank)
    unit/=15
  }
  return score
}

// Scores use the same category and kicker encoding as the game's evaluator.
export function evaluateFast(board,a=-1,b=-1){
  let ranksSeen=0,pairs=0,trips=0,quads=0,s0=0,s1=0,s2=0,s3=0
  for(let i=-2;i<board.length;i++){
    const card=i<0?(i===-2?a:b):board[i]
    if(card<0)continue
    const bit=1<<(card>>2)
    quads|=trips&bit
    trips|=pairs&bit
    pairs|=ranksSeen&bit
    ranksSeen|=bit
    switch(card&3){
      case 0:s0|=bit;break
      case 1:s1|=bit;break
      case 2:s2|=bit;break
      case 3:s3|=bit;break
    }
  }
  const flush=count[s0]>=5?s0:count[s1]>=5?s1:count[s2]>=5?s2:count[s3]>=5?s3:0
  if(straight[flush])return 8*categoryUnit+straight[flush]*50625
  if(quads){
    const rank=top[quads]
    return 7*categoryUnit+rank*50625+top[without(ranksSeen,rank)]*3375
  }
  if(trips){
    const rank=top[trips],pair=top[without(pairs,rank)]
    if(pair)return 6*categoryUnit+rank*50625+pair*3375
  }
  if(flush)return 5*categoryUnit+kickers(flush,5,50625)
  if(straight[ranksSeen])return 4*categoryUnit+straight[ranksSeen]*50625
  if(trips){
    const rank=top[trips]
    return 3*categoryUnit+rank*50625+kickers(without(ranksSeen,rank),2,3375)
  }
  if(pairs){
    const rank=top[pairs],pair=top[without(pairs,rank)],rest=without(ranksSeen,rank)
    if(pair)return 2*categoryUnit+rank*50625+pair*3375+top[without(rest,pair)]*225
    return categoryUnit+rank*50625+kickers(rest,3,3375)
  }
  return kickers(ranksSeen,5,50625)
}
