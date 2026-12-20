const headers = { 'content-type':'application/json; charset=utf-8','cache-control':'no-store' };
const response = (data,status=200)=>new Response(JSON.stringify(data),{status,headers});
const makeCode = ()=>Array.from(crypto.getRandomValues(new Uint8Array(9)),v=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[v%32]).join('');
const token = ()=>crypto.randomUUID()+crypto.randomUUID();
const validDesc = (s,type)=>s && s.type===type && typeof s.sdp==='string' && s.sdp.length>0&&s.sdp.length<=30000;
async function progressAPI(req,env){
  const id=req.headers.get('oai-authenticated-user-id');
  if(!id)return response({error:'Sign in to save progress'},401);
  if(!env.DB)return response({error:'Database unavailable'},503);
  if(req.method==='GET'){
    const rows=await env.DB.prepare('SELECT stage,best_time FROM rally_progress WHERE user_id=? ORDER BY stage').bind(id).all();
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(id));const cacheKey=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');return response({completed:rows.results||[],cacheKey});
  }
  if(req.method!=='POST')return response({error:'Method not supported'},405);
  let v;try{v=await req.json()}catch{return response({error:'Invalid progress'},400)}
  const n=v.stage,t=v.time;
  if(!Number.isInteger(n)||n<0||n>=30||!Number.isFinite(t)||t<=0||t>300)return response({error:'Invalid result'},400);
  if(n>0&&!await env.DB.prepare('SELECT stage FROM rally_progress WHERE user_id=? AND stage=?').bind(id,n-1).first())return response({error:'Finish the previous mission first'},409);
  await env.DB.prepare('INSERT INTO rally_progress(user_id,stage,best_time) VALUES(?,?,?) ON CONFLICT(user_id,stage) DO UPDATE SET best_time=MIN(best_time,excluded.best_time)').bind(id,n,t).run();
  return response({ok:true});
}
async function relayAPI(action,p,env,now,before){
  const db=env.DB, validPub=k=>typeof k==='string'&&/^[A-Za-z0-9+/=]{88}$/.test(k);
  const initial=(pub)=>({pub,seen:now,state:null,voice:null});
  if(action==='relay-create'){
    const max=p.max;
    if(!Number.isInteger(max)||max<1||max>3||!validPub(p.pub))return response({error:'Invalid relay room'},400);
    await db.prepare('DELETE FROM rooms WHERE created < ?').bind(before).run();
    const code=makeCode(),host=token();
    await db.prepare('INSERT INTO rooms(code,host,offer,guest,answer,created) VALUES(?,?,?,?,?,?)').bind(code,host,JSON.stringify({relay:true,max,packet:initial(p.pub)}),JSON.stringify(Array(max).fill(null)),JSON.stringify(Array(max).fill(null)),now).run();
    return response({code,host,slot:-1,max});
  }
  const code=String(p.code||'').toUpperCase().replace(/\s|-/g,'');
  if(!/^[A-HJ-NP-Z2-9]{9}$/.test(code))return response({error:'Enter the 9-character room code.'},400);
  if(action==='relay-join'){
    if(!validPub(p.pub))return response({error:'Invalid voice key'},400);
    for(let i=0;i<6;i++){
      const row=await db.prepare('SELECT * FROM rooms WHERE code=? AND created>=?').bind(code,before).first();
      if(!row)return response({error:'Room expired or not found.'},404);
      const o=JSON.parse(row.offer),slots=JSON.parse(row.guest),packets=JSON.parse(row.answer);
      if(!o.relay)return response({error:'Ask the driver to refresh and recreate the room.'},409);
      if(now-o.packet.seen>25000)return response({error:'Driver is offline.'},409);
      const slot=slots.findIndex((s,j)=>!s||!packets[j]||now-packets[j].seen>25000);
      if(slot<0)return response({error:'Room is full.'},409);
      const guest=token();slots[slot]=guest;packets[slot]=initial(p.pub);
      const changed=await db.prepare('UPDATE rooms SET guest=?,answer=? WHERE code=? AND guest=? AND answer=?').bind(JSON.stringify(slots),JSON.stringify(packets),code,row.guest,row.answer).run();
      if(changed.meta.changes)return response({code,guest,slot,max:o.max});
    }
    return response({error:'Room busy; retry.'},409);
  }
  const row=await db.prepare('SELECT * FROM rooms WHERE code=? AND created>=?').bind(code,before).first();
  if(!row)return response({error:'Room closed or expired.'},404);
  const offer=JSON.parse(row.offer),slots=JSON.parse(row.guest),answers=JSON.parse(row.answer);
  if(!offer.relay)return response({error:'Wrong room version.'},409);
  const host=typeof p.host==='string'&&p.host===row.host;
  const slot=host?-1:typeof p.guest==='string'?slots.indexOf(p.guest):-1;
  if(!host&&slot===-1)return response({error:'Room access denied.'},403);
  const path='$['+slot+']';
  if(action==='relay-leave'){
    if(host)await db.prepare('DELETE FROM rooms WHERE code=? AND host=?').bind(code,p.host).run();
    else await db.prepare('UPDATE rooms SET guest=json_set(guest,?,NULL),answer=json_set(answer,?,NULL) WHERE code=? AND json_extract(guest,?)=?').bind(path,path,code,path,p.guest).run();
    return response({ok:true});
  }
  if(action!=='relay-sync')return response({error:'Unknown relay action'},404);
  const prev=host?offer.packet:answers[slot];
  const voice=p.voice&&typeof p.voice==='object'&&JSON.stringify(p.voice).length<80000?p.voice:null;
  const state=host&&p.state&&typeof p.state==='object'&&JSON.stringify(p.state).length<3000?p.state:null;
  const isCue=!host&&p.cue&&['LEFT','RIGHT','STRAIGHT','BRAKE','STOP','REVERSE'].includes(p.cue.label)&&Number.isSafeInteger(p.cue.id);
  const packet={pub:prev.pub,seen:now,state,voice,cue:isCue?{label:p.cue.label,id:p.cue.id}:prev.cue||null,cueAt:isCue?now:prev.cueAt||0};
  if(host){
    const result=await db.prepare("UPDATE rooms SET offer=json_set(offer,'$.packet',json(?)),created=? WHERE code=? AND host=?").bind(JSON.stringify(packet),now,code,p.host).run();
    if(!result.meta.changes)return response({error:'Room closed.'},404);
  }else{
    const result=await db.prepare('UPDATE rooms SET answer=json_set(answer,?,json(?)) WHERE code=? AND json_extract(guest,?)=?').bind(path,JSON.stringify(packet),code,path,p.guest).run();
    if(!result.meta.changes)return response({error:'Seat expired. Rejoin the room.'},409);
  }
  const fresh=await db.prepare('SELECT offer,answer FROM rooms WHERE code=?').bind(code).first();
  if(!fresh)return response({error:'Room closed.'},404);
  const current=JSON.parse(fresh.offer),guests=JSON.parse(fresh.answer);
  // The server only sees encrypted, short-lived voice packets, never microphone PCM.
  const members=[current.packet,...guests].map((m,i)=>m&&now-m.seen<25000?{slot:i-1,pub:m.pub,seen:m.seen,state:(!host&&i===0)?m.state:null,voice:i-1===slot?null:m.voice,cue:host&&i>0&&now-m.cueAt<5000?m.cue:null}:null);
  return response({members,now});
}

