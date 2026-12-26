export const MAX_BIN = 192 * 1024;
export const SDK_TIMEOUT_MS = 155_000;
export const OTA_SERVICE = '00010203-0405-0607-0809-0a0b0c0d1912';
export const OTA_DATA = '00010203-0405-0607-0809-0a0b0c0d2b12';
export const INKTAG_SERVICE = '62750001-d828-918d-fb46-b6c11c675aec';
export const INKTAG_COMMAND = '62750002-d828-918d-fb46-b6c11c675aec';
export const START = Uint8Array.of(1, 255);
export const BLE_NAME_COMMAND = 0x7a;
const NAME_MARKERS = ['BNM1000000', 'BNM2------'].map(s => new TextEncoder().encode(s));

export function crc32(bytes) {
  let n = 0xffffffff;
  for (const b of bytes) {
    n ^= b;
    for (let k = 0; k < 8; ++k) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  }
  return (~n) >>> 0;
}

export function crc16(bytes) {
  let n = 0xffff;
  for (const b of bytes) {
    n ^= b;
    for (let k = 0; k < 8; ++k) n = (n >>> 1) ^ ((n & 1) ? 0xa001 : 0);
  }
  return n;
}

export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export function findNameMarker(bytes) {
  let found = -1;
  for (let i = 32; i + 10 <= bytes.length - 4; i++) {
    if (bytes[i] !== 0x42) continue;
    if (!NAME_MARKERS.some(marker => marker.every((v,j) => bytes[i+j] === v))) continue;
    if (found !== -1) throw Error('BIN 包含多处名称标记，已拒绝修改。');
    found = i;
  }
  return found;
}

export function prepareNamedBin(bytes, suffix) {
  const info = inspectBin(bytes);
  const offset = findNameMarker(bytes);
  if (offset < 0) throw Error('请使用含名称标记的原始 BOWTZ 完整 BIN。');
  const legacy = bytes[offset+3] === 0x31;
  if (!suffix && !legacy) return {bytes: new Uint8Array(bytes), legacy};
  if (!/^[0-9A-F]{6}$/.test(suffix)) throw Error('BLE 名称后缀必须是 6 位大写十六进制 ID。');
  const customized = new Uint8Array(bytes);
  customized.set(new TextEncoder().encode(suffix),offset+4);
  view(customized).setUint32(info.size,crc32(customized.subarray(0,info.size)),false);
  return {bytes:customized, legacy};
}

export function customizeBinName(bytes, suffix) {
  return prepareNamedBin(bytes, suffix).bytes;
}

export function inspectBin(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 36 || bytes.length > MAX_BIN)
    throw Error('BIN 大小无效；上限是 192 KiB（含末尾 CRC32）。');
  const v = view(bytes);
  if (v.getUint32(8, true) !== 0x544c4e4b || bytes[6] !== 0)
    throw Error('不是本页支持的 BOWTZ Telink 完整 BIN 格式。');
  const size = v.getUint32(24, true);
  if (size < 32 || size % 4 || size + 4 !== bytes.length)
    throw Error('固件头的长度与文件不一致；请选用完整应用 BIN，而不是 Flash 转储。');
  const checksum = v.getUint32(size, false);
  if (crc32(bytes.subarray(0, size)) !== checksum) throw Error('BIN 尾部 CRC32 不匹配。');
  return { size, checksum, blocks: Math.ceil(bytes.length / 16) };
}

export function buildDataFrame(bytes, index) {
  if (!Number.isInteger(index) || index < 0 || index * 16 >= bytes.length || index >= MAX_BIN / 16)
    throw Error('OTA 块索引越界。');
  const frame = new Uint8Array(20).fill(255);
  const v = view(frame);
  v.setUint16(0, index, true);
  frame.set(bytes.subarray(index * 16, (index + 1) * 16), 2);
  v.setUint16(18, crc16(frame.subarray(0, 18)), true);
  return frame;
}

export function buildEndFrame(blocks) {
  if (!Number.isInteger(blocks) || blocks < 1 || blocks > MAX_BIN / 16) throw Error('OTA 块数无效。');
  const frame = Uint8Array.of(2, 255, 0, 0, 0, 0);
  view(frame).setUint16(2, blocks - 1, true);
  view(frame).setUint16(4, (blocks - 1) ^ 0xffff, true);
  return frame;
}

