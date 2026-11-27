import { fetchText, parseFeed } from '../hub/src/crypto/sources.ts';
const sources=[
  ['bbc-world','https://feeds.bbci.co.uk/news/world/rss.xml'],
  ['bbc-business','https://feeds.bbci.co.uk/news/business/rss.xml'],
  ['dw-world','https://rss.dw.com/rdf/rss-en-world'],
  ['un-news','https://news.un.org/feed/subscribe/en/news/all/rss.xml'],
  ['aljazeera','https://www.aljazeera.com/xml/rss/all.xml'],
  ['treasury','https://home.treasury.gov/news/press-releases/rss'],
  ['bls-calendar','https://www.bls.gov/schedule/news_release/bls.ics'],
  ['fed-calendar','https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm'],
  ['funding','https://www.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP'],
  ['open-interest','https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=BTC-USDT-SWAP']
];
let next=0;
await Promise.all(Array.from({length:3},async()=>{while(next<sources.length){const [id,url]=sources[next++];try{const body=await fetchText(url);console.log(JSON.stringify({id,ok:true,bytes:body.length,sample:body.slice(0,id==='fed-calendar'?35:170),parsed:body.includes('<item')||body.includes('<entry')?parseFeed(body,{id,name:id,url,type:'media'},Date.now()).length:undefined}));if(id==='fed-calendar'||id==='bls-calendar'){const {writeFileSync}=await import('node:fs');writeFileSync('artifacts/'+id+'-source.txt',body);}}catch(e){console.log(JSON.stringify({id,ok:false,error:e.message}));}}}));
