import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,access} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const htmlUrl=new URL('./public/wheel.html',import.meta.url);
const html=await readFile(htmlUrl,'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script,'the renderer has a bundled inline implementation');
const json=value=>JSON.parse(JSON.stringify(value));

// The real page script runs unchanged with a minimal canvas double. This keeps
// exhaustive timing/identity tests independent of GPU speed and availability;
// a separate browser test below checks the real shader and final pixels.
async function model(input) {
  const uniforms=new Map(),drawn=[];
  const gl={VERTEX_SHADER:1,FRAGMENT_SHADER:2,COMPILE_STATUS:3,LINK_STATUS:4,TEXTURE_2D:5,RGBA8:6,RGBA:7,UNSIGNED_BYTE:8,TEXTURE_MIN_FILTER:9,LINEAR_MIPMAP_LINEAR:10,TRIANGLES:11,
    createProgram:()=>({}),createShader:()=>({}),createTexture:()=>({}),getShaderParameter:()=>true,getProgramParameter:()=>true,isContextLost:()=>false,
    getUniformLocation:(_program,name)=>name,uniform1f:(name,value)=>uniforms.set(name,value),uniform1i:(name,value)=>uniforms.set(name,value),
    uniform2f:(name,...values)=>uniforms.set(name,values),uniform3fv:(name,values)=>uniforms.set(name,values),
  };
  for(const method of ['shaderSource','compileShader','attachShader','linkProgram','useProgram','bindTexture','texImage2D','generateMipmap','texParameteri','viewport','drawArrays','finish'])gl[method]=()=>{};
  const context2d={font:'600 180px sans-serif',measureText(value){return {width:Array.from(value).length*(Number(this.font.match(/([\d.]+)px/)?.[1])||180)*0.55};},fillText:text=>drawn.push(text)};
  for(const method of ['fillRect','translate','save','rotate','restore'])context2d[method]=()=>{};
  const canvas={getContext:kind=>kind==='webgl2'?gl:context2d,setAttribute:()=>{},addEventListener:()=>{}};
  const window={__WHEEL_INPUT__:structuredClone(input)};
  const document={fonts:{ready:Promise.resolve()},getElementById:id=>id==='wheel'?canvas:null,createElement:tag=>{assert.equal(tag,'canvas');return {getContext:()=>context2d};}};
  vm.runInNewContext(script,{window,document,Intl},{timeout:5000});
  const deadline=Date.now()+5000;
  while(!window.__WHEEL_READY__&&!window.__WHEEL_ERROR__&&Date.now()<deadline)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(window.__WHEEL_ERROR__,null);assert.equal(window.__WHEEL_READY__,true);
  return {window,renderer:window.wheelRenderer,uniforms,drawn};
}

test('every roster size 1–50 lands representative saved identities at the actual top-pointer center',async()=>{
  for(let count=1;count<=50;count++)for(const winnerIndex of new Set([0,Math.floor(count/2),count-1])){
    const entries=Array.from({length:count},(_,index)=>({label:`Joined ${index+1}`}));
    const {renderer,uniforms}=await model({entries,winnerIndex});
    const final=renderer.renderAt(18),metadata=renderer.metadata;
    assert.equal(metadata.entryCount,count);assert.equal(metadata.winnerIndex,winnerIndex);
    assert.deepEqual(json(metadata.labels),entries.map(entry=>entry.label));
    assert.equal(final.pointerIndex,winnerIndex,`${count} entries, chosen ${winnerIndex}`);
    assert.equal(final.winnerIndex,winnerIndex);assert.equal(final.moving,false);assert.equal(final.arm,0);assert.equal(final.glow,1);
    const actualTurn=uniforms.get('uTurn'),slice=2*Math.PI/count;
    const topAngle=(((-actualTurn%(2*Math.PI))+2*Math.PI)%(2*Math.PI));
    assert.ok(Math.abs(topAngle-(winnerIndex+0.5)*slice)<1e-10,`drawn GL turn centers identity ${winnerIndex}/${count}`);
    assert.equal(uniforms.get('uWin'),winnerIndex);assert.equal(metadata.durationMs,18000);
    assert.equal(metadata.width,720);assert.equal(metadata.height,784);assert.equal(metadata.fps,30);
    assert.equal(metadata.displayLabels.length,count);assert.ok(metadata.fontSizes.every(size=>Number.isFinite(size)&&size>=1&&size<=180));
  }
});

test('absolute frame requests are order independent, include a settled final hold, and reject invalid time',async()=>{
  const input={entries:Array.from({length:8},(_,index)=>({label:`Domme ${index}`})),winnerIndex:6,roundNumber:12};
  const {renderer}=await model(input),baseline=new Map();
  for(const time of [0,1/30,1,4,10,17,17.5,17.85,18])baseline.set(time,json(renderer.renderAt(time)));
  for(const time of [18,4,17.85,0,10,17.5,1,17,1/30,18])assert.deepEqual(json(renderer.renderAt(time)),baseline.get(time));
  for(const time of [17.5,17.85,18]){const state=renderer.renderAt(time);assert.equal(state.pointerIndex,6);assert.equal(state.moving,false);assert.equal(state.arm,0);assert.equal(state.previousArm,0);assert.equal(state.turn,state.previousTurn);}
  for(const invalid of [-1,18.001,Infinity,NaN,'18',null])assert.throws(()=>renderer.renderAt(invalid),/between 0 and 18/);
  const another=await model(input);
  for(const [time,state] of baseline)assert.deepEqual(json(another.renderer.renderAt(time)),state,'separate initializations preserve the same motion');
});

test('hostile and long Unicode names stay literal, retain full identity labels, and use bounded grapheme fitting',async()=>{
  const names=['</script><svg onload=globalThis.pwned=1>','"` ${globalThis.pwned=2}',"🐷👩🏽‍🚀é".repeat(20),'Same name','Same name'];
  const {window,renderer,drawn}=await model({entries:names.map(label=>({label})),winnerIndex:4});
  assert.equal(window.pwned,undefined);assert.deepEqual(json(renderer.metadata.labels),names);
  assert.equal(renderer.metadata.displayLabels.length,names.length);assert.ok(drawn.length>0);
  assert.equal(renderer.renderAt(18).pointerIndex,4,'same visible labels do not collapse distinct roster positions');
});

let chromiumPath=process.env.CHROMIUM_PATH;
if(!chromiumPath){const candidate='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';try{await access(candidate);chromiumPath=candidate;}catch{}}

test('real WebGL handles 1/8/50 entries and repeated final frames have identical pixels without network access',{
  skip:!chromiumPath,timeout:120000,
},async t=>{
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({executablePath:chromiumPath,headless:true,args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-background-networking']});
  t.after(()=>browser.close());
  const network=[];
  for(const count of [1,8,50]){
    const context=await browser.newContext({viewport:{width:720,height:900},deviceScaleFactor:1,serviceWorkers:'block'});
    const entries=Array.from({length:count},(_,index)=>({label:index===count-1?'</script><svg onload=globalThis.pwned=1>':`Joined ${index+1}`}));
    const input={entries,winnerIndex:count-1};
    await context.route('**/*',route=>{const url=route.request().url();if(url===htmlUrl.href)return route.continue();network.push(url);return route.abort();});
    if(context.routeWebSocket)await context.routeWebSocket('**/*',socket=>{network.push('websocket');socket.close();});
    await context.addInitScript(value=>{window.__WHEEL_INPUT__=value;},input);
    const page=await context.newPage();
    await page.goto(htmlUrl.href,{waitUntil:'load'});
    await page.waitForFunction(()=>window.__WHEEL_READY__||window.__WHEEL_ERROR__);
    const state=await page.evaluate(()=>({ready:window.__WHEEL_READY__,error:window.__WHEEL_ERROR__,pwned:window.pwned,metadata:window.wheelRenderer.metadata,final:window.renderAt?.(18)}));
    assert.equal(state.error,null);assert.equal(state.ready,true);assert.equal(state.pwned,undefined);assert.equal(state.final.pointerIndex,count-1);
    assert.deepEqual(state.metadata.labels,entries.map(entry=>entry.label));
    const canvas=page.locator('canvas');const first=await canvas.screenshot({animations:'disabled'});
    await page.evaluate(()=>{window.renderAt(2);window.renderAt(18);});
    const repeat=await canvas.screenshot({animations:'disabled'});assert.deepEqual(repeat,first,`${count} entries render the same saved final pixels after seeking backwards`);
    await context.close();
  }
  assert.deepEqual(network,[],'the bundled page must not request any external font, image, script, fetch or websocket');
});
