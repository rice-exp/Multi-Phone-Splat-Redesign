import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {RigConfigStore,migrateConfig,validateConfig,PROJECT_ROOT} from '../lib/rig-config.mjs';

import {TEST_CONFIG as DEFAULT_CONFIG} from '../test-support/rig-config.mjs';

async function storeFor(t) {
  const directory=await mkdtemp(path.join(os.tmpdir(),'splat-config-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return new RigConfigStore({file:path.join(directory,'rig.json'),env:{}});
}
test('configuration initializes once and persists edits across process instances',async t=>{
  const store=await storeFor(t);await store.initialize();
  assert.equal((await store.read()).iso,1600);
  await store.update({pcIp:'10.0.0.20',phones:[{id:'custom',name:'Side',ip:'10.0.0.101',enabled:false}]});
  const reopened=new RigConfigStore({file:store.file,env:{}});const config=await reopened.initialize();
  assert.equal(config.pcIp,'10.0.0.20');assert.deepEqual(config.phones,[{id:'custom',name:'Side',ip:'10.0.0.101',enabled:false}]);
  assert.equal(reopened.public(config).pythonExecutable,undefined);
});
test('old CameraScope configuration migration preserves IDs, serials, CLI paths and capture options',async t=>{
  const old={...structuredClone(DEFAULT_CONFIG),cameraScopeRoot:'C:/lab/CameraScope',pythonExecutable:'C:/Python/python.exe',frameCount:145,outputRoot:'custom-captures',phones:[{id:'camera-left',name:'Left',ip:'192.168.50.121',serial:'existing-phone',enabled:false}]};
  const store=await storeFor(t);await store.write(migrateConfig(old));
  await store.update({phones:[{id:'camera-left',name:'Left renamed',ip:'192.168.50.122',enabled:false}]});
  const value=await store.read();assert.equal(value.phones[0].serial,'existing-phone');assert.equal(value.frameCount,145);assert.equal(value.cameraScopeRoot,old.cameraScopeRoot);assert.equal(value.outputRoot,'custom-captures');
});
test('resolves a sibling CameraScope checkout for existing default configs and honors manual overrides',async t=>{
  const {file}=await storeFor(t);
  const directory=path.dirname(file);
  const projectRoot=path.join(directory,'redesign');
  const checkout=path.join(directory,'CloneCameraScope','CameraScope-main','CameraScope-main');
  await mkdir(path.join(checkout,'scripts'),{recursive:true});
  await writeFile(path.join(checkout,'scripts','camerascope_cli.py'),'');

  const store=new RigConfigStore({file,env:{},projectRoot});
  const detected=await store.initialize();
  assert.equal(detected.cameraScopeRoot,checkout);
  assert.equal(detected.pythonExecutable,'');
  assert.equal(JSON.parse(await readFile(file,'utf8')).cameraScopeRoot,'');

  const saved=JSON.parse(await readFile(file,'utf8'));
  delete saved.cameraScopeRoot;delete saved.pythonExecutable;
  await writeFile(file,JSON.stringify(saved));
  assert.equal((await store.read()).cameraScopeRoot,checkout);

  await store.write({...detected,cameraScopeRoot:'custom/CameraScope',pythonExecutable:'custom/python'});
  assert.equal((await store.read()).cameraScopeRoot,'custom/CameraScope');
  assert.equal((await store.read()).pythonExecutable,'custom/python');
  const override=new RigConfigStore({file,projectRoot,env:{CAMERASCOPE_ROOT:'other/CameraScope',CAMERASCOPE_PYTHON:'other/python'}});
  assert.equal((await override.read()).cameraScopeRoot,'other/CameraScope');
  assert.equal((await override.read()).pythonExecutable,'other/python');
});
test('invalid browser configuration leaves the saved file unchanged',async t=>{
  const store=await storeFor(t);await store.initialize();const before=await readFile(store.file,'utf8');
  for(const patch of [{pcIp:'127.0.0.1'},{phones:[DEFAULT_CONFIG.phones[0],DEFAULT_CONFIG.phones[0]]},{iso:0},{phones:[{id:'../yaml',name:'Bad',ip:'8.8.8.8'}]},{phones:[{id:1,name:'Bad',ip:'10.0.0.1'}]},{phones:[{id:'x',name:'Bad'}]},{phones:[{...DEFAULT_CONFIG.phones[0],enabled:'false'}]},{pythonExecutable:'unsafe.exe'},{cameraScopeRoot:'elsewhere'}]) {
    await assert.rejects(()=>store.update(patch));assert.equal(await readFile(store.file,'utf8'),before);
  }
});
test('malformed saved configuration fails closed instead of resetting the phone inventory',async t=>{
  const store=await storeFor(t);await writeFile(store.file,'not JSON');
  await assert.rejects(()=>store.initialize(),{code:'CONFIG_UNAVAILABLE'});assert.equal(await readFile(store.file,'utf8'),'not JSON');
  assert.throws(()=>validateConfig({...DEFAULT_CONFIG,pcIp:'example.org'}));
});
test('import command reads old file without modifying it and refuses unintended overwrite',async t=>{
  const store=await storeFor(t),source=path.join(path.dirname(store.file),'old.json');
  const original=JSON.stringify({...DEFAULT_CONFIG,pcIp:'10.0.0.25'});await writeFile(source,original);
  const execute=promisify(execFile),args=[path.join(PROJECT_ROOT,'scripts/import-config.mjs'),source];
  await execute(process.execPath,args,{env:{...process.env,RIG_CONFIG_PATH:store.file}});
  assert.equal((await store.read()).pcIp,'10.0.0.25');assert.equal(await readFile(source,'utf8'),original);
  await assert.rejects(()=>execute(process.execPath,args,{env:{...process.env,RIG_CONFIG_PATH:store.file}}));
});
