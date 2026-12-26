import test from 'node:test';
import assert from 'node:assert/strict';
import { crc16, crc32, inspectBin, buildDataFrame, buildEndFrame, MAX_BIN,
  parseIdentity, classifyVerification, sendNativeBin, customizeBinName } from './protocol.mjs';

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
  const state={ connected:true };
  return { writes, actions, state, connected:()=>state.connected,
    write:async (frame)=>{writes.push(frame.slice());actions.push('write');},
    barrier:async ()=>{actions.push('barrier');} };
}

test('full transfer preserves every BIN byte and flushes before a single END', async () => {
  const io=fake(), bin=fixture(516), progress=[];
  await sendNativeBin(io,bin,{onProgress:(n,total)=>progress.push([n,total]),onFinalize:()=>io.actions.push('finalize')});
  assert.deepEqual([...io.writes.shift()],[1,255]);
  assert.deepEqual(io.writes.pop(),buildEndFrame(Math.ceil(bin.length/16)));
  assert.deepEqual(new Uint8Array(Buffer.concat(io.writes.map(f=>f.subarray(2,18))).subarray(0,bin.length)),bin);
  assert.deepEqual(progress.at(-1),[bin.length,bin.length]);
  assert.deepEqual(io.actions.slice(-3),['barrier','finalize','write']);
});

test('deferred send stages all blocks without END; commit sends exactly one END', async () => {
  const io=fake(),bin=fixture(516);
  const staged=await sendNativeBin(io,bin,{deferCommit:true});
  assert.equal(staged.blocks,Math.ceil(bin.length/16));
  assert.equal(io.writes.filter(f=>f[0]===2&&f[1]===255).length,0);
  await import('./protocol.mjs').then(({commitNativeBin})=>commitNativeBin(io,staged.blocks));
  assert.equal(io.writes.filter(f=>f[0]===2&&f[1]===255).length,1);
});

test('custom BLE suffix patches the firmware marker and preserves valid CRC32', () => {
  const bin = fixture(516);
  bin.set(new TextEncoder().encode('BNM1000000'), 100);
  new DataView(bin.buffer).setUint32(bin.length - 4, crc32(bin.subarray(0, -4)), false);
  const customized = customizeBinName(bin, 'A1B2C3');
  assert.equal(new TextDecoder().decode(customized.subarray(100, 110)), 'BNM1A1B2C3');
  assert.doesNotThrow(() => inspectBin(customized));
});

test('timeout, transfer error and cancel do not send END; an uncertain END is never replayed', async () => {
  let io=fake(), timer=0;
  await assert.rejects(sendNativeBin(io,fixture(),{now:()=>timer+=25,timeoutMs:70}),/时限/);
  assert.equal(io.writes.filter(f=>f[0]===2&&f[1]===255).length,0);
  io=fake();io.barrier=async()=>{io.state.connected=false;};
  await assert.rejects(sendNativeBin(io,fixture()),/断开/);
  assert.equal(io.writes.length,1);
  io=fake();const a=new AbortController();
  await assert.rejects(sendNativeBin(io,fixture(),{signal:a.signal,onProgress:()=>a.abort()}),/取消/);
  assert.equal(io.writes.length,2);
  io=fake();const write=io.write;
  io.write=async f=>{await write(f);if(f[0]===2&&f[1]===255)throw Error('disconnect');};
  await assert.rejects(sendNativeBin(io,fixture()),/disconnect/);
  assert.equal(io.writes.filter(f=>f[0]===2&&f[1]===255).length,1);
});
