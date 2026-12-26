import test from 'node:test';
import assert from 'node:assert/strict';
import { crc16, crc32, inspectBin, buildDataFrame, buildEndFrame, MAX_BIN,
  parseIdentity, classifyVerification, sendNativeBin, commitNativeBin, parseOtaStatus, customizeBinName, findNameMarker } from './protocol.mjs';

const checksumVector = new TextEncoder().encode('123456789');
function fixture(n = 76) {
  const image = new Uint8Array(n);
  const v = new DataView(image.buffer);
  v.setUint32(8, 0x544c4e4b, true);
  v.setUint32(24, n - 4, true);
  for (let i = 32; i < n - 4; ++i) image[i] = i % 251;
  v.setUint32(n - 4, crc32(image.subarray(0, -4)), false);
  return image;
}

test('standard CRC vectors, strict native header, length, cap and CRC', () => {
  assert.equal(crc16(checksumVector), 0x4b37);
  assert.equal(crc32(checksumVector), 0xcbf43926);
  assert.deepEqual(inspectBin(fixture()), {size:72,checksum:crc32(fixture().subarray(0,-4)),blocks:5});
  assert.equal(inspectBin(fixture(MAX_BIN)).blocks, 12288);
  assert.throws(() => inspectBin(fixture(MAX_BIN+4)), /192 KiB/);
  const corrupt=fixture();corrupt[45]^=1;
  assert.throws(() => inspectBin(corrupt), /CRC32/);
  const bad=fixture();bad[24]=12;
  assert.throws(() => inspectBin(bad), /长度/);
  bad[8]=0;
  assert.throws(() => inspectBin(bad), /Telink/);
});

test('Telink index and payload CRC16, FF padding, END with last index and complement', () => {
  const bin=fixture(), frame=buildDataFrame(bin,4);
  assert.equal(frame[0],4);
  assert.equal(frame[1],0);
  assert.deepEqual(frame.subarray(2,14),bin.subarray(64));
  assert.deepEqual([...frame.subarray(14,18)],[255,255,255,255]);
  assert.equal(frame[18]+frame[19]*256,crc16(frame.subarray(0,18)));
  assert.deepEqual([...buildEndFrame(5)],[2,255,4,0,251,255]);
  assert.throws(() => buildDataFrame(bin,5), /越界/);
});

function identity(board='BOWTZ',name='IKT_TL_123456',size=72,crc=42) {
  const b = new Uint8Array(23 + board.length + name.length);
  b.set([1,board.length,name.length,0,1,0xaa,0xbb,0xcc,0x12,0x34,0x56]);
  const v=new DataView(b.buffer);
  v.setUint32(11,0x050307,true);v.setUint32(15,size,true);v.setUint32(19,crc,true);
  b.set(new TextEncoder().encode(board+name),23);
  return b;
}

test('GET_DEVICE_INFO enforces BOWTZ and matches the original MAC and installed image', () => {
  const before=parseIdentity(identity('BOWTZ','IKT_TL_123456',0,0)), after=parseIdentity(identity());
  const target={size:72,checksum:42};
  assert.equal(after.version,'5.3.7');
  assert.throws(() => parseIdentity(identity('Hanshow')), /BOWTZ/);
  assert.equal(parseIdentity(identity('BOWTZ','IKT_TL_A1B2C3')).name,'IKT_TL_A1B2C3');
  assert.throws(() => parseIdentity(identity().subarray(0,22)), /身份/);
  assert.equal(classifyVerification(before,after,target),'verified');
  assert.equal(classifyVerification(after,after,target),'already-matched');
  assert.equal(classifyVerification(before,before,target),'unverified');
  assert.equal(classifyVerification(before,{...after,checksum:41},target),'mismatch');
  assert.equal(classifyVerification(before,{...after,mac:'001122123456'},target),'wrong-device');
  assert.equal(classifyVerification(before,parseIdentity(identity('BOWTZ','IKT_TL_123456_OTA')),target),'recovery');
});

function fake() {
  const writes=[], actions=[];
  const state={ connected:true, session:0, next:0, total:0, phase:0, error:0 };
  return { writes, actions, state, connected:()=>state.connected,
    write:async frame=>{
      const index=frame[0]+256*frame[1];
      writes.push(frame.slice());actions.push('write');
      if(index===0xff01){state.session=1;state.phase=1;return;}
      if(index===0xff02){state.phase=3;return;}
      if(index===state.drop){if(!state.repeat) state.drop=-1;return;}
      if(index!==state.next){state.error=1;return;}
      ++state.next;state.error=0;
      if(index===1) state.total=new DataView(frame.buffer).getUint32(10,true)+4;
      if(state.total && state.next*16>=state.total)state.phase=2;
    },
    readStatus:async ()=>{actions.push('read');return {...state};} };
}

