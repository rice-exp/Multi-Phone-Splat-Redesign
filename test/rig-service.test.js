import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {once} from 'node:events';
import {RigService,sendCommand,privateAddress,validateSettings,parseCliJson,settingsMatch} from '../lib/rig-service.mjs';
import {observedPhones,selectionFor,colorStatus,configurationStatus} from '../public/js/rig-model.js';

const settings={iso:200,exposureMs:8,frameRate:30,awbMode:'DAYLIGHT'};
const summary={count:30,selectedOffsetNs:10000,selectedErrorBoundNs:20000};
function fixture(overrides={}) {
  let clock=100000, fail=false, running=false, configFail=false, syncReport, commands=[], executions=[];
  const states=new Map(['192.168.50.101','192.168.50.102'].map((ip,i)=>[ip,{iso:100,exposureMs:8,frameDurationMs:1000/30,autoExposureEnabled:false,isCapturing:true,streamEnabled:true,udpHost:'192.168.50.10',udpVideoPort:5004+i*2,udpMetadataPort:6004+i*2,colorProcessing:{awbMode:'OFF',awbLock:false}}]));
  const config={phones:[{id:'cam-1',name:'Front',ip:'192.168.50.101'},{id:'cam-2',name:'Rear',ip:'192.168.50.102'}], pcIp:'192.168.50.10', cameraScopeRoot:'/lab/CameraScope', pythonExecutable:'python',iso:100,exposureMs:8,frameRate:30,colorProcessing:{awbMode:'OFF',awbLock:false}};
  const service=new RigService({now:()=>clock,wait:async()=>{},configStore:{read:async()=>{if(configFail)throw Object.assign(Error('Local config unreadable'),{code:'CONFIG_UNAVAILABLE'});return config;}},
    gateway:{state:async()=>({running:true,routes:config.phones.map((phone,i)=>({name:`cam-${i+1}`,ip:phone.ip,videoPort:5004+i*2,metadataPort:6004+i*2,ready:i===0}))})},
    workflow:async()=>({state:running?'running':'idle'}),
    command:async(ip,payload)=>{commands.push({ip,payload});if(fail&&ip.endsWith('102'))throw Object.assign(Error('Timed out'),{code:'PHONE_TIMEOUT'});if(payload.cmd==='set'){const {cmd,capture,...patch}=payload;Object.assign(states.get(ip),patch);if(typeof capture==='boolean')states.get(ip).isCapturing=capture;}return {ok:true,state:{...states.get(ip)}};},run:async(exe,args)=>{executions.push({exe,args});return {stdout:JSON.stringify(args.includes('sync-many')?(syncReport||{results:[{host:'192.168.50.101',ok:true,summary},{host:'192.168.50.102',ok:true,summary}]}):{ok:true})};},...overrides});
  return {service,config,states,commands,executions,advance:n=>clock+=n,offline:()=>fail=true,backendOffline:()=>configFail=true,running:()=>running=true,report:value=>syncReport=value};
}

test('wireless preview start uses only selected routes and preserves camera settings',async()=>{
  const f=fixture();f.states.get('192.168.50.102').isCapturing=false;
  const result=await f.service.operate('preview-start',['cam-2']);
  assert.equal(result.ok,true);assert.equal(f.executions.length,0);
  assert.deepEqual(f.commands.filter(c=>c.payload.cmd==='set'),[{ip:'192.168.50.102',payload:{cmd:'set',udpHost:'192.168.50.10',udpVideoPort:5006,udpMetadataPort:6006,streamEnabled:true,capture:true}}]);
  assert.equal(f.states.get('192.168.50.102').iso,100);
  assert.equal(f.states.get('192.168.50.101').streamEnabled,true);
  assert.equal(f.config.iso,100);
});

test('an active preview pipeline is not explicitly reopened; stop never stops capture',async()=>{
  const f=fixture();await f.service.operate('preview-start',['cam-1']);
  assert.equal(f.commands.find(c=>c.payload.cmd==='set').payload.capture,undefined);
  await f.service.operate('preview-stop',['cam-1']);
  assert.deepEqual(f.commands.filter(c=>c.payload.cmd==='set').at(-1).payload,{cmd:'set',streamEnabled:false});
  assert.equal(f.states.get('192.168.50.101').isCapturing,true);
});

