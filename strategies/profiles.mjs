const balanced = {
  callMargin:0.020, valueMargin:0.14, valueFreq:0.68, bluffFreq:0.065, drawFreq:0.37, betPot:0.58,
}
const tight = {callMargin:0.065, valueMargin:0.13, valueFreq:0.85, bluffFreq:0.045, drawFreq:0.32, betPot:0.62}

export const botStylePresets = {
  balanced:{ ...balanced, style:'均衡' },
  tight:{ ...tight, style:'紧凶' },
  loose:{ style:'松凶', callMargin:-0.035, valueMargin:0.12, valueFreq:0.72, bluffFreq:0.17, drawFreq:0.65, betPot:0.65 },
  fullhouse:{ ...balanced, style:'Deep CFR（均衡）', engine:'fullhouse' },
  metacap:{ ...tight, style:'Metacap（紧凶）', engine:'metacap' },
}

export const defaultBotStyles = {
  turtle:'tight', eagle:'tight', bear:'balanced', fox:'loose', shark:'loose', owl:'balanced',
}