test('staging preserves every byte, requires fresh confirmation, and never auto-commits', async () => {
  const io=fake(), bin=fixture(516), progress=[];
  const staged=await sendNativeBin(io,bin,{onProgress:(n,total)=>progress.push([n,total])});
  assert.deepEqual([...io.writes.shift()],[1,255]);
  assert.equal(io.writes.length,staged.blocks);
  assert.deepEqual(new Uint8Array(Buffer.concat(io.writes.map(f=>f.subarray(2,18))).subarray(0,bin.length)),bin);
  assert.deepEqual(progress.at(-1),[bin.length,bin.length]);
  await commitNativeBin(io,staged);
  assert.deepEqual(io.writes.pop(),buildEndFrame(staged.blocks));
  assert.deepEqual(io.actions.slice(-3),['read','read','write']);
  await assert.rejects(commitNativeBin(io,staged),/未就绪/);
});

test('BZO1 parses subviews and rejects legacy zero reads, failed CRC and stale sessions', async () => {
  const v=new DataView(new ArrayBuffer(23),3);
  assert.throws(()=>parseOtaStatus(v),/BZO1/);
  v.setUint32(0,0x425a4f01);v.setUint8(4,2);v.setUint16(6,11,true);
  v.setUint16(8,6500,true);v.setUint32(10,104000,true);
  const s=parseOtaStatus(v);
  assert.equal(s.next,6500);assert.equal(s.total,104000);assert.equal(s.session,11);
  v.setUint8(4,6);v.setUint8(5,6);assert.throws(()=>parseOtaStatus(v),/CRC32/);
  v.setUint8(3,3);v.setUint8(4,1);v.setUint8(5,0);v.setUint16(14,24,true);v.setUint16(16,2,true);v.setUint8(18,247);
  const data=parseOtaStatus(v);assert.equal(data.verified,0);assert.equal(data.mtu,247);
  assert.equal(data.intervalMs,30);assert.equal(data.latency,2);
  const io=fake(),staged=await sendNativeBin(io,fixture());
  await assert.rejects(commitNativeBin(io,staged,()=>staged.until),/窗口/);
  ++io.state.session;
  await assert.rejects(commitNativeBin(io,staged),/会话/);
  assert.equal(io.writes.length,staged.blocks+1);
});

test('paced BZO2 resumes at the missing block and bounds repeated stalls', async () => {
  const io=fake(),bin=fixture(16*131), retries=[];
  io.state.version=2;
  io.state.drop=23;
  const staged=await sendNativeBin(io,bin,{onRetry:(...r)=>retries.push(r)});
  assert.deepEqual(retries,[[23,26,1,8,9]]);assert.equal(io.state.next,131);
  assert.equal(io.writes[27][0],23);assert.equal(staged.blocks,131);
  const bad=fake();bad.state.drop=64;bad.state.repeat=true;
  await assert.rejects(sendNativeBin(bad,bin),/停在块 64/);
  assert.equal(bad.state.phase,1);
});

test('BZO2 recovers from successive partial receipts at 3, 4, 5 and 13',async()=>{
  const io=fake(),write=io.write,read=io.readStatus,limits=[3,4,5,13],seen=[];
  io.state.version=2;
  io.write=async f=>{
    if(f.length===20 && io.state.next===limits[0]){io.state.error=1;return;}
    await write(f);
  };
  io.readStatus=async()=>{
    if(io.state.next===limits[0])seen.push(limits.shift());
    return read();
  };
  const confirmed=[];
  const result=await sendNativeBin(io,fixture(107352),{onProgress:n=>confirmed.push(n/16)});
  assert.deepEqual(confirmed.slice(0,6),[1,2,3,4,5,13]);
  assert.deepEqual(seen,[3,4,5,13]);assert.equal(result.blocks,6710);assert.equal(io.state.next,6710);
  assert.equal(io.state.phase,2);
});

