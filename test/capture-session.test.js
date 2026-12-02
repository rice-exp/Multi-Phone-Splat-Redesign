import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile, writeFile, readdir, realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {CaptureSession} from '../lib/capture-session.mjs';
import {CaptureUpload} from '../lib/capture-upload.mjs';
import {FrameReview} from '../lib/frame-review.mjs';
import {TEST_CONFIG} from '../test-support/rig-config.mjs';

const jpeg = Buffer.from([255,216,255,224,0,2,255,217]);
const remote = '/storage/emulated/0/Android/data/com.explab.camera/files/CameraScope/transfer/';
const rigRemote = '/storage/emulated/0/Android/data/com.explab.camera.rig/files/CameraScope/transfer/';
const legacyFramePath = (ip, index) => remote + ip + '-' + index + '.jpg';
async function rigFixture(t, {drop=false, failSync=false, missingCli=false, phones=TEST_CONFIG.phones, offline=[], framePath=legacyFramePath}={}) {
  const dir = await mkdtemp(path.join(os.tmpdir(),'capture-job-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config = {...TEST_CONFIG,phones,outputRoot:dir};
  const settings = new Map(phones.map((p,i)=>[p.ip,{isCapturing:i===0,streamEnabled:i===0,isH264Recording:false}]));
  const configStore = {file:path.join(dir,'.camerascope','rig-config.json'),read:async()=>config};
  const calls = [], transfers = [];
  const review = new FrameReview({configStore,env:{}});
  const rig = {configStore, sync:new Map(), inventory:()=>phones, readPhone:async phone=>offline.includes(phone.id)
    ? {...phone,responding:false,state:null,error:{message:'No reply'}} : {...phone,responding:true,state:{...settings.get(phone.ip)}},
    command:async(ip,request)=>Object.assign(settings.get(ip),{isCapturing:request.capture,streamEnabled:request.streamEnabled}),
    run:async (_,args)=>{
      calls.push(args);
      const [,action,...rest] = args;
      const results = phones.filter(p=>rest.includes(p.ip)).map(p=>({host:p.ip,ok:true}));
      if (rest.includes('--help')) return {stdout:'usage'};
      if (action==='--host') {
        const current = settings.get(rest[0]);
        if (rest.includes('stop')) current.isCapturing = false;
        if (rest.includes('set')) Object.assign(current,{isCapturing:rest.includes('--capture'),streamEnabled:rest.includes('--stream')});
        return {stdout:JSON.stringify({ok:true,state:current})};
      }
      if (action==='sync-many') return {stdout:JSON.stringify({results:failSync?[]:results})};
      if (action==='phase-align') return {stdout:JSON.stringify({targetLeaderTimestampNs:123456789,results})};
      assert.equal(action,'capture-sequence');
      assert.equal(rest[rest.indexOf('--target-leader-ns')+1],'123456789');
      const frameCount = Number(rest[rest.indexOf('--frame-count') + 1]);
      for (const row of results) row.frames = Array.from({length:frameCount},(_,i)=>frameCount-1-i).map(i=>({sequenceIndex:i,
        event:drop && row===results[1] && i===1?'sequenceFrameDropped':'sequenceFrameSaved',
        file:framePath(row.host,i),actualLeaderNs:123456789+i*33333333}));
      return {stdout:JSON.stringify({frameCount, intervalNs:33333333, intervalSource:'sensor',results})};
    }};
  let failTransfer = drop;
  const receiver = ()=>({start:async()=>{},close:async()=>{},transfer:async(ip,file,destination)=>{
    transfers.push(file);
    if (failTransfer && ip===phones[1].ip) { failTransfer=false; throw Error('Wi-Fi disconnected'); }
    await writeFile(destination,jpeg);
  }});
  const service = new CaptureSession({rig,review,findCli:async()=>missingCli?null:'cli',receiver});
  const phases = new Set();
  service.onChange = ()=>phases.add(service.participant().phase);
  return {service,review,settings,calls,transfers,phases,
    start:()=>service.start({ids:phones.map(p=>p.id),name:'Walking take',frameCount:2})};
}
test('Capture records the selected sequence, restores previews and feeds saved photos to Frame review',async t=>{
  const {service,review,settings,calls,phases,start} = await rigFixture(t);
  assert.equal(service.participant().phase,'idle');
  const job = await start();
  await assert.rejects(start(),{code:'RIG_BUSY'});
  await service.finished;
  assert.equal(job.phase,'saved',job.message);
  assert.deepEqual([...phases],['preparing','capturing','saving','done']);
  assert.equal(job.transferred,4);
  assert.equal(calls.filter(args=>args[1]==='capture-sequence' && !args.includes('--help')).length,1);
  assert.deepEqual([...settings.values()].map(s=>[s.streamEnabled,s.isCapturing]),[[true,true],[false,false]]);
  const saved = await review.session(job.session);
  assert.deepEqual(saved.frames.map(frame=>frame.index),[0,1]);
  assert.equal(saved.totals.recordedTransfers,4);
  const image = await review.image(job.session,1,'cam-2');
  assert.deepEqual(await image.handle.readFile(),jpeg); await image.handle.close();
});
test('all connected triggers one shared take on every responding phone and skips an offline inventory entry',async t=>{
  const phones = Array.from({length:4},(_,i)=>({id:'cam-'+(i+1),name:'Phone '+(i+1),ip:'192.168.50.'+(101+i),enabled:i===0}));
  const offline = ['cam-2'];
  const {service,calls,review} = await rigFixture(t,{phones,offline});
  const job = await service.start({target:'connected',name:'Mixed rig',frameCount:1});
  // A previously offline phone coming back must not join an in-flight take.
  offline.pop();
  await service.finished;
  assert.equal(job.phase,'saved',job.message);
  assert.deepEqual(job.phones.map(p=>[p.id,p.saved]),[['cam-1',1],['cam-3',1],['cam-4',1]]);
  assert.deepEqual(job.skippedPhones.map(p=>p.id),['cam-2']);
  const commands = calls.filter(args=>args.includes('--frame-count'));
  assert.equal(commands.length,1);
  assert.deepEqual(commands[0].slice(3,6),[phones[0].ip,phones[2].ip,phones[3].ip]);
  assert.ok(calls.every(args=>!args.includes(phones[1].ip)));
  assert.equal((await review.session(job.session)).totals.recordedTransfers,3);
});

test('recording estimates use the configured interval, observed phone timing, then saved FPS',async t=>{
  for(const [mode,expectedMs] of [['explicit',250],['observed',160],['fallback',2000/30]]){
    const {service,settings,start}=await rigFixture(t);
    const config=await service.rig.configStore.read();
    if(mode==='explicit')config.captureIntervalMs=125;
    if(mode==='observed')Array.from(settings.values()).forEach((state,index)=>{state.frameDurationMs=index?80:40;});
    let snapshot;
    service.onChange=()=>{if(service.job.phase==='recording')snapshot={...service.participant(),duration:service.job.recordingDurationMs};};
    await start();await service.finished;
    assert.equal(service.job.phase,'saved');assert.equal(snapshot.duration,expectedMs);
    assert.equal(snapshot.phase,'capturing');assert.equal(snapshot.remainingEstimated,true);
    assert.ok(snapshot.remaining>0&&snapshot.remaining<=expectedMs/1000);
  }
});
test('a mixed CameraScope take transfers each app’s reported JPEG path and reviews both cameras',async t=>{
  const [legacy,newer]=TEST_CONFIG.phones;
  const framePath=(ip,i)=>(ip===legacy.ip?remote:rigRemote)+`take-${i}.jpg`;
  const {service,review,transfers}=await rigFixture(t,{framePath});
  const job=await service.start({target:'connected',name:'Mixed builds',frameCount:2});
  await service.finished;
  assert.equal(job.phase,'saved',job.message);
  assert.equal(job.transferred,4);
  assert.deepEqual(transfers,[framePath(legacy.ip,0),framePath(newer.ip,0),framePath(legacy.ip,1),framePath(newer.ip,1)]);
  for(const phone of [legacy,newer]){
    const image=await review.image(job.session,1,phone.id);
    try {assert.deepEqual(await image.handle.readFile(),jpeg);} finally {await image.handle.close();}
  }
});
test('only JPEGs directly inside the two CameraScope transfer directories are requested',async t=>{
  const base=rigRemote.replace('/storage/emulated/0','/sdcard');
  const paths=[base+'valid.jpeg',base.replace('.rig/','.other/')+'frame.jpg',base+'../frame.jpg',base+'frame.dng',null];
  const {service,transfers}=await rigFixture(t,{framePath:(_,i)=>paths[i]});
  const job=await service.start({ids:[TEST_CONFIG.phones[0].id],name:'Paths',frameCount:paths.length});
  await service.finished;
  assert.deepEqual(transfers,[paths[0]]);
  assert.equal(job.phase,'partial');
  assert.equal(job.retryable,false);
});
test('a custom save folder keeps reports, JPEGs and retries together and stays in Frame review after restart',async t=>{
  const {service,review,start}=await rigFixture(t,{drop:true});
  const customRoot=await mkdtemp(path.join(os.tmpdir(),'capture destination '));
  t.after(()=>rm(customRoot,{recursive:true,force:true}));
  const parent=path.join(customRoot,'Session A');
  const take=await service.start({target:'connected',name:'External take',frameCount:2,saveFolder:parent});
  await service.finished;
  assert.equal(take.phase,'partial');
  assert.equal(take.directory,path.join(await realpath(parent),take.session));
  assert.equal(JSON.parse(await readFile(path.join(take.directory,'frame-manifest.json'))).session,take.session);
  await readFile(path.join(take.directory,'timing.json'));
  service.retry(take.session);await service.finished;
  const standard=await start();await service.finished;
  const reopened=new FrameReview({configStore:review.configStore,env:{}});
  assert.deepEqual(new Set((await reopened.list()).sessions.map(s=>s.id)),new Set([take.session,standard.session]));
  const image=await reopened.image(take.session,0,'cam-2');
  try {assert.deepEqual(await image.handle.readFile(),jpeg);} finally {await image.handle.close();}
  assert.deepEqual(await readdir((await review.roots()).framesRoot),[standard.session]);
});
test('invalid or unwritable destination stops the take before recording and releases the rig',async t=>{
  const {service,review,calls}=await rigFixture(t);
  const {captureRoot}=await review.roots();
  const file=path.join(captureRoot,'existing-file');
  await writeFile(file,'preserve');
  for(const saveFolder of ['relative/folder',file,{},path.join(file,'child')]){
    await assert.rejects(service.start({ids:[TEST_CONFIG.phones[0].id],name:'Bad path',frameCount:1,saveFolder}),{code:'CAPTURE_FOLDER'});
    assert.equal(service.rig.busy,null);
    assert.equal(service.job,null);
  }
  assert.deepEqual(calls,[]);
  assert.equal(await readFile(file,'utf8'),'preserve');
});
test('all-offline and ambiguous targets send no capture commands and release the rig lock',async t=>{
  const {service,calls} = await rigFixture(t,{offline:['cam-1','cam-2']});
  const take = {target:'connected',name:'Test',frameCount:1};
  await assert.rejects(service.start(take),{code:'NO_CONNECTED_PHONES'});
  await assert.rejects(service.start({...take,ids:['cam-1']}),{code:'INVALID_SELECTION'});
  assert.deepEqual(calls,[]);assert.equal(service.job,null);assert.equal(service.rig.busy,null);
});
test('a second trigger during connection checks cannot start a duplicate take',async t=>{
  const {service,calls} = await rigFixture(t);
  let resume;
  const gate = new Promise(resolve=>{resume=resolve;});
  const readPhone = service.rig.readPhone;
  service.rig.readPhone = async phone=>{await gate;return readPhone(phone);};
  const take = {target:'connected',name:'Test',frameCount:1};
  const first = service.start(take);
  await assert.rejects(service.start(take),{code:'RIG_BUSY'});
  resume();await first;await service.finished;
  assert.equal(calls.filter(args=>args.includes('--frame-count')).length,1);
});
test('a phone rejecting preparation prevents the trigger and names the affected phone',async t=>{
  const {service,calls} = await rigFixture(t);
  const run = service.rig.run;
  service.rig.run = async (exe,args,...rest)=>{
    if (args.includes('--capture') && args.includes(TEST_CONFIG.phones[1].ip)) {
      return {stdout:'{"ok":false,"error":"Camera in use"}'};
    }
    return run(exe,args,...rest);
  };
  const job = await service.start({target:'connected',name:'Test',frameCount:1});await service.finished;
  assert.equal(job.phase,'failed');assert.match(job.message,/Rear: Camera in use/);
  assert.ok(!calls.some(args=>args.includes('--frame-count')));
});
test('transfer retry saves only missing phone images and preserves a real capture drop',async t=>{
  const {service,review,calls,transfers,start} = await rigFixture(t,{drop:true});
  const job = await start(); await service.finished;
  assert.equal(job.phase,'partial'); assert.equal(job.savedOnPhone,3); assert.equal(job.transferred,2);
  assert.equal((await review.session(job.session)).totals.transferFailed,1);
  const initialCommands = calls.length, initialTransfers = transfers.length;
  assert.throws(()=>service.retry('another-session'),{code:'CAPTURE_RETRY'});
  service.retry(job.session); await service.finished;
  assert.equal(calls.length,initialCommands); assert.equal(transfers.length,initialTransfers+1);
  assert.deepEqual((await review.session(job.session)).totals,{recordedTransfers:3,captureDropped:1,transferFailed:0,unknown:0});
  assert.equal(job.retryable,false);
});
test('missing CLI prevents device commands and failed synchronization restores camera states',async t=>{
  const missing = await rigFixture(t,{missingCli:true});
  await assert.rejects(missing.start(),{code:'CLI_MISSING'}); assert.equal(missing.calls.length,0);
  const {service,calls,settings,start} = await rigFixture(t,{failSync:true});
  const job = await start(); await service.finished;
  assert.equal(job.phase,'failed'); assert.match(job.message,/synchronization/);
  assert.equal(calls.some(args=>args.includes('--frame-count')),false);
  assert.deepEqual([...settings.values()].map(s=>[s.streamEnabled,s.isCapturing]),[[true,true],[false,false]]);
  assert.equal(service.rig.busy,null);
});
test('Wi-Fi receiver verifies whole and chunked phone uploads and discards mismatched files',async t=>{
  const directory = await mkdtemp(path.join(os.tmpdir(),'frame-upload-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  let chunked = false, wrongSize = false;
  const receiver = new CaptureUpload('127.0.0.1',0,async(ip,req)=>{
    assert.equal(req.cmd,'uploadFile');
    const unauthorized = await fetch(req.uploadUrl,{method:'POST',body:'rejected'});
    assert.equal(unauthorized.status,403);
    const parts = chunked ? [jpeg.subarray(0,4),jpeg.subarray(4)] : [jpeg];
    for (const [i,body] of parts.entries()) {
      const headers = {Authorization:'Bearer '+req.uploadToken,'X-CameraScope-Filename':'example.jpg'};
      if (chunked) Object.assign(headers,{'X-CameraScope-Upload-Id':'test','X-CameraScope-Chunk-Offset':String(i*4),
        'X-CameraScope-Total-Bytes':String(jpeg.length),'X-CameraScope-Total-Chunks':'2','X-CameraScope-Chunk-Index':String(i)});
      const result = await fetch(req.uploadUrl,{method:'POST',headers,body});
      assert.equal(result.status,i===parts.length-1?200:202);
    }
    return {ok:true,file:req.file,sizeBytes:jpeg.length+Number(wrongSize)};
  },2500);
  await receiver.start(); t.after(()=>receiver.close());
  for (const name of ['whole','chunked']) {
    chunked = name==='chunked';
    const dest = path.join(directory,name+'.jpg');
    await receiver.transfer('127.0.0.1',remote+'example.jpg',dest);
    assert.deepEqual(await readFile(dest),jpeg);
  }
  wrongSize = true;
  await assert.rejects(receiver.transfer('127.0.0.1',remote+'example.jpg',path.join(directory,'bad.jpg')),/differs/);
  assert.deepEqual((await readdir(directory)).sort(),['chunked.jpg','whole.jpg']);
});
