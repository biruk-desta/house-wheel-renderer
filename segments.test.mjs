import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtemp,rm,writeFile,readFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createRendererServer} from './server.mjs';
import {VIDEO,wheelFrameRange,probeWheelVideo} from './renderer.mjs';
import {createSegmentCoordinator,concatWheelSegments} from './coordinator.mjs';

const TOKEN='synthetic-internal-segment-token-00000000000000000000',VERSION='e'.repeat(64);
const ORIGINS=['https://segment-one.up.railway.app','https://segment-two.up.railway.app'];
const INPUT={entries:[{label:'Synthetic host'},{label:'Synthetic saved winner'}],winnerIndex:1,roundNumber:7};
const pair=generateKeyPairSync('ed25519'),PUBLIC=pair.publicKey.export({type:'spki',format:'pem'});
const clone=value=>structuredClone(value),deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const bytes=index=>{const value=Buffer.alloc(32);value.writeUInt32BE(24,0);value.write('ftypisom',4);value[20]=index;value.writeUInt32BE(8,24);value.write('mdat',28);return value;};
const metadata=(frameCount,size=32)=>({bytes:size,width:720,height:784,fps:30,frameCount,durationSeconds:frameCount/30,mime:'video/mp4'});
async function eventually(task){const end=Date.now()+3000;while(Date.now()<end){const result=await task();if(result)return result;await new Promise(done=>setTimeout(done,5));}assert.fail('test condition timed out');}

