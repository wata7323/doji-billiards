// 同時ビリヤード：ランキングと遊んだ回数の API。それ以外のパスは静的ファイル（index.html など）をそのまま返す
//   GET  /api/rank               → {all:[…], day:[…], today:'YYYY-MM-DD'}。1件は {id,u,s,t}（u なまえ、s 到達レベル、t 登録時刻）
//   POST /api/rank {s,u,d,at}    → 中身を検証し、全期間か今日の上位に入れば保存して {pos,dpos,id,best,…上と同じ一覧}
//                                  d は端末番号（無いものは受け付けない）。各一覧に1端末1件（自己ベストだけ）。より良い記録なら入れ替えて best=true
//                                  at はその記録を出した時刻。今日の一覧には、今日出した記録だけを入れる（ゲームは自己ベストを送る）
//   POST /api/play {e,f,v,l}     → 1試合を数えて、調整用に1行残す（e は試合ごとの番号。同じ e の送り直しは数えない）
//                                  f=1 ならその端末で初めて遊んだ回（＝新しい人）。v は版。l は {res,lv,me,cpu,t,ot,shots,smash,stun,combo,scratch}
//                                  （勝ち・負け・途中でやめた／CPU の Lv／落とした数（自分・CPU）／秒／延長か／突いた回数／スマッシュ／白球アタック／連続IN／白球を落とした回数）
//   GET  /stats                  → 合言葉の入力欄だけ
//   POST /stats {k,a,id,ver,rs}  → 合言葉が合えば、集計（日本時間の日ごと）・分析・ランキングの全件を見せる
//                                  a=reset で集計を0に（ランキングは残す）、a=del でランキングの1件を消す、a=csv で記録を CSV で保存
//   POST /admin {k,a,id}         → 合言葉が合えば、a=list で全件（JSON）、a=del で id の1件を消す。GET /admin は /stats へ
//                                  合言葉は Cloudflare の Secret「ADMIN_KEY」に登録する（コードには書かない。未登録なら使えない）
// 保存先は Durable Object（SQLite、無料プランで使える）1つ
// 自由な文字は受け取らない。なまえはひらがな・カタカナ8文字まで。ほかは決まった語と範囲の数だけを通す
import {DurableObject} from 'cloudflare:workers';

const KEEP=100;
const STREAK_MAX=999;   // 受け付ける最高レベル（ありえない数だけを断る。うその記録は集計ページで消す）
// なまえ：ひらがな・カタカナ・「ー」で8文字まで（空なら名無し）。よくある悪口は弾く（カタカナはひらがなに直して比べる）
const NAME_NG=['しね','しんで','ころす','ころせ','ちんこ','ちんぽ','まんこ','せっくす','れいぷ','きちがい','がいじ','うんこ','ぶす','かす'];
const hira=s=>s.replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60));
function validUser(u){
  if(u===undefined||u==='')return '';
  if(typeof u!=='string'||!/^[ぁ-ゖァ-ヺー]{1,8}$/.test(u)||NAME_NG.some(w=>hira(u).includes(w)))return null;
  return u;
}
function valid(b){
  if(!b||typeof b!=='object')return null;
  const u=validUser(b.u),s=b.s;
  if(u===null||!Number.isInteger(s)||s<1||s>STREAK_MAX)return null;
  return {s,u};
}
// 調整用の記録（1試合で1行）。決まった語と範囲の数だけを通す
const LOG_KEEP=200000;   // 新しい20万件だけ残す
const LOG_COLS=['eid','t','ver','first','res','lv','me','cpu','secs','ot','shots','smash','stun','combo','scratch'];
const RESS=['win','lose','quit'];
function cleanLog(L,ver){
  if(!L||typeof L!=='object')return null;
  const num=(x,lo,hi,d)=>typeof x==='number'&&isFinite(x)?+Math.min(hi,Math.max(lo,x)).toFixed(d):null;
  return {ver:typeof ver==='string'&&/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ver)?ver:null,res:RESS.includes(L.res)?L.res:null,
    lv:num(L.lv,1,STREAK_MAX+1,0),me:num(L.me,0,10,0),cpu:num(L.cpu,0,10,0),secs:num(L.t,0,3600,1),ot:L.ot?1:0,
    shots:num(L.shots,0,2000,0),smash:num(L.smash,0,500,0),stun:num(L.stun,0,500,0),combo:num(L.combo,0,10,0),scratch:num(L.scratch,0,500,0)};
}
function json(o,status){return new Response(JSON.stringify(o),{status:status||200,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});}
const errText=e=>String(e&&e.message||e).slice(0,120);
// 端末の見分け（1人1件のため）。ゲームが送る端末番号 d を、ここでハッシュにして dh として持つ。dh は外へ出さない
async function devHash(d){
  if(typeof d!=='string'||!/^[0-9a-f]{16,32}$/.test(d))return '';
  const h=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('doji-billiards-dev:'+d)));
  return [...h.slice(0,12)].map(x=>x.toString(16).padStart(2,'0')).join('');
}
const pub=l=>l.map(({dh,...e})=>e);
// 同じ人か：同じ端末か、同じなまえ（ななしどうしは別人とみなす）
const same=(a,b)=>a.dh===b.dh||(!!a.u&&a.u===b.u);
// 1人1件にする（並びは記録の高い順なので、先に出た＝いちばん高い記録を残す）
const uniq=l=>{const o=[];for(const e of l)if(!o.some(x=>same(x,e)))o.push(e);return o;};
const jstDay=t=>new Date(t+9*3600e3).toISOString().slice(0,10);   // 日本時間の日付