export function parseIdentity(data) {
  if (data.length < 23 || data[0] !== 1 || !(data[4] & 1) ||
      23 + data[1] + data[2] + data[3] !== data.length)
    throw Error('设备身份响应不完整。');
  const decode = (start, len) => new TextDecoder().decode(data.subarray(start, start + len));
  const board = decode(23, data[1]);
  const name = decode(23 + data[1], data[2]);
  const mac = hex(data.subarray(5, 11));
  if (board !== 'BOWTZ' || !/^IKT_TL_[0-9A-F]{6}(_OTA)?$/.test(name) ||
      /^0+$|^f+$/.test(mac))
    throw Error('所选设备没有返回有效的 BOWTZ TLSR8359 身份，未发送升级数据。');
  const fw = view(data).getUint32(11, true);
  const size = view(data).getUint32(15, true);
  const checksum = view(data).getUint32(19, true);
  return { board, name, mac, version: [fw >>> 16, (fw >>> 8) & 255, fw & 255].join('.'), size, checksum };
}

export function classifyVerification(before, after, target) {
  if (after.board !== before.board || after.mac !== before.mac) return 'wrong-device';
  if (after.name.endsWith('_OTA')) return 'recovery';
  if (!after.size) return 'unverified';
  if (after.size !== target.size || after.checksum !== target.checksum) return 'mismatch';
  return before.size === target.size && before.checksum === target.checksum ? 'already-matched' : 'verified';
}

export const OTA_PHASE = Object.freeze({ idle: 0, receiving: 1, staged: 2, verifying: 3, verified: 4, submitted: 5, failed: 6 });
const reasons = ['正常', '块序号不连续', '分块 CRC16 错误', '镜像头无效', 'END 索引或长度不匹配',
  '备用区地址或启动头不符', '备用区 CRC32 不匹配', 'ATT 帧长度错误'];

export function parseOtaStatus(value) {
  const v = value instanceof DataView ? value : view(value);
  if (v.byteLength !== 20 || ![0x425a4f01,0x425a4f02,0x425a4f03].includes(v.getUint32(0)))
    throw Error('未读到 BZO1/BZO2/BZO3 收包状态。请先用 TTL 安装 v5.3.14，重连后确认版本。');
  const state = { version: v.getUint8(3), phase: v.getUint8(4), error: v.getUint8(5), session: v.getUint16(6,true),
    next: v.getUint16(8,true), total: v.getUint32(10,true), verified: v.getUint32(14,true),
    shown: v.getUint8(18), busy: v.getUint8(19) };
  if (state.version===3 && state.phase<=OTA_PHASE.receiving) {
    state.intervalMs=v.getUint16(14,true)*1.25;
    state.latency=v.getUint16(16,true);
    state.verified=0;
    state.mtu=state.shown;
    state.shown=0;
  }
  if (state.phase === OTA_PHASE.failed) throw Error('价签拒绝升级：' + (reasons[state.error] || 'SDK ' + state.error) + '，块 ' + state.next);
  if (state.phase > OTA_PHASE.failed || state.next > MAX_BIN / 16 || state.total > MAX_BIN || state.verified > state.total)
    throw Error('价签返回了无效 OTA 状态。');
  return state;
}

export function parseOtaNotification(value, token, version=2) {
  if (!token || value.byteLength !== 20 || value.getUint32(0) !== 0x425a4e00 + token) return null;
  const bytes = new Uint8Array(value.buffer,value.byteOffset,20).slice();
  bytes[2]=0x4f;bytes[3]=version;
  return parseOtaStatus(bytes);
}

export function buildGroup(bytes, first, count, session, token) {
  const blocks = Math.ceil(bytes.length / 16);
  if (![first,count,session,token].every(Number.isInteger) || first<0 || count<1 || count>14 ||
      first+count>blocks || first+count>MAX_BIN/16 || (first<2 && first+count>2) ||
      session<1 || session>65535 || token<1 || token>255) throw Error('分组参数无效。');
  const packet = new Uint8Array(9 + count*16).fill(255);
  const v = view(packet);
  v.setUint16(0,0xfef1,true);
  packet[2]=token;
  v.setUint16(3,session,true);
  v.setUint16(5,first,true);
  packet.set(bytes.subarray(first*16,(first+count)*16),7);
  v.setUint16(packet.length-2,crc16(packet.subarray(0,-2)),true);
  return packet;
}

export function checkSession(state, staged) {
  if (state.session !== staged.session || state.next !== staged.blocks || state.total !== staged.size + 4 || state.error)
    throw Error('OTA 会话、块数或镜像长度不一致，设备下一块：' + state.next);
}

