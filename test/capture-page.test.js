import test from 'node:test';
import assert from 'node:assert/strict';

test('Capture lists configured cameras independently of recording availability and recovers on refresh',async t=>{
  const nodes=new Map(),element=id=>{
    if(!nodes.has(id))nodes.set(id,{dataset:{},textContent:'',innerHTML:''});
    return nodes.get(id);
  };
  globalThis.document={getElementById:element,documentElement:{dataset:{}}};
  globalThis.matchMedia=()=>({matches:false});
  globalThis.localStorage={getItem:()=>'{"left":false,"right":true}',setItem:()=>{}};
  element('take-target').value='connected';
  element('take-folder').value='';
  const phones=[{id:'left',name:'Left',ip:'10.0.0.1',responding:true},{id:'right',name:'Right',ip:'10.0.0.2',responding:false}];
  const posts=[];
  let configOk=true,captureStatus=405,refresh,setup=null,supportsSaveFolder=true;
  t.mock.method(globalThis,'setInterval',fn=>{refresh=fn;});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(options.method==='POST'){
      assert.equal(url,'/api/rig/capture');posts.push(JSON.parse(options.body));
      return Response.json({phase:'preparing',warnings:[],frameCount:1,name:'Test'});
    }
    if(url==='/api/rig/config')return Response.json(configOk?{config:{phones}}:{error:'Rig unavailable'},{status:configOk?200:503});
    assert.equal(url,'/api/rig/capture');
    return Response.json(captureStatus===200?{phones,frameCount:90,framesRoot:'frames',setup,supportsSaveFolder}:{error:'Method not allowed'},{status:captureStatus});
  });
  await import('../public/js/capture-app.js');
  assert.match(element('take-list').innerHTML,/Left/);
  assert.match(element('take-list').innerHTML,/Right/);
  assert.equal(element('take-cameras').disabled,false);
  assert.equal(element('take-start').disabled,true);
  assert.match(element('take-error').textContent,/Restart the web server/);
  configOk=false;
  await refresh();
  assert.match(element('take-list').textContent,/Camera list unavailable/);
  captureStatus=200;
  await refresh();
  assert.match(element('take-connections').textContent,/1 of 2 phones connected/);
  assert.match(element('take-list').innerHTML,/Right.*No reply/);
  assert.equal(element('take-error').textContent,'');
  assert.equal(element('take-start').disabled,false);
  element('take-name').value='Test';element('take-count').valueAsNumber=1;
  await element('take-form').onsubmit({preventDefault(){}});
  assert.deepEqual(posts[0],{target:'connected',name:'Test',frameCount:1});
  phones[0].responding=false;await refresh();
  assert.equal(element('take-start').disabled,true);
  phones[1].responding=true;await refresh();
  element('take-target').value='selected';element('take-target').onchange();
  assert.doesNotMatch(element('take-list').innerHTML,/value="left" checked/);
  assert.match(element('take-list').innerHTML,/value="right" checked/);
  element('take-folder').value='/Lab Disk/Walking';
  await refresh();
  assert.equal(element('take-folder').value,'/Lab Disk/Walking');
  await element('take-form').onsubmit({preventDefault(){}});
  assert.deepEqual(posts[1],{ids:['right'],name:'Test',frameCount:1,saveFolder:'/Lab Disk/Walking'});
  supportsSaveFolder=false;
  await refresh();
  assert.equal(element('take-folder').disabled,true);
  await element('take-form').onsubmit({preventDefault(){}});
  assert.equal(posts.length,2);
  supportsSaveFolder=true;
  configOk=true;setup='Configure the desktop capture tool';
  await refresh();
  assert.equal(element('take-start').disabled,true);
  assert.equal(element('take-cameras').disabled,false);
  assert.equal(element('take-setup').textContent,setup);
});
