import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {crc32, inspectBin, INKTAG_COMMAND} from './protocol.mjs';

class Element extends EventTarget {
  constructor(id) { super(); this.id=id; this.value=''; this.textContent=''; this.classList={toggle(){}}; }
  querySelector(selector) { return this[selector] ??= new Element(selector); }
  trigger(name) { this.dispatchEvent(new Event(name)); }
}
async function until(done) {
  for(let i=0;i<600;i++) {
    if(done())return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.fail('Timed out waiting for UI transition');
}

test('page uses receiver feedback; reboot to old image cannot rename or replay END',async t=>{
  const html=readFileSync(new URL('./index.html',import.meta.url),'utf8');
  const ui=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element(id)]));
  const device=new Element('tag');
  const bin=new Uint8Array(516);
  bin.set([75,78,76,84],8);bin[25]=2;
  bin.set(new TextEncoder().encode('BNM1000000'),70);
  new DataView(bin.buffer).setUint32(512,crc32(bin.subarray(0,512)));
  const received=new Uint8Array(528);
  let next=0, phase=0, ends=0, renames=0, installed, name='123456', legacy=true;
  let statusCalls=0,finalPolls=0;
  const nativeTimeout=globalThis.setTimeout;
  globalThis.setTimeout=(fn,delay,...args)=>nativeTimeout(fn,delay===8000?80:delay,...args);
  t.after(()=>{globalThis.setTimeout=nativeTimeout;});
  const cmd=new Element('cmd');
  cmd.startNotifications=async()=>{};
  cmd.writeValueWithResponse=async ([op,id,, ...payload])=>{
    let reply;
    if(op===1)reply=Uint8Array.of(1,16,0,0,0,0);
    else if(op===4){
      if(++statusCalls===1)return;
      reply=new Uint8Array(25);reply[0]=1;
    }
    else if(op===3){
      reply=new Uint8Array(41);reply.set([1,5,13,0,1,1,2,3,0x12,0x34,0x56]);
      const view=new DataView(reply.buffer);view.setUint32(11,installed?0x050309:0x050308,true);
      view.setUint32(15,installed?.size??64,true);view.setUint32(19,installed?.checksum??13,true);
      reply.set(new TextEncoder().encode('BOWTZIKT_TL_'+name),23);
    }else if(op===0x7a){++renames;name=String.fromCharCode(...payload);reply=payload;}
    else throw Error('unexpected command');
    cmd.value=new DataView(Uint8Array.of(op,id,0,...reply).buffer);cmd.trigger('characteristicvaluechanged');
  };
  let protocol=1, dropped=false, starts=0, queries=0, readsDuringV2=0,groups=0,missingGroupAck=false;
  const status=()=>{
    const v=new DataView(new ArrayBuffer(20));if(legacy)return v;
    v.setUint32(0,0x425a4f00+protocol);v.setUint8(4,phase);v.setUint16(6,phase?1:0,true);
    if(protocol===3 && phase<=1)v.setUint8(18,247);
    if(phase===4){v.setUint32(14,516,true);v.setUint8(18,100);v.setUint8(19,1);}
    v.setUint16(8,next,true);v.setUint32(10,next>=2?516:0,true);return v;
  };
  const ota=new Element('ota');
  ota.properties={writeWithoutResponse:true,read:true,notify:true};
  ota.startNotifications=async()=>{};
  ota.readValue=async()=>{
    if(phase && protocol>=2) {++readsDuringV2;throw Error('unexpected GATT read during OTA');}
    return status();
  };
  ota.writeValueWithoutResponse=async f=>{
    const index=f[0]+256*f[1];
    if(index===0xfef1){
      assert.equal(protocol,3);assert.equal(phase,1);
      assert.equal(f[5]+256*f[6],next);
      received.set(f.subarray(7,-2),next*16);
      next+=(f.length-9)/16;
      if(next===33)phase=2;
      groups++;
      if(groups===2){missingGroupAck=true;return;}
      ota.value=status();ota.value.setUint32(0,0x425a4e00+f[2]);ota.trigger('characteristicvaluechanged');
      return;
    }
    if(index===0xfef0){
      assert.ok(protocol>=2);++queries;
      if(phase===4)++finalPolls;
      ota.value=status();ota.value.setUint32(0,0x425a4e00+(f[2]-1));ota.trigger('characteristicvaluechanged');
      if(!dropped && phase===1){dropped=true;return;}
      ota.value=status();ota.value.setUint32(0,0x425a4e00+f[2]);ota.trigger('characteristicvaluechanged');
      return;
    }
    if(index===0xff01){++starts;phase=1;return;}
    if(index===0xff02){
      assert.equal(phase,2);++ends;
      if(ends===3){
        installed=inspectBin(received.slice(0,516));phase=4;
        setTimeout(()=>{phase=0;next=0;device.gatt.disconnect();},900);
        return;
      }
      phase=0;next=0;device.gatt.disconnect();return;
    }
    assert.equal(index,next);received.set(f.subarray(2,18),16*next++);if(next===33)phase=2;
  };
  device.gatt={device,connected:false,connect(){this.connected=true;return this;},
    disconnect(){this.connected=false;device.trigger('gattserverdisconnected');},
    getPrimaryService:async()=>({getCharacteristic:async uuid=>uuid===INKTAG_COMMAND?cmd:ota})};
  const globals={document:{querySelectorAll:()=>Object.values(ui)},window:{isSecureContext:true},
    navigator:{bluetooth:{requestDevice:async()=>device}},crypto:webcrypto};
  for(const [key,value] of Object.entries(globals)){
    const prior=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(prior)Object.defineProperty(globalThis,key,prior);else delete globalThis[key];});
  }
  await import('./app.mjs');
  ui.ttlTab.trigger('click');assert.equal(ui.blePage.hidden,true);ui.bleTab.trigger('click');
  ui.connect.trigger('click');await until(()=>ui.status.textContent.includes('TTL')&&!ui.disconnect.disabled);
  ui.disconnect.trigger('click');legacy=false;
  ui.suffix.value='ab1289';ui.suffix.trigger('input');
  ui.connect.trigger('click');await until(()=>ui.status.textContent.includes('就绪')&&!ui.disconnect.disabled);
  ui.bin.files=[{name:'sample.bin',size:bin.length,arrayBuffer:async()=>bin.buffer}];
  ui.bin.trigger('change');await until(()=>ui.image.textContent.includes('CRC32'));
  assert.equal(ui.suffix.value,'AB1289');
  for(const expected of ['不一致','不一致','升级确认']){
    if(ends===1){
      assert.doesNotMatch(ui.log.textContent,/BZO[123]|START|END|数据块|BUSY|GET_STATUS/);
      ui.disconnect.trigger('click');protocol=2;
      ui.connect.trigger('click');await until(()=>ui.status.textContent.includes('设备就绪')&&!ui.disconnect.disabled);
      ui.suffix.value='AB1289';ui.suffix.trigger('input');
    }
    if(ends===2){
      ui.disconnect.trigger('click');protocol=3;
      ui.connect.trigger('click');await until(()=>ui.status.textContent.includes('设备就绪')&&!ui.disconnect.disabled);
      ui.suffix.value='AB1289';ui.suffix.trigger('input');
    }
    ui.confirm.checked=true;ui.confirm.trigger('change');await until(()=>!ui.start.disabled);
    ui.start.trigger('click');await until(()=>!ui.commit.disabled);
    assert.equal(renames,0);ui.commit.trigger('click');
    await until(()=>ui.status.textContent.includes(expected)&&!ui.disconnect.disabled);
    assert.equal(ui.commit.disabled,true);assert.equal(renames,installed?1:0);
    assert.equal(ui.stateText.textContent,installed?'升级完成':'升级未确认');
    assert.equal(ui.phaseVerify.querySelector('small').textContent,installed?'核对通过':'未通过');
  }
  assert.doesNotMatch(ui.log.textContent,/BZO[123]|START|END|数据块|BUSY|GET_STATUS|MTU|原因码|连接间隔/);
  assert.equal(statusCalls,4);assert.match(ui.log.textContent,/正在重新查询状态/);
  assert.equal(finalPolls,1);assert.match(ui.log.textContent,/等待价签重启并重连核对/);
  assert.doesNotMatch(ui.log.textContent,/写入状态查询 · 正在重新查询/);
  assert.ok(missingGroupAck);assert.equal(groups,4);
  assert.equal(ends,3);assert.equal(name,'AB1289');
  assert.equal(starts,3);assert.equal(readsDuringV2,0);assert.ok(queries>5);
  assert.equal(dropped,true);assert.match(ui.log.textContent,/正在重新查询状态（1/);
  assert.equal(Buffer.from(received.subarray(70,80)).toString(),'BNM1AB1289');
  assert.match(ui.log.textContent,/名称核对 · 目标 IKT_TL_AB1289/);
});

