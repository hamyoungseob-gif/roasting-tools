import {saveLogseq} from './logseq.mjs';

const inflight = new Map();
const json = (data, status = 200) => Response.json(data, {status, headers:{'cache-control':'no-store'}});
const text = value => ({rich_text:[{text:{content:String(value).slice(0,1800)}}]});
const title = value => ({title:[{text:{content:value}}]});
const number = value => ({number:value});
const format = seconds => Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0');
const first = property => property?.rich_text?.[0]?.plain_text ?? property?.rich_text?.[0]?.text?.content;
function parseLog(raw, profile) {
  const get = key => raw.match(new RegExp(`["']${key}["']\\s*:\\s*(?:"([^"\\r\\n]*)"|'([^'\\r\\n]*)')`));
  const str = key => { const match=get(key); return match?.[1] ?? match?.[2] ?? ''; };
  const array = key => raw.match(new RegExp(`["']${key}["']\\s*:\\s*\\[([^\\]]*)\\]`))?.[1].split(',').map(x=>x.trim()) ?? [];
  const nums = key => array(key).map(x=>x === '' ? NaN : Number(x));
  const scalar = key => Number(raw.match(new RegExp(`["']${key}["']\\s*:\\s*([-+]?\\d+(?:\\.\\d+)?)`))?.[1]);
  const date = str('roastisodate'), clock = str('roasttime');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(clock) || !Number.isFinite(Date.parse(date+'T'+clock+'Z'))) throw new Error('로스팅 날짜 또는 시각을 읽을 수 없습니다.');
  const time = clock.slice(0,5);
  const [charge,dry,fc,fce,sc,sce,drop] = nums('timeindex');
  const readings = nums('timex'), bt = nums('temp2');
  if (!Number.isInteger(charge) || !Number.isFinite(readings[charge])) throw new Error('투입 시점을 읽을 수 없습니다.');
  const elapsed = i => Number.isInteger(i) && i > charge && Number.isFinite(readings[i]) && readings[i] > readings[charge] ? Math.round(readings[i]-readings[charge]) : null;
  const total = elapsed(drop), firstCrack = elapsed(fc);
  if (total === null) throw new Error('노션 기록에 필요한 DROP 이벤트가 없습니다.');
  const props = {'로스팅 날짜':{date:{start:date}},'로스팅시각':text(time),DROP:text(format(total)),'총 로스팅 시간 / 종료 기준':text(format(total)+' · Artisan CHARGE → DROP'),'모드 / 레시피':text(profile)};
  for (const [key,i] of Object.entries({'드라잉 끝':dry,'드라잉타임':dry,'FC시각':fc,'FC종료':fce,'SC시작':sc,'SC종료':sce})) {
    const seconds=elapsed(i);
    if (seconds !== null && seconds <= total) props[key]=text(format(seconds));
  }
  if (firstCrack !== null && firstCrack < total) {
    props['DT(초)']=number(total-firstCrack);
    props['DTR(%)']=number(Math.round((total-firstCrack)*1000/total)/10);
  }
  if (str('mode') === 'C' || str('mode') === 'F') {
    const c = v => Math.round((str('mode')==='F' ? (v-32)*5/9 : v)*10)/10;
    if (props.FC시각 && Number.isFinite(bt[fc]) && bt[fc] !== -1) props.FC온도=number(c(bt[fc]));
    if (Number.isFinite(bt[drop]) && bt[drop] !== -1) props.배출온도=number(c(bt[drop]));
    const ambient=scalar('ambientTemp');
    if (Number.isFinite(ambient) && ambient !== 0) props.실내온도=number(c(ambient));
  }
  const [input,output,unit] = array('weight');
  const factor = {g:1,kg:1000,oz:28.349523125,lb:453.59237}[unit?.replace(/['"]/g,'').toLowerCase()];
  const gram = val => Math.round(Number(val)*factor*100)/100;
  const green=gram(input), roasted=gram(output);
  if (green > 0) props['생두 투입량(g)']=number(green);
  if (roasted > 0) props['냉각 후 원두 무게(g)']=number(roasted);
  if (green>0 && roasted>0 && roasted<=green) props['중량 감소율(%)']=number(Math.round((green-roasted)*1000/green)/10);
  if (str('beans').trim()) props.생두명=text(str('beans').trim());
  props.로스터=text(str('roastertype').trim() || 'CCR-305D');
  const batch=scalar('roastbatchnr');
  const batchLabel=Number.isSafeInteger(batch)&&batch>0 ? String(batch).padStart(2,'0') : null;
  return {date,time,batchLabel,props};
}
async function notion(key,path,method,body,version="2025-09-03") {
  for(let i=0;;i++){
 const response=await fetch('https://api.notion.com/v1'+path,{method,headers:{Authorization:'Bearer '+key,'Notion-Version':version,'Content-Type':'application/json'},body:JSON.stringify(body)});
 if(response.status===429&&i<3){const seconds=Number(response.headers.get('Retry-After'))||2;await new Promise(r=>setTimeout(r,Math.min(8,Math.max(1,seconds))*1000));continue;}
 if(!response.ok){let detail='';if(path.endsWith('/markdown')){const e=await response.json().catch(()=>({}));detail=' · Markdown 본문: '+String(e.code??'')+' '+String(e.message??'').slice(0,700)}throw Error('Notion HTTP '+response.status+detail);}
 return response.json();
 }
}
async function saveBatch(key, batch, sourceId) {
  const {date,time,batchLabel,props}=batch;
  const rows=await notion(key,'/data_sources/'+sourceId+'/query','POST',{filter:{and:[{property:'로스팅 날짜',date:{equals:date}},{or:[{property:'로스팅시각',rich_text:{equals:time}},{property:'로스팅시각',rich_text:{starts_with:time+':'}}]}]},page_size:3});
  if (rows.results.length > 1 || rows.has_more) return {conflict:true};
  if (rows.results.length === 1) {
    const page=rows.results[0];
    // Existing rows can contain manually corrected temperatures and measurements.
    for (const field of ['FC온도','배출온도','실내온도','생두 투입량(g)','냉각 후 원두 무게(g)','중량 감소율(%)']) {
      if (page.properties[field]?.number != null) delete props[field];
    }
    for (const field of ['생두명','로스터']) if (first(page.properties[field])) delete props[field];
    const updated=await notion(key,'/pages/'+page.id,'PATCH',{properties:props});
    return {url:updated.url,updated:true};
  }
  props.배치=title(date+' · '+(batchLabel ? 'Batch '+batchLabel+' · ' : '')+time);
  if (batchLabel) props['배치 번호']=text(batchLabel);
  const created=await notion(key,'/pages','POST',{parent:{type:'data_source_id',data_source_id:sourceId},properties:props});
  return {url:created.url,updated:false};
}
const pageResponse=(page,method)=>new Response(method==='HEAD'?null:page,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-cache'}});
const sha=async v=>new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v)));
async function authorized(req,env){
 const val=req.headers.get('authorization')||'';
 if(!env.SYNC_PASSWORD||env.SYNC_PASSWORD.length<24||!val.startsWith('Bearer '))return false;
 const [a,b]=await Promise.all([sha(val.slice(7)),sha(env.SYNC_PASSWORD)]);
 let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0;
}
export default {
 async fetch(request,env){
 const url=new URL(request.url);
 if(['GET','HEAD'].includes(request.method)&&['/calibre-connect','/alog-connect'].includes(url.pathname))return pageResponse(bridge(url.pathname==='/calibre-connect'),request.method);
 if(['GET','HEAD'].includes(request.method)&&url.pathname==='/logseq-connect')return pageResponse(logseqBridge(),request.method);
 if(url.pathname==='/'&&request.method==='GET')return new Response('Notion API ready',{headers:{'content-type':'text/plain'}});
 if(request.method!=='POST'||!['/api/calibre-check','/api/calibre-sync','/api/alog-batch','/api/roast-check','/api/logseq-check','/api/logseq-sync','/api/logseq-index'].includes(url.pathname))return json({},404);
 if(request.headers.get('origin')!==url.origin||!await authorized(request,env))return json({error:'인증 실패'},403);
 if(url.pathname.startsWith('/api/logseq-')){
  if(!env.NOTION_API_KEY)return json({error:'NOTION_API_KEY 설정 필요'},503);
  if(!env.LOGSEQ_SOURCE_ID)return json({error:'LOGSEQ_SOURCE_ID 설정 필요'},503);
  if(url.pathname==='/api/logseq-check'){
   const p=await probe(env.NOTION_API_KEY,'/data_sources/'+env.LOGSEQ_SOURCE_ID);
   return json({ok:p.status===200,status:p.status,reason:p.status===200?'접근 가능':'Logseq 기록 DB 연결 권한 확인 필요'});
  }
  if(url.pathname==='/api/logseq-index'){
   try{
    const {graph}=await request.json();
    if(typeof graph!=='string'||!graph.trim()||graph.length>100||/[\\/]/.test(graph))return json({error:'그래프 이름 오류'},400);
    const result=[];let cursor;
    do{
     const q=await notion(env.NOTION_API_KEY,'/data_sources/'+env.LOGSEQ_SOURCE_ID+'/query','POST',{filter:{and:[{property:'원본 파일 경로',rich_text:{starts_with:graph+'/'}},{property:'Logseq UUID',rich_text:{is_not_empty:true}}]},page_size:100,...(cursor?{start_cursor:cursor}:{})});
     for(const p of q.results)result.push([value(p.properties,'Logseq UUID'),value(p.properties,'파일 해시')]);
     cursor=q.has_more?q.next_cursor:null;
    }while(cursor);
    return json({entries:result});
   }catch(e){return json({error:e.message},502)}
  }
  try{
   if(Number(request.headers.get('content-length'))>1500000)return json({error:'요청 크기 초과'},413);
   const raw=await request.text();if(raw.length>1500000)return json({error:'요청 크기 초과'},413);
   const a=JSON.parse(raw);const id='logseq:'+a.path;
   if(!inflight.has(id))inflight.set(id,saveLogseq(env.NOTION_API_KEY,env.LOGSEQ_SOURCE_ID,a,notion).finally(()=>inflight.delete(id)));
   return json(await inflight.get(id));
  }catch(e){return json({error:e.message},502)}
 }
 if(!env.NOTION_API_KEY||!env.ROAST_SOURCE_ID||!env.CALIBRE_SOURCE_ID)return json({error:'서버 설정이 필요합니다.'},503);
 if(url.pathname==='/api/roast-check'){
 const p=await probe(env.NOTION_API_KEY,'/data_sources/'+env.ROAST_SOURCE_ID);
 return json({ok:p.status===200,status:p.status},p.status===200?200:502);
 }
    if (url.pathname==='/api/calibre-check' && request.method==='POST') {
      if (!env.NOTION_API_KEY) return json({error:'Notion 키가 설정되지 않았습니다.'},503);
      return json(await checkCalibre(env.NOTION_API_KEY,env.CALIBRE_SOURCE_ID,env.ROAST_SOURCE_ID));
    }
    if (url.pathname==='/api/calibre-sync' && request.method==='POST') {
      if (!env.NOTION_API_KEY) return json({error:'Notion 키가 설정되지 않았습니다.'},503);
      try {
        const raw=await request.text();
        if(raw.length>100000)return json({error:'요청 크기 초과'},413);
        const a=JSON.parse(raw);
        if(typeof a.uuid!=='string'||!a.uuid||a.uuid.length>200||typeof a.text!=='string'||!Number.isFinite(Date.parse(a.timestamp)))return json({error:'잘못된 하이라이트'},400);
        const id='calibre:'+a.uuid;
        if(!inflight.has(id))inflight.set(id,saveHighlight(env.NOTION_API_KEY,a,env.CALIBRE_SOURCE_ID).finally(()=>inflight.delete(id)));
        return json(await inflight.get(id));
      }catch(error){return json({error:error.message},502)}
    }
    if (url.pathname!=='/api/alog-batch'||request.method!=='POST') return json({},404);
    if (Number(request.headers.get('content-length'))>2000000) return json({error:'자동 저장은 최대 2 MB 로그를 지원합니다.'},413);
    let batch;
    try {
      const body=await request.text();
      if (body.length>2000000) return json({error:'자동 저장은 최대 2 MB 로그를 지원합니다.'},413);
      const {raw,profile}=JSON.parse(body);
      if (typeof raw!=='string'||typeof profile!=='string'||!profile.trim()||profile.length>100) throw new Error('로그와 프로파일을 선택해 주세요.');
      batch=parseLog(raw,profile);
    } catch(error) { return json({error:error instanceof SyntaxError?'로그 요청을 읽을 수 없습니다.':error.message},400); }
    const identity=batch.date+'T'+batch.time;
    try {
      if (!inflight.has(identity)) inflight.set(identity,saveBatch(env.NOTION_API_KEY,batch,env.ROAST_SOURCE_ID).finally(()=>inflight.delete(identity)));
      const result=await inflight.get(identity);
      if(result.conflict) return json({error:'같은 시각의 배치가 여러 건 있어 자동 저장을 중단했습니다.'},409);
      return json(result);
    } catch (error) {
      console.error(error.message);
      return json({error:'노션에 저장하지 못했습니다. 기록표를 확인한 뒤 다시 변환해 주세요.'},502);
    }
  }
};


