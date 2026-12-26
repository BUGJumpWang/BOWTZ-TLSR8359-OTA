export const MAX_BIN = 192 * 1024;
export const SDK_TIMEOUT_MS = 155_000;
export const OTA_SERVICE = '00010203-0405-0607-0809-0a0b0c0d1912';
export const OTA_DATA = '00010203-0405-0607-0809-0a0b0c0d2b12';
export const INKTAG_SERVICE = '62750001-d828-918d-fb46-b6c11c675aec';
export const INKTAG_COMMAND = '62750002-d828-918d-fb46-b6c11c675aec';
export const START = Uint8Array.of(1, 255);
export const BLE_NAME_COMMAND = 0x7a;
const NAME_MARKER = Uint8Array.of(0x42,0x4e,0x4d,0x31,0x30,0x30,0x30,0x30,0x30,0x30);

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
  for (let i = 0; i <= bytes.length - NAME_MARKER.length; ++i) {
    let match = true;
    for (let j = 0; j < NAME_MARKER.length; ++j)
      if (bytes[i + j] !== NAME_MARKER[j]) { match = false; break; }
    if (match) return i;
  }
  return -1;
}

export function customizeBinName(bytes, suffix) {
  if (!/^[0-9A-F]{6}$/.test(suffix)) throw Error('BLE 名称后缀必须是 6 位大写十六进制 ID。');
  const info = inspectBin(bytes);
  const marker = findNameMarker(bytes);
  if (marker < 0 || marker + NAME_MARKER.length > info.size)
    throw Error('该 BIN 不包含可自定义 BLE 名称的固件标记。');
  const customized = bytes.slice();
  for (let i = 0; i < 6; ++i) customized[marker + 4 + i] = suffix.charCodeAt(i);
  view(customized).setUint32(info.size, crc32(customized.subarray(0, info.size)), false);
  return customized;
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

// A read on the same ATT bearer drains earlier writes. It is not a Flash/OTA ACK.
export async function sendNativeBin(io, bytes, { signal, onProgress = () => {}, onFinalize = () => {}, deferCommit = false,
  now = () => performance.now(), timeoutMs = SDK_TIMEOUT_MS } = {}) {
  const { blocks } = inspectBin(bytes);
  const until = now() + timeoutMs;
  const check = () => {
    if (signal?.aborted) throw Error('升级已取消，未提交结束命令。');
    if (!io.connected()) throw Error('BLE 在传输期间断开，未提交结束命令。');
    if (now() >= until) throw Error('达到传输时限，未提交结束命令。');
  };
  check();
  await io.write(START);
  await io.barrier();
  for (let i = 0; i < blocks; ++i) {
    check();
    await io.write(buildDataFrame(bytes, i));
    if (i < 2 || (i + 1) % 16 === 0 || i + 1 === blocks) {
      check();
      await io.barrier();
      onProgress(Math.min(bytes.length, (i + 1) * 16), bytes.length);
    }
  }
  check();
  if (!deferCommit) {
    onFinalize();
    await commitNativeBin(io, blocks);
  }
  return { blocks };
}

// END is deliberately a separate operation so the user can inspect the staged
// full BIN before allowing Telink to validate it, switch banks, and reboot.
export async function commitNativeBin(io, blocks) {
  if (!io.connected()) throw Error('BLE 已断开，未提交结束命令。');
  await io.write(buildEndFrame(blocks));
}
