const fs=require("node:fs");
const path=require("node:path");
const file=path.join(__dirname,"..","data","service-usage.json");
const rows=JSON.parse(fs.readFileSync(file,"utf8"));
const keys=[...new Set(rows.flatMap(r=>Object.keys(r)))].sort();
const types=v=>v===null?"null":Array.isArray(v)?"array":typeof v;
const schema=Object.fromEntries(keys.map(k=>[k,{present:rows.filter(r=>Object.hasOwn(r,k)).length,types:Object.fromEntries([...new Set(rows.filter(r=>Object.hasOwn(r,k)).map(r=>types(r[k])))].map(t=>[t,rows.filter(r=>Object.hasOwn(r,k)&&types(r[k])===t).length])),samples:[...new Set(rows.filter(r=>r[k]!=null).map(r=>String(r[k])))].slice(0,4)}]));
const issues=[],add=(issue,count,details={})=>{if(count)issues.push({issue,count,...details});};
for(const k of keys){add("missing field: "+k,rows.length-schema[k].present);add("null value: "+k,rows.filter(r=>Object.hasOwn(r,k)&&r[k]===null).length);}
const norm=s=>String(s??"").trim().toLowerCase();
const svcRaw=[...new Set(rows.map(r=>String(r.service)))],svcGroups=new Map();
for(const n of svcRaw){const k=norm(n);svcGroups.set(k,[...(svcGroups.get(k)||[]),{name:n,count:rows.filter(r=>String(r.service)===n).length}]);}
const variants=[...svcGroups].filter(([,a])=>a.length>1);
add("service-name case/whitespace variants",variants.reduce((n,[,a])=>n+a.length-1,0),{groups:variants.map(([canonical,names])=>({canonical,names}))});
const dist=(a,b)=>{const d=Array.from({length:b.length+1},(_,i)=>[i]);for(let j=0;j<=a.length;j++)d[0][j]=j;for(let i=1;i<=b.length;i++)for(let j=1;j<=a.length;j++)d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+(a[j-1]===b[i-1]?0:1));return d[b.length][a.length];};
const typo=[];for(let i=0;i<svcRaw.length;i++)for(let j=i+1;j<svcRaw.length;j++){const a=norm(svcRaw[i]),b=norm(svcRaw[j]);if(a!==b&&Math.min(a.length,b.length)>=4&&dist(a,b)<=2)typo.push({a:svcRaw[i],b:svcRaw[j],distance:dist(a,b)});}
add("possible service typo/alias candidates",typo.length,{pairs:typo});
const services=[...svcGroups.keys()].sort();add("unexpected canonical service names vs expected 8",Math.max(0,services.length-8),{observed:services.length,services});
const stable=r=>JSON.stringify(Object.fromEntries(Object.keys(r).sort().map(k=>[k,r[k]])));
const seen=new Set(),unique=[];let exactDropped=0;
for(const r of rows){const s=stable(r);if(seen.has(s)){exactDropped++;continue;}seen.add(s);unique.push(r);}
add("exact duplicate extra rows",exactDropped);
const pairMap=new Map();for(const r of unique){const k=norm(r.service)+"|"+r.date;pairMap.set(k,[...(pairMap.get(k)||[]),r]);}
const coll=[...pairMap.values()].filter(a=>a.length>1);
const conflictExtras=coll.reduce((n,a)=>n+a.length-1,0);
add("duplicate normalized service/date extra rows",conflictExtras,{groups:coll.map(a=>({service:norm(a[0].service),date:a[0].date,rows:a.length,rawNames:[...new Set(a.map(r=>r.service))],values:a.map(r=>({service:r.service,requests:r.requests,errors:r.errors,p95_ms:r.p95_ms,cost_usd:r.cost_usd}))}))});
const cleaned=[];for(const a of pairMap.values()){if(a.length===1){cleaned.push(a[0]);continue;}const counts=new Map();for(const r of a)counts.set(r.service,(counts.get(r.service)||0)+1);const preferred=[...counts].sort((x,y)=>y[1]-x[1]||Number(x[0]!==norm(x[0]))-Number(y[0]!==norm(y[0])))[0][0];cleaned.push(a.find(r=>r.service===preferred));}
const dateFormats={};const valid=[];
for(const [i,r] of rows.entries()){
 const v=r.date,fmt=typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)?"YYYY-MM-DD":typeof v==="string"&&/^\d{4}-\d{2}-\d{2}T/.test(v)?"ISO datetime":typeof v==="string"&&/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(v)?"slash date":types(v);
 dateFormats[fmt]=(dateFormats[fmt]||0)+1;
 const d=typeof v==="string"?new Date(v+"T00:00:00Z"):null;
 if(!d||Number.isNaN(+d)||d.toISOString().slice(0,10)!==v)valid.push({i,value:v});else valid.push({i,value:v,day:Math.floor(+d/86400000)});
}
const invalid=valid.filter(x=>x.day===undefined);
add("invalid dates",invalid.length,{examples:invalid.slice(0,5).map(x=>({row:x.i+1,value:x.value}))});
const formats=Object.keys(dateFormats);
add("mixed date formats",formats.filter(x=>x!=="null"&&x!=="undefined").length>1?1:0,{formats:dateFormats});
const validDates=valid.filter(x=>x.day!==undefined),days=[...new Set(validDates.map(x=>x.day))].sort((a,b)=>a-b);
if(days.length){const min=days[0],max=days.at(-1),span=max-min+1;add("dates outside 30-day range",span>30?span-30:0,{from:new Date(min*86400000).toISOString().slice(0,10),to:new Date(max*86400000).toISOString().slice(0,10),spanDays:span});
 const missingOverall=[];for(let d=min;d<=max;d++)if(!days.includes(d))missingOverall.push(new Date(d*86400000).toISOString().slice(0,10));add("missing calendar dates overall",missingOverall.length,{dates:missingOverall});
 const gapDetails=[];for(const s of services){const have=new Set(validDates.filter(x=>norm(rows[x.i].service)===s).map(x=>x.day)),g=[];for(let d=min;d<=max;d++)if(!have.has(d))g.push(new Date(d*86400000).toISOString().slice(0,10));if(g.length)gapDetails.push({service:s,count:g.length,dates:g});}
 add("missing service-days",gapDetails.reduce((n,x)=>n+x.count,0),{details:gapDetails});
}
const numKeys=keys.filter(k=>rows.some(r=>typeof r[k]==="number")||/request|error|fail|latency|duration|p95|cost|count|token/i.test(k));
for(const k of numKeys){
 const vals=rows.filter(r=>r[k]!==null&&r[k]!==undefined);
 const strings=vals.filter(r=>typeof r[k]==="string"&&r[k].trim()!==""&&Number.isFinite(Number(r[k])));
 const bad=vals.filter(r=>typeof r[k]!=="number"&&!(typeof r[k]==="string"&&r[k].trim()!==""&&Number.isFinite(Number(r[k]))));
 add("numeric values stored as strings: "+k,strings.length);add("wrong types in numeric field: "+k,bad.length,{examples:bad.slice(0,5).map(r=>({value:r[k],type:types(r[k])}))});
 const neg=rows.map((r,i)=>({r,i})).filter(x=>typeof x.r[k]==="number"&&x.r[k]<0);
 add("negative values: "+k,neg.length,{examples:neg.map(x=>({row:x.i+1,service:x.r.service,date:x.r.date,value:x.r[k]}))});
}
const impossible=rows.filter(r=>Number.isFinite(r.errors)&&Number.isFinite(r.requests)&&r.errors>r.requests);
add("errors exceed requests",impossible.length,{examples:impossible.slice(0,5).map(r=>({service:r.service,date:r.date,requests:r.requests,errors:r.errors}))});
const outliers=[];
for(const s of services)for(const k of numKeys){
 const vals=cleaned.filter(r=>norm(r.service)===s&&typeof r[k]==="number").map(r=>r[k]).sort((a,b)=>a-b);
 if(vals.length<4)continue;
 const q=p=>{const x=(vals.length-1)*p,l=Math.floor(x),h=Math.ceil(x);return vals[l]+(vals[h]-vals[l])*(x-l);};
 const lo=q(.25)-1.5*(q(.75)-q(.25)),hi=q(.75)+1.5*(q(.75)-q(.25));
 for(const r of cleaned.filter(r=>norm(r.service)===s&&typeof r[k]==="number"&&(r[k]<lo||r[k]>hi)))outliers.push({service:s,field:k,date:r.date,value:r[k],low:lo,high:hi});
}
add("within-service IQR outlier values after duplicate cleanup",outliers.length,{details:outliers});
const {cleanData}=require("../src/clean");
const cleanedData=cleanData(rows);
const output={file,rawRecords:rows.length,recordsAfterDuplicateCleanup:cleaned.length,fields:keys,schema,rawServiceNames:svcRaw,canonicalServices:services,dateFormats,issues,cleanedRecordCount:cleanedData.records.length,cleaningLog:cleanedData.issues};
console.log(JSON.stringify(output,null,2));