test('auto-balance changes only the live leader, independently verifies its modes, and preserves saved defaults',async()=>{
  const f=fixture(),ip='192.168.50.101',target={ip,route:'cam-1'};
  f.states.get(ip).isH264Recording=false;
  const before=structuredClone(f.config),follower=structuredClone(f.states.get('192.168.50.102'));
  const result=await f.service.operate('auto-balance',['cam-1'],target);
  assert.equal(result.ok,true);assert.equal(result.results[0].balance.status,'confirmed');
  const writes=f.commands.filter(c=>c.payload.cmd==='set');
  assert.deepEqual(writes,[{ip,payload:{cmd:'set',autoExposureEnabled:true,colorProcessing:{awbMode:'AUTO',awbLock:false,colorCorrectionMode:'FAST',tonemapMode:'FAST'}}}]);
  assert.deepEqual(f.config,before);assert.deepEqual(f.states.get('192.168.50.102'),follower);
});

test('an acknowledgement never substitutes for balance readback on older phones',async()=>{
  for(const [reported,expected] of [
    [{colorProcessing:{awbMode:'AUTO',awbLock:false,colorCorrectionMode:'FAST',tonemapMode:'FAST'}},'partial'],
    [{autoExposureEnabled:false,colorProcessing:{awbMode:'OFF'}},'mismatch'],
    [{},'unverified']
  ]) {
    const ip='192.168.50.101',f=fixture({command:async(_,p)=>p.cmd==='set'?{ok:true}:{ok:true,state:{isH264Recording:false,isCapturing:true,streamEnabled:true,udpHost:'192.168.50.10',udpVideoPort:5004,udpMetadataPort:6004,...reported}}});
    const result=await f.service.operate('auto-balance',['cam-1'],{ip,route:'cam-1'});
    assert.equal(result.results[0].balance.status,expected);assert.equal(result.ok,expected==='partial');
    if(expected==='partial'){assert.equal(result.results[0].balance.showWarning,false);assert.doesNotMatch(result.results[0].balance.message,/not reported|auto exposure/i);}
  }
});

test('auto-balance refuses stale identities, unavailable streams, recording and multiple cameras before any write',async()=>{
  const ip='192.168.50.101',target={ip,route:'cam-1'},f=fixture();
  f.states.get(ip).isH264Recording=false;
  await assert.rejects(()=>f.service.operate('auto-balance',['cam-1','cam-2'],target),{code:'LEADER_NOT_LIVE'});
  await assert.rejects(()=>f.service.operate('auto-balance',['cam-1'],{...target,ip:'192.168.50.99'}),{code:'LEADER_NOT_LIVE'});
  f.states.get(ip).streamEnabled=false;
  await assert.rejects(()=>f.service.operate('auto-balance',['cam-1'],target),{code:'LEADER_NOT_LIVE'});
  f.states.get(ip).streamEnabled=true;delete f.states.get(ip).isH264Recording;
  await assert.rejects(()=>f.service.operate('auto-balance',['cam-1'],target),{code:'RECORDING_UNKNOWN'});
  f.states.get(ip).isH264Recording=true;
  await assert.rejects(()=>f.service.operate('auto-balance',['cam-1'],target),{code:'PHONE_RECORDING'});
  f.states.get(ip).isH264Recording=false;f.running();
  await assert.rejects(()=>f.service.operate('auto-balance',['cam-1'],target),{code:'WORKFLOW_BUSY'});
  assert.ok(f.commands.every(c=>c.payload.cmd==='getState'));
});

test('stream acknowledgements without matching destination readback fail per phone',async()=>{
  const f=fixture({command:async()=>({ok:true,state:{isCapturing:true,streamEnabled:true,udpHost:'192.168.1.1'}})});
  const result=await f.service.operate('preview-start',['cam-1']);
  assert.equal(result.ok,false);assert.equal(result.results[0].error.code,'PREVIEW_NOT_CONFIRMED');
  const g=fixture();g.offline();const partial=await g.service.operate('preview-start',['cam-1','cam-2']);
  assert.equal(partial.results[0].ok,true);assert.equal(partial.results[1].error.code,'PHONE_OFFLINE');
});

