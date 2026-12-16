// Local, read-only telemetry. Classification follows the observable-byte method
// documented by androidZzT/context-window-inspector, with incremental reads.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';

export const CATEGORIES = [
  ['messages','消息与工具记录','#61a5fa'],
  ['system','系统提示与运行指令','#fbbf24'],
  ['tools','系统工具定义','#fb923c'],
  ['mcp','MCP 与动态工具定义','#2dd4bf'],
  ['skills','技能目录与指令','#a78bfa'],
  ['memory','记忆与项目指令','#94a3b8'],
  ['summary','压缩摘要','#f472b6'],
  ['other','其他可观察内容','#a3a3a3'],
];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const serial = v => typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);
const length = v => Buffer.byteLength(serial(v),'utf8');
const positive = v => Number.isFinite(v) && v >= 0 ? v : null;
function add(map,key,value) { const n=length(value); if(n)map.set(key,(map.get(key)||0)+n); }
function sumMaps(...maps) {const out=new Map();for(const map of maps)for(const [k,v]of map)out.set(k,(out.get(k)||0)+v);return out;}

export function splitInstructions(text, fallback='system') {
  const map=new Map(); let remaining=serial(text);
  const tags={skills_instructions:'skills',plugins_instructions:'mcp',apps_instructions:'mcp',mcp_server_instructions:'mcp',memory_files:'memory',tools:'tools',custom_agents:'system'};
  for(const [tag,key]of Object.entries(tags)) {
    remaining=remaining.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`,'g'),block=>{add(map,key,block);return '';});
  }
  add(map,fallback,remaining.trim());return map;
}

export class SessionScanner {
  constructor(file) {this.file=file;this.reset();}
  reset() {
    this.offset=0;this.carry=Buffer.alloc(0);this.base=new Map();this.history=new Map();this.definitions=new Map();
    this.instructions=new Map();this.latest=null;this.snapshot=new Map();this.model=null;this.window=null;
    this.sessionId=null;this.compactions=0;this.parseErrors=0;this.updatedAt=null;this.pendingCompaction=false;
    this.seenMeta=false;this.identity=null;this.pendingModel=false;
    this.turnActive=false;this.committed=null;this.cwd=null;
  }
  // A fork can replay session_meta from its parent after its own header.
  // The first header in each physical file owns that file.
  async continueWith(file) {
    this.file=file;
    this.offset=0;
    this.carry=Buffer.alloc(0);
    this.identity=null;
    this.seenMeta=false;
    await this.refresh();
  }
  response(p) {
    if(p.type==='message') {
      const text=Array.isArray(p.content)?p.content.filter(x=>typeof x?.text==='string').map(x=>x.text).join('\n'):serial(p.content);
      if(p.role==='system'||p.role==='developer') {
        const hash=createHash('sha256').update(text).digest('hex');
        this.instructions.set(hash,splitInstructions(text,text.trimStart().startsWith('# Tools')?'tools':'system'));
      } else if(/^# AGENTS\.md instructions/.test(text.trimStart())) {
        // Keep the latest project instruction block once, not once per replay.
        this.definitions.set('agents',new Map([['memory',length(text)]]));
      } else add(this.history,'messages',text);
    } else if(p.type==='additional_tools') {
      const map=new Map();
      for(const tool of p.tools||[])add(map,/^mcp|mcp__/i.test(tool.namespace||tool.name||'')?'mcp':'tools',tool);
      this.definitions.set('additional_tools',map);
    } else if(['function_call','custom_tool_call'].includes(p.type)) {
      add(this.history,'messages',serial({name:p.name,arguments:p.arguments??p.input}));
    } else if(['function_call_output','custom_tool_call_output'].includes(p.type)) {
      // Data-URL/base64 image payloads are not meaningful byte weights.
      add(this.history,'messages',serial(p.output).replace(/data:[^;\s]+;base64,[A-Za-z0-9+/=]+/g,'[图像：无法按文本归因]'));
    } else if(p.type==='reasoning') {
      // encrypted_content is opaque and must not dominate attribution.
      add(this.history,'messages',serial(p.summary)+serial(p.content));
    }
  }
  ingest(o) {
    const p=o.payload||{};
    if(o.type==='event_msg'&&p.type==='task_started'){
      if(!this.turnActive)this.committed=this.liveReport(this.sessionId);
      this.turnActive=true;return;
    }
    if(o.type==='event_msg'&&['task_complete','task_completed','turn_aborted','task_aborted'].includes(p.type)){
      this.turnActive=false;this.committed=this.liveReport(this.sessionId);return;
    }
    if(o.type==='session_meta') {
      if(this.seenMeta)return;
      this.sessionId=String(p.id||p.session_id||'').toLowerCase();this.seenMeta=true;
      this.cwd=typeof p.cwd==='string'&&path.isAbsolute(p.cwd)?p.cwd:null;
      this.base=splitInstructions(p.base_instructions?.text||'');
      // Metadata capacity is only a fallback; token-count capacity takes priority.
      if(!this.window)this.window=positive(p.context_window);
    } else if(o.type==='turn_context') {
      if(typeof p.cwd==='string'&&path.isAbsolute(p.cwd))this.cwd=p.cwd;
      if(p.model&&this.model&&p.model!==this.model){
        this.window=null;
        if(this.latest)this.pendingModel=true;
      }
      this.model=p.model||this.model;
      if(p.user_instructions)this.definitions.set('user_instructions',new Map([['memory',length(p.user_instructions)]]));
      if(p.developer_instructions)this.definitions.set('developer_instructions',splitInstructions(p.developer_instructions));
    } else if(o.type==='response_item')this.response(p);
    else if(o.type==='compacted') {
      this.history=new Map();this.instructions.clear();this.compactions++;this.pendingCompaction=true;
      if(Array.isArray(p.replacement_history))for(const item of p.replacement_history)this.response(item);
      else add(this.history,'summary',p.message||p.summary||'');
    } else if(o.type==='event_msg'&&p.type==='token_count'&&p.info?.last_token_usage) {
      const u=p.info.last_token_usage;
      if(positive(u.input_tokens)===null)return;
      this.latest={input:u.input_tokens,output:positive(u.output_tokens),cached:positive(u.cached_input_tokens),
        total:positive(u.total_tokens)??u.input_tokens+(positive(u.output_tokens)||0)};
      const w=positive(p.info.model_context_window);if(w)this.window=w;
      this.total=positive(p.info.total_token_usage?.total_tokens);
      this.updatedAt=o.timestamp||null;this.pendingCompaction=false;this.pendingModel=false;
      // Freeze attribution at the same event as exact usage, not at a later log tail.
      this.snapshot=sumMaps(this.base,this.history,...this.definitions.values(),...this.instructions.values());
    }
    // world_state contains internal hashes and runtime metadata. These are not
    // prompt text and are deliberately excluded from the byte denominator.
  }
  async refresh() {
    const stat=await fs.stat(this.file);
    const identity=`${stat.dev}:${stat.ino}`;
    if((this.identity&&identity!==this.identity)||stat.size<this.offset)this.reset();
    this.identity=identity;
    if(stat.size===this.offset)return;
    const file=await fs.open(this.file,'r');
    try {
      const target=stat.size;
      while(this.offset<target) {
        const count=Math.min(256*1024,target-this.offset);const chunk=Buffer.allocUnsafe(count);
        const {bytesRead}=await file.read(chunk,0,count,this.offset);if(!bytesRead)break;this.offset+=bytesRead;
        let buf=Buffer.concat([this.carry,chunk.subarray(0,bytesRead)]),start=0,end;
        while((end=buf.indexOf(10,start))!==-1) {
          const line=buf.subarray(start,end).toString('utf8').trim();start=end+1;if(!line)continue;
          let o;try{o=JSON.parse(line);}catch{this.parseErrors++;continue;}
          this.ingest(o);
        }
        this.carry=Buffer.from(buf.subarray(start));
        if(this.carry.length>32*1024*1024)throw new Error('单条日志超过读取上限');
      }
    }finally{await file.close();}
  }
  report(expectedId) {
    if(this.sessionId!==expectedId)return {status:'identity_mismatch',threadId:expectedId};
    // A request is not a turn: tool calls emit intermediate token_count records.
    // Retain the completed-turn snapshot through model changes and compaction.
    const view=this.turnActive?this.committed:this.liveReport(expectedId);
    return {...view,threadId:expectedId,turnActive:this.turnActive};
  }
  liveReport(expectedId) {
    if(this.sessionId!==expectedId)return {status:'identity_mismatch',threadId:expectedId};
    const known=this.latest&&!this.pendingCompaction&&!this.pendingModel;
    const used=known?this.latest.total:null,window=positive(this.window);
    const bytes=[...this.snapshot.values()].reduce((a,b)=>a+b,0);
    const rows=CATEGORIES.map(([key,label,color])=>({key,label,color,observable:this.snapshot.has(key),bytes:this.snapshot.get(key)||0,tokens:null}));
    if(known&&bytes) {
      const raw=rows.map(r=>used*r.bytes/bytes);rows.forEach((r,i)=>r.tokens=r.observable?Math.floor(raw[i]):null);
      const missing=used-rows.reduce((s,r)=>s+(r.tokens||0),0);
      const order=rows.map((r,i)=>({i,frac:raw[i]-Math.floor(raw[i])})).filter(v=>rows[v.i].observable).sort((a,b)=>b.frac-a.frac);
      for(let i=0;i<missing;i++)rows[order[i%order.length].i].tokens++;
    }
    return {status:this.pendingCompaction?'compacting':known?'ready':'waiting',threadId:expectedId,model:this.model,cwd:this.cwd,
      used,window,percent:known&&window?100*used/window:null,remaining:known&&window?Math.max(0,window-used):null,
      input:known?this.latest.input:null,output:known?this.latest.output:null,cached:known?this.latest.cached:null,
      sessionTotal:this.total??null,updatedAt:this.updatedAt,compactions:this.compactions,rows,parseErrors:this.parseErrors,
      attribution:'observable_bytes'};
  }
}

export class SessionStore {
  constructor(home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex')){this.home=home;this.index=new Map();this.scanners=new Map();this.reports=new Map();this.stamps=new Map();this.pending=new Map();this.indexAt=0;}
  async reindex(){
    if(this.indexing)return this.indexing;
    this.indexing=this.scanIndex();try{await this.indexing;}finally{this.indexing=null;}
  }
  async scanIndex(){
    const groups=new Map();
    for(const folder of ['sessions','archived_sessions']){
      const root=path.join(this.home,folder);
      let files;
      try{files=await fs.readdir(root,{recursive:true});}catch{continue;}
      for(const file of files){
        const name=path.basename(file);
        if(!name.endsWith('.jsonl'))continue;
        // rollout-<time>-<thread UUID>[_<segment UUID>].jsonl
        const parts=name.slice(0,-6).split('_');
        if(parts.length>2 || (parts.length===2 && !UUID.test(parts[1])))continue;
        const id=parts[0].slice(-36).toLowerCase();
        if(!UUID.test(id))continue;
        if(!groups.has(id))groups.set(id,new Map());
        const group=groups.get(id);
        if(!group.has(name))group.set(name,path.join(root,file));
      }
    }
    const index=new Map();
    for(const [id,group] of groups){
      // Use the rollout timestamp, not the last-write time of a copied archive.
      const files=[...group.keys()].sort().map(name=>group.get(name));
      index.set(id,files);
    }
    this.index=index;
    this.indexAt=Date.now();
  }
  async get(id){
    if(!UUID.test(id||''))return {status:'no_thread',threadId:null};id=id.toLowerCase();
    if(this.pending.has(id))return this.pending.get(id);
    const work=this.read(id);this.pending.set(id,work);try{return await work;}finally{this.pending.delete(id);}
  }
  async read(id){
    if(!this.indexAt||Date.now()-this.indexAt>5000)await this.reindex();
    const files=this.index.get(id);
    if(!files)return {status:'not_found',threadId:id};
    const previous=this.reports.get(id);
    try{
      const stats=await Promise.all(files.map(file=>fs.stat(file)));
      const stamps=stats.map((stat,i)=>[files[i],stat.dev,stat.ino,stat.size,stat.mtimeMs].join(':'));
      const stamp=stamps.join('|');
      if(previous&&this.stamps.get(id)===stamp)return previous;

      // Rebuild the history once when the chain changes. Ordinary appends
      // continue from the final file's cursor, keeping the previous turn intact.
      const prefix=stamps.slice(0,-1).join('|');
      const file=files.at(-1);
      let scanner=this.scanners.get(id);
      if(!scanner||scanner.file!==file||scanner.prefix!==prefix||
         scanner.identity!==stats.at(-1).dev+':'+stats.at(-1).ino||stats.at(-1).size<scanner.offset){
        scanner=new SessionScanner(files[0]);
        scanner.prefix=prefix;
        for(const part of files){
          await scanner.continueWith(part);
          if(!scanner.seenMeta)return previous||{status:'waiting',threadId:id};
          if(scanner.sessionId!==id)return {status:'identity_mismatch',threadId:id};
        }
      }else{
        await scanner.refresh();
      }
      const report=scanner.report(id);
      this.scanners.delete(id);
      this.scanners.set(id,scanner);
      if(this.scanners.size>12)this.scanners.delete(this.scanners.keys().next().value);
      this.reports.delete(id);
      this.reports.set(id,report);
      this.stamps.set(id,stamp);
      if(this.reports.size>256){
        const oldest=this.reports.keys().next().value;
        this.reports.delete(oldest);
        this.stamps.delete(oldest);
      }
      return report;
    }catch{
      this.scanners.delete(id);
      return previous||{status:'read_error',threadId:id};
    }
  }
  async prewarm(limit=128){
    if(!this.indexAt||Date.now()-this.indexAt>10000)await this.reindex();
    const files=await Promise.all([...this.index].map(async([id,parts])=>{try{return {id,mtime:(await fs.stat(parts.at(-1))).mtimeMs};}catch{return null;}}));
    const recent=files.filter(Boolean).sort((a,b)=>b.mtime-a.mtime).slice(0,limit);
    // Yield between sessions so a newly selected thread never queues behind warmup.
    for(const {id}of recent){await this.get(id);await new Promise(resolve=>setTimeout(resolve,0));}
  }
}
