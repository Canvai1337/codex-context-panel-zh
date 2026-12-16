import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SessionScanner,SessionStore,splitInstructions} from '../data.mjs';
import {isAppTarget} from '../cdp.mjs';
import {ID,ID2} from '../fixture.mjs';
const record=(type,payload)=>JSON.stringify({type,payload,timestamp:'2026-10-30T02:00:00Z'})+'\n';
const usage=(n=100)=>record('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:n-5,output_tokens:5,total_tokens:n,cached_input_tokens:50},total_token_usage:{total_tokens:1000000},model_context_window:1000}});
const message=text=>record('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]});
test('incremental UTF-8, partial lines, exact totals, no transcript export',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ctx-test-'));const file=path.join(dir,'test.jsonl');
 try{
  const input=record('session_meta',{id:ID,base_instructions:{text:'系统指令'}})+message('中文消息 BOSS');
  const bytes=Buffer.from(input+usage());const split=Buffer.from(input).length+25;
  await fs.writeFile(file,bytes.subarray(0,split));const scanner=new SessionScanner(file);await scanner.refresh();assert.equal(scanner.report(ID).used,null);
  await fs.appendFile(file,bytes.subarray(split));await scanner.refresh();const r=scanner.report(ID);
  assert.equal(r.used,100);assert.equal(r.sessionTotal,1000000);assert.equal(r.percent,10);assert.equal(r.remaining,900);
  assert.equal(r.rows.reduce((s,r)=>s+(r.tokens||0),0),100);assert.equal(r.rows.find(r=>r.key==='mcp').tokens,null);
  assert(!JSON.stringify(r).includes('中文消息'));assert(!JSON.stringify(r).includes('系统指令'));const offset=scanner.offset;await scanner.refresh();assert.equal(scanner.offset,offset);
  assert.equal(scanner.report(ID2).status,'identity_mismatch');
  await fs.appendFile(file,record('compacted',{message:'压缩摘要'}));await scanner.refresh();assert.equal(scanner.report(ID).status,'compacting');assert.equal(scanner.report(ID).used,null);
  await fs.appendFile(file,message('新消息')+usage(40));await scanner.refresh();assert.equal(scanner.report(ID).used,40);assert.equal(scanner.report(ID).compactions,1);assert(scanner.report(ID).rows.find(r=>r.key==='summary').observable);
  await fs.writeFile(file,record('session_meta',{id:ID})+usage(20));await scanner.refresh();assert.equal(scanner.report(ID).used,20);assert.equal(scanner.compactions,0);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('chat lookup is explicit, and never falls back to newest session',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ctx-store-'));try{
  await fs.mkdir(path.join(dir,'sessions'));await fs.writeFile(path.join(dir,'sessions',`rollout-${ID}.jsonl`),record('session_meta',{id:ID})+usage());
  const store=new SessionStore(dir);assert.equal((await store.get(ID)).used,100);assert.equal((await store.get(ID2)).status,'not_found');assert.equal((await store.get('../../auth.json')).status,'no_thread');
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('instruction sections are split without double attribution',()=>{
 const rows=splitInstructions('系统<skills_instructions>技能</skills_instructions><tools>工具</tools>');
 assert.equal(rows.get('system'),Buffer.byteLength('系统'));assert.equal(rows.size,3);
});
test('world-state hashes and encrypted reasoning are excluded; counters freeze at event',()=>{
 const scanner=new SessionScanner('unused');scanner.ingest({type:'session_meta',payload:{id:ID}});
 scanner.ingest({type:'world_state',payload:{state:{tools:'x'.repeat(100000)}}});
 scanner.ingest({type:'response_item',payload:{type:'reasoning',encrypted_content:'y'.repeat(100000),summary:[]}});
 scanner.ingest(JSON.parse(usage()));const before=scanner.report(ID).rows.map(r=>r.tokens);
 scanner.ingest(JSON.parse(message('new content after usage')));assert.deepEqual(scanner.report(ID).rows.map(r=>r.tokens),before);
});
test('only main app and popped-out task renderer targets are eligible',()=>{
 assert(isAppTarget({type:'page',url:'app://-/index.html'}));assert(isAppTarget({type:'page',url:`app://-/index.html?initialRoute=/local/${ID}`}));
 assert(!isAppTarget({type:'page',url:'app://-/index.html?initialRoute=/avatar-overlay'}));assert(!isAppTarget({type:'page',url:'https://chatgpt.com'}));
 assert(isAppTarget({type:'page',url:'app://-/detached-window.html?initialRoute=%2Fdetached-window'}));
 assert(!isAppTarget({type:'page',url:'app://-/detached-window.html?initialRoute=/avatar-overlay'}));
});
test('tool requests and compaction retain the completed turn until task_complete or abort',()=>{
 const s=new SessionScanner('unused');s.ingest({type:'session_meta',payload:{id:ID}});s.ingest(JSON.parse(usage(100)));
 const event=type=>s.ingest({type:'event_msg',payload:{type}});
 event('task_started');s.ingest(JSON.parse(usage(200)));assert.equal(s.report(ID).used,100);assert.equal(s.report(ID).turnActive,true);
 s.ingest({type:'compacted',payload:{message:'摘要'}});assert.equal(s.report(ID).used,100);assert.equal(s.report(ID).status,'ready');
 s.ingest(JSON.parse(usage(50)));event('task_complete');assert.equal(s.report(ID).used,50);assert.equal(s.report(ID).turnActive,false);
 event('task_started');s.ingest(JSON.parse(usage(70)));event('turn_aborted');assert.equal(s.report(ID).used,70);
});
test('background warmup loads unselected sessions and discovers a newly created log',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ctx-warm-'));try{
  await fs.mkdir(path.join(dir,'sessions'));const file=id=>path.join(dir,'sessions',`rollout-${id}.jsonl`);
  await fs.writeFile(file(ID),record('session_meta',{id:ID})+usage(100));const store=new SessionStore(dir);await store.prewarm();assert.equal(store.reports.get(ID).used,100);
  await fs.writeFile(file(ID2),record('session_meta',{id:ID2})+usage(200));store.indexAt=0;await store.prewarm();assert.equal(store.reports.get(ID2).used,200);
  const scanner=store.scanners.get(ID);await store.prewarm();assert.equal(store.scanners.get(ID),scanner);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('a model change waits for the new model usage instead of reusing old capacity',()=>{
 const scanner=new SessionScanner('unused');
 const model=name=>scanner.ingest({type:'turn_context',payload:{model:name}});
 const tokens=(used,window)=>{
  const event=JSON.parse(usage(used));
  event.payload.info.model_context_window=window;
  scanner.ingest(event);
 };
 scanner.ingest({type:'session_meta',payload:{id:ID}});
 model('gpt-6.2-sol');tokens(82840,828400);
 assert.equal(scanner.report(ID).percent,10);
 model('gpt-6.2-astra');
 assert.equal(scanner.report(ID).used,null);
 assert.equal(scanner.report(ID).window,null);
 tokens(200);
 assert.equal(scanner.report(ID).used,200);
 assert.equal(scanner.report(ID).percent,null);
 tokens(23000,230000);
 assert.equal(scanner.report(ID).percent,10);
 assert.equal(scanner.report(ID).remaining,207000);
});

test('rotated rollouts follow the thread, preserve the previous turn and resume incremental reads',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ctx-rotation-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const sessions=path.join(dir,'sessions');
 await fs.mkdir(sessions);
 const base=path.join(sessions,`rollout-2026-12-15T01-00-00-${ID}.jsonl`);
 const next=path.join(sessions,`rollout-2026-12-15T02-00-00-${ID}_${ID2}.jsonl`);
 const header=record('session_meta',{id:ID});
 await fs.writeFile(base,header+usage(750));
 const store=new SessionStore(dir);
 assert.equal((await store.get(ID)).used,750);
 await fs.writeFile(next,header+record('event_msg',{type:'task_started'})+record('compacted',{message:'summary'})+usage(350));
 await fs.utimes(base,new Date(),new Date(Date.now()+60000));
 await store.reindex();
 const active=await store.get(ID);
 assert.equal(active.turnActive,true);
 assert.equal(active.used,750);
 assert.equal((await store.get(ID2)).status,'not_found');
 await fs.appendFile(next,record('event_msg',{type:'task_complete'}));
 const report=await store.get(ID);
 assert.equal(report.used,350);
 assert.equal(report.remaining,650);
 assert.equal(report.compactions,1);
 const scanner=store.scanners.get(ID);
 await fs.appendFile(next,usage(410));
 assert.equal((await store.get(ID)).used,410);
 assert.equal(store.scanners.get(ID),scanner);
 await fs.writeFile(next,record('session_meta',{id:ID2})+usage(55));
 assert.equal((await store.get(ID)).status,'identity_mismatch');
});

test('a fork retains its own identity when the parent metadata is replayed',()=>{
 const scanner=new SessionScanner('unused');
 scanner.ingest({type:'session_meta',payload:{id:ID2,forked_from_id:ID}});
 scanner.ingest({type:'session_meta',payload:{id:ID}});
 scanner.ingest(JSON.parse(usage(330)));
 assert.equal(scanner.report(ID2).used,330);
 assert.equal(scanner.report(ID).status,'identity_mismatch');
});