test('preview mutations reject workflow, recording, destination and missing gateway routes',async()=>{
  const f=fixture();f.running();await assert.rejects(()=>f.service.operate('preview-start',['cam-1']),{code:'WORKFLOW_BUSY'});
  const g=fixture();g.states.get('192.168.50.101').isH264Recording=true;
  await assert.rejects(()=>g.service.operate('preview-stop',['cam-1']),{code:'PHONE_RECORDING'});
  const h=fixture();h.config.pcIp='127.0.0.1';await assert.rejects(()=>h.service.operate('preview-start',['cam-1']),{code:'DESTINATION_INVALID'});
  const missing=fixture({gateway:{state:async()=>({running:true,routes:[]})}});
  await assert.rejects(()=>missing.service.operate('preview-start',['cam-1']),{code:'PREVIEW_ROUTE_MISSING'});
  for(const current of [f,g,h,missing])assert.equal(current.commands.filter(c=>c.payload.cmd==='set').length,0);
});

test('preview changes clear clock results and work without Python',async()=>{
  const f=fixture();await f.service.operate('sync',['cam-1']);assert.ok(f.service.status().phones[0].sync);
  f.config.pythonExecutable=null;await f.service.operate('preview-start',['cam-1']);
  assert.equal(f.service.status().phones[0].sync,null);
});

test('mixed app versions receive compatible preview settings without changing sensor or stream quality',async()=>{
  const f=fixture();
  const modern=f.states.get('192.168.50.102');
  Object.assign(modern,{streamCodec:'hevc',streamCodecActive:'hevc',streamWidth:1280,streamHeight:720,streamBitrateMbps:4});
  const command=f.service.command;
  f.service.command=async(ip,payload,options)=>{
    const response=await command(ip,payload,options);
    if(payload.cmd==='set'&&payload.streamCodec){modern.streamCodecActive=payload.streamCodec;response.state={...modern};}
    return response;
  };
  const result=await f.service.operate('preview-start',['cam-1','cam-2']);
  assert.equal(result.ok,true);
  const writes=f.commands.filter(c=>c.payload.cmd==='set');
  assert.equal(writes[0].payload.streamCodec,undefined);
  assert.equal(writes[1].payload.streamCodec,'avc');assert.equal(writes[1].payload.streamEncoder,'');
  assert.equal(writes[1].payload.capture,undefined);
  assert.equal(modern.streamWidth,1280);assert.equal(modern.streamHeight,720);assert.equal(modern.streamBitrateMbps,4);
  assert.equal(modern.iso,100);assert.equal(modern.colorProcessing.awbMode,'OFF');
});

test('preview startup waits for a new app encoder and does not resend the mutation',async()=>{
  const f=fixture();const state=f.states.get('192.168.50.101');
  Object.assign(state,{streamEnabled:false,isCapturing:false,streamCodec:'avc',streamCodecActive:null});
  const command=f.service.command;let reads=0,started=false;
  f.service.command=async(ip,payload,options)=>{
    if(ip.endsWith('101')){
      if(payload.cmd==='set')started=true;
      if(started&&payload.cmd==='getState'&&++reads===3)state.streamCodecActive='avc';
    }
    return command(ip,payload,options);
  };
  const result=await f.service.operate('preview-start',['cam-1']);
  assert.equal(result.ok,true);assert.ok(reads>=3);
  assert.equal(f.commands.filter(c=>c.payload.cmd==='set').length,1);
  assert.equal(f.commands.find(c=>c.payload.cmd==='set').payload.capture,true);
});

test('a lost stream acknowledgement succeeds only with independent matching readback',async()=>{
  for(const applied of [true,false]){
    const f=fixture();f.states.get('192.168.50.101').streamEnabled=false;
    const command=f.service.command;let writes=0;
    f.service.command=async(ip,payload,options)=>{
      if(payload.cmd==='set'){
        writes++;if(applied)await command(ip,payload,options);
        throw Object.assign(Error('Reply lost'),{code:'PHONE_TIMEOUT'});
      }
      return command(ip,payload,options);
    };
    const result=await f.service.operate('preview-start',['cam-1']);
    assert.equal(result.ok,applied);assert.equal(writes,1);
    if(applied)assert.equal(result.results[0].acknowledgementLost,true);
    else assert.equal(result.results[0].error.code,'PREVIEW_NOT_CONFIRMED');
  }
});