test('BZO3 respects MTU, retries only from confirmed offsets and renews only on progress',async()=>{
  const io=fake(),bin=fixture(107352),read=io.readStatus;
  let tick=0,groups=0,inFlight=false;
  Object.assign(io.state,{version:3,mtu:247});
  io.readStatus=async(label,makeGroup)=>{
    if(makeGroup){
      assert.equal(inFlight,false);inFlight=true;
      const f=makeGroup(groups%255+1), v=new DataView(f.buffer);
      assert.equal(v.getUint16(0,true),0xfef1);assert.equal(v.getUint16(3,true),1);
      assert.equal(v.getUint16(5,true),io.state.next);assert.ok(f.length<=244);
      assert.equal(v.getUint16(f.length-2,true),crc16(f.subarray(0,-2)));
      tick+=1107;groups++;
      const n=(f.length-9)/16;
      assert.deepEqual(f.subarray(7,7+Math.min(n*16,bin.length-io.state.next*16)),bin.subarray(io.state.next*16,(io.state.next+n)*16));
      io.state.next+=n;io.state.total=bin.length;
      if(io.state.next===6710)io.state.phase=2;
      inFlight=false;
    }
    return read();
  };
  const staged=await sendNativeBin(io,bin,{now:()=>tick});
  assert.equal(groups,481);assert.equal(io.state.next,6710);assert.ok(tick>180000);
  assert.equal(io.writes.length,1);assert.ok(staged.until>tick);
  const small=fake();Object.assign(small.state,{version:3,mtu:23});
  await assert.rejects(sendNativeBin(small,bin),/MTU/);assert.equal(small.writes.length,0);
});

test('timeout identifies exact read position, never sends data past a failed ACK or replays START', async ()=>{
  for(const [point,count] of [['START 前空闲检查',0],['START 后建会话',1],['数据块 0–0 / 33',2],['数据块 2–15 / 33',17]]){
    const io=fake(),read=io.readStatus;io.state.version=1;
    io.readStatus=async label=>{if(label===point)throw Error(label+' 超时');return read();};
    await assert.rejects(sendNativeBin(io,fixture(516)),error=>error.message===point+' 超时');
    assert.equal(io.writes.length,count);
    assert.equal(io.writes.filter(f=>f.length===2).length,Math.min(1,count));
  }
});

test('custom BLE suffix patches the firmware marker and preserves valid CRC32', () => {
  const bin = fixture(516);
  bin.set(new TextEncoder().encode('BNM1000000'), 100);
  new DataView(bin.buffer).setUint32(bin.length - 4, crc32(bin.subarray(0, -4)), false);
  const customized = customizeBinName(bin, 'A1B2C3');
  assert.equal(new TextDecoder().decode(customized.subarray(100, 110)), 'BNM1A1B2C3');
  assert.doesNotThrow(() => inspectBin(customized));
});

test('BNM2 explicit ID including zeros overrides placeholder; blank keeps defaults; source buffer stays intact',()=>{
  const bin=Buffer.from(fixture(516));
  bin.write('BNM2------',90);
  bin.writeUInt32BE(crc32(bin.subarray(0,-4)),512);
  assert.equal(findNameMarker(bin),90);
  assert.deepEqual(Buffer.from(customizeBinName(bin,'')),bin);
  for(const id of ['538000','000000','00FE23','FFFFFF']){
    const copy=customizeBinName(bin,id);
    assert.equal(Buffer.from(copy.subarray(90,100)).toString(),'BNM2'+id);
    assert.equal(bin.subarray(90,100).toString(),'BNM2------');
    assert.equal(inspectBin(copy).size,512);
  }
  assert.throws(()=>customizeBinName(bin,'ABC12Z'),/十六进制/);
  bin.write('BNM1000000',140);bin.writeUInt32BE(crc32(bin.subarray(0,-4)),512);
  assert.throws(()=>customizeBinName(bin,'123456'),/多处/);
});

test('timeout, transfer error and cancel do not send END; an uncertain END is never replayed', async () => {
  let io=fake(), timer=0;
  await assert.rejects(sendNativeBin(io,fixture(),{now:()=>timer+=25,timeoutMs:70}),/时限/);
  assert.equal(io.writes.filter(f=>f[0]===2&&f[1]===255).length,0);
  io=fake();const read=io.readStatus;io.readStatus=async()=>{if(io.state.session)io.state.connected=false;return read();};
  await assert.rejects(sendNativeBin(io,fixture()),/断开/);
  assert.equal(io.writes.length,1);
  io=fake();const a=new AbortController();
  await assert.rejects(sendNativeBin(io,fixture(),{signal:a.signal,onProgress:()=>a.abort()}),/取消/);
  assert.equal(io.writes.length,2);
  io=fake();const write=io.write;
  io.write=async f=>{await write(f);if(f[0]===2&&f[1]===255)throw Error('disconnect');};
  const staged=await sendNativeBin(io,fixture());
  await assert.rejects(commitNativeBin(io,staged),/disconnect/);
  assert.equal(io.writes.filter(f=>f[0]===2&&f[1]===255).length,1);
});
