import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataFile = path.join(root, 'data', 'latest-prices.json');
const timeoutMs = 11000;
const maxHistory = 2000;
const userAgent = 'Mozilla/5.0 (compatible; ShoppingPriceTracker/1.0; +https://github.com/marieruete/suiviprix)';

function entities(s='') {
  return String(s).replace(/&nbsp;|&#160;|&#xA0;/gi,' ')
    .replace(/&euro;|&#8364;|&#x20AC;/gi,'€').replace(/&quot;/gi,'"')
    .replace(/&#39;|&apos;/gi,"'").replace(/&amp;/gi,'&')
    .replace(/&lt;/gi,'<').replace(/&gt;/gi,'>');
}
function parsePrice(value) {
  if (value == null || value === '') return null;
  let s = entities(value).replace(/[\u00a0\u202f\s]/g,'').replace(/[^0-9,.-]/g,'');
  if (!s || !/\d/.test(s)) return null;
  const comma=s.lastIndexOf(','), dot=s.lastIndexOf('.');
  if (comma>=0 && dot>=0) s=comma>dot ? s.replace(/\./g,'').replace(',','.') : s.replace(/,/g,'');
  else if (comma>=0) s=s.replace(',','.');
  const n=Number(s);
  return Number.isFinite(n) && n>0 && n<1000000 ? Math.round(n*100)/100 : null;
}
function attrs(tag) {
  const out={};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1].toLowerCase()]=entities(m[2]??m[3]??m[4]??'');
  return out;
}
function offers(node,out=[]) {
  if (!node) return out;
  if (Array.isArray(node)) { for (const v of node) offers(v,out); return out; }
  if (typeof node!=='object') return out;
  const t=String(Array.isArray(node['@type'])?node['@type'].join(' '):(node['@type']||'')).toLowerCase();
  if (t.includes('offer') || (t.includes('product') && node.price!=null)) {
    if (node.price!=null) out.push({value:node.price,currency:node.priceCurrency,source:'schema.org Offer'});
    else if (node.lowPrice!=null) out.push({value:node.lowPrice,currency:node.priceCurrency,source:'schema.org AggregateOffer'});
  }
  for (const v of Object.values(node)) if (v && typeof v==='object') offers(v,out);
  return out;
}
function extractPrice(html) {
  const candidates=[];
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { candidates.push(...offers(JSON.parse(entities(m[1]).trim()))); } catch {}
  }
  let currency='EUR';
  const tags=[...html.matchAll(/<meta\b[^>]*>/gi)].map(m=>attrs(m[0]));
  for (const a of tags) {
    const key=(a.property||a.name||a.itemprop||'').toLowerCase();
    if (/price:currency|currency/.test(key) && a.content) currency=a.content.toUpperCase();
  }
  for (const a of tags) {
    const key=(a.property||a.name||a.itemprop||'').toLowerCase();
    if (/product:price:amount|og:price:amount|price/.test(key) && a.content) candidates.push({value:a.content,currency,source:'meta '+key});
  }
  for (const m of html.matchAll(/<([a-z0-9]+)\b([^>]*\bitemprop\s*=\s*["']price["'][^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const a=attrs(m[2]); candidates.push({value:a.content||m[3].replace(/<[^>]*>/g,' '),currency:a['data-currency']||currency,source:'itemprop price'});
  }
  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*(?:data-price-amount|data-product-price|data-price)\s*=\s*["'][^"']+["'][^>]*>/gi)) {
    const a=attrs(m[0]), v=a['data-price-amount']||a['data-product-price']||a['data-price'];
    if (v) candidates.push({value:v,currency:a['data-currency']||currency,source:'data price'});
  }
  for (const c of candidates) {
    if (c.currency && String(c.currency).toUpperCase()!=='EUR') continue;
    const price=parsePrice(c.value);
    if (price!=null) return {price,source:c.source};
  }
  return null;
}
function parisDate(d) {
  return new Intl.DateTimeFormat('fr-FR',{timeZone:'Europe/Paris',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).format(d);
}
async function check(product) {
  const now=new Date();
  const item={...product,history:Array.isArray(product.history)?[...product.history]:[]};
  try {
    if (!product.url || !/^https:\/\//i.test(product.url)) throw new Error('URL HTTPS manquante ou invalide');
    const res=await fetch(product.url,{redirect:'follow',headers:{'user-agent':userAgent,'accept':'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8','accept-language':'fr-FR,fr;q=0.9,en;q=0.7'},signal:AbortSignal.timeout(timeoutMs)});
    if (!res.ok) throw new Error('HTTP '+res.status);
    const type=res.headers.get('content-type')||'';
    if (!type.includes('text/html') && !type.includes('application/xhtml+xml')) throw new Error('Type de contenu non HTML');
    const found=extractPrice(await res.text());
    if (!found) throw new Error('Prix introuvable dans les données publiques de la page (blocage possible ou page dynamique)');
    const prev=Number(item.lowest);
    item.price=found.price;
    item.lowest=Number.isFinite(prev)&&prev>0?Math.min(prev,found.price):found.price;
    item.date=parisDate(now); item.checkedAtISO=now.toISOString();
    item.lastCheckStatus='ok'; item.lastCheckError=''; item.lastCheckSource=found.source;
    item.history.push({date:item.date,dateUTC:now.toISOString(),price:found.price,listPrice:null,status:'ok',error:null,source:'github-actions-weekly'});
  } catch (e) {
    item.date=parisDate(now); item.checkedAtISO=now.toISOString();
    item.lastCheckStatus='error'; item.lastCheckError=String(e?.message||e).slice(0,250);
    item.history.push({date:item.date,dateUTC:now.toISOString(),price:null,listPrice:null,status:'error',error:item.lastCheckError,source:'github-actions-weekly'});
  }
  if (item.history.length>maxHistory) item.history=item.history.slice(-maxHistory);
  return item;
}

let state;
try { state=JSON.parse(await readFile(dataFile,'utf8')); }
catch (e) {
  if (e?.code!=='ENOENT') throw e;
  const html=await readFile(path.join(root,'index.html'),'utf8');
  function readArray(name) {
    const m=html.match(new RegExp('const '+name+'=(\\[[\\s\\S]*?\\]);'));
    if (!m) throw new Error('Impossible de trouver '+name+' dans index.html');
    return JSON.parse(m[1]);
  }
  const items=readArray('SEED_ITEMS');
  for (const p of readArray('NEW_ITEMS')) if (!items.some(x=>x.id===p.id||x.url===p.url)) items.push(p);
  state={items};
}
if (!Array.isArray(state.items)||!state.items.length) throw new Error('Liste de surveillance vide');
const items=await Promise.all(state.items.map(check));
const successful=items.filter(x=>x.lastCheckStatus==='ok').length;
const result={checkedAt:new Date().toISOString(),schedule:'Chaque jour à 06:00 UTC (07:00 en hiver / 08:00 en été, heure de Paris)',total:items.length,successful,failed:items.length-successful,items};
await mkdir(path.dirname(dataFile),{recursive:true});
await writeFile(dataFile,JSON.stringify(result,null,2)+'\n','utf8');
console.log('Contrôle quotidien terminé : '+successful+'/'+items.length+' prix lus ; '+(items.length-successful)+' indisponibles.');
for (const p of items) console.log(p.shop+' | '+p.name+' | '+p.lastCheckStatus+' | '+(p.lastCheckStatus==='ok'?p.price+' €':p.lastCheckError));