test('explicit stream command rejection is never turned into success by matching old state',async()=>{
  const f=fixture();const command=f.service.command;
  f.service.command=(ip,payload,options)=>{
    if(payload.cmd==='set')throw Object.assign(Error('Encoder unavailable'),{code:'PHONE_RESPONSE'});
    return command(ip,payload,options);
  };
  const result=await f.service.operate('preview-start',['cam-1']);
  assert.equal(result.ok,false);assert.equal(result.results[0].error.code,'PHONE_RESPONSE');
});

test('modern codec mismatch and encoder failures explain missing preview instead of showing ready',async()=>{
  const f=fixture();const state=f.states.get('192.168.50.101');
  Object.assign(state,{streamCodec:'hevc',streamCodecActive:'hevc'});
  let status=await f.service.refresh(true);
  assert.equal(status.phones[0].responding,true);assert.equal(status.phones[0].previewReady,false);
  assert.equal(status.phones[0].previewIssue.code,'PREVIEW_CODEC_UNSUPPORTED');
  Object.assign(state,{streamCodec:'avc',streamCodecActive:null,streamError:'No encoder supports requested size'});
  status=await f.service.refresh(true);
  assert.equal(status.phones[0].previewIssue.code,'PREVIEW_ENCODER_FAILED');
  const result=await f.service.operate('preview-start',['cam-1']);
  assert.equal(result.ok,false);assert.equal(result.results[0].error.code,'PREVIEW_ENCODER_FAILED');
});

test('new app must report its active codec; requested settings alone cannot confirm streaming',async()=>{
  const f=fixture();Object.assign(f.states.get('192.168.50.101'),{streamCodec:'avc'});
  const result=await f.service.operate('preview-start',['cam-1']);
  assert.equal(result.ok,false);assert.equal(result.results[0].error.code,'PREVIEW_NOT_CONFIRMED');
});

function advancingVideoFixture(){
  const f=fixture();let bytes=100,ready=true;
  f.service.gateway={state:async()=>({running:true,routes:[{name:'cam-1',ip:f.config.phones[0].ip,videoPort:5004,metadataPort:6004,ready,inboundBytes:bytes}]})};
  const command=f.service.command;
  return {...f,bytes:n=>bytes=n,videoOffline:()=>ready=false,
    missStatus:()=>{f.service.command=async(ip,payload,options)=>{if(ip.endsWith('101'))throw Object.assign(Error('Lost status'),{code:'PHONE_TIMEOUT'});return command(ip,payload,options);};}};
}

test('advancing video survives a dropped status reply but control, settings and clocks stay unknown',async()=>{
  const f=advancingVideoFixture();await f.service.operate('sync',['cam-1']);
  await f.service.operate('settings',['cam-1'],settings);
  f.advance(5000);f.bytes(200);f.missStatus();
  const {phones:[phone]}=await f.service.refresh(true);
  assert.equal(phone.previewReady,true);assert.equal(phone.previewStatusPending,true);
  assert.equal(phone.previewConfigured,false);assert.equal(phone.responding,false);
  assert.equal(phone.state,null);assert.equal(phone.settings,null);assert.equal(phone.sync,null);
  const browserStatus=f.service.status();
  f.advance(16000);assert.equal(f.service.status().phones[0].previewReady,false);
  assert.equal(observedPhones(browserStatus,browserStatus.checkedAt+16000)[0].previewReady,false);
  f.bytes(300);assert.equal((await f.service.refresh(true)).phones[0].previewReady,false);
});

test('preview grace requires new bytes, a ready gateway and unchanged route identity',async()=>{
  for(const change of [f=>f.bytes(100),f=>f.videoOffline(),f=>f.config.pcIp='192.168.50.11',
    f=>f.config.phones.reverse(),f=>f.config.phones[0].ip='192.168.50.111',f=>f.config.phones[0].id='replacement']){
    const f=advancingVideoFixture();await f.service.refresh(true);f.advance(5000);f.bytes(200);f.missStatus();change(f);
    assert.equal((await f.service.refresh(true)).phones[0].previewReady,false);
  }
});

test('a stopped stream or explicit negative readback cancels preview grace immediately',async()=>{
  const f=advancingVideoFixture();await f.service.refresh(true);
  f.states.get('192.168.50.101').streamEnabled=false;f.bytes(200);
  assert.equal((await f.service.refresh(true)).phones[0].previewReady,false);
  f.missStatus();f.bytes(300);assert.equal((await f.service.refresh(true)).phones[0].previewReady,false);
});