async function probe(key,path){
 try {
  const r=await fetch('https://api.notion.com/v1'+path,{headers:{Authorization:'Bearer '+key,'Notion-Version':'2025-09-03'}});
  const data=await r.json().catch(()=>({}));
  return {status:r.status,code:data.code??null,data};
 }catch(e){return {status:0,code:'network_error',data:{}}}
}
async function checkCalibre(key,calibreSource,roastSource){
 const [src,roast]=await Promise.all([probe(key,'/data_sources/'+calibreSource),probe(key,'/data_sources/'+roastSource)]);
 const ok=src.status===200&&src.data.properties?.UUID?.type==='rich_text';
 return {ok,resolvedSource:src.status,roast:roast.status,reason:ok?'접근 가능':'Notion 연결 권한 확인 필요'};
}
const richParts=v=>Array.from(String(v??'').matchAll(/[\s\S]{1,1000}/gu),m=>({text:{content:m[0]}}));
const rich=v=>({rich_text:richParts(v)});
const value=(p,k)=>(p[k]?.rich_text??p[k]?.title??[]).map(x=>x.plain_text??x.text?.content??'').join('');
async function saveHighlight(key,a,actualSource){
 const props={'하이라이트':{title:richParts(a.text)},'책 제목':rich(a.book),'저자':rich(a.author),'챕터':rich(a.chapter),'메모':rich(a.notes),'색상':rich(a.color),'스타일 유형':rich(a.kind),'UUID':rich(a.uuid),'원본 파일':rich(a.source),'원본 문서':rich(a.spine),'시작 위치':rich(a.start),'종료 위치':rich(a.end),'Spine Index':{number:Number.isFinite(a.index)?a.index:null},'기록일':{date:{start:a.timestamp}},'동기화 일시':{date:{start:new Date().toISOString()}}};
 const q=await notion(key,'/data_sources/'+actualSource+'/query','POST',{filter:{property:'UUID',rich_text:{equals:a.uuid}},page_size:2});
 if(q.results.length>1||q.has_more)throw Error('중복 UUID');
 if(q.results.length===1){
 const p=q.results[0],old=p.properties,ts=Date.parse(old['기록일']?.date?.start);
 if(ts>Date.parse(a.timestamp))return {status:'unchanged'};
 const same=Object.keys(props).filter(k=>!['기록일','동기화 일시','Spine Index'].includes(k)).every(k=>value(old,k)===(props[k].rich_text??props[k].title).map(x=>x.text.content).join(''))&&ts===Date.parse(a.timestamp)&&old['Spine Index']?.number===props['Spine Index'].number;
 if(same)return {status:'unchanged'};
 await notion(key,'/pages/'+p.id,'PATCH',{properties:props});return {status:'updated'};
 }
 await notion(key,'/pages','POST',{parent:{type:'data_source_id',data_source_id:actualSource},properties:props});return {status:'created'};
}
function bridge(calibre){
 const channel=calibre?'calibre-notion-v1':'roast-notion-v1';
 return `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notion 연결</title><style>body{font:16px system-ui;margin:2rem}input,button{font:inherit;padding:10px}input{max-width:95%}</style><h1>Notion 연결</h1><form id="login"><label>동기화 비밀번호 <input id="pw" type="password" required autocomplete="current-password"></label><button>연결</button></form><p id="status" role="status">Cloudflare API에 연결하세요.</p><script>
const origin='https://hamyoungseob-gif.github.io',channel=${JSON.stringify(channel)},calibre=${calibre},parentWindow=window.opener;
const status=document.getElementById('status'),form=document.getElementById('login'),pw=document.getElementById('pw');
let password='',ready=false,busy=false;
const send=m=>parentWindow?.postMessage({channel,...m},origin);
async function api(path,data){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+password},body:JSON.stringify(data)});const j=await r.json();if(!r.ok)throw Error(j.error||'HTTP '+r.status);return j}
form.onsubmit=async e=>{e.preventDefault();password=pw.value;try{const d=await api(calibre?'/api/calibre-check':'/api/roast-check',{});if(!d.ok)throw Error(d.reason||'Notion 접근 실패');ready=true;pw.value='';form.hidden=true;status.textContent='연결 완료. 이 창을 열어 두세요.';send({type:'ready'})}catch(e){password='';status.textContent=e.message}};
window.addEventListener('message',async e=>{const d=e.data;if(e.origin!==origin||e.source!==parentWindow||d?.channel!==channel||d.type!=='save'||!ready||busy)return;busy=true;try{const result=await api(calibre?'/api/calibre-sync':'/api/alog-batch',calibre?d.row:{raw:d.raw,profile:d.profile});if(calibre)send({type:'result',id:d.id,result});else send({type:'saved',url:result.url,updated:result.updated});status.textContent='Notion 저장 완료'}catch(e){send({type:'error',id:d.id,message:e.message});status.textContent=e.message}finally{busy=false}});
</script></html>`;
}

function logseqBridge(){
 return bridge(true).replace("'calibre-notion-v1'","'logseq-notion-v1'").replace('"calibre-notion-v1"','"logseq-notion-v1"').replaceAll('/api/calibre-check','/api/logseq-check').replaceAll('/api/calibre-sync','/api/logseq-sync').replace("d.type!=='save'","!['save','index'].includes(d.type)").replace("calibre?'/api/logseq-sync':'/api/alog-batch'","d.type==='index'?'/api/logseq-index':'/api/logseq-sync'");
}