// ランキングを持つ Durable Object（1つだけ使う）。中の処理は1件ずつ順番に動くので、同時に書いても壊れない
export class Board extends DurableObject{
  constructor(ctx,env){
    super(ctx,env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS plays_log(eid TEXT PRIMARY KEY,t INTEGER,ver TEXT,first INTEGER,res TEXT,lv INTEGER,me INTEGER,cpu INTEGER,secs REAL,ot INTEGER,shots INTEGER,smash INTEGER,stun INTEGER,combo INTEGER,scratch INTEGER)`);
  }
  async lists(){
    const s=this.ctx.storage,today=jstDay(Date.now());
    const all=(await s.get('lvAll'))||[],day=(await s.get('lvDay'))||{d:today,l:[]};   // 到達レベルの一覧（0.6.1 から。以前の連勝の一覧 all / day は残しているが使わない）
    return {all:uniq(all),day:uniq(day.d===today?day.l:[]),today};
  }
  async view(){const L=await this.lists();return {all:pub(L.all),day:pub(L.day),today:L.today};}
  async submit(v){
    const L=await this.lists();
    // その一覧に入るか。入るなら、入れ替える自分の古い記録の位置（無ければ -1）
    const plan=l=>{
      const m=l.filter(e=>same(e,v));   // 端末となまえで、別々の記録が2件あたることもある
      if(m.length)return v.s>Math.max(...m.map(e=>e.s))?{i:0}:null;
      return l.length<KEEP||v.s>l[l.length-1].s?{i:-1}:null;
    };
    const pA=plan(L.all),pD=v.day===false?null:plan(L.day),posOf=(l,id)=>{const i=id?l.findIndex(x=>x.id===id):-1;return i>=0?i+1:null;};
    const mine=l=>(l.find(e=>same(e,v))||{}).id;   // 入らなかったときは、今載っている自分の順位を返す
    let id=null;
    if(pA||pD){
      const e={id:crypto.randomUUID().slice(0,8),t:Date.now(),s:v.s,u:v.u,dh:v.dh};id=e.id;
      const add=(l,p)=>{for(let j=l.length-1;j>=0;j--)if(same(l[j],v))l.splice(j,1);l.push(e);l.sort((a,b)=>b.s-a.s||a.t-b.t);l.length=Math.min(l.length,KEEP);};
      const w={};
      if(pA){add(L.all,pA);w.lvAll=L.all;}
      if(pD){add(L.day,pD);w.lvDay={d:L.today,l:L.day};}
      await this.ctx.storage.put(w);
    }
    const out=await this.view();
    return Object.assign(out,{id,best:[pA,pD].some(p=>p&&p.i>=0),pos:posOf(L.all,pA?id:mine(L.all)),dpos:posOf(L.day,pD?id:mine(L.day))});
  }
  // 1試合を数える。同じ eid の送り直しは数えない
  async play(first,eid,L){
    const d=jstDay(Date.now()),s=this.ctx.storage,row=[eid,Date.now(),L.ver,first?1:0,L.res,L.lv,L.me,L.cpu,L.secs,L.ot,L.shots,L.smash,L.stun,L.combo,L.scratch];
    const c=s.sql.exec(`INSERT OR IGNORE INTO plays_log(${LOG_COLS.join(',')}) VALUES(${LOG_COLS.map(()=>'?').join(',')})`,...row);
    c.toArray();if(!c.rowsWritten)return {ok:true,dup:true};
    const k=['plays','plays:'+d].concat(first?['players','players:'+d]:[]),cur=await s.get(k),o={};
    for(const x of k)o[x]=(cur.get(x)||0)+1;
    await s.put(o);
    if(o.plays%500===0)s.sql.exec(`DELETE FROM plays_log WHERE rowid<=(SELECT MAX(rowid) FROM plays_log)-?`,LOG_KEEP);   // 増えすぎた古い分を消す
    return {ok:true};
  }
  async stats(days){
    const s=this.ctx.storage,now=Date.now(),ks=['plays','players'],rows=[];
    for(let i=0;i<days;i++){const d=jstDay(now-i*86400e3);rows.push(d);ks.push('plays:'+d,'players:'+d);}
    const m=await s.get(ks);
    return {plays:m.get('plays')||0,players:m.get('players')||0,days:rows.map(d=>({d,plays:m.get('plays:'+d)||0,players:m.get('players:'+d)||0}))};
  }
  // 集計（plays… と players… で始まる値）と記録を消す。ランキングは残す
  //   seq はリセットのボタンに持たせた1回きりの番号。画面の再読み込みでフォームが送り直されても、同じ番号では2度目を消さない（-1 を返す）
  async resetSeq(){return (await this.ctx.storage.get('rseq'))||0;}
  async resetStats(seq){
    const s=this.ctx.storage,cur=(await s.get('rseq'))||0;
    if(seq!==cur)return -1;
    await s.put({rseq:cur+1});
    const ks=[];
    for(const p of ['plays','players'])ks.push(...(await s.list({prefix:p})).keys());
    for(let i=0;i<ks.length;i+=128)await s.delete(ks.slice(i,i+128));
    s.sql.exec('DELETE FROM plays_log');
    return ks.length;
  }
  // 調整用の分析（直近2万件。ver を渡すとその版だけ）
  analyze(ver){
    const all=this.ctx.storage.sql.exec(`SELECT ver,res,lv,me,cpu,secs,ot,shots,smash,stun,combo,scratch FROM plays_log ORDER BY rowid DESC LIMIT 20000`).toArray();
    const vc={};for(const r of all){const v=r.ver||'?';vc[v]=(vc[v]||0)+1;}
    const rows=ver?all.filter(r=>(r.ver||'?')===ver):all;
    const med=a=>{if(!a.length)return null;a=a.slice().sort((x,y)=>x-y);return a[Math.floor(a.length/2)];};
    const avg=a=>a.length?a.reduce((x,y)=>x+(y||0),0)/a.length:null;
    // まとまりごとに：回数・勝ち・負け・やめた・勝った試合の秒の中央値・延長の割合・1試合あたりの突いた回数と技
    const sum=list=>{
      const done=list.filter(r=>r.res!=='quit'),win=list.filter(r=>r.res==='win');
      return {n:list.length,win:win.length,lose:list.filter(r=>r.res==='lose').length,quit:list.length-done.length,
        wsec:med(win.map(r=>r.secs||0)),ot:done.filter(r=>r.ot).length,done:done.length,
        shots:avg(done.map(r=>r.shots)),smash:avg(done.map(r=>r.smash)),stun:avg(done.map(r=>r.stun)),combo:avg(done.map(r=>r.combo)),scratch:avg(done.map(r=>r.scratch))};
    };
    const g=new Map();for(const r of rows){const k=r.lv===null||r.lv===undefined?'?':r.lv>=10?'10〜':String(r.lv);if(!g.has(k))g.set(k,[]);g.get(k).push(r);}
    const lvs=[...g.entries()].map(([k,l])=>Object.assign({k},sum(l))).sort((a,b)=>(parseInt(a.k)||99)-(parseInt(b.k)||99));
    return {vers:Object.entries(vc).sort((a,b)=>b[0].localeCompare(a[0],undefined,{numeric:true})),n:rows.length,all:sum(rows),lvs};
  }
  // CSV（新しい順に最大5万件）
  csv(){
    const rows=this.ctx.storage.sql.exec(`SELECT ${LOG_COLS.slice(1).join(',')} FROM plays_log ORDER BY rowid DESC LIMIT 50000`).toArray();
    const cell=x=>x===null||x===undefined?'':(typeof x==='string'&&/[",\n]/.test(x)?'"'+x.replace(/"/g,'""')+'"':String(x));
    const head=LOG_COLS.slice(1);
    return [head.join(',')].concat(rows.map(r=>head.map(h=>h==='t'?cell(new Date(r.t+9*3600e3).toISOString().slice(0,19).replace('T',' ')):cell(r[h])).join(','))).join('\r\n');
  }
  async remove(id){
    const L=await this.lists(),a=L.all.filter(e=>e.id!==id),d=L.day.filter(e=>e.id!==id),w={};
    if(a.length!==L.all.length)w.lvAll=a;
    if(d.length!==L.day.length)w.lvDay={d:L.today,l:d};
    if(Object.keys(w).length)await this.ctx.storage.put(w);
    return Object.keys(w).length>0;
  }
}
const board=env=>env.BOARD.get(env.BOARD.idFromName('main'));

// 同じ端末（IP）からの連投を止める（秒）。IP は短い時間だけキャッシュに置き、保存はしない
const rateKey=(req,tag)=>new Request('https://rate.local/'+tag+'/'+encodeURIComponent(req.headers.get('cf-connecting-ip')||''));
const hasIp=req=>!!req.headers.get('cf-connecting-ip');
async function rateHas(req,tag){return hasIp(req)&&!!(await caches.default.match(rateKey(req,tag)));}
async function rateMark(req,tag,sec){if(hasIp(req))await caches.default.put(rateKey(req,tag),new Response('1',{headers:{'cache-control':'max-age='+sec}}));}
async function busy(req,tag,sec){if(await rateHas(req,tag))return true;await rateMark(req,tag,sec);return false;}
// 回数で止める：同じ IP から sec 秒の区切りごとに max 回まで。スマホ回線や Wi-Fi は1つの IP を大勢で使うので、間隔ではなく回数で見る
//   区切りの番号をキーに入れて、区切りが変われば0から数え直す（期限を延ばし続けると、遊び続ける人の回数が0に戻らない）
async function tooMany(req,tag,max,sec){if(!hasIp(req))return false;const k=rateKey(req,tag+':'+Math.floor(Date.now()/(sec*1000))),r=await caches.default.match(k),n=r?(+(await r.text())||0):0;if(n>=max)return true;await caches.default.put(k,new Response(String(n+1),{headers:{'cache-control':'max-age='+sec}}));return false;}

async function rank(req,env){
  if(req.method==='GET'){try{return json(await board(env).view());}catch(e){return json({error:'server',err:errText(e)},500);}}
  if(req.method!=='POST')return json({error:'method'},405);
  if(await busy(req,'rank',8))return json({error:'busy'},429);
  let b;try{b=await req.json();}catch(e){return json({error:'bad'},400);}
  const v=valid(b);if(!v)return json({error:'invalid'},400);
  const dh=await devHash(b.d);if(!dh)return json({error:'invalid'},400);   // 端末番号が無いと1端末1件にできないので受け付けない
  v.dh=dh;
  const now=Date.now(),at=typeof b.at==='number'&&isFinite(b.at)?Math.max(0,Math.min(b.at,now)):now;v.day=jstDay(at)===jstDay(now);   // at は 0〜今 に収める（極端な数で日付の計算が失敗しないように）
  try{return json(await board(env).submit(v));}catch(e){return json({error:'server',err:errText(e)},500);}
}

async function play(req,env){
  if(req.method!=='POST')return json({error:'method'},405);
  if(await tooMany(req,'play',60,60))return json({ok:false},429);   // 同じ IP から1分に60回をこえる分は数えない（同じ回線のほかの人は止めない）
  let b={};try{b=await req.json();}catch(e){}
  b=b&&typeof b==='object'?b:{};
  const eid=typeof b.e==='string'&&/^[0-9a-f]{16,32}$/.test(b.e)?b.e:'',L=cleanLog(b.l,b.v);
  if(!eid||!L||!L.res)return json({error:'invalid'},400);
  try{return json(await board(env).play(b.f===1,eid,L));}catch(e){return json({error:'server',err:errText(e)},500);}
}

// ---- 消すための入り口（合言葉が要る） ----
async function keyOk(given,env){   // 長さや一致した文字数で時間が変わらないように比べる
  const want=env.ADMIN_KEY;if(typeof want!=='string'||!want||typeof given!=='string')return false;
  const h=async x=>new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(x)));
  const a=await h(given),b=await h(want);let d=0;for(let i=0;i<a.length;i++)d|=a[i]^b[i];return d===0;
}
async function admin(req,env){
  if(req.method==='GET')return Response.redirect(new URL('/stats',req.url).toString(),302);   // 管理は集計ページで
  if(req.method!=='POST')return json({error:'method'},405);
  if(await busy(req,'admin',1))return json({error:'busy'},429);   // 合言葉の総当たりを遅くする
  let b;try{b=await req.json();}catch(e){return json({error:'bad'},400);}
  if(!(await keyOk(b&&b.k,env)))return json({error:'key'},403);
  if(b.a==='list')return json(await board(env).view());
  if(b.a==='del'&&typeof b.id==='string')return json({ok:await board(env).remove(b.id)});
  return json({error:'bad'},400);
}

// ---- 集計ページ（合言葉が要る）。フォームで送ってサーバーで組み立てる ----
const esc=t=>String(t).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const CSS=`body{margin:0;padding:16px;background:#101826;color:#f4f6fb;font-family:system-ui,"Hiragino Sans","Yu Gothic UI",sans-serif}h1{font-size:20px;margin:0 0 12px}h2{font-size:16px;margin:28px 0 8px;color:#ffd23f}h3{font-size:14px;margin:16px 0 4px}
.t{display:flex;flex-wrap:wrap;gap:24px;margin-bottom:16px}.t b{display:block;font-size:28px}table{border-collapse:collapse;width:100%;max-width:720px;font-variant-numeric:tabular-nums}
td,th{border-bottom:1px solid rgba(255,255,255,.14);padding:6px 4px;text-align:right;vertical-align:middle}td:first-child,th:first-child{text-align:left}small{color:#a9b4cc}
.m{margin:0 0 12px;color:#3ddc84}.m.ng{color:#ff8b7f}td.l{text-align:left}td small{display:block}
form{display:flex;gap:8px;max-width:480px;margin:0}form.k{margin-top:8px}form input,form select{flex:1;min-width:0;font:inherit;padding:8px;border:1px solid rgba(255,255,255,.3);background:#1a2436;color:#f4f6fb;border-radius:0}
button{font:inherit;font-weight:700;padding:8px 14px;border:0;background:#2f86ff;color:#fff;border-radius:0;cursor:pointer}td button{padding:4px 10px;font-size:13px;background:#d23a3a}
table.an th,table.an td{white-space:nowrap;font-size:12px;padding:5px 5px}.sc{overflow-x:auto}`;
const page=body=>new Response(`<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>集計｜同時ビリヤード</title><style>${CSS}</style></head><body>
<h1>同時ビリヤード 集計</h1>${body}</body></html>`,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-frame-options':'DENY','referrer-policy':'no-referrer','x-robots-tag':'noindex'}});
const MSG={ok:'集計を0に戻しました。',again:'リセットは もう済んでいます（画面の再読み込みでは、もう一度は消しません）。',del:'ランキングから1件消しました。',gone:'その記録はもうランキングにありません。',ng:'合言葉が違います。',busy:'少し待ってからもう一度入れてください。',switch:'更新の切り替え中です。1〜2分たってから、もう一度開いてください。',nokey:'合言葉（ADMIN_KEY）が Cloudflare に登録されていません。'};
const msgHtml=r=>MSG[r]?`<p class="m${['ok','del','again'].includes(r)?'':' ng'}">${MSG[r]}</p>`:'';
const loginPage=r=>page(`${msgHtml(r)}<form method="post" action="/stats"><input type="password" name="k" placeholder="合言葉" autocomplete="current-password" required autofocus><input type="hidden" name="a" value="view"><button>開く</button></form>`);
const pct=(a,b)=>b?Math.round(a/b*100)+'%':'-';
const f1=x=>x===null||x===undefined?'-':x.toFixed(1);
function analysisHtml(A,ver,hk){
  const opt=['<option value="">すべての版</option>'].concat(A.vers.map(([v,c])=>`<option value="${esc(v)}"${v===ver?' selected':''}>ver. ${esc(v)}（${c}回）</option>`)).join('');
  const row=(k,x)=>`<tr><td>${esc(k)}</td><td>${x.n}</td><td>${pct(x.win,x.done)}</td><td>${x.win}</td><td>${x.lose}</td><td>${pct(x.quit,x.n)}</td><td>${f1(x.wsec)}</td><td>${pct(x.ot,x.done)}</td><td>${f1(x.shots)}</td><td>${f1(x.smash)}</td><td>${f1(x.stun)}</td><td>${f1(x.combo)}</td><td>${f1(x.scratch)}</td></tr>`;
  const tr=A.lvs.map(x=>row('Lv.'+x.k,x)).join('');
  return `<h2>分析（直近${A.n.toLocaleString()}試合）</h2>
<form class="k" method="post" action="/stats">${hk}<input type="hidden" name="a" value="view"><select name="ver">${opt}</select><button>絞り込む</button></form>
<h3>CPU の強さ（Lv）別</h3>
<div class="sc"><table class="an"><tr><th></th><th>試合</th><th>勝率</th><th>勝ち</th><th>負け</th><th>やめた</th><th>勝ちの秒</th><th>延長</th><th>突いた</th><th>スマッシュ</th><th>白球アタック</th><th>連続IN</th><th>白球落とし</th></tr>
${row('すべて',A.all)}${tr||''}</table></div>
<p><small>勝率は、やめた試合を除いて数える。「勝ちの秒」は勝った試合の秒の中央値。突いた〜白球落としは、やめた試合を除いた1試合あたりの平均（あなたの分）。Lv は挑んだ CPU のレベル（0.6.1 から、勝つと +1〜2・負けると 1 か区切りに戻る）。</small></p>
<form class="k" method="post" action="/stats">${hk}<input type="hidden" name="a" value="csv"><button>記録を CSV で保存（直近5万件）</button></form>`;
}
async function stats(req,env){
  if(req.method==='GET')return loginPage('');
  if(req.method!=='POST')return json({error:'method'},405);
  let f=null;try{f=await req.formData();}catch(e){}
  const k=String(f&&f.get('k')||''),a=String(f&&f.get('a')||'view'),id=String(f&&f.get('id')||'');
  const ver=/^(\d{1,3}\.\d{1,3}\.\d{1,3}|\?)$/.test(String(f&&f.get('ver')||''))?String(f.get('ver')):'';
  if(!env.ADMIN_KEY)return loginPage('nokey');
  // 合言葉の総当たりを防ぐ：間違えたら、同じ端末からは5秒待たないと次を試せない
  if(await rateHas(req,'statsng'))return loginPage('busy');
  if(!(await keyOk(k,env))){await rateMark(req,'statsng',5);return loginPage('ng');}
  if(a==='csv'){
    try{return new Response('﻿'+await board(env).csv(),{headers:{'content-type':'text/csv; charset=utf-8','content-disposition':'attachment; filename="doji_billiards_plays.csv"','cache-control':'no-store'}});}
    catch(e){return loginPage('switch');}
  }
  const rs=Number(f&&f.get('rs'));
  try{return await statsBody(env,k,a,id,ver,rs);}catch(e){return loginPage('switch');}   // 公開し直した直後は、保存先だけ古い版のことがある
}
async function statsBody(env,k,a,id,ver,rs){
  const b=board(env);let r='';
  if(a==='reset')r=(await b.resetStats(rs))<0?'again':'ok';
  else if(a==='del'&&/^[0-9a-f]{8}$/.test(id))r=(await b.remove(id))?'del':'gone';
  const st=await b.stats(30),view=await b.view(),A=await b.analyze(ver);
  const hk=`<input type="hidden" name="k" value="${esc(k)}">`;
  const tr=st.days.map(x=>`<tr><td>${x.d}</td><td>${x.plays.toLocaleString()}</td><td>${x.players.toLocaleString()}</td></tr>`).join('');
  // ランキング：全期間と今日をまとめて1件ずつ、どこに載っているかを添える
  const seen=new Map();
  for(const w of ['all','day'])view[w].forEach((e,i)=>{const x=seen.get(e.id)||{e,tags:[]};x.tags.push((w==='all'?'全期間':'今日')+' '+(i+1)+'位');seen.set(e.id,x);});
  const rows=[...seen.values()].sort((x,y)=>y.e.s-x.e.s||x.e.t-y.e.t);
  const rk=rows.map(({e,tags})=>{const d=new Date(e.t+9*3600e3);return `<tr><td class="l">${esc(e.u||'ななし')}<small>${d.getUTCMonth()+1}/${d.getUTCDate()}　${esc(tags.join('・'))}</small></td><td>Lv.${e.s}</td>
<td><form method="post" action="/stats" onsubmit="return confirm('この記録をランキングから消します。よろしいですか？')">${hk}<input type="hidden" name="a" value="del"><input type="hidden" name="id" value="${esc(e.id)}"><button>消す</button></form></td></tr>`;}).join('');
  return page(`${msgHtml(r)}
<div class="t"><div>プレイ回数<b>${st.plays.toLocaleString()}</b></div><div>プレイした人<b>${st.players.toLocaleString()}</b></div><div>ランキング登録<b>${rows.length.toLocaleString()}</b></div></div>
<table><tr><th>日付（日本時間）</th><th>試合</th><th>新しい人</th></tr>${tr}</table>
<p><small>回数は、終わった試合（途中でやめた・やり直した・画面を離れた試合も入る）。人数は「その端末で初めて遊んだ回」を数えたもの。ブラウザの記録を消すと、同じ人でも新しい人として数え直されます。</small></p>
<form class="k" method="post" action="/stats" onsubmit="return confirm('プレイ回数・人数・記録を0に戻します（ランキングは消えません）。よろしいですか？')">${hk}<input type="hidden" name="a" value="reset"><input type="hidden" name="rs" value="${await b.resetSeq()}"><button>集計をリセット</button></form>
${analysisHtml(A,ver,hk)}
<h2>ランキングの記録（${rows.length}件）</h2>
<table>${rk||'<tr><td>まだ記録がありません</td></tr>'}</table>
<form class="k" method="post" action="/stats">${hk}<input type="hidden" name="a" value="view"><button>最新にする</button></form>`);
}

export default {
  async fetch(req,env){
    const p=new URL(req.url).pathname;
    if(p==='/api/rank')return rank(req,env);
    if(p==='/api/play')return play(req,env);
    if(p==='/stats')return stats(req,env);
    if(p==='/admin')return admin(req,env);
    return env.ASSETS.fetch(req);
  }
};