test('an uncertain stop never retains preview grace after an old snapshot',async()=>{
  const f=advancingVideoFixture();await f.service.refresh(true);const command=f.service.command;let sent=false;
  f.service.command=async(ip,payload,options)=>{
    if(ip.endsWith('101')&&(payload.cmd==='set'||sent)){
      sent=true;f.bytes(200);throw Object.assign(Error('Lost response'),{code:'PHONE_TIMEOUT'});
    }
    return command(ip,payload,options);
  };
  const result=await f.service.operate('preview-stop',['cam-1']);
  assert.equal(result.ok,false);assert.equal(result.status.phones[0].previewReady,false);
});
test('real inventory and response/gateway status replace demo devices',async()=>{
  const f=fixture();f.offline();const status=await f.service.refresh();
  assert.equal(status.phones.length,2);assert.equal(status.phones[0].responding,true);assert.equal(status.phones[0].previewReady,true);
  assert.equal(status.phones[1].responding,false);assert.equal(status.phones[1].state,null);assert.equal(status.phones[1].sync,null);
  assert.equal(status.phones[0].battery,undefined);assert.equal(status.phones[0].settings,null);
  assert.equal(f.executions.length,0);assert.ok(f.commands.every(command=>command.payload.cmd==='getState'));
});

test('incoming video on an old route cannot be attributed to a reconfigured phone',async()=>{
  const f=fixture();f.states.get('192.168.50.101').udpVideoPort=5006;
  const status=await f.service.refresh();assert.equal(status.phones[0].responding,true);assert.equal(status.phones[0].previewReady,false);assert.equal(status.phones[0].previewConfigured,false);
});
test('stale observations and unreadable local configuration cannot retain green device state',async()=>{
  const f=fixture();await f.service.refresh();f.advance(21000);
  assert.equal(f.service.status().connected,false);assert.equal(f.service.status().phones[0].responding,false);
  f.backendOffline();const status=await f.service.refresh(true);
  assert.equal(status.phones.length,2);assert.equal(status.phones[0].previewReady,false);assert.equal(status.phones[0].state,null);
  assert.equal(status.error.code,'CONFIG_UNAVAILABLE');
});
test('settings execute only selected phones and require color readback',async()=>{
  const f=fixture();const result=await f.service.operate('settings',['cam-2'],settings);
  assert.equal(result.ok,true);assert.equal(f.executions.length,0);
  const writes=f.commands.filter(c=>c.payload.cmd==='set');
  assert.deepEqual(writes.map(c=>c.ip),['192.168.50.102']);
  assert.equal(writes[0].payload.autoExposureEnabled,false);assert.equal(writes[0].payload.capture,undefined);
  assert.equal(result.results[0].requestedStateConfirmed,true);assert.equal(f.config.iso,100);
});
test('partial settings failures are returned per phone',async()=>{
  const f=fixture();f.offline();const result=await f.service.operate('settings',['cam-1','cam-2'],settings);
  assert.equal(result.ok,false);assert.equal(result.results[0].ok,true);assert.equal(result.results[1].ok,false);assert.equal(f.commands.filter(c=>c.payload.cmd==='set').length,1);
});
test('successful command with missing readback is not reported as confirmed',async()=>{
  const f=fixture({command:async()=>({ok:true,state:{}})});const result=await f.service.operate('settings',['cam-1'],settings);
  assert.equal(result.ok,false);assert.equal(result.results[0].error.code,'SETTINGS_NOT_CONFIRMED');
});
test('sync report must cover each selected host exactly once; results expire',async()=>{
  const f=fixture();f.report({results:[{host:'192.168.50.101',ok:true,summary}]});
  const result=await f.service.operate('sync',['cam-1','cam-2']);
  assert.equal(result.ok,false);assert.equal(result.results[1].error.code,'SYNC_FAILED');
  assert.ok(f.service.status().phones[0].sync);f.advance(61000);assert.equal(f.service.status().phones[0].sync,null);
});
test('empty or duplicate sync reports cannot silently pass',async()=>{
  for(const results of [[],[{host:'192.168.50.101',ok:true}],[{host:'192.168.50.101',ok:true,summary},{host:'192.168.50.101',ok:true,summary}]]){
    const f=fixture();f.report({results});assert.equal((await f.service.operate('sync',['cam-1'])).ok,false);
  }
});

