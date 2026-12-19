import {readFile,writeFile} from 'node:fs/promises';
import {randomUUID,sign} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export function signedHeaders({privateKey,method='GET',pathname,body='',timestamp=Date.now(),nonce=randomUUID()}) {
  const message=`${timestamp}\n${nonce}\n${method}\n${pathname}\n${body}`;
  return {'x-render-timestamp':String(timestamp),'x-render-nonce':nonce,
    'x-render-signature':sign(null,Buffer.from(message),privateKey).toString('base64')};
}

export async function rendererRequest(origin,pathname,{privateKey,method='GET',input,timeoutMs=30000}={}) {
  const url=new URL(pathname,origin);
  if(url.origin!==new URL(origin).origin)throw new Error('Renderer path must stay on the configured origin.');
  const body=input===undefined?'':JSON.stringify(input);
  return fetch(url,{method,headers:{...signedHeaders({privateKey,method,pathname:url.pathname,body}),
    ...(input===undefined?{}:{'content-type':'application/json'})},
    ...(body?{body}:{}),redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
}

async function main() {
  const [origin,keyPath,inputPath,outputPath]=process.argv.slice(2);
  if(!origin||!keyPath||!inputPath||!outputPath)throw new Error('Usage: node client.mjs ORIGIN PRIVATE_KEY_FILE INPUT_JSON OUTPUT_MP4');
  const privateKey=await readFile(keyPath,'utf8'),input=JSON.parse(await readFile(inputPath,'utf8'));
  let response=await rendererRequest(origin,'/jobs',{privateKey,method:'POST',input,timeoutMs:90000});
  if(!response.ok)throw new Error(`Submit failed (${response.status}): ${(await response.text()).slice(0,300)}`);
  let job=await response.json();
  const deadline=Date.now()+30*60*1000;
  let lastStatus='';
  while(!['complete','ready','failed'].includes(job.status)) {
    if(job.status!==lastStatus){console.log(JSON.stringify({id:job.id,status:job.status}));lastStatus=job.status;}
    if(Date.now()>deadline)throw new Error('Renderer did not finish within 30 minutes.');
    await new Promise(resolve=>setTimeout(resolve,5000));
    response=await rendererRequest(origin,`/jobs/${job.id}`,{privateKey,timeoutMs:90000});
    if(!response.ok)throw new Error(`Status failed (${response.status}).`);
    job=await response.json();
  }
  if(job.status==='failed')throw new Error(`Render failed: ${job.error||'see service logs'}`);
  response=await rendererRequest(origin,`/jobs/${job.id}/video`,{privateKey,timeoutMs:90000});
  if(!response.ok)throw new Error(`Download failed (${response.status}).`);
  const bytes=Buffer.from(await response.arrayBuffer());
  await writeFile(outputPath,bytes,{mode:0o600});
  console.log(JSON.stringify({id:job.id,status:job.status,bytes:bytes.length,output:outputPath}));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error.message);process.exitCode=1;});