export async function sendNativeBin(io, bytes, { signal, onProgress = () => {},
  now = () => performance.now(), timeoutMs = SDK_TIMEOUT_MS, onRetry = () => {} } = {}) {
  const { blocks, size } = inspectBin(bytes);
  let until = now() + timeoutMs;
  const check = () => {
    if (signal?.aborted) throw Error('升级已取消，未提交结束命令。');
    if (!io.connected()) throw Error('BLE 在传输期间断开，未提交结束命令。');
    if (now() >= until) throw Error('达到传输时限，未提交结束命令。');
  };
  check();
  const idle = await io.readStatus('START 前空闲检查');
  if (idle.version===3 && !(idle.mtu>=28)) throw Error('ATT MTU 不足 28，请断开重连，未发 START。');
  if (idle.phase !== OTA_PHASE.idle) throw Error('价签仍在上次 OTA 会话中，未发送 START。');
  check();
  await io.write(START);
  if (io.settleStart) await io.settleStart();
  check();
  const first = await io.readStatus('START 后建会话');
  const session = first.session;
  if (idle.version!==first.version || !session || first.phase !== OTA_PHASE.receiving || first.next || first.total || first.error)
    throw Error('价签未确认新 OTA 会话，停止发送。');
  const grouped = first.version === 3;
  const capacity = grouped ? Math.min(14,Math.floor((first.mtu-12)/16)) : 192;
  if (grouped && !(capacity>=1)) throw Error('协商的 ATT MTU 不足，未发送数据。');
  let windowSize = grouped ? capacity : first.version===1 ? 14 : 8;
  let next = 0, stalled = 0, gapMs = 6;
  while (next < blocks) {
    const limit = Math.min(blocks,next<2 ? (grouped ? Math.min(2,next+windowSize) : next+1) : next+windowSize);
    const label = '数据块 ' + next + '–' + (limit-1) + ' / ' + blocks;
    check();
    const sentAt = now();
    let state;
    if (grouped) {
      state = await io.readStatus(label, token => buildGroup(bytes,next,limit-next,session,token));
    } else {
      for (let i=next; i<limit; ++i) {
        check();
        const before = now();
        await io.write(buildDataFrame(bytes,i));
        const wait = gapMs - (now()-before);
        if (wait>0 && io.pause) await io.pause(wait);
      }
      check();
      state = await io.readStatus(label);
    }
    check();
    if (state.version !== first.version || state.session !== session || state.next < next || state.next > limit ||
        state.total !== (state.next < 2 ? 0 : bytes.length) ||
        state.phase !== (state.next === blocks ? OTA_PHASE.staged : OTA_PHASE.receiving))
      throw Error('价签会话或收包计数异常：期望 ' + limit + '，实际 ' + state.next + '，长度 ' + state.total);
    if (state.next>next) {
      stalled=0;
      if (grouped) until=sentAt+timeoutMs;
    } else if (++stalled>3) {
      throw Error('连续四次没有进展，停在块 ' + next + '：' + (reasons[state.error] || '无确认'));
    }
    if (state.next !== limit) {
      if (state.error>2) throw Error('价签报告错误：' + state.error);
      const minimum = grouped || stalled ? 1 : Math.min(8,windowSize);
      windowSize=Math.max(minimum,Math.floor(windowSize/2));
      if (!grouped) gapMs=Math.min(20,gapMs+4);
      onRetry(state.next,limit,state.error,windowSize,grouped?0:gapMs);
    } else {
      if (state.error) throw Error('价签报告错误：' + state.error);
      if (!grouped && next>=2) {
        windowSize=Math.min(capacity,windowSize*2);
        gapMs=Math.max(4,gapMs-1);
      }
    }
    next = state.next;
    onProgress(Math.min(bytes.length,next*16), bytes.length);
  }
  check();
  return {blocks, size, session, until};
}

export async function commitNativeBin(io, staged, now = () => performance.now()) {
  if (!io.connected()) throw Error('BLE 已断开，未提交结束命令。');
  const state = await io.readStatus('END 前复查');
  checkSession(state,staged);
  if (state.phase !== OTA_PHASE.staged || !io.connected() || !(now() < staged.until))
    throw Error('价签未就绪或提交窗口已过，未发送 END。');
  await io.write(buildEndFrame(staged.blocks));
}