test('phone clock sync uses the lab time for every connected rig phone, skipping offline phones',async()=>{
  const labTime=1796227200123;
  const calls=[];
  const f=fixture({now:()=>labTime,run:async(exe,args)=>{
    assert.equal(exe,'lab-adb');calls.push(args);
    if(args[0]==='devices')return {stdout:'List of devices attached\r\nusb-front\tdevice\r\n192.168.50.102:5555\tdevice\r\n192.168.50.103:5555\tdevice\r\nusb-offline\toffline\r\nunrelated\tdevice\r\n'};
    return {stdout:args[3]==='date'?`${labTime}000000\r\n`:''};
  }});
  f.config.adbExecutable='lab-adb';
  f.config.phones[0].serial='usb-front';
  f.config.phones[0].enabled=false;
  f.config.phones.push({id:'cam-3',name:'Side',ip:'192.168.50.103'}, {id:'cam-4',name:'Top',ip:'192.168.50.104',serial:'usb-offline'});
  f.offline();

  const {ok,results}=await f.service.operate('sync-phone-clocks');
  assert.equal(ok,true);
  assert.deepEqual(results.map(result=>[result.id,result.ok,result.skipped]),[
    ['cam-1',true,undefined],['cam-2',false,true],['cam-3',true,undefined],['cam-4',false,true]
  ]);
  assert.deepEqual(calls.filter(args=>args.includes('set-time')).map(args=>args.slice(1)),[
    ['usb-front','shell','cmd','alarm','set-time',String(labTime)],
    ['192.168.50.103:5555','shell','cmd','alarm','set-time',String(labTime)]
  ]);
  assert.deepEqual(calls.filter(args=>args.includes('date')).map(args=>args[1]),['usb-front','192.168.50.103:5555']);
  assert.equal(f.service.status().phones[0].sync,null);
});

test('phone clock sync skips all offline phones without launching ADB and obeys the capture lock',async()=>{
  const f=fixture({command:async()=>{throw Object.assign(Error('Offline'),{code:'PHONE_TIMEOUT'});}});
  const {ok,results}=await f.service.operate('sync-phone-clocks');
  assert.equal(ok,true);assert.ok(results.every(result=>result.skipped));assert.equal(f.executions.length,0);
  const active=fixture();active.running();
  await assert.rejects(()=>active.service.operate('sync-phone-clocks'),{code:'WORKFLOW_BUSY'});
  assert.equal(active.executions.length,0);
});

test('a phone that disconnects after ADB discovery is skipped and receives no readback command',async()=>{
  const calls=[];
  const f=fixture({run:async(_,args)=>{
    calls.push(args);
    if(args[0]==='devices')return {stdout:'List of devices attached\nusb-front\tdevice\n'};
    throw Object.assign(Error('ADB transport failed'),{stderr:'adb: device offline\n'});
  }});
  f.config.phones[0].serial='usb-front';
  f.offline();
  const {ok,results}=await f.service.operate('sync-phone-clocks');
  assert.equal(ok,true);
  assert.ok(results.every(result=>result.skipped));
  assert.equal(calls.length,2);
  assert.ok(calls[1].includes('set-time'));
});

