// Read-only SQLite format 3 table B-tree reader for Logseq's kvs storage.
// No external network, WASM, or filesystem writes.
export function readSqlite(buffer){
 const b=new Uint8Array(buffer),v=new DataView(b.buffer,b.byteOffset,b.byteLength),dec=new TextDecoder('utf-8',{fatal:true});
 if(dec.decode(b.slice(0,16))!=='SQLite format 3\0')throw Error('SQLite 파일이 아닙니다.');
 const pageSize=v.getUint16(16)||65536,usable=pageSize-b[20],limit=b.length/pageSize;
 if(!Number.isInteger(limit)||pageSize<512||pageSize>65536||v.getUint32(56)!==1)throw Error('지원하지 않는 SQLite 파일 형식');
 const pg=n=>{if(!Number.isInteger(n)||n<1||n>limit)throw Error('잘못된 SQLite 페이지');return (n-1)*pageSize};
 function vi(a,i){let n=0n;for(let k=0;k<9;k++){if(i+k>=a.length)throw Error('SQLite varint 오류');const x=a[i+k];n=(n<<BigInt(k===8?8:7))|BigInt(k===8?x:x&127);if(k===8||x<128){const s=Number(n);if(!Number.isSafeInteger(s))throw Error('SQLite 정수 범위 초과');return [s,i+k+1]}}}
 function record(a){let [end,i]=vi(a,0),types=[];if(end>a.length)throw Error('SQLite 레코드 오류');while(i<end){let t;[t,i]=vi(a,i);types.push(t)}let pos=end;return types.map(t=>{let len=t<=9?[0,1,2,3,4,6,8,8,0,0][t]:Math.floor((t-12)/2);if(t===10||t===11||len<0||pos+len>a.length)throw Error('SQLite 레코드 크기 오류');const s=a.subarray(pos,pos+len);pos+=len;if(t===0)return null;if(t===8||t===9)return t-8;if(t===7)return new DataView(s.buffer,s.byteOffset,8).getFloat64(0);if(t>=12)return t%2?dec.decode(s):s;let n=BigInt(s[0]&128?-1:0);for(const x of s)n=(n<<8n)|BigInt(x);return Number(n)})}
 function table(root,fn){const seen=new Set();function walk(n){if(seen.has(n))throw Error('SQLite 순환 페이지');seen.add(n);const base=pg(n),h=base+(n===1?100:0),type=b[h],count=v.getUint16(h+3);
  if(type!==5&&type!==13)throw Error('지원하지 않는 SQLite B-tree');const off=h+(type===5?12:8);
  for(let j=0;j<count;j++){let p=base+v.getUint16(off+2*j);if(type===5){walk(v.getUint32(p));continue}
   let size,id;[size,p]=vi(b,p);[id,p]=vi(b,p);
   if(size>b.length)throw Error('SQLite payload 오류');const max=usable-35,min=Math.floor((usable-12)*32/255)-23,k=min+(size-min)%(usable-4),local=size<=max?size:k<=max?k:min;
   if(p+local>base+usable)throw Error('SQLite payload 범위 오류');const a=new Uint8Array(size);a.set(b.subarray(p,p+local));let used=local;
   if(used<size){let next=v.getUint32(p+local),visited=new Set();while(used<size){if(visited.has(next))throw Error('SQLite overflow 순환');visited.add(next);const at=pg(next),len=Math.min(size-used,usable-4);a.set(b.subarray(at+4,at+4+len),used);used+=len;next=v.getUint32(at)}}
   fn(id,record(a));
  }
  if(type===5)walk(v.getUint32(h+8));
 }walk(root)}
 let kvs;table(1,(_id,r)=>{if(r[0]==='table'&&r[1]==='kvs'&&/addr.*content.*addresses/i.test(r[4]))kvs=r[3]});if(!kvs)throw Error('Logseq kvs 테이블이 없습니다.');
 const rows=new Map();table(kvs,(id,r)=>{if(typeof r[1]!=='string')throw Error('Logseq 저장 형식 오류');rows.set(id,[r[1],r[2]])});return rows;
}
export function decodeTransit(raw){
 const cache=[];
 function decode(x,key=false){
  if(typeof x==='string'){
   if(x[0]==='^'&&x!=='^ '){let n=0;for(const c of x.slice(1))n=n*44+c.charCodeAt(0)-48;if(n<0||n>=cache.length)throw Error('Transit 캐시 오류');return cache[n]}
   if(x.length>3&&(key||/^~[:$#]/.test(x))){if(cache.length===1936)cache.length=0;cache.push(x)}
   return /^~[~^`]/.test(x)?x.slice(1):x;
  }
  if(Array.isArray(x)){if(x[0]==='^ '){const o=Object.create(null);for(let i=1;i<x.length;i+=2)o[decode(x[i],true)]=decode(x[i+1]);return o}return x.map(v=>decode(v))}
  if(x&&typeof x==='object'){const o=Object.create(null);for(const [k,v] of Object.entries(x))o[decode(k,true)]=decode(v);return o}
  return x;
 }
 return decode(JSON.parse(raw));
}
// Exclude Recycle roots and their descendants, even when a child has no deletion timestamp.
export function collectDeletedEntities(ents){
 const one=(id,k)=>ents.get(id)?.get('~:'+k)?.values().next().value;
 const excluded=new Set(),dependents=new Map(),queue=[];
 for(const [id,e] of ents){
  const deleted=e.get('~:logseq.property/deleted-at');
  const recycle=String(one(id,'block/uuid')??'').replace(/^~u/,'')==='00000004-7238-1304-3000-000000000000';
  if((deleted&&[...deleted.values()].some(v=>v!=null&&v!==false))||recycle){excluded.add(id);queue.push(id)}
  for(const key of ['block/parent','block/page']){
   const parent=one(id,key);
   if(Number.isInteger(parent)&&parent!==id){if(!dependents.has(parent))dependents.set(parent,[]);dependents.get(parent).push(id)}
  }
 }
 for(let i=0;i<queue.length;i++)for(const child of dependents.get(queue[i])??[])if(!excluded.has(child)){excluded.add(child);queue.push(child)}
 return excluded;
}
export function extractLogseq(buffer){
 const rows=readSqlite(buffer),meta=decodeTransit(rows.get(0)?.[0]),root=meta['~:eavt'];if(!Number.isInteger(root))throw Error('Logseq EAVT 인덱스를 찾지 못했습니다.');
 const ents=new Map(),seen=new Set();let count=0;
 function datom(d,tx=false){if(!Array.isArray(d)||d.length!==4||!Number.isInteger(d[0])||typeof d[1]!=='string')throw Error('DataScript datom 형식 오류');const [id,key,val,t]=d;if(!ents.has(id))ents.set(id,new Map());const a=ents.get(id);if(!a.has(key))a.set(key,new Map());const values=a.get(key),k=JSON.stringify(val);if(tx&&t<0){values.delete(k);if(!values.size)a.delete(key);return}if(!values.has(k)){values.set(k,val);count++}}
 function walk(addr){if(seen.has(addr))throw Error('DataScript 인덱스 순환');seen.add(addr);const r=rows.get(addr);if(!r)throw Error('누락된 DataScript 노드');const x=decodeTransit(r[0]);for(const d of x['~:keys']??[])datom(d);for(const a of JSON.parse(r[1]||'[]'))walk(a)}
 walk(root);
 if(count!==meta['~:eavt-metadata']?.['~:count'])throw Error('DataScript 인덱스 건수 불일치: '+count);
 if(rows.has(1)){const tx=decodeTransit(rows.get(1)[0]);for(const batch of tx)for(const d of batch)datom(d,true)}
 const many=(id,k)=>[...(ents.get(id)?.get('~:'+k)?.values()??[])],one=(id,k)=>many(id,k)[0],title=id=>String(one(id,'block/title')??''),uuid=id=>String(one(id,'block/uuid')??'').replace(/^~u/,'');
 const excluded=collectDeletedEntities(ents);
 const children=new Map(),byPage=new Map(),pages=[];let deletedPages=0,deletedBlocks=0;
 for(const [id,e] of ents){if(one(id,'logseq.property/built-in?')||one(id,'db/ident'))continue;if(excluded.has(id)){if(e.has('~:block/name')&&uuid(id)&&title(id))deletedPages++;else if(Number.isInteger(one(id,'block/page')))deletedBlocks++;continue}const p=one(id,'block/page'),parent=one(id,'block/parent');if(Number.isInteger(p)&&Number.isInteger(parent)){if(!children.has(parent))children.set(parent,[]);children.get(parent).push(id);if(!byPage.has(p))byPage.set(p,[]);byPage.get(p).push(id)}if(e.has('~:block/name')&&uuid(id)&&title(id))pages.push(id)}
 const cmp=(a,b)=>{const x=String(one(a,'block/order')??''),y=String(one(b,'block/order')??'');return x<y?-1:x>y?1:a-b};
 for(const c of children.values())c.sort(cmp);
 const refTitle=new Map([...ents.keys()].filter(id=>uuid(id)).map(id=>[uuid(id),title(id)]));
 const refs=s=>s.replace(/\[\[([0-9a-f]{8}-[0-9a-f-]{27})\]\]/gi,(all,u)=>refTitle.has(u)?'[['+refTitle.get(u)+']]':all);
 const iso=n=>Number.isFinite(n)&&Number.isFinite(new Date(n).getTime())?new Date(n).toISOString():null;
 const graphId=[...ents.keys()].find(id=>one(id,'db/ident')==='~:logseq.kv/local-graph-uuid'),graphUuid=String(one(graphId,'kv/value')??'').replace(/^~u/,'');
 return {rowCount:rows.size,datomCount:meta['~:eavt-metadata']['~:count'],graphUuid,deletedPages,deletedBlocks,pages:pages.map(id=>{
   const visited=new Set(),lines=[];let updated=Number(one(id,'block/updated-at')??0);
   function node(b,depth){if(visited.has(b))return;visited.add(b);updated=Math.max(updated,Number(one(b,'block/updated-at')??0));let t=refs(title(b));const status=title(one(b,'logseq.property/status'));if(status)t=(status.toLowerCase()==='done'?'[x] ':'[ ] ')+t;const heading=Number(one(b,'logseq.property/heading'));if(heading>=1&&heading<=6)t='#'.repeat(heading)+' '+t;
    const pad='    '.repeat(Math.min(depth,40));const display=one(b,'logseq.property.node/display-type');
    if(display==='~:code'){const safe=String(one(b,'logseq.property.code/lang')??'').replace(/[^a-zA-Z0-9_-]/g,'');const fence='`'.repeat(Math.max(3,1+Math.max(0,...(t.match(/`+/g)||[]).map(s=>s.length))));lines.push(pad+'- '+fence+safe,...t.split('\n').map(s=>pad+'  '+s),pad+'  '+fence)}
    else {if(display==='~:quote')t='> '+t.replace(/\n/g,'\n> ');const parts=t.split('\n');lines.push(pad+'- '+parts[0],...parts.slice(1).map(s=>pad+'  '+s))}
    for(const c of children.get(b)??[])if(one(c,'block/page')===id)node(c,depth+1);
   }
   for(const c of children.get(id)??[])if(one(c,'block/page')===id)node(c,0);
   for(const c of byPage.get(id)??[])if(!visited.has(c))node(c,0);
   const day=String(one(id,'block/journal-day')??''),date=/^\d{8}$/.test(day)?day.slice(0,4)+'-'+day.slice(4,6)+'-'+day.slice(6):null;
   return {uuid:uuid(id),title:date||title(id),type:date?'Journal':'Page',date,created:iso(one(id,'block/created-at')),modified:iso(updated)||iso(one(id,'block/created-at')),markdown:lines.join('\n'),tags:many(id,'block/tags').filter(x=>!one(x,'logseq.property/built-in?')).map(title).filter(Boolean),blocks:visited.size};
 })};
}
