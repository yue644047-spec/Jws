import { spawnSync } from 'node:child_process';
if (!process.execArgv.includes('--use-env-proxy') && (process.env.HTTPS_PROXY || process.env.HTTP_PROXY)) {
  process.env.NO_PROXY = [process.env.NO_PROXY, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',');
  const result = spawnSync(process.execPath, ['--use-env-proxy', import.meta.filename], {stdio:'inherit',env:process.env});
  process.exit(result.status ?? 1);
}
const urls = {
  candles: 'https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=1Dutc&limit=100',
  equities: 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=SP500&cosd=2026-08-01',
  fed: 'https://www.federalreserve.gov/feeds/press_monetary.xml',
  bls: 'https://www.bls.gov/feed/bls_latest.rss',
  policy: 'https://www.whitehouse.gov/feed/',
  policy_alt: 'https://www.federalregister.gov/documents/search.rss?conditions%5Btype%5D%5B%5D=PRESDOCU&order=newest',
  policy_api: 'https://www.federalregister.gov/api/v1/documents.json?conditions%5Btype%5D%5B%5D=PRESDOCU&per_page=10&order=newest',
  treasury: 'https://home.treasury.gov/news/press-releases/rss',
  news: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
  zcash: 'https://electriccoin.co/blog/feed/',
  zcash_alt: 'https://zfnd.org/feed/',
  zcash_releases: 'https://github.com/zcash/zcash/releases.atom',
  ethereum: 'https://blog.ethereum.org/feed.xml',
  model: 'http://127.0.0.1:11434/api/tags'
};
const {fetchText}=await import('../hub/src/crypto/sources.ts');
try { console.log(JSON.stringify({source:'native-transport',bytes:(await fetchText(urls.fed)).length})); }catch(e){console.log(JSON.stringify({source:'native-transport',error:e.message}));}
await Promise.all(Object.entries(urls).map(async ([source,url]) => {
  try {
    const r = await fetch(url,{signal:AbortSignal.timeout(12000),headers:{'user-agent':'Jws/0.6 local research'}});
    const body = await r.text();
    const extra = source === 'model' && r.ok ? {models:JSON.parse(body).models?.map(x=>x.name)} : {};
    console.log(JSON.stringify({source,status:r.status,type:r.headers.get('content-type'),bytes:Buffer.byteLength(body),sample:body.slice(0,100),...extra}));
  } catch(e) { console.log(JSON.stringify({source,error:e.message,cause:e.cause?.code})); }
}));
