const digest=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),x=>x.toString(16).padStart(2,'0')).join('');
const rich=v=>({rich_text:Array.from(String(v??'').matchAll(/[\s\S]{1,1000}/gu),m=>({text:{content:m[0]}}))});
const get=(p,k)=>(p?.[k]?.rich_text??[]).map(x=>x.plain_text??x.text?.content??'').join('');
export function normalizeMarkdown(raw){
 let fenced=false;
 return raw.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').split('\n').map(line=>{
  if(/^\s*(?:```|~~~)/.test(line)){fenced=!fenced;return line.replace(/^\t+/g,m=>'    '.repeat(m.length))}
  if(fenced)return line;
  return line.replace(/^\t+/g,m=>'    '.repeat(m.length))
    .replace(/^(\s*[-*]\s+)(TODO|DOING|NOW|LATER|WAITING|WAIT)\s+/,'$1[ ] ')
    .replace(/^(\s*[-*]\s+)DONE\s+/,'$1[x] ')
    .replace(/!\[([^\]\n]*)\]\(([^)\n]+)\)/g,(all,alt,target)=>{
      if(/^(?:https?:\/\/)/i.test(target.trim()))return all;
      return '첨부파일: '+(alt?alt+' — ':'')+'`'+target.replace(/`/g,"'")+'`';
    });
 }).join('\n');
}
export function parseFile(a){
 if(!a||typeof a.path!=='string'||a.path.length>1000||!/^([^/]+)\/(pages|journals)\/.+\.md$/i.test(a.path)||a.path.split('/').some(p=>p==='..'||p==='.'))throw Error('원본 파일 경로 오류');
 if(typeof a.markdown!=='string'||a.markdown.length>300000||!Number.isFinite(Date.parse(a.modified)))throw Error('Markdown 파일 형식 또는 크기 오류 (최대 300,000자)');
 const journal=a.path.split('/')[1]==='journals';
 const name=a.path.split('/').at(-1).replace(/\.md$/i,'');
 let date=null;
 if(journal){const m=name.match(/^(\d{4})[-_](\d{2})[-_](\d{2})$/);if(m){const d=m.slice(1).join('-');if(Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d)date=d}}
 const explicit=a.markdown.match(/^\s*(?:-\s+)?title::\s*(.+)$/mi)?.[1]?.trim();
 let title=explicit||name.replace(/___/g,'/');try{if(!explicit)title=decodeURIComponent(title)}catch{}
 const tags=new Set();
 for(const m of a.markdown.matchAll(/(?:^|\s)#(?:\[\[([^\]]+)\]\]|([^\s#\[\],;]+))/g))tags.add(m[1]||m[2]);
 for(const m of a.markdown.matchAll(/^\s*(?:-\s+)?tags::\s*(.+)$/gmi))for(const t of m[1].split(','))if(t.trim())tags.add(t.trim().replace(/^\[\[|\]\]$/g,''));
 return {title:date||title.slice(0,1000),type:journal?'Journal':'Page',date,tags:[...tags].join(', ').slice(0,4000),markdown:normalizeMarkdown(a.markdown)};
}
export async function saveLogseq(key,source,a,notion){
 let row=parseFile(a),uuid=null;
 if(a.uuid!==undefined){
  if(typeof a.uuid!=='string'||!(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(a.uuid))||typeof a.title!=='string'||!a.title.trim())throw Error('Logseq 페이지 UUID/제목 오류');
  uuid=a.uuid;const graph=a.path.split('/')[0];
  if(!Array.isArray(a.tags)||!a.tags.every(t=>typeof t==='string'))throw Error('태그 형식 오류');
  row={...row,title:a.title.slice(0,1000),tags:a.tags.join(', ').slice(0,4000),date:row.date|| (Number.isFinite(Date.parse(a.created))?new Date(a.created).toISOString():null)};
 }
 const hash=await digest(uuid?JSON.stringify([a.title,a.tags,a.created,a.markdown]):a.markdown);
 const query=async filter=>{const q=await notion(key,'/data_sources/'+source+'/query','POST',{filter,page_size:2});if(q.has_more||q.results.length>1)throw Error('페이지 매칭 중복 — Notion에서 확인하세요.');return q.results[0]};
 let p;
 if(uuid){
  const scope={property:'원본 파일 경로',rich_text:{starts_with:a.path.split('/')[0]+'/'}};
  p=await query({and:[scope,{property:'Logseq UUID',rich_text:{equals:uuid}}]});
  if(!p)p=await query({and:[scope,{property:'제목',title:{equals:row.title}},{property:'유형',select:{equals:row.type}},{property:'Logseq UUID',rich_text:{is_empty:true}}]});
 }else p=await query({property:'원본 파일 경로',rich_text:{equals:a.path}});
 if(p&&get(p.properties,'파일 해시')===hash&&(!uuid||get(p.properties,'Logseq UUID')===uuid))return {status:'unchanged',url:p.url};
 const created=!p;
 const props={'제목':{title:[{text:{content:row.title}}]},'유형':{select:{name:row.type}},'태그':rich(row.tags),'작성일':{date:row.date?{start:row.date}:null},'수정일':{date:{start:new Date(a.modified).toISOString()}},'원본 파일 경로':rich(p?get(p.properties,'원본 파일 경로')||a.path:a.path)};
 if(uuid)props['Logseq UUID']=rich(uuid);
 if(!p)p=await notion(key,'/pages','POST',{parent:{type:'data_source_id',data_source_id:source},properties:props});
 const result=await notion(key,'/pages/'+p.id+'/markdown','PATCH',{type:'replace_content',replace_content:{new_str:row.markdown.trim()?row.markdown:'<p />',allow_deleting_content:false},markdown_version:'v2'},'2026-12-01');
 if(result.object!=='page_markdown')throw Error('Markdown 응답 확인 실패');
 if(result.warnings?.length||result.truncated||result.unknown_block_ids?.length)throw Error('Markdown 변환 경고 — Notion 본문 확인 필요');
 await notion(key,'/pages/'+p.id,'PATCH',{properties:{...props,'파일 해시':rich(hash),'동기화 일시':{date:{start:new Date().toISOString()}}}});
 return {status:created?'created':'updated',url:p.url};
}