async function api(req,env){
  if(req.method!=='POST')return response({error:'POST required'},405);
  if(!env.DB)return response({error:'Room service unavailable'},503);
  let p;try{const body=await req.text();if(body.length>110000)return response({error:'Request too large'},413);p=JSON.parse(body)}catch{return response({error:'Invalid request'},400)}
  const action=new URL(req.url).pathname.split('/').pop(), now=Date.now(), before=now-45*60*1000;
  if(action.startsWith('relay-'))return relayAPI(action,p,env,now,before);
  if(action==='create'){
    await env.DB.prepare('DELETE FROM room_live WHERE seen < ?').bind(before).run();
    if(!Array.isArray(p.offers)||p.offers.length<1||p.offers.length>3||p.offers.some(o=>!validDesc(o,'offer')))return response({error:'Invalid connection offers'},400);
    await env.DB.prepare('DELETE FROM rooms WHERE created < ?').bind(before).run();
    const code=makeCode(),host=token();await env.DB.prepare('INSERT INTO rooms(code,host,offer,guest,answer,created) VALUES(?,?,?,?,?,?)').bind(code,host,JSON.stringify(p.offers),JSON.stringify(p.offers.map(()=>null)),JSON.stringify(p.offers.map(()=>null)),now).run();return response({code,host});
  }
  const code=String(p.code||'').toUpperCase().replace(/\s|-/g,'');if(!/^[A-HJ-NP-Z2-9]{9}$/.test(code))return response({error:'Enter the 9-character room code.'},400);
  const room=await env.DB.prepare('SELECT * FROM rooms WHERE code=? AND created>=?').bind(code,before).first();if(!room)return response({error:'Room expired or not found.'},404);
  if(action==='relay'){
    let slots;try{slots=JSON.parse(room.guest)}catch{return response({error:'Create a new room.'},409)}
    const isHost=typeof p.host==='string'&&p.host===room.host;
    const ix=isHost?-1:slots.indexOf(p.guest);
    if(!isHost&&(typeof p.guest!=='string'||ix<0))return response({error:'Room access denied.'},403);
    const key=isHost?room.host:p.guest;
    let state=null,cue=null;
    if(isHost&&p.state!=null){const raw=JSON.stringify(p.state);if(raw.length>4000||p.state.type!=='state')return response({error:'Invalid state'},400);state=raw}
    if(!isHost&&p.cue&&['LEFT','RIGHT','STRAIGHT','BRAKE','STOP','REVERSE'].includes(p.cue.label)&&Number.isSafeInteger(p.cue.id)){cue=JSON.stringify({label:p.cue.label,id:p.cue.id})}
    await env.DB.prepare('INSERT INTO room_live(code,member,slot,seen,state,cue,cue_seen) VALUES(?,?,?,?,?,?,?) ON CONFLICT(code,member) DO UPDATE SET seen=excluded.seen,state=COALESCE(excluded.state,room_live.state),cue=COALESCE(excluded.cue,room_live.cue),cue_seen=CASE WHEN excluded.cue IS NOT NULL THEN excluded.seen ELSE room_live.cue_seen END').bind(code,key,ix,now,state,cue,cue?now:0).run();
    const rows=(await env.DB.prepare('SELECT member,slot,seen,state,cue,cue_seen FROM room_live WHERE code=? AND seen>=?').bind(code,now-12000).all()).results||[];
    const hostRow=rows.find(r=>r.member===room.host);
    const active=rows.filter(r=>r.slot>=0&&slots[r.slot]===r.member);
    return response({hostOnline:!!hostRow,count:active.length,state:!isHost&&hostRow?.state?JSON.parse(hostRow.state):null,cues:isHost?active.filter(r=>r.cue&&r.cue_seen>=now-5000).map(r=>({...JSON.parse(r.cue),slot:r.slot})):[]});
  }
  if(action==='offer'){
    for(let attempt=0;attempt<5;attempt++){
      const current=await env.DB.prepare('SELECT offer,guest FROM rooms WHERE code=?').bind(code).first();
      let offers,slots;try{offers=JSON.parse(current.offer);slots=JSON.parse(current.guest)}catch{return response({error:'Create a new room.'},409)}
      if(!Array.isArray(slots))return response({error:'Create a new room.'},409);
      const ix=slots.findIndex(g=>!g);
      if(ix<0)return response({error:'Room is full.'},409);
      const guest=token();slots[ix]=guest;
      const change=await env.DB.prepare('UPDATE rooms SET guest=? WHERE code=? AND guest=?').bind(JSON.stringify(slots),code,current.guest).run();
      if(change.meta.changes)return response({offer:offers[ix],guest,slot:ix,players:offers.length+1});
    }
    return response({error:'Room busy; retry.'},409);
  }
  if(action==='join'){
    if(!validDesc(p.answer,'answer'))return response({error:'Invalid answer'},400);
    for(let attempt=0;attempt<5;attempt++){
      const current=await env.DB.prepare('SELECT guest,answer FROM rooms WHERE code=?').bind(code).first();
      let slots,answers;try{slots=JSON.parse(current.guest);answers=JSON.parse(current.answer)}catch{return response({error:'Create a new room.'},409)}
      const ix=slots.indexOf(p.guest);if(ix<0||answers[ix])return response({error:'Seat unavailable.'},409);
      answers[ix]=p.answer;
      const change=await env.DB.prepare('UPDATE rooms SET answer=? WHERE code=? AND answer=?').bind(JSON.stringify(answers),code,current.answer).run();
      if(change.meta.changes)return response({ok:true});
    }
    return response({error:'Room busy; retry.'},409);
  }
  if(action==='release'){
    for(let attempt=0;attempt<5;attempt++){
      const current=await env.DB.prepare('SELECT guest,answer FROM rooms WHERE code=?').bind(code).first();
      let slots,answers;try{slots=JSON.parse(current.guest);answers=JSON.parse(current.answer)}catch{return response({ok:false})}
      const ix=slots.indexOf(p.guest);if(ix<0)return response({ok:false});
      slots[ix]=null;answers[ix]=null;const change=await env.DB.prepare('UPDATE rooms SET guest=?,answer=? WHERE code=? AND guest=? AND answer=?').bind(JSON.stringify(slots),JSON.stringify(answers),code,current.guest,current.answer).run();
      if(change.meta.changes){await env.DB.prepare('DELETE FROM room_live WHERE code=? AND member=?').bind(code,p.guest).run();return response({ok:true});}
    }
    return response({ok:false});
  }
  if(action==='poll'){if(p.host!==room.host)return response({error:'Room access denied.'},403);return response({answers:JSON.parse(room.answer||'[]')});}
  if(action==='close'){if(p.host!==room.host)return response({error:'Room access denied.'},403);await env.DB.prepare('DELETE FROM rooms WHERE code=? AND host=?').bind(code,p.host).run();await env.DB.prepare('DELETE FROM room_live WHERE code=?').bind(code).run();return response({ok:true});}
  return response({error:'Unknown request'},404);
}
export default {async fetch(req,env){const u=new URL(req.url);if(u.pathname.startsWith('/api/')){try{return u.pathname==='/api/progress'?await progressAPI(req,env):await api(req,env)}catch(e){return response({error:'Room server connection failed. Try again.'},500)}}if(u.pathname!=='/')return new Response('Not found',{status:404});return new Response(page,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','permissions-policy':'microphone=(self),gamepad=(self)'}})}};
const page = `
<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#111923"><title>Blind Drive</title><style>
:root{color-scheme:dark;--lime:#d6fa49;--ink:#0c1117;--line:#2b3942;--muted:#9aaeb8}*{box-sizing:border-box}body{margin:0;background:#0b1015;color:#f2f5ed;font-family:Inter,Arial,sans-serif;overflow:hidden;font-size:16px}button,input,select{font:inherit}button{cursor:pointer;border:1px solid #46515b;background:#17222b;color:#f2f5ed;border-radius:7px;padding:13px 18px;font-weight:700;transition:background .15s,transform .15s}button:hover{background:#263641}button:active{transform:scale(.98)}button:disabled{opacity:.4;cursor:wait}.primary{background:var(--lime);border-color:var(--lime);color:#111a0a}.primary:hover{background:#e6ff9b}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #d6fa49;outline-offset:3px}#scene{width:100vw;height:100dvh;position:fixed;inset:0;object-fit:cover;image-rendering:auto;background:#101b26}.shade{position:fixed;inset:0;background:linear-gradient(90deg,#05090bee 0%,#05090bd0 35%,#05090b16 78%),linear-gradient(0deg,#070b10e0,transparent 40%);pointer-events:none}.screen{position:fixed;inset:0;display:flex;flex-direction:column;padding:clamp(20px,4vw,56px);overflow:auto}.top{display:flex;align-items:center;justify-content:space-between;gap:12px}.brand{font-size:13px;font-weight:900;letter-spacing:.18em;color:var(--lime)}.version{font-size:12px;color:#b0bec3;letter-spacing:.15em}.menu{margin:auto 0;max-width:550px}.kicker{font-size:14px;letter-spacing:.18em;font-weight:800;color:#c6dfb5;margin:0 0 12px}.title{font-size:clamp(54px,9.5vw,110px);line-height:.84;letter-spacing:-.075em;margin:0;font-weight:1000;font-style:italic;text-transform:uppercase;text-shadow:0 6px 30px #0006}.title em{display:block;color:var(--lime);font-style:inherit}.desc{color:#c4d1d7;line-height:1.55;max-width:420px;margin:24px 0}.actions{display:flex;gap:10px;flex-wrap:wrap}.actions button{min-height:54px}.selector{margin-top:20px;display:flex;align-items:center;gap:12px;font-weight:700;color:#b7c6ce;font-size:14px}select,input{background:#111b21;border:1px solid #47565c;color:#f5f5e9;border-radius:7px;padding:12px;min-width:0}.footer{display:flex;align-items:end;justify-content:space-between;gap:20px;color:#a8b7bd;font-size:13px;line-height:1.6}.footer b{color:#e6eee5}.panel{background:#101a22ec;border:1px solid #38474e;border-radius:14px;padding:25px;max-width:470px;box-shadow:0 20px 70px #0005}.panel h2{font-size:32px;letter-spacing:-.04em;margin:0 0 12px}.panel p{line-height:1.55;color:#b1c1c9}.panel .actions{margin-top:20px}.roomcode{display:block;padding:18px;border:1px dashed #709341;color:var(--lime);font-size:clamp(24px,6vw,38px);letter-spacing:.11em;text-align:center;margin:18px 0;font-family:monospace}.notice{color:#d6fa49;font-size:14px;min-height:22px;line-height:1.4}.error{color:#ffbda7}.section{display:flex;gap:10px;align-items:center}.section input{flex:1;width:100%}.hidden{display:none!important}#hud{padding:20px 26px;pointer-events:none;justify-content:space-between}.hudrow{display:flex;justify-content:space-between;align-items:start;gap:16px}.racepanel{background:#091117b8;border:1px solid #83969242;border-radius:10px;padding:13px 15px;min-width:205px;backdrop-filter:blur(6px)}.small{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#b1c2c8;font-weight:800}.metrics{display:flex;gap:20px;margin-top:8px}.metrics strong{display:block;font-size:25px;font-variant-numeric:tabular-nums;line-height:1}.metrics small{font-size:12px;color:#c3d0d7}.progress{height:5px;background:#ffffff25;border-radius:10px;overflow:hidden;margin:12px 0 4px}.progress div{height:100%;background:var(--lime);width:0}.hudbuttons{display:flex;gap:8px;pointer-events:auto}.hudbuttons button{font-size:12px;padding:9px 12px;background:#081118b8}.cue{align-self:center;text-align:center;background:#0b121bcf;border:1px solid #71835a;border-radius:9px;padding:12px 22px;margin:0 auto auto;transform:translateY(14px);min-width:170px}.cue strong{font-size:30px;color:var(--lime)}.cue span{display:block;color:#cbd9dd;font-size:13px;letter-spacing:.05em}.bottomhud{display:flex;justify-content:space-between;align-items:end;gap:10px}.health{background:#0a131ab8;border:1px solid #46535b;border-radius:8px;padding:12px;min-width:128px}.healthbar{height:7px;background:#33414b;margin-top:8px;border-radius:8px;overflow:hidden}.healthbar i{display:block;height:100%;background:var(--lime);width:100%}.controlhint{font-size:12px;color:#cfdbdb;text-shadow:0 1px 4px #000;text-align:right}.nav{background:radial-gradient(ellipse at 50% 45%,#25313b,#111923 60%,#0a1016);padding:24px}.navhead{display:flex;align-items:center;justify-content:space-between;gap:16px}.navhead h2{margin:0;font-size:28px;letter-spacing:-.05em}.navhead p{margin:4px 0;color:var(--muted);font-size:13px}.navgrid{min-height:0;flex:1;display:grid;grid-template-columns:minmax(0,1fr) 220px;gap:18px;margin-top:16px}.mapframe{border:1px solid #475359;background:#101921;border-radius:12px;min-height:0;position:relative;overflow:hidden}.mapframe canvas{width:100%;height:100%;object-fit:contain}.navvisual{min-height:0;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,.78fr);gap:12px}.roadframe{min-height:0;background:#0e181e;border:1px solid #475359;border-radius:12px;overflow:hidden;display:flex;flex-direction:column;justify-content:center}.roadframe canvas{width:100%;max-height:100%;object-fit:contain}.roadframe .small{padding:10px 12px;color:#d6fa49}@media(max-width:800px){.navvisual{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) minmax(0,.48fr)}}.maplegend{position:absolute;left:16px;bottom:16px;font-size:13px;line-height:1.9;color:#bac9ca;background:#08131bc0;padding:8px 12px;border-radius:6px}.maplegend span{color:var(--lime)}.navstats{display:flex;flex-direction:column;gap:12px}.navstats .racepanel{min-width:0}.navstats strong{font-variant-numeric:tabular-nums;font-size:30px;display:block;margin-top:5px}.navstats p{color:#a5b7c3;font-size:14px;line-height:1.5}.center{align-items:center;justify-content:center;background:#03070ac7;backdrop-filter:blur(6px)}.result{max-width:500px;text-align:center;width:100%;background:#152129;border:1px solid #47565c;border-radius:14px;padding:32px}.result h2{font-size:clamp(36px,8vw,64px);line-height:.95;color:var(--lime);font-style:italic;margin:8px 0 18px;letter-spacing:-.05em}.result .actions{justify-content:center}.gpad{color:var(--lime)}.online{color:var(--lime)}.touch{display:none;pointer-events:auto;gap:8px;position:absolute;bottom:80px;left:15px;right:15px;justify-content:space-between}.touch>div{display:flex;gap:8px}.touch button{font-size:20px;padding:17px;background:#192b39d0;touch-action:none}.touch .go{background:#b6df35c9;color:#10180b}@media(pointer:coarse){#hud.solo .touch{display:flex}}@media(max-width:650px){.screen{padding:20px}.navgrid{grid-template-columns:1fr;grid-template-rows:1fr auto}.navstats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}.navstats .racepanel{padding:8px}.navstats strong{font-size:22px}.navstats p{display:none}.footer{display:block}.footer div:last-child{margin-top:10px}.cue{margin-top:16px}.racepanel{min-width:154px}.metrics{gap:11px}.metrics strong{font-size:20px}.hudbuttons{flex-direction:column}.navhead h2{font-size:22px}.version{display:none}.controlhint{max-width:180px}}

.prep{align-self:center;margin:auto;text-align:center;padding:20px 28px;background:#0c141edc;border:1px solid #465b68;border-radius:12px;box-shadow:0 8px 36px #0006}.prep strong{font-size:24px;display:block;margin-bottom:8px}.prep div{font-size:15px;color:#c6d8dd}.threatpanel{border-color:#e7735b80}.threatpanel strong{color:#ff937c}.threatpanel p{margin:8px 0 0;font-size:13px}.threatmeter{height:6px;background:#3a414d;border-radius:8px;overflow:hidden;margin:8px 0}.threatmeter i{display:block;background:#ff775f;height:100%;width:0%;transition:width .15s}.navstats{overflow:auto}.navgrid{grid-template-columns:minmax(0,1fr) 250px}.navhead p{font-size:14px}.maplegend{font-size:14px}.navstats .racepanel p{display:block}.navstats .racepanel strong{font-size:26px}.navstats .small{font-size:12px}.navvisual{grid-template-columns:minmax(0,1fr) minmax(0,.65fr)}.nav .mapframe{box-shadow:inset 0 0 50px #0003}.navprep .mapframe{border-color:#d6fa49}.navprep #navstatus{color:#d6fa49;font-weight:700}.hudrow .racepanel{min-width:110px}.hudrow .metrics{margin-top:4px}#hud .touch{z-index:2}@media(pointer:coarse){#hud .touch{display:flex}}@media(max-width:800px){.navvisual{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) minmax(0,.55fr)}}@media(max-width:650px){.navgrid{grid-template-columns:1fr;grid-template-rows:minmax(0,1fr) auto}.navstats{grid-template-columns:repeat(3,1fr);max-height:32dvh}.threatpanel{grid-column:span 3}.navstats .racepanel p{display:block}.navvisual{grid-template-rows:minmax(0,1fr) minmax(0,.36fr)}.navstats .racepanel strong{font-size:18px}.maplegend{font-size:12px;padding:5px 7px;left:5px;bottom:5px}}
</style></head><body>
<canvas id="scene" width="840" height="480" aria-label="Third-person arcade rover view"></canvas>
<div id="shade" class="shade"></div>
<section id="home" class="screen"><header class="top"><div class="brand">BLIND DRIVE</div><div class="version">CO-OP ESCAPE ARCADE</div></header><main class="menu"><div class="kicker">ONE DRIVER. UP TO THREE CO-DRIVERS.</div><h1 class="title">Blind <em>Drive.</em></h1><p class="desc">Drive through heavy fog. Listen for each turn on a new route every round. Thirty escape missions — reach the safe zone together before the threat catches up.</p><div class="actions"><button id="solo" class="primary">Solo · AI navigator</button><button id="host">Create private room</button><button id="join">Join room</button></div><label class="selector">Mission <select id="stage" aria-label="Mission"></select></label><p id="missioninfo" class="notice"></p><p id="accountstatus" style="font-size:13px;color:#b8c8cc"></p></main><footer class="footer"><div><b>CONTROLLER</b> &nbsp; Left stick steer · RT throttle · LT brake / reverse<br><b>KEYBOARD</b> &nbsp; WASD / arrow keys · R restart · Esc pause</div><div id="padstate">Connect your controller and press any button.</div></footer></section>
<section id="lobby" class="screen hidden"><header class="top"><div class="brand">BLIND DRIVE / PRIVATE ROOM</div><button id="back">Back</button></header><main class="menu panel"><div id="hostpanel" class="hidden"><h2>Invite your navigator.</h2><p>Choose up to three trusted co-drivers. Share the private code only with your friends. Each passenger can guide the driver by voice or direction buttons. The room, map and encrypted voice use the internet relay. Direction buttons work even if your microphone is off.</p><label class="selector">Team size <select id="teamsize"><option value="1" selected>2 players</option><option value="2">3 players</option><option value="3">4 players</option></select></label><button id="create" class="primary">Create online room</button><div id="codearea" class="hidden"><div class="roomcode" id="code">Preparing…</div><button id="copycode">Copy room code</button><p><span id="readycount">Waiting for co-drivers…</span></p></div></div><div id="joinpanel" class="hidden"><h2>You're the navigator.</h2><p>Enter your friend's room code. Everyone sees the threat. Only co-drivers see the route and safe zone. Study the map before the round, then guide your friend by voice or direction buttons.</p><div class="section"><input id="roominput" placeholder="ROOM CODE" maxlength="12" autocomplete="off" aria-label="Private room code"></div><div class="actions"><button id="connect" class="primary">Join online room</button></div></div><p id="lobbystatus" class="notice" role="status"></p></main><footer class="footer">Microphone is optional. Voice is direct between players when available. You can mute or leave at any time.</footer></section>
<section id="hud" class="screen hidden"><div class="hudrow"><div class="racepanel"><div class="small" id="stagelabel">DRIVER</div><div class="metrics"><div><strong id="speed">0</strong><small>arcade speed</small></div><div class="hidden"><strong id="time">00:00</strong><small id="timeunit">time left</small></div></div><div class="progress hidden"><div id="progress"></div></div><div id="remaining" class="small hidden">0 m to finish</div></div><div class="hudbuttons"><button id="mute" class="hidden">Mic on</button><button id="pause">Pause</button><span class="small" id="hostvoice"></span></div></div><div id="cue" class="cue hidden"><strong id="cuearrow">↑</strong><span id="cuetext">GO STRAIGHT</span></div><div id="driverprep" class="prep hidden"><strong>Waiting for navigator</strong><div>Get ready to listen.</div></div><div class="bottomhud"><div class="health"><div class="small" id="carstatus">CAR CONDITION</div><div class="healthbar"><i id="health"></i></div></div><div class="controlhint" id="hint">WASD / Arrows · Controller RT / LT &amp; left stick</div></div><div class="touch"><div><button data-key="a">◀</button><button data-key="d">▶</button></div><div><button data-key="s">Brake</button><button class="go" data-key="w">Gas</button></div></div></section>
<section id="navigator" class="screen nav hidden"><div class="navhead"><div><div class="brand">NAVIGATOR / LIVE ROUTE</div><h2 id="navstage">Beach Escape</h2><p>Call out the next turn before the junction. Only co-drivers see this map.</p></div><div class="hudbuttons"><button id="navmute">Mic on</button><button id="navleave">Leave</button></div></div><div class="navgrid"><div class="navvisual"><div class="mapframe"><canvas id="map" width="720" height="660" aria-label="Navigator route map"></canvas><div class="maplegend"><span>●</span> Your rover<br><span style="color:#ff775f">▨</span> Disaster front<br><span style="color:#ffbb62">◆</span> Blocked lane<br><span style="color:#7cf1bf">⚑</span> Safe zone</div></div><div class="roadframe"><div class="small" style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap"><span id="viewlabel">THIRD PERSON</span><button id="navcamera" aria-pressed="true" style="font-size:12px;padding:6px 10px">First person</button></div><canvas id="navroad" width="840" height="480" aria-label="Passenger clear road view"></canvas></div></div><div class="navstats"><div class="racepanel"><div class="small">Speed</div><strong id="navspeed">0 km/h</strong></div><div class="racepanel"><div class="small">To finish</div><strong id="navdistance">—</strong></div><div class="racepanel"><div class="small">Time left</div><strong id="navtime">—</strong></div><div class="racepanel threatpanel"><div class="small" id="hazardname">THREAT</div><strong id="threatgap">—</strong><div class="threatmeter"><i id="threatbar"></i></div><p id="hazardstory"></p></div><p id="navmission"></p><p id="navstatus">Waiting for the driver…</p><div id="voiceavailability" class="small">Voice connecting…</div><div style="display:flex;gap:5px;flex-wrap:wrap" aria-label="Send direction to driver"><button data-cue="LEFT">← Left</button><button data-cue="RIGHT">Right →</button><button data-cue="STRAIGHT">↑ Straight</button><button data-cue="BRAKE">Brake</button><button data-cue="STOP">Stop</button><button data-cue="REVERSE">↓ Reverse</button></div></div></div></section>
<section id="modal" class="screen center hidden"><div class="result"><div class="brand" id="modaleyebrow">BLIND DRIVE PAUSED</div><h2 id="modaltitle">Take a breath.</h2><p id="modaltext"></p><div class="actions"><button class="primary" id="resume">Resume</button><button class="primary hidden" id="nextstage">Next mission</button><button id="retry">Restart stage</button><button id="exit">Main menu</button></div></div></section><audio id="remote" autoplay playsinline></audio>
<script>
'use strict';
var $=function(id){return document.getElementById(id)},canvas=$('scene'),ctx=canvas.getContext('2d'),world=document.createElement('canvas');world.width=420;world.height=240;var w=420,h=240,wctx=world.getContext('2d'),map=$('map'),mx=map.getContext('2d'),floor=wctx.createImageData(w,h),W=canvas.width,H=canvas.height,PI=Math.PI,TAU=2*PI;
var tracks=[{"name":"Beach Escape","label":"BEACH ESCAPE","limit":115,"fog":7.2,"width":5.9,"sky":"#71b4cd","ground":"#56615a","wall":[181,165,119],"minHealth":0,"maxBumps":null,"points":[[30,240],[63,215],[92,225],[129,203],[163,175],[197,169],[240,140],[267,98],[258,59],[280,28]],"grip":1,"theme":"coast","hazard":"Tsunami","story":"A growing ocean surge is flooding the coastal road. Follow your navigator to high ground.","hazardColor":"#40b9e0"},{"name":"Broken Bay Bridge","label":"BROKEN BAY BRIDGE","limit":133,"fog":7.11,"width":5.81,"sky":"#95adba","ground":"#56615a","wall":[113,127,139],"minHealth":0,"maxBumps":null,"points":[[35,245],[44,203],[85,180],[140,158],[197,136],[255,114],[277,84],[256,48],[280,25]],"grip":1,"theme":"bridge","hazard":"Bridge collapse","story":"The span is collapsing from behind. Cross the intact sections before they fall away.","hazardColor":"#ff8a62"},{"name":"Downtown Quake","label":"DOWNTOWN QUAKE","limit":121,"fog":7.0200000000000005,"width":5.72,"sky":"#88999d","ground":"#56615a","wall":[118,116,111],"minHealth":0,"maxBumps":null,"points":[[30,235],[30,183],[97,183],[97,125],[159,125],[159,72],[222,72],[222,28],[280,28]],"grip":1,"theme":"city","hazard":"Earthquake","story":"Aftershocks are breaking the streets and scattering debris. Guide the car along the surviving route.","hazardColor":"#ff9c4c"},{"name":"White Peak Avalanche","label":"WHITE PEAK AVALANCHE","limit":124,"fog":6.93,"width":5.63,"sky":"#c4dceb","ground":"#56615a","wall":[199,218,227],"minHealth":0,"maxBumps":null,"points":[[24,245],[110,245],[161,223],[132,193],[53,181],[39,154],[83,128],[184,127],[219,102],[166,74],[94,73],[116,43],[224,32],[280,45]],"grip":0.83,"theme":"snow","hazard":"Avalanche","story":"A moving snow front is sweeping over the mountain road. Keep going to reach the refuge.","hazardColor":"#e1f6ff"},{"name":"Desert Dust Run","label":"DESERT DUST RUN","limit":127,"fog":6.84,"width":5.54,"sky":"#d1a066","ground":"#56615a","wall":[170,135,81],"minHealth":0,"maxBumps":null,"points":[[26,245],[62,217],[115,237],[166,222],[200,180],[173,138],[117,130],[86,94],[114,61],[182,53],[228,77],[282,32]],"grip":0.83,"theme":"desert","hazard":"Sandstorm","story":"A fast-moving dust wall is swallowing the dunes and roadway. Reach the sheltered exit.","hazardColor":"#f3bb63"},{"name":"Island Evacuation","label":"ISLAND EVACUATION","limit":145,"fog":6.75,"width":5.45,"sky":"#71b4cd","ground":"#56615a","wall":[181,165,119],"minHealth":45,"maxBumps":null,"points":[[29,246],[62,209],[109,190],[154,220],[199,221],[239,191],[264,139],[224,111],[201,64],[248,30],[282,51]],"grip":1,"theme":"coast","hazard":"Tsunami","story":"A growing ocean surge is flooding the coastal road. Follow your navigator to high ground.","hazardColor":"#40b9e0"},{"name":"Harbor Viaduct","label":"HARBOR VIADUCT","limit":133,"fog":6.66,"width":5.36,"sky":"#95adba","ground":"#56615a","wall":[113,127,139],"minHealth":45,"maxBumps":null,"points":[[22,228],[50,191],[102,166],[160,159],[215,157],[269,152],[277,99],[239,77],[174,76],[144,31]],"grip":1,"theme":"bridge","hazard":"Bridge collapse","story":"The span is collapsing from behind. Cross the intact sections before they fall away.","hazardColor":"#ff8a62"},{"name":"Market District Quake","label":"MARKET DISTRICT QUAKE","limit":136,"fog":6.57,"width":5.27,"sky":"#88999d","ground":"#56615a","wall":[118,116,111],"minHealth":45,"maxBumps":null,"points":[[25,249],[80,249],[80,194],[144,194],[144,244],[214,244],[214,163],[277,163],[277,105],[203,105],[203,39],[128,39],[128,83],[50,83]],"grip":1,"theme":"city","hazard":"Earthquake","story":"Aftershocks are breaking the streets and scattering debris. Guide the car along the surviving route.","hazardColor":"#ff9c4c"},{"name":"Glacier Switchbacks","label":"GLACIER SWITCHBACKS","limit":139,"fog":6.48,"width":5.18,"sky":"#c4dceb","ground":"#56615a","wall":[199,218,227],"minHealth":45,"maxBumps":null,"points":[[26,250],[126,223],[215,247],[268,218],[216,190],[96,190],[43,164],[99,134],[220,137],[270,107],[208,68],[112,72],[52,43],[154,24]],"grip":0.83,"theme":"snow","hazard":"Avalanche","story":"A moving snow front is sweeping over the mountain road. Keep going to reach the refuge.","hazardColor":"#e1f6ff"},{"name":"Dune Canyon","label":"DUNE CANYON","limit":157,"fog":6.390000000000001,"width":5.09,"sky":"#d1a066","ground":"#56615a","wall":[170,135,81],"minHealth":45,"maxBumps":null,"points":[[28,253],[85,220],[151,206],[208,230],[264,219],[276,170],[239,143],[190,160],[141,128],[103,80],[166,47],[224,68],[279,23]],"grip":0.83,"theme":"desert","hazard":"Sandstorm","story":"A fast-moving dust wall is swallowing the dunes and roadway. Reach the sheltered exit.","hazardColor":"#f3bb63"},{"name":"Cliffside Tsunami","label":"CLIFFSIDE TSUNAMI","limit":145,"fog":6.300000000000001,"width":5.0,"sky":"#71b4cd","ground":"#56615a","wall":[181,165,119],"minHealth":45,"maxBumps":null,"points":[[27,253],[48,213],[85,179],[143,167],[193,185],[243,159],[270,114],[226,86],[176,83],[147,49],[196,23],[279,41]],"grip":1,"theme":"coast","hazard":"Tsunami","story":"A growing ocean surge is flooding the coastal road. Follow your navigator to high ground.","hazardColor":"#40b9e0"},{"name":"Estuary Skyway","label":"ESTUARY SKYWAY","limit":148,"fog":6.21,"width":5.0,"sky":"#95adba","ground":"#56615a","wall":[113,127,139],"minHealth":45,"maxBumps":null,"points":[[24,250],[45,214],[95,188],[148,188],[227,188],[278,165],[278,115],[228,94],[168,62],[108,36],[28,35]],"grip":1,"theme":"bridge","hazard":"Bridge collapse","story":"The span is collapsing from behind. Cross the intact sections before they fall away.","hazardColor":"#ff8a62"},{"name":"Industrial Fault Line","label":"INDUSTRIAL FAULT LINE","limit":151,"fog":6.12,"width":5.0,"sky":"#88999d","ground":"#56615a","wall":[118,116,111],"minHealth":45,"maxBumps":null,"points":[[25,248],[25,189],[104,189],[104,238],[177,238],[177,156],[251,156],[251,215],[281,215],[281,103],[204,103],[204,48],[115,48],[115,109],[45,109],[45,31]],"grip":1,"theme":"city","hazard":"Earthquake","story":"Aftershocks are breaking the streets and scattering debris. Guide the car along the surviving route.","hazardColor":"#ff9c4c"},{"name":"Frozen Summit","label":"FROZEN SUMMIT","limit":169,"fog":6.03,"width":5.0,"sky":"#c4dceb","ground":"#56615a","wall":[199,218,227],"minHealth":45,"maxBumps":null,"points":[[28,253],[81,231],[191,243],[271,209],[211,178],[121,185],[49,152],[84,118],[180,126],[270,88],[224,49],[126,58],[47,30]],"grip":0.83,"theme":"snow","hazard":"Avalanche","story":"A moving snow front is sweeping over the mountain road. Keep going to reach the refuge.","hazardColor":"#e1f6ff"},{"name":"Dustwall Crossing","label":"DUSTWALL CROSSING","limit":157,"fog":5.94,"width":5.0,"sky":"#d1a066","ground":"#56615a","wall":[170,135,81],"minHealth":45,"maxBumps":null,"points":[[26,251],[66,205],[116,216],[145,179],[108,144],[45,148],[64,91],[134,61],[182,91],[224,116],[270,91],[287,29]],"grip":0.83,"theme":"desert","hazard":"Sandstorm","story":"A fast-moving dust wall is swallowing the dunes and roadway. Reach the sheltered exit.","hazardColor":"#f3bb63"},{"name":"Oceanfront Escape","label":"OCEANFRONT ESCAPE","limit":160,"fog":5.8500000000000005,"width":5.0,"sky":"#71b4cd","ground":"#56615a","wall":[181,165,119],"minHealth":45,"maxBumps":null,"points":[[25,248],[82,239],[124,206],[166,211],[209,237],[268,200],[282,145],[244,118],[188,139],[147,103],[168,48],[231,23],[280,47]],"grip":1,"theme":"coast","hazard":"Tsunami","story":"A growing ocean surge is flooding the coastal road. Follow your navigator to high ground.","hazardColor":"#40b9e0"},{"name":"Twin Span Collapse","label":"TWIN SPAN COLLAPSE","limit":163,"fog":5.76,"width":5.0,"sky":"#95adba","ground":"#56615a","wall":[113,127,139],"minHealth":45,"maxBumps":null,"points":[[27,252],[67,225],[119,195],[184,160],[256,126],[280,97],[250,73],[193,87],[134,55],[84,23],[33,34]],"grip":1,"theme":"bridge","hazard":"Bridge collapse","story":"The span is collapsing from behind. Cross the intact sections before they fall away.","hazardColor":"#ff8a62"},{"name":"Capital Grid Quake","label":"CAPITAL GRID QUAKE","limit":181,"fog":5.67,"width":5.0,"sky":"#88999d","ground":"#56615a","wall":[118,116,111],"minHealth":45,"maxBumps":null,"points":[[25,248],[90,248],[90,187],[154,187],[154,249],[266,249],[266,174],[215,174],[215,104],[279,104],[279,38],[174,38],[174,98],[94,98],[94,37],[27,37]],"grip":1,"theme":"city","hazard":"Earthquake","story":"Aftershocks are breaking the streets and scattering debris. Guide the car along the surviving route.","hazardColor":"#ff9c4c"},{"name":"Sandstorm Speedway","label":"SANDSTORM SPEEDWAY","limit":169,"fog":5.58,"width":5.0,"sky":"#d1a066","ground":"#56615a","wall":[170,135,81],"minHealth":45,"maxBumps":null,"points":[[29,251],[93,234],[144,252],[210,232],[277,209],[283,145],[227,112],[175,134],[111,112],[49,83],[81,32],[158,45],[215,27],[284,53]],"grip":0.83,"theme":"desert","hazard":"Sandstorm","story":"A fast-moving dust wall is swallowing the dunes and roadway. Reach the sheltered exit.","hazardColor":"#f3bb63"},{"name":"Last Mountain Refuge","label":"LAST MOUNTAIN REFUGE","limit":172,"fog":5.49,"width":5.0,"sky":"#c4dceb","ground":"#56615a","wall":[199,218,227],"minHealth":45,"maxBumps":null,"points":[[28,253],[94,235],[188,248],[269,218],[262,186],[184,173],[76,181],[35,153],[83,118],[190,128],[275,98],[230,62],[134,71],[45,36],[144,25],[275,31]],"grip":0.83,"theme":"snow","hazard":"Avalanche","story":"A moving snow front is sweeping over the mountain road. Keep going to reach the refuge.","hazardColor":"#e1f6ff"},{"name":"Forest Wildfire","label":"FOREST WILDFIRE","limit":180,"fog":5.0,"width":5.0,"sky":"#8d9e75","ground":"#56615a","wall":[71,102,62],"minHealth":40,"maxBumps":null,"points":[[25,248],[87,247],[128,211],[184,217],[209,170],[164,145],[91,157],[49,115],[86,65],[153,76],[209,40],[280,52]],"grip":0.9,"theme":"forest","hazard":"Forest wildfire","story":"A moving wildfire is spreading across the woodland. Keep the car on the evacuation road.","hazardColor":"#fc874d"},{"name":"Volcanic Escape","label":"VOLCANIC ESCAPE","limit":180,"fog":5.0,"width":5.0,"sky":"#a68175","ground":"#56615a","wall":[123,94,82],"minHealth":40,"maxBumps":null,"points":[[24,245],[58,211],[112,184],[146,221],[208,225],[265,193],[277,139],[221,127],[167,148],[125,108],[144,66],[208,42],[279,43]],"grip":0.9,"theme":"volcano","hazard":"Lava flow","story":"A glowing lava front is overtaking the ridge. Get to the shelter before the road is covered.","hazardColor":"#ff7050"},{"name":"Twister Alley","label":"TWISTER ALLEY","limit":180,"fog":5.0,"width":5.0,"sky":"#81968c","ground":"#56615a","wall":[112,128,92],"minHealth":40,"maxBumps":null,"points":[[28,249],[30,182],[107,182],[107,238],[180,238],[212,173],[278,173],[278,112],[219,112],[219,52],[142,52],[142,98],[42,98],[42,25]],"grip":0.9,"theme":"tornado","hazard":"Tornado","story":"A moving tornado is sweeping across open farmland. Stay coordinated through the turns.","hazardColor":"#c6dde1"},{"name":"Red Canyon Rockfall","label":"RED CANYON ROCKFALL","limit":180,"fog":5.0,"width":5.0,"sky":"#be986e","ground":"#56615a","wall":[159,118,81],"minHealth":40,"maxBumps":null,"points":[[29,244],[75,206],[116,226],[161,206],[197,161],[161,125],[97,129],[58,93],[94,51],[163,35],[202,72],[254,69],[282,26]],"grip":0.9,"theme":"canyon","hazard":"Rockfall","story":"Rockfall is chasing the car through the canyon. Guide the driver around the debris.","hazardColor":"#d4a66f"},{"name":"River Flash Flood","label":"RIVER FLASH FLOOD","limit":180,"fog":5.0,"width":5.0,"sky":"#758fa4","ground":"#56615a","wall":[96,125,115],"minHealth":40,"maxBumps":null,"points":[[24,249],[62,216],[124,230],[161,198],[212,200],[276,169],[279,122],[237,88],[185,109],[124,95],[92,55],[153,29],[272,40]],"grip":0.9,"theme":"flood","hazard":"Flash flood","story":"Rising water is racing down the river valley. Head for the elevated refuge.","hazardColor":"#49c9e9"},{"name":"Burning Woodland","label":"BURNING WOODLAND","limit":180,"fog":5.0,"width":5.0,"sky":"#8d9e75","ground":"#56615a","wall":[71,102,62],"minHealth":40,"maxBumps":null,"points":[[27,249],[95,221],[147,251],[211,224],[276,243],[284,188],[232,162],[192,188],[144,160],[91,172],[49,130],[76,79],[137,94],[200,58],[254,30]],"grip":0.9,"theme":"forest","hazard":"Forest wildfire","story":"A moving wildfire is spreading across the woodland. Keep the car on the evacuation road.","hazardColor":"#fc874d"},{"name":"Lava Ridge","label":"LAVA RIDGE","limit":180,"fog":5.0,"width":5.0,"sky":"#a68175","ground":"#56615a","wall":[123,94,82],"minHealth":40,"maxBumps":null,"points":[[25,252],[69,207],[132,232],[196,207],[250,227],[276,183],[240,143],[177,158],[120,139],[68,155],[32,115],[76,61],[138,79],[206,39],[284,30]],"grip":0.9,"theme":"volcano","hazard":"Lava flow","story":"A glowing lava front is overtaking the ridge. Get to the shelter before the road is covered.","hazardColor":"#ff7050"},{"name":"Cyclone Farmland","label":"CYCLONE FARMLAND","limit":180,"fog":5.0,"width":5.0,"sky":"#81968c","ground":"#56615a","wall":[112,128,92],"minHealth":40,"maxBumps":null,"points":[[25,246],[99,246],[99,207],[164,207],[164,150],[249,150],[249,224],[282,224],[282,92],[214,92],[214,28],[135,28],[135,101],[60,101],[60,35]],"grip":0.9,"theme":"tornado","hazard":"Tornado","story":"A moving tornado is sweeping across open farmland. Stay coordinated through the turns.","hazardColor":"#c6dde1"},{"name":"Falling Cliffs","label":"FALLING CLIFFS","limit":180,"fog":5.0,"width":5.0,"sky":"#be986e","ground":"#56615a","wall":[159,118,81],"minHealth":40,"maxBumps":null,"points":[[26,252],[98,233],[167,252],[252,228],[278,187],[235,155],[169,182],[94,168],[45,121],[102,96],[163,121],[217,91],[277,101],[282,38],[203,28],[128,45]],"grip":0.9,"theme":"canyon","hazard":"Rockfall","story":"Rockfall is chasing the car through the canyon. Guide the driver around the debris.","hazardColor":"#d4a66f"},{"name":"Final Dam Break","label":"FINAL DAM BREAK","limit":180,"fog":5.0,"width":5.0,"sky":"#758fa4","ground":"#56615a","wall":[96,125,115],"minHealth":40,"maxBumps":null,"points":[[26,251],[83,218],[124,247],[185,221],[242,239],[278,195],[276,141],[230,119],[170,138],[117,114],[64,129],[29,87],[71,46],[135,59],[190,27],[268,46]],"grip":0.9,"theme":"flood","hazard":"Flash flood","story":"Rising water is racing down the river valley. Head for the elevated refuge.","hazardColor":"#49c9e9"}];
var unlocked=0,completed={},winState=false,track,route=[],length=0,cells,cellProgress,cellD,grid=548,TILE=.6,roadHalf=5.2,stage=0,car,mode='home',role=null,keys={},lastFrame=0,sessionTime=0,distance=0,crashFlash=0,lastCrash=-20,aiLast='',aiWhen=-100,voiceMute=false,peer=null,channel=null,localStream=null,room=null,roomTimer=null,roomGeneration=0,netLast=0,remoteState=null,gamepadPrev={},audioCtx=null,osc=null,engineGain=null,paused=false,gameEnd=false;
var PERSPECTIVE_RANGE=75;
var prepLeft=0, caught=false, obstacles=[], navThird=true, terrain=null;
var peers=[],channels=[],voiceNodes=[],voiceContext=null,seat=-1,teamCount=1,guestLastWin='',saveQueue=Promise.resolve();
var relayTimer=null,relayState=null,relayCue=null,cueSeq=0,cueSeen={},cueHide=null,relayGood=0,relayRunning=false;
var clamp=function(x,a,b){return Math.max(a,Math.min(b,x))};var wrap=function(x){while(x>PI)x-=TAU;while(x<-PI)x+=TAU;return x};var mix=function(a,b,t){return a+(b-a)*t};
function mission(t){return 'Clear '+(15+Math.floor(tracks.indexOf(t)/5))+' junctions in order'+(t.minHealth?' · Keep '+t.minHealth+'% condition':'')+(t.maxBumps!==null?' · Max '+t.maxBumps+' bumps':'');}
function populateLevels(){var sel=$('stage'),old=Number(sel.value)||0;sel.replaceChildren();tracks.forEach(function(t,i){var o=document.createElement('option');o.value=i;o.disabled=i>unlocked;o.textContent=String(i+1).padStart(2,'0')+' · '+t.name+(completed[i]?' ✓':i>unlocked?' 🔒':'');sel.appendChild(o)});sel.value=Math.min(old,unlocked);$('missioninfo').textContent=mission(tracks[Number(sel.value)])+' · '+Object.keys(completed).length+'/'+tracks.length+' completed'}
function updateUnlock(){unlocked=0;while(unlocked<tracks.length-1&&completed[unlocked])unlocked++;populateLevels()}
function storeLocal(){try{localStorage.setItem(cacheKey,JSON.stringify(completed))}catch(e){}}
async function loadProgress(){ $('accountstatus').textContent='Progress saved in this browser. Online rooms require the HTTPS game server.'; }
var cloudProgress=false,cacheKey='rally-progress-v2';
async function saveProgress(n,t){if(!cloudProgress)return;try{var r=await fetch('/api/progress',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({stage:n,time:t})});if(!r.ok)throw Error();$('accountstatus').textContent='Account connected · progress saved.'}catch(e){$('accountstatus').textContent='Cloud save unavailable · progress saved on this device.'}}
function recordWin(n,t){completed[n]=Math.min(completed[n]||Infinity,t);storeLocal();updateUnlock();saveQueue=saveQueue.then(function(){return saveProgress(n,t)})}
function show(id){$(id).classList.remove('hidden')}function hide(id){$(id).classList.add('hidden')}function displayOnly(id){['home','lobby','hud','navigator','modal'].forEach(function(n){hide(n)});if(id)show(id);$('shade').classList.toggle('hidden',id==='hud'||id==='navigator');canvas.classList.toggle('hidden',id==='navigator')}
function spline(p0,p1,p2,p3,t){var q=t*t,r=q*t;return [0.5*((2*p1[0])+(-p0[0]+p2[0])*t+(2*p0[0]-5*p1[0]+4*p2[0]-p3[0])*q+(-p0[0]+3*p1[0]-3*p2[0]+p3[0])*r),0.5*((2*p1[1])+(-p0[1]+p2[1])*t+(2*p0[1]-5*p1[1]+4*p2[1]-p3[1])*q+(-p0[1]+3*p1[1]-3*p2[1]+p3[1])*r)]}
var nodes=[],gates=[],network=[],decisions=0,signature='',lastRounds={};
function buildTrack(n){
 stage=n;track=tracks[n];roadHalf=track.width;decisions=15+Math.floor(n/5);
 var seed=(roundSeed^Math.imul(n+7,2654435761))>>>0;
 function rand(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296}
 var pitch=54+n*1.65,margin=31;
 grid=Math.ceil((pitch*7+2*margin)/TILE);
 var lattice=Array.from({length:64},(_,i)=>({x:margin+pitch*(i%8+(rand()-.5)*.22),y:margin+pitch*(Math.floor(i/8)+(rand()-.5)*.22),id:i}));
 var start=2+Math.floor(rand()*4),ids=[56+start,48+start],dirs=[-8,1,8,-1],budget=12000;
 function walk(prev,straight,left,right){
  if(--budget<0)return false;
  if(ids.length===decisions+2)return left>=4&&right>=4&&left+right>=Math.ceil(decisions*.7);
  var order=[-1,1];if(rand()<.5)order.reverse();
  if(!straight&&ids.length>2)order.splice(rand()<.26?0:2,0,0);
  for(var turn of order){
   var dir=(prev+turn+4)%4,id=ids.at(-1)+dirs[dir];
   if(id%8<1||id%8>6||id<8||id>=56||ids.includes(id))continue;
   ids.push(id);if(walk(dir,turn===0,left+(turn<0),right+(turn>0)))return true;ids.pop()
  }
  return false
 }
 for(var tries=0;!walk(0,false,0,0);tries++){if(tries>20)throw Error('Route generation failed');budget=12000;start=2+Math.floor(rand()*4);ids=[56+start,48+start]}
 signature=ids.join(',');network=[];nodes=[];gates=[];route=[];length=0;
 var paths=new Map();
 for(var a of lattice)for(var delta of [1,8]){
  if(delta===1&&a.id%8===7||a.id+delta>=64)continue;
  var b=lattice[a.id+delta],dx=b.x-a.x,dy=b.y-a.y,curve=(rand()-.5)*.16,path=[],steps=Math.ceil(Math.hypot(dx,dy)/.55);
  for(var j=0;j<=steps;j++){var f=j/steps,u=curve*Math.sin(PI*f);path.push({x:a.x+dx*f-dy*u,y:a.y+dy*f+dx*u})}
  paths.set(a.id*64+b.id,path);network.push(path)
 }
 nodes.push({...lattice[ids[0]],s:0});route.push(nodes[0]);
 for(var k=1;k<ids.length;k++){
  var a=ids[k-1],b=ids[k],path=paths.get(Math.min(a,b)*64+Math.max(a,b));if(a>b)path=path.slice().reverse();
  for(var j=1;j<path.length;j++){var p=path[j],q=route.at(-1);length+=Math.hypot(p.x-q.x,p.y-q.y);route.push({...p,s:length});if(j===Math.floor(path.length/2))gates.push(route.at(-1))}
  nodes.push({...route.at(-1),id:b});gates.push(route.at(-1))
 }
 cells=new Uint8Array(grid*grid);cells.fill(1);cellD=new Float32Array(grid*grid);cellD.fill(999);cellProgress=new Float32Array(grid*grid);
 track.limit=Math.ceil(length/6.9+decisions*1.2+16);buildObstacles();buildOpen();terrain=null;return track
}
function guidance(s){
 var i=Math.min(s.gate||0,gates.length-1),goal=gates[i],j=Math.floor(i/2)+1,corner=nodes[j],next=nodes[j+1];
 var distance=Math.hypot(s.x-corner.x,s.y-corner.y),a=nodes[j-1],v=wrap(Math.atan2(goal.y-s.y,goal.x-s.x)-s.angle);
 if(Math.abs(v)>1.98)return 'Turn around';
 if(Math.abs(v)>.8&&Math.hypot(goal.x-s.x,goal.y-s.y)>roadHalf+3)return v>0?'Bear right':'Bear left';
 if(!next)return 'Straight to safety';
 var d=wrap(Math.atan2(next.y-corner.y,next.x-corner.x)-Math.atan2(corner.y-a.y,corner.x-a.x));
 return (Math.abs(d)<.7?'Straight':d>0?'Right':'Left')+' in '+Math.round(distance)+' m'
}
function advance(c){
 var goal=gates[c.gate];if(!goal)return;
 var a=gates[c.gate-1]||nodes[0],dx=goal.x-a.x,dy=goal.y-a.y;
 var t=clamp(((c.x-a.x)*dx+(c.y-a.y)*dy)/(dx*dx+dy*dy),0,1);
 c.progress=mix(a.s,goal.s,t);
 if(Math.hypot(c.x-goal.x,c.y-goal.y)<(c.gate===gates.length-1?5:roadHalf+2.5)){c.progress=goal.s;c.gate++}
 c.checkpoint=Math.min(3,Math.floor(4*c.gate/gates.length));c.maxProgress=Math.max(c.maxProgress,c.progress)
}

function nearest(x,y){var best=Infinity,ix=0;for(var i=0;i<route.length;i++){var p=route[i],dx=p.x-x,dy=p.y-y,d=dx*dx+dy*dy;if(d<best){best=d;ix=i}}return {i:ix,d:Math.sqrt(best),p:route[ix]}}
function atDistance(s){s=clamp(s,0,length);var lo=0,hi=route.length-1;while(lo<hi){var m=(lo+hi)>>1;if(route[m].s<s)lo=m+1;else hi=m}return route[lo]}
var branches=[],props=[],actors=[],extent=0,zoom=1,coast=[],roundSeed=0;
function shore(x){return coast[clamp(Math.floor(x/TILE),0,grid-1)]}
function buildOpen(){
 extent=grid*TILE;branches=[];props=[];actors=[];coast=[];
 var theme=track.theme,rand=k=>seeded(k+roundSeed*31);
 for(var i=0;i<grid;i++)coast.push(extent-16+3*Math.sin(i*.04));
 function road(p,s){
  var rad=roadHalf+.8;
  for(var j=Math.floor((p.y-rad)/TILE);j<=(p.y+rad)/TILE;j++)for(var i=Math.floor((p.x-rad)/TILE);i<=(p.x+rad)/TILE;i++){
   if(i<0||j<0||i>=grid||j>=grid)continue;
   var idx=j*grid+i,d=Math.hypot((i+.5)*TILE-p.x,(j+.5)*TILE-p.y);
   if(d<=roadHalf&&d<cellD[idx]){cells[idx]=0;cellD[idx]=d;cellProgress[idx]=s}
  }
 }
 for(var path of network){
  branches.push(path);var d=0;
  for(var i=0;i<path.length;i++){var p=path[i];if(i)d+=Math.hypot(p.x-path[i-1].x,p.y-path[i-1].y);road(p,d)}
 }
 for(var k=0;k<network.length;k+=5){
  var path=network[k],A=path[0],B=path.at(-1),ang=Math.atan2(B.y-A.y,B.x-A.x);
  if(Math.hypot(A.x-nodes[0].x,A.y-nodes[0].y)<12||Math.hypot(B.x-nodes[0].x,B.y-nodes[0].y)<12)continue;
  actors.push({type:'auto',path,phase:rand(k+91),r:1.15,h:1.65});
  actors.push({type:'walker',x:A.x,y:A.y,nx:-Math.sin(ang),ny:Math.cos(ang),phase:rand(k+133),r:.38,h:1.85})
 }
 var types={coast:['palm','house','pole','statue','palm'],snow:['pine','rock','pine','rock','house'],desert:['cactus','rock','cactus','house'],city:['house','pole','statue','house'],bridge:['pole','statue','pole'],forest:['tree','pine','rock'],canyon:['rock','cactus'],volcano:['rock','rock','pine'],tornado:['house','tree','pole'],flood:['tree','house','pole']}[theme];
 var sizes={palm:[.6,6],pole:[.4,5],statue:[1,3.5],rock:[1.8,2.4],pine:[.7,7],cactus:[.65,3],tree:[.85,6],house:[3.6,5]};
 function add(x,y,type){
  var size=sizes[type],r=size[0],h=size[1];
  if(x<6||y<6||x>extent-6||y>extent-6||theme==='coast'&&y>shore(x)-3)return;
  for(var a=0;a<8;a++)if(!cells[Math.floor((y+Math.sin(a*PI/4)*(r+1))/TILE)*grid+Math.floor((x+Math.cos(a*PI/4)*(r+1))/TILE)])return;
  if(props.some(o=>(x-o.x)**2+(y-o.y)**2<(o.r+r+3)**2))return;
  props.push({x,y,type,r,h});
 }
 for(var i=0;i<network.length;i++){var path=network[i],p=path[Math.floor(path.length*.5)],q=path.at(-1),a=Math.atan2(q.y-p.y,q.x-p.x),off=(i%2?1:-1)*(roadHalf+5+rand(314+i)*10);add(p.x-Math.sin(a)*off,p.y+Math.cos(a)*off,types[i%types.length])}
 for(var i=0;i<180+stage*8;i++)add(rand(i+1010)*extent,rand(i+2050)*extent,types[i%types.length]);
 for(var o of obstacles){o.type=theme==='desert'?'cactus':theme==='city'||theme==='coast'?'statue':'rock';o.h=2.7}
}
function moving(t){return actors.map(function(o){
 if(o.path){var p=o.path[Math.floor((.5+.49*Math.sin(o.phase*TAU+t*9/o.path.length*4))*(o.path.length-1))];return {...o,x:p.x,y:p.y}}
 var d=Math.sin(o.phase*TAU+t*.49)*9;return {...o,x:o.x+o.nx*d,y:o.y+o.ny*d}
})}
function isWall(x,y){return x<1||y<1||x>extent-1||y>extent-1}
function carBlocked(x,y){
 if(isWall(x,y)||blockedObstacle(x,y,sessionTime))return true;
 return props.some(o=>(x-o.x)**2+(y-o.y)**2<(o.r+.75)**2)||moving(sessionTime).some(o=>o.type==='auto'&&(x-o.x)**2+(y-o.y)**2<3.7)
}
function drawWorld(c){
 var t=c.elapsed??sessionTime,horizon=76,camX=Math.cos(c.angle),camY=Math.sin(c.angle),scale=w/1.58,eye=c.first?1.8:5.3,theme=track.theme;
 drawSky(horizon,c.angle);
 var data=floor.data,bg={coast:[126,164,94],city:[153,151,136],desert:[221,177,107],snow:[222,235,245],forest:[71,129,75],volcano:[101,81,76],canyon:[195,124,79],bridge:[55,139,169],flood:[99,149,116],tornado:[152,170,85]}[theme];
 for(var y=horizon+1;y<h;y++){
  var d=eye*scale/(y-horizon),fog=Math.min(1,d/235),wx=c.x+d*(camX+.79*camY),wy=c.y+d*(camY-.79*camX),sx=-camY*d/scale,sy=camX*d/scale;
  for(var x=0;x<w;x++,wx+=sx,wy+=sy){
   var gx=Math.floor(wx/TILE),gy=Math.floor(wy/TILE),idx=gy*grid+gx,road=gx>=0&&gy>=0&&gx<grid&&gy<grid&&!cells[idx],color=bg,noise=((Math.floor(wx*6)*17+Math.floor(wy*6)*31)&7)-3;
   if(road){color=cellD[idx]>roadHalf-.6?[231,224,199]:cellD[idx]<.25&&cellProgress[idx]%8<4?[248,205,102]:[72,81,87]}
   else if(theme==='coast'||theme==='flood'||theme==='bridge'){
    var sea=theme==='bridge'?8:wy-shore(wx)+1.3*Math.sin(t*1.7+wx*.2);
    if(sea>0){color=sea<1.7?[229,251,248]:sea<7?[75,197,193]:[29,134,170];noise+=Math.sin(wy*3+t*2+wx*.5)*9}
    else if(sea>-16)color=[234,208,150]
   }else noise+=6*Math.sin(wx*.31)*Math.cos(wy*.23);
   var i=(y*w+x)*4;data[i]=mix(color[0]+noise,190,fog);data[i+1]=mix(color[1]+noise,213,fog);data[i+2]=mix(color[2]+noise,221,fog);data[i+3]=255
  }
 }
 wctx.putImageData(floor,0,0,0,horizon+1,w,h-horizon-1);
 var visible=[];
 for(var o of props.concat(moving(t),obstacles.filter(o=>o.at<=t))){
  var dx=o.x-c.x,dy=o.y-c.y,z=dx*camX+dy*camY,side=dy*camX-dx*camY;
  if(z>2&&z<155&&Math.abs(side)<z*.82+o.r)visible.push({o,z,side})
 }
 visible.sort((a,b)=>b.z-a.z);
 for(var v of visible){
  var sc=scale/v.z,px=w/2+v.side*sc,py=horizon+eye*sc,o=v.o;
  wctx.save();wctx.globalAlpha=Math.min(1,(155-v.z)/50);if(!c.first&&v.z<11&&Math.abs(v.side)<3)wctx.globalAlpha*=.24;
  wctx.fillStyle='#1d2a3240';wctx.beginPath();wctx.ellipse(px,py,sc*o.r*1.25,sc*.35,0,0,TAU);wctx.fill();
  if(o.type==='auto'||o.type==='walker'){
   wctx.translate(px,py);wctx.scale(sc,sc);
   if(o.type==='auto'){wctx.fillStyle='#273444';wctx.fillRect(-1, -1,2,1);wctx.fillStyle='#c64e32';wctx.fillRect(-1.14,-1.14,2.28,.87);wctx.fillStyle='#8ab4bd';wctx.fillRect(-.85,-1.62,1.7,.55);wctx.fillStyle='#fff2ba';wctx.fillRect(-1,-.85,.43,.23);wctx.fillRect(.56,-.85,.43,.23)}
   else{var stride=Math.sin(t*8+o.phase)*.17;wctx.strokeStyle='#243555';wctx.lineWidth=.15;for(var sign of [-1,1]){wctx.beginPath();wctx.moveTo(0,-.78);wctx.lineTo(sign*(.16+stride),0);wctx.stroke()}wctx.fillStyle='#f8a329';wctx.fillRect(-.26,-1.48,.52,.8);wctx.fillStyle='#805542';wctx.beginPath();wctx.arc(0,-1.69,.22,0,TAU);wctx.fill()}
  }else sprite(o,px,py,sc);
  wctx.restore()
 }
}
function sharedView(cv,s,third){
 var c=cv.getContext('2d'),t=s.elapsed??sessionTime,back=third?13.3:0;
 drawWorld({...s,first:!third,x:s.x-Math.cos(s.angle)*back,y:s.y-Math.sin(s.angle)*back});
 if(cv===canvas&&mode==='race'){
  c.save();c.filter='blur(19px)';c.drawImage(world,-35,-35,cv.width+70,cv.height+70);c.restore();
  c.fillStyle='rgba(27,39,49,.68)';c.fillRect(0,0,cv.width,cv.height)
 }else c.drawImage(world,0,0,cv.width,cv.height);
 
 var gap=s.progress-threatAt(t);
 if(gap<67&&mode!=='home'){
  c.save();var surge=clamp(1-gap/67,0,1),water=['coast','flood'].includes(track.theme);
  c.fillStyle=water?'#087baed9':track.hazardColor;c.globalAlpha=.52+surge*.4;
  for(var j=0;j<2;j++){c.beginPath();c.moveTo(0,cv.height);
   for(var x=0;x<=cv.width+4;x+=4)c.lineTo(x,cv.height-(.025+.29*surge)*cv.height+Math.sin(x*.038+t*4+j)*9+j*11);
   c.lineTo(cv.width,cv.height);c.closePath();c.fill();c.strokeStyle=water?'#cdffff':'#ffe6ad';c.lineWidth=3;c.stroke()}
  c.restore()
 }
 if(third)chaseCar(cv,s);
}
 
function render(){if(!car||mode==='navigate')return;sharedView(canvas,car,true)}
function navigatorView(s){sharedView($('navroad'),s,navThird)}
function sprite(o,x,base,sc){
 var h=o.h*sc,ww=Math.max(2,o.r*2*sc),top=base-h;wctx.save();wctx.translate(x,base);
 if(o.type==='rock'){wctx.fillStyle='#777b79';wctx.beginPath();wctx.moveTo(-ww*.65,0);wctx.lineTo(-ww*.52,-h*.57);wctx.lineTo(-ww*.10,-h);wctx.lineTo(ww*.48,-h*.68);wctx.lineTo(ww*.66,-h*.12);wctx.closePath();wctx.fill();wctx.fillStyle='#b4b2a7';wctx.beginPath();wctx.moveTo(-ww*.52,-h*.57);wctx.lineTo(-ww*.10,-h);wctx.lineTo(ww*.15,-h*.55);wctx.closePath();wctx.fill()}
 else if(o.type==='cactus'){wctx.strokeStyle='#34734e';wctx.lineWidth=Math.max(2,ww*.48);wctx.lineCap='round';wctx.beginPath();wctx.moveTo(0,0);wctx.lineTo(0,-h);wctx.moveTo(0,-h*.39);wctx.lineTo(-ww*.8,-h*.55);wctx.lineTo(-ww*.8,-h*.77);wctx.moveTo(0,-h*.55);wctx.lineTo(ww*.7,-h*.67);wctx.lineTo(ww*.7,-h*.87);wctx.stroke()}
 else if(o.type==='pole'){wctx.fillStyle='#707b7d';wctx.fillRect(-ww*.32,-h,ww*.64,h);wctx.fillRect(0,-h,ww*2.6,Math.max(1,ww*.3));wctx.fillStyle='#fff0a8';wctx.fillRect(ww*2,-h,ww*.8,ww*.4)}
 else if(o.type==='statue'){wctx.fillStyle='#b6b0a2';wctx.fillRect(-ww*.58,-h*.20,ww*1.16,h*.20);wctx.fillRect(-ww*.24,-h*.77,ww*.48,h*.57);wctx.beginPath();wctx.arc(0,-h*.87,h*.13,0,TAU);wctx.fill()}
 else if(o.type==='house'){wctx.fillStyle='#eee0c5';wctx.fillRect(-ww*.55,-h*.64,ww*1.1,h*.64);wctx.fillStyle='#ac5f4c';wctx.beginPath();wctx.moveTo(-ww*.66,-h*.61);wctx.lineTo(0,-h);wctx.lineTo(ww*.66,-h*.61);wctx.closePath();wctx.fill();wctx.fillStyle='#40576e';wctx.fillRect(-ww*.12,-h*.36,ww*.24,h*.36);wctx.fillRect(-ww*.45,-h*.46,ww*.20,h*.17);wctx.fillRect(ww*.25,-h*.46,ww*.20,h*.17)}
 else if(o.type==='umbrella'){wctx.strokeStyle='#faf1ca';wctx.lineWidth=Math.max(1,ww*.2);wctx.beginPath();wctx.moveTo(0,0);wctx.lineTo(0,-h);wctx.stroke();wctx.fillStyle='#df684a';wctx.beginPath();wctx.moveTo(-h*.65,-h*.67);wctx.quadraticCurveTo(0,-h*1.3,h*.65,-h*.67);wctx.closePath();wctx.fill()}
 else {wctx.strokeStyle='#836447';wctx.lineWidth=Math.max(1,ww*.35);wctx.beginPath();wctx.moveTo(0,0);wctx.lineTo(0,-h*.79);wctx.stroke();if(o.type==='palm'){wctx.strokeStyle='#367744';wctx.lineWidth=Math.max(1,h*.055);for(var k=0;k<7;k++){var z=k*TAU/7;wctx.beginPath();wctx.moveTo(0,-h*.80);wctx.quadraticCurveTo(Math.cos(z)*h*.31,-h*(.98+Math.sin(z)*.12),Math.cos(z)*h*.48,-h*.67);wctx.stroke()}}else if(o.type==='pine'){for(var j=0;j<3;j++){wctx.fillStyle=['#366c51','#3c7958','#478965'][j];wctx.beginPath();wctx.moveTo(0,-h+j*h*.20);wctx.lineTo(-h*(.21+j*.04),-h*.56+j*h*.19);wctx.lineTo(h*(.21+j*.04),-h*.56+j*h*.19);wctx.closePath();wctx.fill()}}else{wctx.fillStyle='#46864c';wctx.beginPath();wctx.arc(0,-h*.75,h*.28,0,TAU);wctx.fill();wctx.fillStyle='#65a75b';wctx.beginPath();wctx.arc(-h*.10,-h*.83,h*.18,0,TAU);wctx.fill()}}
 wctx.restore();
}

function buildObstacles(){obstacles=[];var count=stage<5?2:3;for(var i=0;i<count;i++){var f=.25+.21*i+.025*Math.sin(stage*3+i),p=atDistance(length*f),q=atDistance(length*f+2),angle=Math.atan2(q.y-p.y,q.x-p.x),side=(i+stage)%2?1:-1;obstacles.push({x:p.x-Math.sin(angle)*side*roadHalf*.61,y:p.y+Math.cos(angle)*side*roadHalf*.61,s:p.s,side:side,angle:angle,r:1.85+(stage%3)*.12,at:2+i*6});}}
function blockedObstacle(x,y,t){return obstacles.some(function(o){return t>=o.at&&Math.hypot(x-o.x,y-o.y)<o.r+.55})}

function resetCar(){var a=atDistance(3),b=atDistance(7);car={gate:0,yaw:0,lateral:0,checkpoint:0,x:a.x,y:a.y,angle:Math.atan2(b.y-a.y,b.x-a.x),v:0,steer:0,health:100,progress:0,maxProgress:0,collisions:0};sessionTime=0;prepLeft=0;caught=false;winState=false;distance=length-3;crashFlash=0;lastCrash=-20;aiLast='';aiWhen=-100;paused=false;gameEnd=false;remoteState=null}
function pad(){try{return Array.from(navigator.getGamepads?navigator.getGamepads():[]).find(function(x){return x&&x.connected})}catch(e){return null}}
function input(){var gp=pad();var l=(keys.a||keys.arrowleft?1:0),r=(keys.d||keys.arrowright?1:0);var steer=r-l,gas=keys.w||keys.arrowup?1:0,brake=keys.s||keys.arrowdown?1:0;if(gp){var val=gp.axes[0]||0;if(Math.abs(val)>.13)steer=val;var button=function(i){return gp.buttons[i]?Math.max(gp.buttons[i].value,gp.buttons[i].pressed?1:0):0};gas=Math.max(gas,button(7),button(0));brake=Math.max(brake,button(6),button(1));if(button(14))steer=-1;if(button(15))steer=1;var start=button(9)>0,x=button(2)>0;if(start&&!gamepadPrev.start&&mode==='race')togglePause();if(x&&!gamepadPrev.x&&mode==='race'&&role==='solo')startRace('solo',stage);gamepadPrev={start:start,x:x}}return {steer:steer,gas:gas,brake:brake}}
function initSound(){try{if(!audioCtx){audioCtx=new (window.AudioContext||window.webkitAudioContext)();osc=audioCtx.createOscillator();engineGain=audioCtx.createGain();osc.type='triangle';osc.frequency.value=40;engineGain.gain.value=0;osc.connect(engineGain).connect(audioCtx.destination);osc.start()}if(audioCtx.state==='suspended')audioCtx.resume().catch(function(){})}catch(e){}}
function soundCrash(){if(!audioCtx)return;try{var o=audioCtx.createOscillator(),g=audioCtx.createGain();o.type='square';o.frequency.setValueAtTime(95,audioCtx.currentTime);o.frequency.exponentialRampToValueAtTime(32,audioCtx.currentTime+.18);g.gain.setValueAtTime(.12,audioCtx.currentTime);g.gain.exponentialRampToValueAtTime(.001,audioCtx.currentTime+.2);o.connect(g).connect(audioCtx.destination);o.start();o.stop(audioCtx.currentTime+.21)}catch(e){}}
function speak(s){if(role!=='solo'||voiceMute||!('speechSynthesis'in window))return;try{window.speechSynthesis.cancel();var u=new SpeechSynthesisUtterance(s);u.lang='en-US';u.rate=1.15;window.speechSynthesis.speak(u)}catch(e){}}
function think(){var cue=guidance(car),key=cue.split(' in ')[0],near=Math.hypot(nodes[Math.min(nodes.length-1,Math.floor(car.gate/2)+1)].x-car.x,nodes[Math.min(nodes.length-1,Math.floor(car.gate/2)+1)].y-car.y)<25,tag=key+Math.floor(car.gate/2)+near;if(tag!==aiLast&&sessionTime-aiWhen>1.3){aiLast=tag;aiWhen=sessionTime;speak(cue.replace(' m',' meters'))}}
function threatAt(t){var elapsed=Math.max(0,t-2),speed=(length+45)/(track.limit-2),surge=track.theme==="bridge"?2.8:track.theme==="city"?4.2:track.theme==="desert"?3.2:5.2;return -45+elapsed*speed+surge*(1-Math.cos(elapsed*.58));}
function step(dt,control){if(paused||gameEnd||prepLeft>0)return;sessionTime+=dt;var c=car;var oldv=c.v;var target=control.steer;c.steer+=(target-c.steer)*Math.min(1,dt*7);var accel=control.gas*6.6;if(control.brake){if(c.v>0.45)accel-=control.brake*12.5;else accel-=control.brake*4.6}if(!control.gas&&!control.brake)accel-=Math.sign(c.v)*(1.6+Math.abs(c.v)*.12);else accel-=c.v*.17;c.v=clamp(c.v+accel*dt,-5.5,19.5);if(!control.gas&&!control.brake&&Math.abs(c.v)<.12)c.v=0;if(oldv>0&&c.v<0&&control.brake)c.v=0;var steerAngle=c.steer*.68/(1+Math.abs(c.v)*.047),desiredYaw=clamp(c.v*Math.tan(steerAngle)/2.65,-1.55,1.55);c.yaw+=(desiredYaw-c.yaw)*Math.min(1,dt*8*track.grip);c.angle=wrap(c.angle+c.yaw*dt);var drift=c.v*c.yaw*.075*(2-track.grip);c.lateral+=(drift-c.lateral)*Math.min(1,dt*5);var dx=(Math.cos(c.angle)*c.v+Math.sin(c.angle)*c.lateral)*dt,dy=(Math.sin(c.angle)*c.v-Math.cos(c.angle)*c.lateral)*dt;if(moving(sessionTime).some(o=>o.type==='walker'&&Math.hypot(o.x-c.x-dx,o.y-c.y-dy)<2.1)){c.v=0;dx=0;dy=0}if(!carBlocked(c.x+dx,c.y+dy)){c.x+=dx;c.y+=dy}else{var slide=false;if(!carBlocked(c.x+dx,c.y)){c.x+=dx;slide=true}if(!carBlocked(c.x,c.y+dy)){c.y+=dy;slide=true}if(sessionTime-lastCrash>.64&&Math.abs(c.v)>1.2){lastCrash=sessionTime;c.collisions++;c.health=Math.max(0,c.health-Math.min(14,2+Math.abs(c.v)*.57));crashFlash=1;soundCrash()}c.v*=slide?.35:-.12;c.yaw*=.5;c.lateral*=.25}advance(c);
distance=length-c.progress;crashFlash=Math.max(0,crashFlash-dt*2.8);if(role==='solo')think();if(threatAt(sessionTime)>=c.progress-1){caught=true;finish(false);return}if(c.gate===gates.length){finish(c.checkpoint===3&&c.health>=track.minHealth&&(track.maxBumps===null||c.collisions<=track.maxBumps));return}if(sessionTime>=track.limit||c.health<=0||(track.maxBumps!==null&&c.collisions>track.maxBumps)||c.health<track.minHealth){finish(false);return}}
function updateHud(){if(!car)return;$('stagelabel').textContent='DRIVER';$('speed').textContent=Math.round(Math.abs(car.v)*3.6);$('time').textContent=clock(track.limit-sessionTime);$('remaining').textContent=Math.round(Math.max(0,distance))+' M TO FINISH';$('progress').style.width=(car.maxProgress/length*100)+'%';$('remaining').textContent=car.checkpoint+'/3 CHECKPOINTS · '+Math.round(Math.max(0,distance))+' M';$('health').style.width=car.health+'%';$('health').style.background=car.health<35?'#ff936e':'#d6fa49';$('carstatus').textContent=car.health<35?'CAR CRITICAL':'CAR CONDITION';$('hint').textContent=pad()?'Controller · left stick / RT / LT':'WASD / Arrows · R restart · Esc pause'}
function clock(s){s=Math.max(0,Math.ceil(s));return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')}

function drawSky(horizon,angle){var grad=wctx.createLinearGradient(0,0,0,horizon+10);grad.addColorStop(0,'#2d465b');grad.addColorStop(.67,track.sky);grad.addColorStop(1,'#d2cdaf');wctx.fillStyle=grad;wctx.fillRect(0,0,w,horizon+10);var sunX=w/2+Math.tan(wrap(-1.2-angle))*w*.63;wctx.fillStyle='#fbdeb07a';wctx.beginPath();wctx.arc(clamp(sunX,-40,w+40),horizon*.27,14,0,TAU);wctx.fill();for(var l=0;l<3;l++){wctx.beginPath();wctx.moveTo(0,horizon+4);for(var x=0;x<=w+4;x+=4){var t=angle+Math.atan((2*x/w-1)*.79),y=horizon-12-l*7-(Math.sin(t*1.7+l*2)*.5+.5)*(23+l*8)-(Math.sin(t*3.9+l)*.5+.5)*12;wctx.lineTo(x,y)}wctx.lineTo(w,horizon+4);wctx.closePath();wctx.fillStyle=(track.theme==='snow'?['#7992ad','#a4bcd1','#e5f1f4']:track.theme==='desert'?['#a5724b','#c19761','#ddba81']:track.theme==='forest'?['#355f49','#416b53','#578069']:track.theme==='city'?['#37415d','#4e5672','#707898']:['#48738a','#6390a2','#83a7b3'])[l];wctx.fill()}}

function seeded(k){return ((Math.sin(k*91.73+stage*73.61)*43758.5453)%1+1)%1}
function terrainMap(cw,ch,scale,ox,oy){
 var tc=document.createElement('canvas');tc.width=cw;tc.height=ch;var c=tc.getContext('2d'),theme=track.theme,base={coast:'#cbbb87',bridge:'#315c74',city:'#5e6564',snow:'#c6dbe1',desert:'#b58b52',forest:'#426a48',volcano:'#494042',tornado:'#899267',canyon:'#9e7757',flood:'#407b87'}[theme];c.fillStyle=base;c.fillRect(0,0,cw,ch);
 var X=function(x){return ox+x*scale},Y=function(y){return oy+y*scale};
 if(theme==='coast'||theme==='flood'){c.beginPath();c.moveTo(0,ch);for(var i=0;i<grid;i+=2)c.lineTo(X(i*TILE),Y(coast[i]));c.lineTo(cw,ch);c.closePath();c.strokeStyle='#eccf99';c.lineWidth=24*scale;c.stroke();c.fillStyle='#2786a4';c.fill()}
 for(var path of branches){c.beginPath();path.forEach((p,i)=>i?c.lineTo(X(p.x),Y(p.y)):c.moveTo(X(p.x),Y(p.y)));c.strokeStyle='#384b52';c.lineWidth=Math.max(3,roadHalf*2*scale);c.stroke()}
 for(var o of props){var x=X(o.x),y=Y(o.y),r=Math.max(1.4,o.r*scale);c.fillStyle=o.type==='house'?'#d88657':o.type==='rock'?'#716664':'#235747';if(o.type==='house')c.fillRect(x-r,y-r,r*2,r*2);else{c.beginPath();c.arc(x,y,r,0,TAU);c.fill()}
 
}return tc;
}
function chaseCar(cv,s){var c=cv.getContext('2d'),x=cv.width/2,y=cv.height*.76;c.save();c.translate(x,y);c.fillStyle='rgba(0,0,0,.45)';c.beginPath();c.ellipse(0,53,78,18,0,0,TAU);c.fill();c.fillStyle='#111820';c.fillRect(-62,-7,19,54);c.fillRect(43,-7,19,54);c.fillStyle='#c2d94c';c.beginPath();c.moveTo(-39,-66);c.lineTo(39,-66);c.lineTo(55,38);c.lineTo(-55,38);c.closePath();c.fill();c.fillStyle='#1a2a36';c.beginPath();c.moveTo(-32,-55);c.lineTo(32,-55);c.lineTo(39,-22);c.lineTo(-39,-22);c.closePath();c.fill();c.fillStyle='#829731';c.fillRect(-47,4,94,27);c.fillStyle='#fb6654';c.fillRect(-42,13,20,9);c.fillRect(22,13,20,9);c.fillStyle='#152128';c.fillRect(-46,33,92,10);c.restore()}

function disasterFront(fp,front,s,X,Y){
 if(front<0)return;var a=atDistance(Math.max(0,front-4)),b=atDistance(Math.min(length,front+4)),angle=Math.atan2(b.y-a.y,b.x-a.x),theme=track.theme;
 mx.save();mx.translate(X(fp.x),Y(fp.y));mx.rotate(angle);mx.shadowColor=track.hazardColor;mx.shadowBlur=10;
 var width=25;
 if(theme==='coast'||theme==='flood'){for(var i=0;i<3;i++){mx.strokeStyle=['#0e6a9c','#62dcf5','#e9fcff'][i];mx.lineWidth=5;mx.beginPath();for(var y=-width;y<=width;y+=2){var x=-i*4+Math.sin(y*.23+s.elapsed*7)*3;if(y===-width)mx.moveTo(x,y);else mx.lineTo(x,y)}mx.stroke()}}
 else if(theme==='tornado'){mx.strokeStyle='#e6e5d5';mx.lineWidth=3;for(var i=0;i<5;i++){mx.beginPath();mx.ellipse(-5-i*3,0,5+i*3,4+i*4,s.elapsed*2+i*.5,0,TAU);mx.stroke()}}
 else if(theme==='forest'||theme==='volcano'){for(var i=0;i<15;i++){var y=-25+seeded(i+90)*50,x=-3-seeded(i+15)*20;mx.fillStyle=i%2?'#ff8b32':'#ef3b2d';mx.beginPath();mx.moveTo(x-5,y+4);mx.lineTo(x+Math.sin(s.elapsed*7+i)*4,y-8);mx.lineTo(x+6,y+4);mx.closePath();mx.fill()}}
 else if(theme==='canyon'){for(var i=0;i<12;i++){var y=-25+seeded(i+90)*50,x=-seeded(i+25)*20;mx.fillStyle=i%2?'#b9875f':'#e5bd83';mx.fillRect(x,y,6,7)}}
 else if(theme==='bridge'){mx.fillStyle='#17222c';mx.fillRect(-14,-width,18,width*2);mx.strokeStyle='#ff9870';mx.lineWidth=3;mx.beginPath();mx.moveTo(2,-width);mx.lineTo(-5,-9);mx.lineTo(5,3);mx.lineTo(-4,14);mx.lineTo(2,width);mx.stroke()}
 else if(theme==='city'){mx.strokeStyle='#ffb35d';mx.lineWidth=4;mx.beginPath();mx.moveTo(-3,-width);mx.lineTo(4,-10);mx.lineTo(-6,0);mx.lineTo(5,10);mx.lineTo(-4,width);mx.stroke();for(var i=0;i<9;i++){mx.fillStyle='#d7b08c';mx.fillRect(-10-seeded(i)*18,-25+seeded(i+8)*50,4,5)}}
 else {for(var i=0;i<22;i++){var y=-width+seeded(i+90)*width*2,x=-4-seeded(i+30)*19+Math.sin(s.elapsed*5+i)*3;mx.fillStyle=theme==='snow'?'rgba(237,250,255,.72)':'rgba(238,169,77,.72)';mx.beginPath();mx.arc(x,y,4+seeded(i+70)*6,0,TAU);mx.fill()}}
 mx.restore();
}
function drawMap(s){if(!s)return;navigatorView(s);var cw=map.width,ch=map.height,pad=57,scale=Math.min((cw-pad*2)/extent,(ch-pad*2)/extent),ox=(cw-extent*scale)/2,oy=(ch-extent*scale)/2;var X=function(x){return ox+x*scale},Y=function(y){return oy+y*scale};if(!terrain)terrain=terrainMap(cw,ch,scale,ox,oy);mx.drawImage(terrain,0,0);mx.strokeStyle='rgba(32,49,53,.16)';mx.lineWidth=1;for(var i=0;i<cw;i+=34){mx.beginPath();mx.moveTo(i,0);mx.lineTo(i,ch);mx.stroke()}for(var j=0;j<ch;j+=34){mx.beginPath();mx.moveTo(0,j);mx.lineTo(cw,j);mx.stroke()}function path(){mx.beginPath();route.forEach(function(p,k){if(k===0)mx.moveTo(X(p.x),Y(p.y));else mx.lineTo(X(p.x),Y(p.y))})}mx.lineCap='round';mx.lineJoin='round';path();mx.strokeStyle=track.theme==='bridge'?'#e0cb9c':'#17272f';mx.lineWidth=roadHalf*2*scale+5;mx.stroke();path();mx.strokeStyle='#2e3c40';mx.lineWidth=roadHalf*2*scale;mx.stroke();path();mx.strokeStyle='#ccfa65';mx.lineWidth=3;mx.setLineDash([7,4]);mx.stroke();mx.setLineDash([]);mx.beginPath();for(var t=0;t<route.length;t++){var p=route[t];if(p.s>s.progress)break;if(t===0)mx.moveTo(X(p.x),Y(p.y));else mx.lineTo(X(p.x),Y(p.y))}mx.strokeStyle='#5d8c41';mx.lineWidth=3;mx.stroke();
var active=gates[s.gate||0];if(active){mx.strokeStyle='#fff';mx.lineWidth=2;mx.beginPath();mx.arc(X(active.x),Y(active.y),9,0,TAU);mx.stroke()}var front=Number.isFinite(s.threat)?s.threat:threatAt(s.elapsed),fp=atDistance(Math.max(0,front)),gap=Math.max(0,s.progress-front);
if(front>=0){mx.beginPath();for(var z=0;z<route.length&&route[z].s<=front;z++){var rp=route[z];if(z===0)mx.moveTo(X(rp.x),Y(rp.y));else mx.lineTo(X(rp.x),Y(rp.y));}mx.strokeStyle=track.theme==='coast'?'#187faec9':track.theme==='snow'?'#e7f4f5d9':track.theme==='desert'?'#c77f38c9':track.theme==='bridge'?'#18202ade':track.theme==='forest'||track.theme==='volcano'?'#df4d2cc9':track.theme==='flood'?'#226f9fc9':track.theme==='tornado'?'#d9d9c6b9':'#7a473cbe';mx.lineWidth=roadHalf*2*scale+6;mx.stroke();}
for(var actor of moving(s.elapsed)){mx.fillStyle=actor.type==='auto'?'#ff885a':'#ffecc5';mx.fillRect(X(actor.x)-2,Y(actor.y)-2,4,4)}disasterFront(fp,front,s,X,Y);mx.fillStyle='#101a22';mx.fillRect(X(fp.x)-55,Y(fp.y)-41,110,19);mx.fillStyle='#fff2da';mx.font='bold 11px Arial';mx.textAlign='center';mx.fillText(front<0?'APPROACHING':track.hazard.toUpperCase(),X(fp.x),Y(fp.y)-27);for(var oi=0;oi<obstacles.length;oi++){var o=obstacles[oi];if(o.s<front)continue;mx.save();mx.translate(X(o.x),Y(o.y));mx.rotate(o.angle);mx.fillStyle=s.elapsed>=o.at?'#ffb24e':'#d2c4a380';mx.strokeStyle='#272019';mx.lineWidth=1.5;mx.fillRect(-5,-4,10,8);mx.strokeRect(-5,-4,10,8);mx.restore();}
for(var k=1;k<=3;k++){var cp=gates[Math.ceil(gates.length*k/4)-1];mx.fillStyle=k<=(s.checkpoint||0)?'#d6fa49':'#67c7d9';mx.beginPath();mx.arc(X(cp.x),Y(cp.y),7,0,TAU);mx.fill();mx.fillStyle='#101a22';mx.font='bold 10px Arial';mx.textAlign='center';mx.fillText(k,X(cp.x),Y(cp.y)+3)}for(var ds=40;ds<length-35;ds+=60){var aa=atDistance(ds),bb=atDistance(ds+5);mx.save();mx.translate(X(aa.x),Y(aa.y));mx.rotate(Math.atan2(bb.y-aa.y,bb.x-aa.x));mx.strokeStyle='#9bbcaf';mx.lineWidth=2;mx.beginPath();mx.moveTo(-5,-4);mx.lineTo(2,0);mx.lineTo(-5,4);mx.stroke();mx.restore()}var end=route[route.length-1],start=route[0];mx.font='bold 13px Arial';mx.fillStyle='#d6fa49';mx.textAlign='center';mx.fillText('START',X(start.x),Y(start.y)+24);mx.save();mx.shadowColor='#7cf1bf';mx.shadowBlur=15;mx.fillStyle='#7cf1bf';mx.beginPath();mx.arc(X(end.x),Y(end.y),10,0,TAU);mx.fill();mx.restore();mx.fillStyle='#a6ffda';mx.fillText('SAFE ZONE ⚑',X(end.x),Y(end.y)-20);mx.save();mx.translate(X(s.x),Y(s.y));mx.rotate(s.angle);mx.shadowColor='#c7ff45';mx.shadowBlur=18;mx.fillStyle='#d6fa49';mx.beginPath();mx.moveTo(14,0);mx.lineTo(-9,8);mx.lineTo(-4,0);mx.lineTo(-9,-8);mx.closePath();mx.fill();mx.restore();$('navstage').textContent='Mission '+(stage+1)+' · '+track.name;$('navmission').textContent=mission(track)+' · '+(s.checkpoint||0)+'/3 checks · '+Math.round(s.health)+'% condition · '+(s.collisions||0)+' bumps';$('navspeed').textContent=Math.round(Math.abs(s.v)*3.6)+' units';$('navdistance').textContent=Math.round(Math.max(0,length-s.progress))+' m';$('navtime').textContent=s.prep>0?Math.ceil(s.prep)+'s prep':clock(track.limit-s.elapsed);$('hazardname').textContent=track.hazard.toUpperCase();$('threatgap').textContent=s.caught?'CAUGHT':Math.round(gap)+' m behind · '+Math.ceil(gap/Math.max(1,(length+45)/(track.limit-2)))+'s if stopped';var call=guidance(s);
$('navmission').textContent=call+' · '+(s.checkpoint||0)+'/3 checks · '+Math.round(s.health)+'% condition';var nextBlock=obstacles.find(function(o){return o.s>s.progress+2&&o.s< s.progress+45&&s.elapsed>=o.at});$('hazardstory').textContent=track.story+(nextBlock?' · BLOCKED '+(nextBlock.side>0?'RIGHT':'LEFT')+' LANE in '+Math.round(nextBlock.s-s.progress)+' m. Guide '+(nextBlock.side>0?'left':'right')+'.':'');$('threatbar').style.width=(100-clamp(gap/100*100,0,100))+'%';$('navigator').classList.toggle('navprep',s.prep>0);
if(seat===2&&!s.finished){$('navmission').textContent+=' · '+(s.health<track.minHealth+15?'Protect the car':'Watch mission condition')} $('navstatus').textContent=s.finished?(s.win?'SAFE ZONE REACHED! Your team won.':s.caught?'The threat caught up. Try again.':'Stage ended. Try again.'):(s.prep>0?'Study the route now. Round starts in '+Math.ceil(s.prep)+' seconds.':s.paused?'Driver paused.':gap<25?'Threat closing in! Guide your teammate to the safe zone.':'Online map · guide your teammate.');}
function startRace(who,n){hide('nextstage');role=who;mode='race';var old=lastRounds[n];do{roundSeed=(roundSeed+1+Math.floor(Math.random()*1000000))>>>0;buildTrack(n)}while(old&&(old.route===signature||old.end===nodes.at(-1).id));lastRounds[n]={route:signature,end:nodes.at(-1).id};resetCar();prepLeft=who==='host'?20:3;show('driverprep');$('driverprep').firstElementChild.textContent=who==='host'?'Waiting for navigator':'Get ready';displayOnly('hud');$('hud').classList.toggle('solo',who==='solo');hide('cue');$('mute').classList.remove('hidden');$('mute').textContent=who==='solo'?'AI voice on':(voiceMute?'Mic off':'Mic on');initSound();if(who==='solo')speak('Get ready.');updateHud();}
function showModal(eyebrow,title,body){show('modal');$('modaleyebrow').textContent=eyebrow;$('modaltitle').textContent=title;$('modaltext').textContent=body}
function togglePause(){if(mode!=='race'||gameEnd)return;paused=!paused;if(paused){hide('nextstage');if(window.speechSynthesis)window.speechSynthesis.cancel();showModal('BLIND DRIVE PAUSED','Paused','Resume the stage when you are ready.');show('resume');$('retry').classList.toggle('hidden',role!=='solo')}else hide('modal')}
function finish(win){gameEnd=true;winState=win;paused=true;if(window.speechSynthesis)window.speechSynthesis.cancel();if(role==='solo')speak(win?'Mission complete!':'Mission failed. Try again.');if(win){recordWin(stage,sessionTime);var rank=sessionTime<track.limit*.52?'GOLD':sessionTime<track.limit*.8?'SILVER':'BRONZE';showModal(rank+' / MISSION COMPLETE',stage===tracks.length-1?'CAMPAIGN COMPLETE!':'MISSION CLEARED!',sessionTime.toFixed(1)+' seconds · '+Math.round(car.health)+'% condition · '+car.collisions+' bumps'+(stage<tracks.length-1?' · Next mission unlocked!':''));if(stage<tracks.length-1)show('nextstage')}else{hide('nextstage');showModal('MISSION FAILED',caught?track.hazard.toUpperCase()+' CAUGHT UP':car.health<=0?'ROVER DISABLED':sessionTime>=track.limit?'TIME IS UP':'OBJECTIVE NOT MET',(caught?'The threat reached the rover. Try the route again together.':mission(track)+' · '+car.checkpoint+'/3 checkpoints passed.'))}hide('resume');show('retry');sendState()}
function sendState(){if(!car)return;var msg=JSON.stringify({type:'state',gate:car.gate,seed:roundSeed,stage:stage,x:car.x,y:car.y,angle:car.angle,v:car.v,progress:car.progress,health:car.health,elapsed:sessionTime,prep:prepLeft,threat:threatAt(sessionTime),caught:caught,paused:paused,finished:gameEnd,win:winState,checkpoint:car.checkpoint,collisions:car.collisions});relayState=JSON.parse(msg)}
function loop(now){var dt=Math.min(.20,Math.max(0,(now-lastFrame)/1000||0));lastFrame=now;var gp=pad();$('padstate').textContent=gp?'● CONTROLLER CONNECTED · '+gp.id.split('(')[0].slice(0,34):'Connect your controller and press any button.';$('padstate').classList.toggle('gpad',!!gp);if(mode==='race'){var control=input();if(!paused&&!gameEnd){if(prepLeft>0){prepLeft=Math.max(0,prepLeft-dt);if(prepLeft===0){hide('driverprep');if(role==='solo')speak('Go!');}}for(var left=dt;left>0&&!paused&&!gameEnd;){var tick=Math.min(left,1/60);step(tick,control);left-=tick}updateHud()}if(role==='host'&&now-netLast>85){netLast=now;sendState()}}else if(mode==='home'&&gp){var pressing=!!(gp.buttons[0]&&gp.buttons[0].pressed);if(pressing&&!gamepadPrev.home){startRace('solo',Number($('stage').value))}gamepadPrev.home=pressing}if(engineGain&&audioCtx){engineGain.gain.setTargetAtTime(mode==='race'&&!paused?.025+Math.abs(car.v)*.003:0,audioCtx.currentTime,.12);osc.frequency.setTargetAtTime(46+Math.abs(car.v)*5+Math.abs(car.steer)*5,audioCtx.currentTime,.13)}if(mode!=='navigate')render();requestAnimationFrame(loop)}
function lobby(which){disconnect();mode='lobby';role=which;displayOnly('lobby');$('hostpanel').classList.toggle('hidden',which!=='host');$('joinpanel').classList.toggle('hidden',which!=='guest');hide('codearea');show('create');$('create').disabled=false;$('connect').disabled=false;status('');$('roominput').value=''}
function status(msg,err){$('lobbystatus').textContent=msg;$('lobbystatus').classList.toggle('error',!!err)}
async function apiCall(action,p){if(location.protocol==='file:')throw Error('Open the deployed HTTPS game URL to play multiplayer.');var r=await fetch('/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p),signal:AbortSignal.timeout(8000)});var data=await r.json();if(!r.ok)throw Error(data.error||'Room server unavailable.');return data}
function disconnect(){roomGeneration++;if(relayTimer)clearTimeout(relayTimer);relayTimer=null;relayState=null;relayCue=null;cueSeen={};relayGood=0;relayRunning=false;clearTimeout(cueHide);$('hostvoice').textContent='';if(roomTimer)clearTimeout(roomTimer);roomTimer=null;if(relayCapture){relayCapture.onaudioprocess=null;relayCapture.disconnect();relayCapture=null}if(relayCaptureSource){relayCaptureSource.disconnect();relayCaptureSource=null}if(relayCaptureGain){relayCaptureGain.disconnect();relayCaptureGain=null}relayPending=[];relayMembers=[];relayVoice=null;if(room&&room.relay)apiCall('relay-leave',{code:room.code,host:room.host,guest:room.guest}).catch(function(){});else if(room&&room.host)apiCall('close',{code:room.code,host:room.host}).catch(function(){});else if(room&&room.guest)apiCall('release',{code:room.code,guest:room.guest}).catch(function(){});room=null;channels.forEach(function(ch){if(ch){ch.onclose=null;ch.onopen=null;ch.close()}});channels=[];channel=null;peers.forEach(function(pc){if(pc){pc.onconnectionstatechange=null;pc.close()}});peers=[];peer=null;voiceNodes.forEach(function(n){if(n.audio)n.audio.remove()});voiceNodes=[];if(voiceContext){voiceContext.close().catch(function(){});voiceContext=null}if(localStream)localStream.getTracks().forEach(function(t){t.stop()});localStream=null;$('remote').srcObject=null;voiceMute=false;remoteState=null;guestLastWin='';seat=-1}
function home(){hide('driverprep');disconnect();if(window.speechSynthesis)window.speechSynthesis.cancel();mode='home';role=null;paused=false;gameEnd=false;buildTrack(Number($('stage').value));resetCar();displayOnly('home');$('hud').classList.remove('solo')}
async function getMic(){try{if(navigator.mediaDevices&&navigator.mediaDevices.getUserMedia)localStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false})}catch(e){localStream=null}if(mode!=='lobby'){if(localStream)localStream.getTracks().forEach(function(t){t.stop()});localStream=null;throw Error('Room cancelled.')}voiceMute=!localStream;try{if(localStream){voiceContext=new (window.AudioContext||window.webkitAudioContext)();await voiceContext.resume()}}catch(e){voiceContext=null}}
function showRelayCue(c){var arrows={LEFT:'←',RIGHT:'→',STRAIGHT:'↑',BRAKE:'!',STOP:'■',REVERSE:'↓'};$('cuearrow').textContent=arrows[c.label];$('cuetext').textContent='NAVIGATOR '+(c.slot+1)+' · '+c.label;show('cue');clearTimeout(cueHide);cueHide=setTimeout(function(){if(role==='host')hide('cue')},2200)}
document.querySelectorAll('[data-cue]').forEach(function(b){b.onclick=function(){relayCue={label:b.dataset.cue,id:Date.now()*100+(++cueSeq%100)};$('voiceavailability').textContent='Sent '+b.dataset.cue;}});
var relayKeys=null,relayPublic='',relayMembers=[],relayState=null,relayPending=[],relaySequence=0,relayVoice=null,relaySeen={},relaySchedule={},relayCapture=null,relayCaptureSource=null,relayCaptureGain=null,relayCache={},relayLastSuccess=0,relayWasPaused=false;
function relayB64(bytes){var result='';for(var i=0;i<bytes.length;i+=4096)result+=String.fromCharCode.apply(null,bytes.subarray(i,i+4096));return btoa(result)}
function relayBytes(value){return Uint8Array.from(atob(value),function(x){return x.charCodeAt(0)})}
async function relayInit(){
  relayKeys=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveKey']);
  relayPublic=relayB64(new Uint8Array(await crypto.subtle.exportKey('raw',relayKeys.publicKey)));
  await getMic();if(!voiceContext)try{voiceContext=new (window.AudioContext||window.webkitAudioContext)();await voiceContext.resume()}catch(e){voiceContext=null}
  relayPending=[];relaySequence=0;relayState=null;relayVoice=null;relaySeen={};relaySchedule={};relayCache={};relayMembers=[];relayLastSuccess=Date.now();relayWasPaused=false;
  if(!voiceContext||!localStream)return;
  var source=voiceContext.createMediaStreamSource(localStream),capture=voiceContext.createScriptProcessor(2048,1,1),silent=voiceContext.createGain(),acc=0;
  silent.gain.value=0;source.connect(capture);capture.connect(silent);silent.connect(voiceContext.destination);
  relayCaptureSource=source;relayCapture=capture;relayCaptureGain=silent;
  capture.onaudioprocess=function(event){
    if(voiceMute||!room||!relayMembers.some(function(m){return m&&m.slot!==seat})){relayPending=[];return}
    var input=event.inputBuffer.getChannelData(0),rate=event.inputBuffer.sampleRate;
    for(var i=0;i<input.length;i++){acc+=8000;if(acc>=rate){acc-=rate;relayPending.push(Math.round(Math.max(-1,Math.min(1,input[i]))*32767))}}
    if(relayPending.length>4800)relayPending.splice(0,relayPending.length-4800)
  };
}
async function relayKey(pub){
  if(!relayCache[pub])relayCache[pub]=(async function(){
    var peerKey=await crypto.subtle.importKey('raw',relayBytes(pub),{name:'ECDH',namedCurve:'P-256'},false,[]);
    return crypto.subtle.deriveKey({name:'ECDH',public:peerKey},relayKeys.privateKey,{name:'AES-GCM',length:128},false,['encrypt','decrypt']);
  })();
  return relayCache[pub];
}
async function relayEncode(){
  if(!relayPending.length||voiceMute)return null;
  var samples=new Int16Array(relayPending.splice(0)),bytes=new Uint8Array(samples.buffer),targets={};
  await Promise.all(relayMembers.filter(function(m){return m&&m.slot!==seat}).map(async function(m){
    try{var key=await relayKey(m.pub),iv=crypto.getRandomValues(new Uint8Array(12)),cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv:iv},key,bytes);targets[m.slot]={iv:relayB64(iv),data:relayB64(new Uint8Array(cipher))}}catch(e){}
  }));
  return {seq:++relaySequence,targets:targets};
}
async function relayListen(m){
  var item=m.voice&&m.voice.targets&&m.voice.targets[seat];
  if(!item||!voiceContext||!Number.isInteger(m.voice.seq)||relaySeen[m.pub]>=m.voice.seq)return;
  relaySeen[m.pub]=m.voice.seq;
  try{
    var ctx=voiceContext,key=await relayKey(m.pub),plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:relayBytes(item.iv)},key,relayBytes(item.data));
    if(ctx!==voiceContext||ctx.state==='closed')return;
    var samples=new Int16Array(plain);if(!samples.length||samples.length>4800)return;
    var b=ctx.createBuffer(1,samples.length,8000),out=b.getChannelData(0);
    for(var i=0;i<samples.length;i++)out[i]=samples[i]/32768;
    var src=ctx.createBufferSource();src.buffer=b;src.connect(ctx.destination);
    var t=relaySchedule[m.pub]||0;
    if(t<ctx.currentTime||t>ctx.currentTime+.9)t=ctx.currentTime+.055;
    src.start(t);relaySchedule[m.pub]=t+b.duration;
  }catch(e){}
}
function voiceStatus(){var connected=relayMembers.some(function(m){return m&&m.slot!==seat});var text=voiceMute?'Mic off · direction buttons available':connected?'Encrypted relay voice ready':'Waiting for teammates';$('hostvoice').textContent=role==='host'?text:'';$('voiceavailability').textContent=text}
function relayReceiveState(s){
  if(!s||s.type!=='state'||!Number.isInteger(s.stage)||s.stage<0||s.stage>=tracks.length||![s.x,s.y,s.angle,s.v,s.progress,s.elapsed].every(Number.isFinite))return;
  if(stage!==s.stage||roundSeed!==s.seed){roundSeed=s.seed||0;buildTrack(s.stage);guestLastWin=''}
  remoteState=s;drawMap(s);
  if(s.finished&&s.win&&guestLastWin!==String(s.stage)&&s.stage<=unlocked){guestLastWin=String(s.stage);recordWin(s.stage,s.elapsed)}
}
function relayPause(message){
  if(mode==='race'&&!gameEnd&&!paused){paused=true;relayWasPaused=true;showModal('RECONNECTING','Waiting for teammate',message);hide('resume');hide('retry');hide('nextstage')}
}
async function relayTick(gen){
  if(gen!==roomGeneration||!room||!room.relay)return;
  try{
    var next=await relayEncode();
    if(gen!==roomGeneration||!room)return;
    if(next)relayVoice={packet:next,at:Date.now()};if(voiceMute)relayVoice=null;
    var sent=relayCue;var result=await apiCall('relay-sync',{code:room.code,host:room.host,guest:room.guest,cue:sent,state:role==='host'?relayState:null,voice:relayVoice&&Date.now()-relayVoice.at<1400?relayVoice.packet:null});
    if(gen!==roomGeneration||!room)return;
    relayLastSuccess=Date.now();if(sent&&relayCue===sent)relayCue=null;
    relayMembers=result.members.filter(function(m){return m&&result.now-m.seen<5500});
    relayMembers.forEach(function(m){if(m.slot!==seat)relayListen(m);if(role==='host'&&m.cue&&cueSeen[m.slot]!==m.cue.id){cueSeen[m.slot]=m.cue.id;showRelayCue(Object.assign({slot:m.slot},m.cue))}});voiceStatus();
    if(role==='host'){
      var count=relayMembers.filter(function(m){return m.slot>=0}).length;
      $('readycount').textContent=count+'/'+teamCount+' co-drivers connected';
      if(mode==='lobby'&&count===teamCount){status('Team connected.');startRace('host',Number($('stage').value));sendState()}
      if(mode==='race'&&count<teamCount)relayPause('Your private room is still open. Reconnecting…');
      if(mode==='race'&&count===teamCount&&relayWasPaused){relayWasPaused=false;paused=false;hide('modal')}
    }else{
      var driver=relayMembers.find(function(m){return m.slot===-1});
      if(driver){if(mode==='lobby'){mode='navigate';displayOnly('navigator');$('navstatus').textContent='Waiting for the full team…';$('navmute').textContent=voiceMute?'Mic off':'Mic on';document.querySelector('#navigator .brand').textContent=['ROUTE NAVIGATOR','BEND SPOTTER','MISSION CO-DRIVER'][seat]||'CO-DRIVER'}if(driver.state)relayReceiveState(driver.state)}
      else if(mode==='navigate')$('navstatus').textContent='Reconnecting to the driver…';
    }
  }catch(e){
    if(gen!==roomGeneration||!room)return;
    if(/closed|expired|access denied/i.test(e.message)){var msg=e.message,which=role;home();lobby(which==='host'?'host':'guest');status(msg,true);return}
    if(Date.now()-relayLastSuccess>4000){if(mode==='lobby')status('Network interrupted. Retrying automatically…');if(mode==='navigate')$('navstatus').textContent='Reconnecting to the driver…';if(role==='host')relayPause('Connection interrupted. Reconnecting automatically…')}
  }
  if(gen===roomGeneration&&room)roomTimer=setTimeout(function(){relayTick(gen)},160)
}
async function createRoom(){
  if(mode!=='lobby'||role!=='host')return;
  var gen=++roomGeneration;$('create').disabled=true;status('Requesting microphone permission…');
  try{
    await relayInit();if(gen!==roomGeneration)return;
    teamCount=Number($('teamsize').value);seat=-1;
    var info=await apiCall('relay-create',{max:teamCount,pub:relayPublic});
    if(gen!==roomGeneration){apiCall('relay-leave',{code:info.code,host:info.host}).catch(function(){});return}
    room=Object.assign({relay:true},info);$('code').textContent=room.code;hide('create');show('codearea');$('readycount').textContent='0/'+teamCount+' co-drivers connected';
    status('Share the code only with your team. Internet relay ready.');relayTick(gen)
  }catch(e){if(gen!==roomGeneration)return;disconnect();status(e.message||'Unable to create room.',true);$('create').disabled=false;show('create')}
}
async function joinRoom(){
  if(mode!=='lobby'||role!=='guest')return;
  var code=$('roominput').value.trim().toUpperCase().replace(/[^A-Z0-9]/g,'');
  if(code.length!==9){status('Enter the 9-character room code.',true);return}
  var gen=++roomGeneration;$('connect').disabled=true;status('Requesting microphone permission…');
  try{
    await relayInit();if(gen!==roomGeneration)return;
    var info=await apiCall('relay-join',{code:code,pub:relayPublic});
    if(gen!==roomGeneration){apiCall('relay-leave',{code:code,guest:info.guest}).catch(function(){});return}
    room=Object.assign({relay:true},info);seat=info.slot;teamCount=info.max;status('Connecting through internet relay…');relayTick(gen)
  }catch(e){if(gen!==roomGeneration)return;disconnect();status(e.message||'Unable to join.',true);$('connect').disabled=false}
}
function toggleMute(){if(role!=='solo'&&!localStream){voiceMute=true;voiceStatus();return}voiceMute=!voiceMute;if(role==='solo'){if(voiceMute&&window.speechSynthesis)window.speechSynthesis.cancel();$('mute').textContent=voiceMute?'AI voice off':'AI voice on'}else{if(localStream)localStream.getAudioTracks().forEach(function(t){t.enabled=!voiceMute});$('mute').textContent=$('navmute').textContent=voiceMute?'Mic off':'Mic on'}}
$('solo').onclick=function(){disconnect();voiceMute=false;startRace('solo',Number($('stage').value))};$('stage').onchange=function(){buildTrack(Number(this.value));resetCar();$('missioninfo').textContent=mission(track)+' · '+Object.keys(completed).length+'/'+tracks.length+' completed'};$('host').onclick=function(){lobby('host')};$('join').onclick=function(){lobby('guest')};$('create').onclick=createRoom;$('connect').onclick=joinRoom;$('back').onclick=home;$('copycode').onclick=async function(){if(!room)return;try{await navigator.clipboard.writeText(room.code);status('Room code copied.')}catch(e){status('Copy the displayed code manually.')}};$('pause').onclick=togglePause;$('resume').onclick=togglePause;$('retry').onclick=function(){if(role==='solo'||role==='host'){var r=role;startRace(r,stage);if(r==='host')sendState()}};$('nextstage').onclick=function(){if(winState&&stage<tracks.length-1){$('stage').value=stage+1;startRace(role,stage+1);sendState()}};$('exit').onclick=home;$('navleave').onclick=home;$('mute').onclick=toggleMute;$('navmute').onclick=toggleMute;$('navcamera').onclick=function(){navThird=!navThird;this.textContent=navThird?'First person':'Third person';this.setAttribute('aria-pressed',String(navThird));$('viewlabel').textContent=navThird?'THIRD PERSON':'FIRST PERSON';if(remoteState)drawMap(remoteState)};
window.addEventListener('keydown',function(e){var k=e.key.toLowerCase();if(e.target.tagName==='INPUT'||e.target.tagName==='SELECT')return;if(['arrowup','arrowdown','arrowleft','arrowright',' '].indexOf(k)>=0&&mode==='race')e.preventDefault();keys[k]=true;if(e.repeat)return;if(k==='escape'&&mode==='race'){if(!gameEnd)togglePause()}if(k==='r'&&mode==='race'&&role==='solo'){startRace('solo',stage)}});window.addEventListener('keyup',function(e){keys[e.key.toLowerCase()]=false});window.addEventListener('blur',function(){keys={}});window.addEventListener('pagehide',disconnect);document.querySelectorAll('[data-key]').forEach(function(b){var k=b.dataset.key;b.addEventListener('pointerdown',function(e){e.preventDefault();b.setPointerCapture(e.pointerId);keys[k]=true});['pointerup','pointercancel','lostpointercapture'].forEach(function(ev){b.addEventListener(ev,function(){keys[k]=false})})});document.addEventListener('click',function(){if(voiceContext&&voiceContext.state==='suspended')voiceContext.resume().catch(function(){});voiceNodes.forEach(function(n){if(n.audio)n.audio.play().catch(function(){})})});
// Navigator map mirrors the selected stage sent by the driver; stage zero must be loaded first.
try{completed=JSON.parse(localStorage.getItem('rally-progress-v2')||'{}')||{}}catch(e){}updateUnlock();loadProgress();buildTrack(0);resetCar();requestAnimationFrame(loop);
</script></body></html>
`;