async function serverFixture(t,{segmentIndex=null,render=async(_job,options)=>({bytes:bytes(options.frameStart/180)}),...extra}={}){
 const directory=await mkdtemp(join(tmpdir(),'wheel-segment-http-')),calls=[];
 const server=createRendererServer({authToken:TOKEN,rendererVersion:VERSION,cacheDir:directory,segmentIndex,
  ...extra,render:async(job,options)=>{calls.push({input:clone(job.input),options});return render(job,options);}});
 server.listen(0,'127.0.0.1');await once(server,'listening');const origin=`http://127.0.0.1:${server.address().port}`;
 t.after(async()=>{server.closeAllConnections?.();await server.shutdown();await rm(directory,{recursive:true,force:true});});
 const request=(path,options={})=>fetch(origin+path,{...options,headers:{authorization:`Bearer ${TOKEN}`,...options.headers}});
 const post=input=>request('/jobs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input||INPUT)});
 const completed=async id=>eventually(async()=>{const response=await request('/jobs/'+id);assert.equal(response.status,200);const job=await response.json();return job.status==='complete'?job:false;});
 return {server,directory,calls,origin,request,post,completed};
}

test('fixed helper modes own exactly frames 180–359 and 360–539 and expose bounded six-second metadata',async t=>{
 const ids=[];
 for(const segmentIndex of [null,'1',2]){
  const f=await serverFixture(t,{segmentIndex});const response=await f.post();assert.equal(response.status,202);const submitted=await response.json(),job=await f.completed(submitted.id);ids.push(job.id);
  const index=segmentIndex===null?null:Number(segmentIndex),start=index===null?0:index*180,count=index===null?540:180;
  assert.equal(job.segmentIndex,index);assert.equal(job.startFrame,start);assert.equal(job.frameCount,count);assert.equal(job.frames,count);
  assert.equal(job.durationSeconds,count/30);assert.equal(job.width,720);assert.equal(job.height,784);assert.equal(job.fps,30);assert.equal(job.mime,'video/mp4');assert.equal(job.rendererVersion,VERSION);
  assert.equal(f.calls[0].options.frameStart,start);assert.equal(f.calls[0].options.frameCount,count);assert.deepEqual(f.calls[0].input,INPUT);
  for(const extra of [{frameStart:0},{frameCount:540},{segmentIndex:0}]){const invalid=await f.post({...INPUT,...extra});assert.equal(invalid.status,400);await invalid.arrayBuffer();}
 }
 assert.equal(new Set(ids).size,3,'full and helper jobs cannot reuse another mode’s cached artifact');
});

test('segment/service roles reject ambiguous modes, public-key helpers and caller-controlled peer URLs',()=>{
 for(const segmentIndex of [0,3,-1,'0','3','01','1.0',' 1',true,{},[]])assert.throws(()=>createRendererServer({authToken:TOKEN,segmentIndex}),/segment|mode|config|options/i);
 assert.throws(()=>createRendererServer({authToken:TOKEN,publicKey:PUBLIC,segmentIndex:1}),/segment|auth|config|key|options/i);
 assert.throws(()=>createRendererServer({authToken:TOKEN,segmentIndex:1,segmentOrigins:ORIGINS}),/segment|auth|config|origins|options/i);
 assert.throws(()=>createRendererServer({authToken:TOKEN,segmentOrigins:ORIGINS,internalToken:TOKEN}),/auth|config|key|options|signature/i);
 for(const origins of [[],[ORIGINS[0]],[...ORIGINS,ORIGINS[0]],[ORIGINS[0],ORIGINS[0]],
  ['http://segment-one.up.railway.app',ORIGINS[1]],['https://127.0.0.1',ORIGINS[1]],
  ['https://segment-one.up.railway.app.evil.invalid',ORIGINS[1]],['https://user@segment-one.up.railway.app',ORIGINS[1]],
  [ORIGINS[0]+'/jobs',ORIGINS[1]],[ORIGINS[0]+'?x=1',ORIGINS[1]],[ORIGINS[0]+'#fragment',ORIGINS[1]]]){
  assert.throws(()=>createSegmentCoordinator({origins,internalToken:TOKEN,rendererVersion:VERSION}),/origin|segment|config|railway|peer/i);
 }
});

test('low-level frame ranges preserve absolute 30-fps positions without changing the 540-frame full default',()=>{
 assert.deepEqual(wheelFrameRange(),{frameStart:0,frameCount:540,durationSeconds:18});
 for(const start of [0,180,360])assert.deepEqual(wheelFrameRange(start,180),{frameStart:start,frameCount:180,durationSeconds:6});
 assert.deepEqual(wheelFrameRange(537,3),{frameStart:537,frameCount:3,durationSeconds:.1});assert.equal(VIDEO.fps,30);
 for(const args of [[-1,180],[1.5,180],[0,0],[360,181],[540,1],[0,541],['180',180],[180,'180'],[NaN,1],[0,Infinity]])assert.throws(()=>wheelFrameRange(...args),/frame_range/);
});

test('coordinator uses only its two configured HTTPS peers, genuine 15-second status polls, and the exact saved input',async t=>{
 const gates=[deferred(),deferred()],peers=[];
 for(let index=0;index<2;index++)peers.push(await serverFixture(t,{segmentIndex:index+1,render:async(_job,options)=>{await gates[index].promise;return {bytes:bytes(options.frameStart/180)};}}));
 const directory=await mkdtemp(join(tmpdir(),'wheel-coordinator-http-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const outputPath=join(directory,'joined.mp4'),requests=[],delays=[],local=[],concatInputs=[];let cold=true;
 const coordinator=createSegmentCoordinator({origins:ORIGINS,internalToken:TOKEN,rendererVersion:VERSION,
  renderLocal:async(job,options)=>{local.push({input:clone(job.input),options});await writeFile(options.outputPath,bytes(0));return {path:options.outputPath,...metadata(180)};},
  fetchImpl:async(url,options)=>{
   const parsed=new URL(url),index=ORIGINS.indexOf(parsed.origin);assert.ok(index>=0);assert.equal(parsed.search,'');assert.equal(new Headers(options.headers).get('authorization'),`Bearer ${TOKEN}`);
   assert.equal(new Headers(options.headers).has('x-render-signature'),false,'internal peers never receive the Worker signing protocol or key');
   requests.push({origin:parsed.origin,path:parsed.pathname,method:options.method||'GET',body:options.body});
   if(cold&&index===0){cold=false;return new Response('cold start',{status:503});}
   return fetch(peers[index].origin+parsed.pathname,options);
  },
  sleep:async(ms,{signal})=>{assert.equal(signal?.aborted,false);delays.push(ms);gates.forEach(gate=>gate.resolve());await new Promise(done=>setTimeout(done,5));},
  probe:async(path,options)=>metadata(options.frameCount,(await readFile(path)).length),
  concat:async(paths,destination,options)=>{assert.equal(options.signal.aborted,false);concatInputs.push(await Promise.all(paths.map(path=>readFile(path))));await writeFile(destination,Buffer.from('synthetic full video'));return metadata(540,20);},
 });
 const controller=new AbortController(),result=await coordinator({id:'a'.repeat(64),input:clone(INPUT)},{signal:controller.signal,outputPath,maxBytes:45*1024*1024,deadlineMs:60000,origin:'http://127.0.0.1:9000',internalToken:'local-page-token'});
 assert.equal(local.length,1);assert.deepEqual(local[0].input,INPUT);assert.equal(local[0].options.frameStart,0);assert.equal(local[0].options.frameCount,180);
 assert.ok(delays.length>=2);assert.ok(delays.every(ms=>ms===15000),'production status polling uses a genuine 15-second interval');
 const posted=requests.filter(request=>request.method==='POST');assert.ok(posted.length>=2);for(const request of posted)assert.deepEqual(JSON.parse(request.body),INPUT);
 assert.deepEqual(concatInputs[0],[bytes(0),bytes(1),bytes(2)],'the immutable segments are concatenated in absolute frame order');
 assert.equal(result.path,outputPath);assert.equal(result.frameCount,540);assert.equal(result.durationSeconds,18);
 assert.deepEqual(await readdir(directory),['joined.mp4'],'temporary segment files are removed after success');
});

test('coordinator cancellation aborts local and peer work, never concatenates and removes temporary files',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'wheel-coordinator-abort-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const entered=deferred(),signals=[];let concatCalls=0;
 const pending=signal=>new Promise((_resolve,reject)=>{signals.push(signal);entered.resolve();if(signal.aborted)return reject(new Error('synthetic cancelled'));signal.addEventListener('abort',()=>reject(new Error('synthetic cancelled')),{once:true});});
 const coordinator=createSegmentCoordinator({origins:ORIGINS,internalToken:TOKEN,rendererVersion:VERSION,
  renderLocal:async(_job,options)=>pending(options.signal),fetchImpl:async(_url,options)=>pending(options.signal),
  concat:async()=>{concatCalls++;},probe:async()=>metadata(180),
 });
 const controller=new AbortController(),work=coordinator({id:'b'.repeat(64),input:INPUT},{signal:controller.signal,outputPath:join(directory,'cancelled.mp4'),maxBytes:45*1024*1024,deadlineMs:60000,origin:'http://127.0.0.1:9000',internalToken:'local-page-token'});
 await entered.promise;controller.abort();await assert.rejects(work,/segment_render_failed|cancel|abort/i);assert.equal(concatCalls,0);assert.ok(signals.length>0&&signals.every(signal=>signal.aborted));assert.deepEqual(await readdir(directory),[]);
});

let ffmpeg=process.env.FFMPEG_PATH||'ffmpeg',ffprobe=process.env.FFPROBE_PATH||'ffprobe',hasFfmpeg=true;
const exec=promisify(execFile);
try{await exec(ffmpeg,['-version']);await exec(ffprobe,['-version']);}catch{hasFfmpeg=false;}
const frameHashes=async file=>{
 const {stdout}=await exec(ffmpeg,['-hide_banner','-loglevel','error','-threads','1','-i',file,'-map','0:v:0','-pix_fmt','yuv420p','-f','framemd5','pipe:1'],{maxBuffer:1024*1024});
 return stdout.split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split(',').at(-1).trim());
};

test('real FFmpeg stream-copy concat preserves every decoded frame of three six-second segments in exact order',{
 skip:!hasFfmpeg,timeout:120000,
},async t=>{
 const directory=await mkdtemp(join(tmpdir(),'wheel-concat-proof-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const paths=[];
 for(let index=0;index<3;index++){
  const file=join(directory,`segment-${index}.mp4`);paths.push(file);
  await exec(ffmpeg,['-hide_banner','-loglevel','error','-y','-threads','1','-f','lavfi','-i','testsrc2=size=720x784:rate=30:duration=6','-vf',`hue=h=${index*120}`,
   '-an','-c:v','libx264','-threads','1','-filter_threads','1','-preset','ultrafast','-crf','23','-pix_fmt','yuv420p','-profile:v','main','-level:v','3.1','-frames:v','180','-movflags','+faststart',file],{maxBuffer:1024*1024});
  const metadata=await probeWheelVideo(file,{frameCount:180,ffprobePath:ffprobe});assert.equal(metadata.durationSeconds,6);assert.equal(metadata.frameCount,180);
 }
 const outputPath=join(directory,'full.mp4');await concatWheelSegments(paths,outputPath,{signal:new AbortController().signal,maxBytes:45*1024*1024,ffmpegPath:ffmpeg,ffprobePath:ffprobe});
 const joined=await probeWheelVideo(outputPath,{frameCount:540,ffprobePath:ffprobe});assert.equal(joined.durationSeconds,18);assert.equal(joined.frameCount,540);assert.equal(joined.width,720);assert.equal(joined.height,784);assert.equal(joined.fps,30);
 const originals=[];for(const file of paths){const hashes=await frameHashes(file);assert.equal(hashes.length,180);assert.ok(new Set(hashes).size>100,'moving synthetic source makes frame-order checks meaningful');originals.push(...hashes);}
 assert.deepEqual(await frameHashes(outputPath),originals,'no frame is rerendered, dropped, duplicated or reordered at the two segment boundaries');
 const {stdout}=await exec(ffprobe,['-v','error','-select_streams','v:0','-show_entries','frame=best_effort_timestamp_time','-of','json',outputPath],{maxBuffer:1024*1024});
 const frames=JSON.parse(stdout).frames;assert.equal(frames.length,540);frames.forEach((frame,index)=>assert.ok(Math.abs(Number(frame.best_effort_timestamp_time)-index/30)<0.00001,`continuous timestamp at frame ${index}`));
});
