import type { Candle, Technical, TechnicalFrame } from './types.ts';
import { DAY, HOUR } from './sources.ts';
const mean=(values:number[])=>values.reduce((s,v)=>s+v,0)/values.length;
function ema(values:number[],period:number){if(values.length<period)return[];let last=mean(values.slice(0,period));const result=[last],k=2/(period+1);for(const v of values.slice(period)){last=v*k+last*(1-k);result.push(last);}return result;}
function contiguous(input:Candle[],period:number,now:number){const rows=[...new Map(input.filter(c=>c.at%period===0&&c.closeAt===c.at+period&&c.closeAt<=now&&[c.open,c.high,c.low,c.close].every(n=>Number.isFinite(n)&&n>0)&&c.high>=Math.max(c.open,c.close,c.low)&&c.low<=Math.min(c.open,c.close,c.high)).map(c=>[c.at,c])).values()].sort((a,b)=>a.at-b.at);let i=rows.length-1;while(i>0&&rows[i].at-rows[i-1].at===period)i--;return rows.slice(Math.max(i,0));}
export function fourHourBars(input:Candle[],now:number){const groups=new Map<number,Candle[]>();for(const c of contiguous(input,HOUR,now)){const at=Math.floor(c.at/(4*HOUR))*4*HOUR;groups.set(at,[...(groups.get(at)??[]),c]);}return [...groups].flatMap(([at,rows])=>rows.length===4&&rows[0].at===at&&rows[3].closeAt===at+4*HOUR?[{at,closeAt:at+4*HOUR,open:rows[0].open,close:rows[3].close,high:Math.max(...rows.map(r=>r.high)),low:Math.min(...rows.map(r=>r.low)),...(rows.every(r=>r.volume!==undefined)?{volume:rows.reduce((s,r)=>s+r.volume!,0)}:{})}]:[]);}
function frame(input:Candle[],period:TechnicalFrame['period'],now:number):TechnicalFrame{
  const duration=period==='1h'?HOUR:period==='4h'?4*HOUR:DAY,rows=contiguous(input,duration,now),last=rows.at(-1),values=rows.map(r=>r.close),fast=ema(values,12),slow=ema(values,26);
  const macds=slow.map((v,i)=>fast[i+14]-v),signals=ema(macds,9),macd=macds.at(-1)??null,signal=signals.at(-1)??null;
  let rsi14:number|null=null,atr14:number|null=null;if(rows.length>=15){let gain=0,loss=0,atr=0;for(let i=1;i<rows.length;i++){const d=rows[i].close-rows[i-1].close,tr=Math.max(rows[i].high-rows[i].low,Math.abs(rows[i].high-rows[i-1].close),Math.abs(rows[i].low-rows[i-1].close));if(i<=14){gain+=Math.max(d,0)/14;loss+=Math.max(-d,0)/14;atr+=tr/14;}else{gain=(gain*13+Math.max(d,0))/14;loss=(loss*13+Math.max(-d,0))/14;atr=(atr*13+tr)/14;}}rsi14=gain===0&&loss===0?50:loss===0?100:100-100/(1+gain/loss);atr14=atr;}
  const prior=rows.slice(-21,-1),volumes=rows.slice(-21).map(r=>r.volume),previousVolume=volumes.slice(0,-1);
  const volumeRatio=volumes.length===21&&volumes.every(v=>v!==undefined&&Number.isFinite(v)&&v>=0)&&mean(previousVolume as number[])>0?volumes.at(-1)!/mean(previousVolume as number[]):null;
  const fresh=rows.length>=26&&!!last&&now-last.closeAt<=duration*2,ema12=fast.at(-1)??null,ema26=slow.at(-1)??null;
  const direction=!fresh?'insufficient':ema12!>ema26!&&last!.close>ema26!?'up':ema12!<ema26!&&last!.close<ema26!?'down':'range';
  return{period,at:last?.closeAt??null,fresh,close:last?.close??null,ema12,ema26,macd,signal,rsi14,atr14,support:prior.length===20?Math.min(...prior.map(r=>r.low)):null,resistance:prior.length===20?Math.max(...prior.map(r=>r.high)):null,volumeRatio,direction};
}
export function technicalAnalysis(hourly:Candle[],daily:Candle[],now:number,fourHourly?:Candle[]):Technical{
  const frames=[frame(hourly,'1h',now),frame(fourHourly??fourHourBars(hourly,now),'4h',now),frame(daily,'1d',now)],valid=frames.filter(f=>f.fresh),short=frames[0];
  const up=valid.filter(f=>f.direction==='up').length,down=valid.filter(f=>f.direction==='down').length,agreement=valid.length?Math.max(up,down,valid.filter(f=>f.direction==='range').length)/valid.length:0;
  const volatile=short.fresh&&short.atr14!==null&&short.close!==null&&short.atr14/short.close>=.012;
  const regime=!short.fresh?'insufficient':volatile?'volatile':valid.length>=2&&Math.max(up,down)>=2?'trend':'range';
  const direction=!short.fresh?'insufficient':up>down?'up':down>up?'down':'range';
  return{frames,regime,agreement,direction,reason:!short.fresh?'小时技术结构不足或过期':(regime==='volatile'?'短线ATR显示波动放大':regime==='trend'?'至少两个周期同向':'多周期分歧或横向整理')+'；可用周期'+valid.length+'/3；支撑压力取前20根已完成K线极值，不代表必然反转位置'};
}