test('phone clock sync reports failed readback and never writes to an ambiguous ADB device',async()=>{
  const calls=[];
  const f=fixture({run:async(_,args)=>{
    calls.push(args);
    if(args[0]==='devices')return {stdout:'List of devices attached\nshared\tdevice\n192.168.50.102:5555\tdevice\n'};
    return {stdout:args[3]==='date'?'1\n':''};
  }});
  f.config.phones[0].serial='shared';
  f.config.phones.push({id:'cam-3',name:'Side',ip:'192.168.50.103',serial:'shared'});
  const {ok,results}=await f.service.operate('sync-phone-clocks');
  assert.equal(ok,false);
  assert.deepEqual(results.map(result=>result.error.code),['ADB_TARGET_AMBIGUOUS','CLOCK_UNVERIFIED','ADB_TARGET_AMBIGUOUS']);
  assert.deepEqual(calls.filter(args=>args.includes('set-time')).map(args=>args[1]),['192.168.50.102:5555']);
});
test('CameraScope requested settings must match all values and manual exposure',()=>{
  const state={iso:200,exposureMs:8,frameDurationMs:33.333332,autoExposureEnabled:false,colorProcessing:{awbMode:'DAYLIGHT',awbLock:false}};
  assert.equal(settingsMatch(state,settings),true);
  assert.equal(configurationStatus({responding:true,state},settings).tone,'success');
  for(const patch of [{iso:100},{exposureMs:9},{frameDurationMs:40},{autoExposureEnabled:true},{colorProcessing:{awbMode:'DAYLIGHT',awbLock:true}},{colorProcessing:{awbMode:'OFF',awbLock:false}}]) {
    assert.equal(settingsMatch({...state,...patch},settings),false);
    assert.equal(configurationStatus({responding:true,state:{...state,...patch}},settings).tone,'warning');
  }
  assert.equal(settingsMatch({},settings),false);
  assert.equal(configurationStatus({responding:false,state},settings).tone,'warning');
});
test('running workflows, concurrent operations and invalid selections are blocked',async()=>{
  const f=fixture();f.running();await assert.rejects(()=>f.service.operate('sync',['cam-1']),/workflow/i);assert.equal(f.executions.length,0);
  const g=fixture();g.service.busy='sync';await assert.rejects(()=>g.service.operate('settings',['cam-1'],settings),/already running/);
  g.service.busy=null;await assert.rejects(()=>g.service.operate('sync',['unknown']),/configured phones/);assert.equal(g.executions.length,0);
});
test('invalid inventory, settings and public phone addresses fail closed',async()=>{
  const f=fixture();f.config.phones[1].ip=f.config.phones[0].ip;assert.equal((await f.service.refresh()).error.code,'CONFIG_INVALID');
  assert.equal(privateAddress('8.8.8.8'),false);assert.equal(privateAddress('example.org'),false);assert.equal(privateAddress('192.168.50.10'),true);
  assert.equal(validateSettings({...settings,exposureMs:100}).frameRate,10);assert.throws(()=>validateSettings({...settings,iso:'200'}));assert.throws(()=>validateSettings({...settings,command:'capture'}));
});
test('CLI log prefixes are accepted, malformed output is rejected',()=>{
  assert.deepEqual(parseCliJson('Connecting…\n{"ok":true}'),{ok:true});assert.throws(()=>parseCliJson('completed'));
});
test('UI expires observed status and preserves selections without fabricated state',()=>{
  assert.deepEqual(selectionFor([{id:'a'},{id:'b'}],{a:false}),{a:false,b:true});
  const status={connected:true,checkedAt:100,phones:[{responding:true,previewReady:true,sync:{checkedAt:100},state:{colorProcessing:{awbMode:'OFF',awbLock:false}}}]};
  assert.equal(observedPhones(status,21001)[0].responding,false);assert.equal(observedPhones(status,61001)[0].sync,null);
  assert.equal(colorStatus(status.phones[0],'AUTO').tone,'warning');assert.equal(colorStatus({responding:false},'AUTO').label,'White balance unknown');
});
test('UDP transport handles valid response, malformed response, rejection and timeout',async t=>{
  const socket=dgram.createSocket('udp4');socket.bind(0,'127.0.0.1');await once(socket,'listening');t.after(()=>socket.close());
  const port=socket.address().port;
  socket.on('message',(bytes,peer)=>{const command=JSON.parse(bytes);if(command.cmd==='timeout')return;socket.send(command.cmd==='bad'?'not JSON':JSON.stringify(command.cmd==='reject'?{ok:false,error:'Unsupported mode'}:{ok:true,state:{}}),peer.port,peer.address);});
  assert.deepEqual(await sendCommand('127.0.0.1',{cmd:'getState'},{port}),{ok:true,state:{}});
  await assert.rejects(()=>sendCommand('127.0.0.1',{cmd:'bad'},{port}),{code:'PHONE_RESPONSE'});
  await assert.rejects(()=>sendCommand('127.0.0.1',{cmd:'reject'},{port}),/Unsupported mode/);
  await assert.rejects(()=>sendCommand('127.0.0.1',{cmd:'timeout'},{port,timeoutMs:25}),{code:'PHONE_TIMEOUT'});
});
