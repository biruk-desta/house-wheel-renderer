import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,access,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {createRendererServer} from './server.mjs';

const TOKEN='synthetic-renderer-test-token-000000000000000000000000';
const MP4=Buffer.from('synthetic MP4 bytes; no live renderer or Telegram');
const INPUT={entries:[{label:'Synthetic host'},{label:'Synthetic winner'}],winnerIndex:1};
const clone=value=>structuredClone(value);
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};

async function eventually(task,message='condition did not become true') {
  const deadline=Date.now()+3000;
  while(Date.now()<deadline){const value=await task();if(value)return value;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.fail(message);
}

async function fixture(t,{render=async()=>({bytes:MP4}),ttlMs=60000,maxPending=2,rendererVersion='synthetic-renderer-v1',serverOptions={}}={}) {
  const cacheDir=await mkdtemp(join(tmpdir(),'wheel-renderer-test-'));
  const renders=[];let now=1700000000000;
  const server=createRendererServer({authToken:TOKEN,cacheDir,ttlMs,maxPending,rendererVersion,now:()=>now,...serverOptions,
    render:async(job,options)=>{renders.push({job:clone(job),options});return new Promise((resolve,reject)=>{
      const abort=()=>reject(new Error('synthetic renderer cancelled'));
      const finish=(callback,value)=>{options.signal.removeEventListener('abort',abort);callback(value);};
      options.signal.addEventListener('abort',abort,{once:true});
      if(options.signal.aborted)return abort();
      Promise.resolve().then(()=>render(job,options)).then(value=>finish(resolve,value),error=>finish(reject,error));
    });}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin=`http://127.0.0.1:${server.address().port}`;
  const request=(path,{authorized=true,headers={},...options}={})=>fetch(origin+path,{...options,headers:{...(authorized?{authorization:`Bearer ${TOKEN}`}:{}) ,...headers}});
  const post=(body=INPUT,options={})=>request('/jobs',{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json',...options.headers},...options});
  const status=async id=>{const response=await request(`/jobs/${id}`);assert.equal(response.status,200);return response.json();};
  const submit=async(body=INPUT)=>{const response=await post(body);assert.equal(response.status,202);const job=await response.json();assert.match(job.id,/^[a-f0-9]{64}$/);return job;};
  const complete=id=>eventually(async()=>{const job=await status(id);return job.status==='complete'?job:false;},'synthetic render did not complete');
  t.after(async()=>{
    server.closeAllConnections?.();
    if(server.shutdown)await server.shutdown();
    else await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    await rm(cacheDir,{recursive:true,force:true});
  });
  return {server,origin,cacheDir,renders,request,post,status,submit,complete,now:()=>now,advance(ms){now+=ms;}};
}

function signedHeaders(privateKey,{timestamp,nonce=randomUUID(),method='POST',path='/jobs',body=''}={}) {
  const text=`${timestamp}\n${nonce}\n${method}\n${path}\n${body}`;
  return {'x-render-timestamp':String(timestamp),'x-render-nonce':nonce,
    'x-render-signature':sign(null,Buffer.from(text),privateKey).toString('base64')};
}

test('renderer requires an explicit shared secret and health reveals no request or credential details',async t=>{
  assert.throws(()=>createRendererServer({authToken:'',render:async()=>MP4}),/auth|token|secret/i);
  const f=await fixture(t);
  const health=await f.request('/healthz',{authorized:false});assert.equal(health.status,200);
  const text=await health.text();assert.doesNotMatch(text,new RegExp(TOKEN));assert.ok(!text.includes(f.cacheDir));assert.doesNotMatch(text,/Synthetic host|Synthetic winner/);
  for(const [path,method] of [['/jobs','POST'],['/jobs/'+'a'.repeat(64),'GET'],['/jobs/'+'a'.repeat(64)+'/video','GET']]){
    for(const headers of [{},{authorization:'Bearer synthetic-wrong-token'},{authorization:'Basic synthetic'}]){
      const response=await f.request(path,{authorized:false,method,headers,...(method==='POST'?{body:JSON.stringify(INPUT)}:{})});
      assert.equal(response.status,401);assert.doesNotMatch(await response.text(),new RegExp(TOKEN));
    }
  }
  assert.equal(f.renders.length,0,'unauthorized input must never enter the renderer');
});

test('job validation rejects malformed rosters, identities, weights, resource URL fields and unbounded fields without rendering',async t=>{
  const f=await fixture(t);
  const invalid=[null,[],{},
    {...INPUT,entries:[]},{...INPUT,entries:Array.from({length:51},()=>({label:'Name'}))},
    {...INPUT,entries:['Name']},{...INPUT,entries:[null]},{...INPUT,entries:[{label:2}]},
    {...INPUT,entries:[{label:''}]},{...INPUT,entries:[{label:'   '}]},
    {...INPUT,entries:[{label:'x'.repeat(161)}]},
    {...INPUT,entries:[{label:'bad\u0000name'}]},{...INPUT,entries:[{label:'line\nbreak'}]},
    {...INPUT,entries:[{label:'bad\u202ename'}]},{...INPUT,entries:[{label:'\ud800'}]},
    {...INPUT,entries:[{label:'Name',url:'https://synthetic.invalid/'}]},
    {...INPUT,winnerIndex:-1},{...INPUT,winnerIndex:2},{...INPUT,winnerIndex:0.5},{...INPUT,winnerIndex:'1'},
    {...INPUT,roundNumber:0},{...INPUT,roundNumber:-1},{...INPUT,roundNumber:1.5},{...INPUT,roundNumber:'1'},
    {...INPUT,roundNumber:Number.MAX_SAFE_INTEGER+1},{...INPUT,weights:[0,1]},
    {...INPUT,videoUrl:'http://127.0.0.1/private'},{...INPUT,duration:999999}];
  for(const input of invalid){const response=await f.post(input);assert.equal(response.status,400,JSON.stringify(input));await response.arrayBuffer();}
  const malformed=await f.request('/jobs',{method:'POST',headers:{'content-type':'application/json'},body:'{"entries":'});assert.equal(malformed.status,400);await malformed.arrayBuffer();
  const oversized=await f.request('/jobs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...INPUT,padding:'x'.repeat(17*1024)})});assert.equal(oversized.status,413);await oversized.arrayBuffer();
  assert.equal(f.renders.length,0);
});

test('the full supported roster and Unicode label bounds reach the renderer unchanged with a strict chosen index',async t=>{
  const f=await fixture(t),entries=Array.from({length:50},(_,index)=>({label:index===49?'🐷'.repeat(160):`Recipient ${index}`}));
  const job=await f.submit({entries,winnerIndex:49,roundNumber:7});await f.complete(job.id);
  assert.equal(f.renders.length,1);
  assert.deepEqual(f.renders[0].job.input.entries,entries);assert.equal(f.renders[0].job.input.winnerIndex,49);assert.equal(f.renders[0].job.input.roundNumber,7);
});

test('URL-shaped display names remain literal labels and cause no external network requests',async t=>{
  const f=await fixture(t),entries=['John.Doe','Jane.Doe','example.com','https://example.invalid'].map(label=>({label}));
  const originalFetch=globalThis.fetch,requests=[];
  globalThis.fetch=(input,options)=>{
    const target=new URL(typeof input==='string'?input:input.url);
    requests.push(target.href);
    assert.equal(target.origin,f.origin,'literal display names must never become network resources');
    return originalFetch(input,options);
  };
  try {
    const job=await f.submit({entries,winnerIndex:3,roundNumber:9});await f.complete(job.id);
    assert.equal(f.renders.length,1);assert.deepEqual(f.renders[0].job.input.entries,entries);
    assert.equal(f.renders[0].job.input.winnerIndex,3);assert.equal(f.renders[0].job.input.roundNumber,9);
    const video=await f.request(`/jobs/${job.id}/video`);assert.equal(video.status,200);assert.deepEqual(Buffer.from(await video.arrayBuffer()),MP4);
    assert.ok(requests.length>0);assert.ok(requests.every(url=>new URL(url).origin===f.origin));
  } finally { globalThis.fetch=originalFetch; }
});

test('canonical retries reuse one pending/completed job and never rerender an agreed outcome',async t=>{
  const gate=deferred(),f=await fixture(t,{render:async()=>{await gate.promise;return {bytes:MP4};}});
  t.after(()=>gate.resolve());
  const first=await f.submit();
  const retries=await Promise.all(Array.from({length:8},(_,index)=>f.post(index%2?{winnerIndex:1,entries:clone(INPUT.entries)}:clone(INPUT))));
  for(const response of retries){assert.equal(response.status,202);assert.equal((await response.json()).id,first.id);}
  await eventually(()=>f.renders.length===1);assert.equal(f.renders.length,1);
  gate.resolve();await f.complete(first.id);
  const completed=await f.post();assert.equal(completed.status,200);assert.equal((await completed.json()).id,first.id);assert.equal(f.renders.length,1);
  const video=await f.request(`/jobs/${first.id}/video`);assert.equal(video.status,200);assert.match(video.headers.get('content-type'),/^video\/mp4/);assert.deepEqual(Buffer.from(await video.arrayBuffer()),MP4);
});

test('one active render and two queued jobs bound resource use, with duplicate jobs consuming no extra slot',async t=>{
  const gate=deferred(),f=await fixture(t,{render:async()=>{await gate.promise;return {bytes:MP4};}});
  t.after(()=>gate.resolve());
  const one=await f.submit();await eventually(()=>f.renders.length===1);
  const two=await f.submit({...INPUT,roundNumber:2}),three=await f.submit({...INPUT,roundNumber:3});
  const duplicate=await f.post({...INPUT,roundNumber:2});assert.equal(duplicate.status,202);assert.equal((await duplicate.json()).id,two.id);
  const overflow=await f.post({...INPUT,roundNumber:4});assert.equal(overflow.status,503);await overflow.arrayBuffer();
  assert.equal(f.renders.length,1);assert.equal((await f.status(one.id)).status,'rendering');
  assert.equal((await f.status(two.id)).status,'queued');assert.equal((await f.status(three.id)).status,'queued');
  gate.resolve();await Promise.all([one,two,three].map(job=>f.complete(job.id)));
  assert.equal(f.renders.length,3);assert.deepEqual(f.renders.map(render=>render.job.id),[one.id,two.id,three.id]);
});

test('video retrieval is authenticated, unavailable while pending, and never serves caller-selected paths',async t=>{
  const gate=deferred(),f=await fixture(t,{render:async()=>{await gate.promise;return {bytes:MP4};}});
  t.after(()=>gate.resolve());
  const job=await f.submit();
  const pending=await f.request(`/jobs/${job.id}/video`);assert.equal(pending.status,409);await pending.arrayBuffer();
  const unauthenticated=await f.request(`/jobs/${job.id}/video`,{authorized:false});assert.equal(unauthenticated.status,401);await unauthenticated.arrayBuffer();
  for(const path of ['/jobs/'+'b'.repeat(64),'/jobs/'+'b'.repeat(64)+'/video','/jobs/%2e%2e%2fserver.mjs/video','/server.mjs','/.env']){
    const response=await f.request(path);assert.equal(response.status,404);await response.arrayBuffer();
  }
  gate.resolve();await f.complete(job.id);
});

test('render failures disclose a bounded public error, retain retry identity and release the next queue slot',async t=>{
  const gate=deferred();let count=0;
  const f=await fixture(t,{render:async()=>{if(++count===1){await gate.promise;throw new Error('SECRET_RENDER_TOKEN /private/secret-path ffmpeg stderr');}return {bytes:MP4};}});
  t.after(()=>gate.resolve());
  const failed=await f.submit(),next=await f.submit({...INPUT,roundNumber:2});gate.resolve();
  const state=await eventually(async()=>{const value=await f.status(failed.id);return value.status==='failed'?value:false;});
  assert.doesNotMatch(JSON.stringify(state),/SECRET_RENDER_TOKEN|secret-path|ffmpeg stderr/);
  await f.complete(next.id);assert.equal(f.renders.length,2);
  const retry=await f.post();assert.equal((await retry.json()).id,failed.id);assert.equal(f.renders.length,2);
  const unavailable=await f.request(`/jobs/${failed.id}/video`);assert.equal(unavailable.status,409);await unavailable.arrayBuffer();
});

test('cache expiry removes completed content while active and queued renders retain their original identity',async t=>{
  const gate=deferred(),f=await fixture(t,{ttlMs:1000,render:async()=>{await gate.promise;return {bytes:MP4};}});
  t.after(()=>gate.resolve());
  const first=await f.submit();await eventually(()=>f.renders.length===1);
  const next=await f.submit({...INPUT,roundNumber:2});f.advance(2000);
  assert.equal((await f.status(first.id)).status,'rendering');assert.equal((await f.status(next.id)).status,'queued');
  const same=await f.post();assert.equal((await same.json()).id,first.id);assert.equal(f.renders.length,1);
  gate.resolve();await f.complete(first.id);await f.complete(next.id);
  const outputPath=f.renders[0].options.outputPath;await access(outputPath);
  f.advance(1001);
  const expired=await f.request(`/jobs/${first.id}`);assert.equal(expired.status,404);await expired.arrayBuffer();
  const video=await f.request(`/jobs/${first.id}/video`);assert.equal(video.status,404);await video.arrayBuffer();
  await eventually(async()=>{try{await access(outputPath);return false;}catch(error){if(error.code==='ENOENT')return true;throw error;}},'expired video was not deleted');
  const recreated=await f.submit();assert.equal(recreated.id,first.id);await f.complete(recreated.id);assert.equal(f.renders.length,3);
});

async function signedFixture(t,{publicKeyEncoding='pem',...options}={}) {
  const keys=generateKeyPairSync('ed25519');
  const publicKey=publicKeyEncoding==='pem'?keys.publicKey.export({type:'spki',format:'pem'}):keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const f=await fixture(t,{...options,serverOptions:{authToken:undefined,publicKey,...options.serverOptions}});
  const signedRequest=(path,{method='GET',body='',timestamp=f.now(),nonce=randomUUID(),signPath=path,signMethod=method,signBody=body,...extra}={})=>
    f.request(path,{authorized:false,method,...(method==='POST'?{body}:{}),...extra,headers:{'content-type':'application/json',
      ...signedHeaders(keys.privateKey,{timestamp,nonce,method:signMethod,path:signPath,body:signBody}),...extra.headers}});
  const status=async id=>{const response=await signedRequest(`/jobs/${id}`);assert.equal(response.status,200);return response.json();};
  const complete=id=>eventually(async()=>{const value=await status(id);return value.status==='complete'?value:false;});
  return {...f,keys,signedRequest,signedStatus:status,signedComplete:complete};
}

test('Ed25519 signed requests work with PEM and base64 SPKI keys for every protected route without a bearer secret',async t=>{
  for(const publicKeyEncoding of ['pem','base64']){
    const f=await signedFixture(t,{publicKeyEncoding});
    const response=await f.signedRequest('/jobs',{method:'POST',body:JSON.stringify(INPUT)});assert.equal(response.status,202);
    const job=await response.json();await f.signedComplete(job.id);
    const retry=await f.signedRequest('/jobs',{method:'POST',body:JSON.stringify(INPUT)});assert.equal(retry.status,200);assert.equal((await retry.json()).id,job.id);
    const video=await f.signedRequest(`/jobs/${job.id}/video`);assert.equal(video.status,200);assert.deepEqual(Buffer.from(await video.arrayBuffer()),MP4);
    const wrongBearer=await f.request(`/jobs/${job.id}`);assert.equal(wrongBearer.status,401);await wrongBearer.arrayBuffer();
    assert.equal(f.renders.length,1);
  }
});

test('request signatures bind exact raw body, method and path and reject stale timestamps or altered signatures',async t=>{
  const f=await signedFixture(t),body=JSON.stringify(INPUT);
  const invalid=[
    {method:'POST',body:body+' ',signBody:body},
    {method:'POST',body,signPath:'/jobs/'+'a'.repeat(64)},
    {method:'POST',body,signMethod:'GET'},
    {method:'POST',body,timestamp:f.now()-300001},
    {method:'POST',body,timestamp:f.now()+300001},
    {method:'POST',body,headers:{'x-render-signature':Buffer.alloc(64).toString('base64')}},
    {method:'POST',body,headers:{'x-render-nonce':'not-a-UUID'}},
  ];
  for(const options of invalid){const response=await f.signedRequest('/jobs',options);assert.equal(response.status,401,JSON.stringify(options));await response.arrayBuffer();}
  assert.equal(f.renders.length,0);
  const valid=await f.signedRequest('/jobs',{method:'POST',body});assert.equal(valid.status,202);const job=await valid.json();await f.signedComplete(job.id);
  const pathTamper=await f.signedRequest(`/jobs/${job.id}/video`,{signPath:`/jobs/${job.id}`});assert.equal(pathTamper.status,401);await pathTamper.arrayBuffer();
  const query=await f.signedRequest(`/jobs/${job.id}?other=1`);assert.equal(query.status,404);await query.arrayBuffer();
});

test('successful signature nonces cannot replay, including future-dated signatures still inside their valid window',async t=>{
  const f=await signedFixture(t),body=JSON.stringify(INPUT),nonce=randomUUID(),timestamp=f.now()+240000;
  const headers=signedHeaders(f.keys.privateKey,{timestamp,nonce,method:'POST',path:'/jobs',body});
  const first=await f.request('/jobs',{authorized:false,method:'POST',headers:{'content-type':'application/json',...headers},body});
  assert.equal(first.status,202);const job=await first.json();await f.signedComplete(job.id);
  const replay=()=>f.request('/jobs',{authorized:false,method:'POST',headers:{'content-type':'application/json',...headers},body});
  const immediate=await replay();assert.equal(immediate.status,401);await immediate.arrayBuffer();
  f.advance(300001);
  const afterFiveMinutes=await replay();assert.equal(afterFiveMinutes.status,401);await afterFiveMinutes.arrayBuffer();
  assert.equal(f.renders.length,1,'a future timestamp must not regain replay authority before its signed validity expires');
});

test('a render deadline aborts the worker, removes incomplete video and releases a queued job',async t=>{
  let started=0,aborted=false;
  const f=await fixture(t,{serverOptions:{renderDeadlineMs:40},render:async(_job,{signal})=>{
    if(++started===1)return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(new Error('synthetic abort'));},{once:true}));
    return {bytes:MP4};
  }});
  const first=await f.submit(),second=await f.submit({...INPUT,roundNumber:2});
  const failed=await eventually(async()=>{const value=await f.status(first.id);return value.status==='failed'?value:false;});
  assert.equal(failed.error,'render_timeout');assert.equal(aborted,true);await f.complete(second.id);
  await assert.rejects(()=>access(f.renders[0].options.outputPath));assert.equal(f.renders.length,2);
});

test('the internal renderer page requires its separate loopback token and is never a public demo or script directory',async t=>{
  const f=await fixture(t),job=await f.submit();await f.complete(job.id);
  for(const options of [{authorized:false},{},{headers:{'x-wheel-internal':TOKEN}}]){
    const response=await f.request('/internal/wheel.html',options);assert.equal(response.status,404);await response.arrayBuffer();
  }
  const internal=await f.request('/internal/wheel.html',{authorized:false,headers:{'x-wheel-internal':f.renders[0].options.internalToken}});
  assert.equal(internal.status,200);assert.match(internal.headers.get('content-security-policy'),/connect-src 'none'/);
  const page=await internal.text();assert.match(page,/<canvas/);assert.ok(!page.includes(TOKEN));assert.ok(!page.includes(f.renders[0].options.internalToken));
  for(const path of ['/','/public/wheel.html','/renderer.mjs','/server.mjs']){const response=await f.request(path);assert.equal(response.status,404);await response.arrayBuffer();}
});

test('the default cache fingerprint changes when the bundled template changes',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'wheel-template-test-')),wheelHtmlPath=join(directory,'wheel.html');
  t.after(()=>rm(directory,{recursive:true,force:true}));
  await writeFile(wheelHtmlPath,'<!doctype html><canvas>first synthetic template</canvas>');
  const first=await fixture(t,{serverOptions:{rendererVersion:undefined,wheelHtmlPath}}),firstJob=await first.submit();await first.complete(firstJob.id);
  await writeFile(wheelHtmlPath,'<!doctype html><canvas>second synthetic template</canvas>');
  const second=await fixture(t,{serverOptions:{rendererVersion:undefined,wheelHtmlPath}}),secondJob=await second.submit();await second.complete(secondJob.id);
  assert.notEqual(secondJob.id,firstJob.id,'a changed renderer template cannot silently reuse the prior visual artifact');
  assert.notEqual((await first.status(firstJob.id)).rendererVersion,(await second.status(secondJob.id)).rendererVersion);
});