test('TTL: real TX-SWS page frames carry the chosen BNM2 name, not a stale file or old ID',async t=>{
  const html=readFileSync(new URL('./index.html',import.meta.url),'utf8');
  const ui=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element(id)]));
  const bin=new Uint8Array(516);
  bin.set([75,78,76,84],8);bin[25]=2;
  bin.set(new TextEncoder().encode('BNM2------'),254);
  new DataView(bin.buffer).setUint32(512,crc32(bin.subarray(0,512)));
  const flashed=new Uint8Array(bin.length);
  const writer={write:async packet=>{
    const frame=Buffer.alloc(packet.length/10-1);
    for(let i=0;i<frame.length;i++)for(let j=1;j<=8;j++)frame[i]=frame[i]*2+(packet[10*i+j]===128?1:0);
    if(frame.readUIntBE(1,3)===12 && frame.length>9 && frame[5]===2)
      flashed.set(frame.subarray(9),frame.readUIntBE(6,3));
  }};
  const port={open:async()=>{},setSignals:async()=>{},writable:{getWriter:()=>writer}};
  const globals={document:{querySelectorAll:()=>Object.values(ui)},window:{isSecureContext:true},
    navigator:{serial:{requestPort:async()=>port}},crypto:webcrypto};
  for(const [key,value] of Object.entries(globals)){
    const prior=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(prior)Object.defineProperty(globalThis,key,prior);else delete globalThis[key];});
  }
  await import('./app.mjs?ttl-test');
  ui.ttlTab.trigger('click');ui.ttlOpen.trigger('click');await until(()=>!ui.ttlClose.disabled);
  ui.ttlBin.files=[{name:'release.bin',size:bin.length,arrayBuffer:async()=>bin.buffer}];
  ui.ttlBin.trigger('change');await until(()=>!ui.ttlWrite.disabled);
  for(const id of ['538000','d4e5f6']){
    ui.ttlSuffix.value=id;ui.ttlSuffix.trigger('input');assert.ok(ui.ttlWrite.disabled);
  }
  await until(()=>!ui.ttlWrite.disabled);
  assert.match(ui.ttlSuffixHint.textContent,/IKT_TL_D4E5F6/);
  ui.ttlWrite.trigger('click');await until(()=>ui.ttlStatus.textContent.includes('IKT_TL_D4E5F6'));
  assert.equal(Buffer.from(flashed.subarray(254,264)).toString(),'BNM2D4E5F6');
  assert.equal(inspectBin(flashed).size,512);
  assert.equal(Buffer.from(bin.subarray(254,264)).toString(),'BNM2------');
  ui.ttlBin.files=[{name:'bad.bin',size:0,arrayBuffer:async()=>new ArrayBuffer(0)}];
  ui.ttlBin.trigger('change');await until(()=>ui.ttlImage.textContent.includes('大小无效'));
  assert.ok(ui.ttlWrite.disabled);
});
