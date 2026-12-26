import { MAX_BIN, OTA_SERVICE, OTA_DATA, INKTAG_SERVICE, INKTAG_COMMAND,
  BLE_NAME_COMMAND, inspectBin, customizeBinName, hex, parseIdentity,
  classifyVerification, sendNativeBin, commitNativeBin } from './protocol.mjs';

const el = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]));
const supported = !!(window.isSecureContext && navigator.bluetooth && globalThis.crypto?.subtle);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let busy = false;
let phase = 'idle';
let device;
let link;
let selected;
let rawBytes;
let rawFileName = '';
let staged;
let target;
let aborter;
let sawDisconnect = false;
let generation = 0;
let transaction = 0;

function suffixOf(identity) {
  const match = /^IKT_TL_([0-9A-F]{6})/.exec(identity?.name || '');
  return match ? match[1] : '';
}

function setPhase(name, detail) {
  phase = name;
  const labels = { idle: '未连接', connected: '已连接', sending: '正在发送', staged: '等待写入', finalizing: '正在写入', verifying: '正在核对', reconnecting: '等待重连' };
  el.stateText.textContent = labels[name] || name;
  el.stateDot.classList.toggle('ready', name !== 'idle');
  const steps = [
    ['phaseConnect', name === 'idle' ? 'current' : 'done', name === 'idle' ? '等待选择' : '已确认'],
    ['phaseFile', selected ? 'done' : 'current', selected ? '已校验' : '尚未选择'],
    ['phaseStage', name === 'sending' ? 'current' : (staged || target ? 'done' : ''), name === 'sending' ? '传输中' : (staged || target ? '已发送' : '未开始')],
    ['phaseCommit', name === 'finalizing' ? 'current' : (target ? 'done' : ''), name === 'finalizing' ? '设备校验中' : (target ? 'END 已发送' : '等待红色按钮')],
    ['phaseVerify', name === 'verifying' ? 'current' : '', name === 'verifying' ? '读取运行镜像' : '未开始'],
  ];
  for (const [id, cls, text] of steps) {
    el[id].className = 'phase ' + cls;
    el[id].querySelector('small').textContent = text;
  }
  if (detail) report(detail);
}

function report(message) {
  el.status.textContent = message;
  el.log.textContent = (el.log.textContent + new Date().toLocaleTimeString() + '  ' + message + '\n').slice(-12000);
}

function ready() { return !!(selected && el.confirm.checked && /^[0-9A-F]{6}$/.test(el.suffix.value)); }

function draw() {
  const connected = !!link?.server.connected;
  el.connect.disabled = !supported || busy || !!staged || !!target;
  el.start.disabled = busy || !!staged || !!target || !connected || !ready();
  el.commit.disabled = busy || !staged || !connected;
  el.cancel.disabled = !aborter || phase !== 'sending';
  el.verify.disabled = busy || !target;
  for (const name of ['bin', 'suffix', 'confirm']) el[name].disabled = busy || !!staged || !!target;
  el.progressValue.textContent = Math.round(Number(el.progress.value)) + '%';
}

async function deadline(task, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(task), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(label + '超时。')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function command(characteristic, opcode, payload = new Uint8Array()) {
  transaction = transaction % 255 + 1;
  const id = transaction;
  const frame = new Uint8Array(3 + payload.length);
  frame.set([opcode, id, 0x10]);
  frame.set(payload, 3);
  let handler;
  try {
    const answer = new Promise((resolve, reject) => {
      handler = (event) => {
        const value = event.target.value;
        if (value.byteLength < 3 || value.getUint8(0) !== opcode || value.getUint8(1) !== id) return;
        if (value.getUint8(2)) reject(Error('设备拒绝命令：0x' + value.getUint8(2).toString(16).padStart(2, '0')));
        else resolve(new Uint8Array(value.buffer, value.byteOffset + 3, value.byteLength - 3).slice());
      };
      characteristic.addEventListener('characteristicvaluechanged', handler);
    });
    const [, response] = await deadline(() => Promise.all([
      characteristic.writeValueWithResponse(frame), answer,
    ]), 8000, '设备命令');
    return response;
  } finally {
    if (handler) characteristic.removeEventListener('characteristicvaluechanged', handler);
  }
}

async function open(wanted) {
  try {
    const server = await deadline(() => wanted.gatt.connect(), 12000, '连接设备');
    const service = await deadline(() => server.getPrimaryService(INKTAG_SERVICE), 8000, '查找 InkTag 服务');
    const commandCharacteristic = await deadline(() => service.getCharacteristic(INKTAG_COMMAND), 8000, '查找命令通道');
    await deadline(() => commandCharacteristic.startNotifications(), 8000, '订阅命令通道');
    const hello = await command(commandCharacteristic, 1);
    if (hello.length < 6 || hello[0] !== 1 || hello[1] !== 0x10) throw Error('不是受支持的 InkTag App V2。');
    const identity = parseIdentity(await command(commandCharacteristic, 3));
    const otaService = await deadline(() => server.getPrimaryService(OTA_SERVICE), 8000, '查找 OTA 服务');
    const otaCharacteristic = await deadline(() => otaService.getCharacteristic(OTA_DATA), 8000, '查找 OTA 通道');
    if (!otaCharacteristic.properties.writeWithoutResponse || !otaCharacteristic.properties.read)
      throw Error('此设备未提供原生 Telink OTA 通道。');
    return { server, command: commandCharacteristic, ota: otaCharacteristic, identity };
  } catch (error) {
    wanted.gatt.disconnect();
    throw error;
  }
}

async function refreshName(identitySuffix) {
  const suffix = identitySuffix.toUpperCase();
  const payload = new TextEncoder().encode(suffix);
  await command(link.command, BLE_NAME_COMMAND, payload);
  const identity = parseIdentity(await command(link.command, 3));
  link.identity = identity;
  el.device.querySelector('strong').textContent = identity.name;
  return identity;
}

function onDisconnected(event) {
  if (event.target !== device) return;
  if (target && (phase === 'finalizing' || phase === 'reconnecting' || phase === 'verifying')) {
    sawDisconnect = true;
    setPhase('reconnecting', '设备已断开，等待新版固件重新广播。');
  } else if (!busy && !target) {
    setPhase('idle', '设备已断开。');
  }
  draw();
}

el.connect.addEventListener('click', async () => {
  busy = true; draw();
  try {
    const next = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'IKT_TL_' }],
      optionalServices: [INKTAG_SERVICE, OTA_SERVICE],
    });
    if (device) { device.removeEventListener('gattserverdisconnected', onDisconnected); device.gatt.disconnect(); }
    device = next;
    device.addEventListener('gattserverdisconnected', onDisconnected);
    link = await open(device);
    const identity = link.identity;
    const suffix = suffixOf(identity);
    if (suffix) { el.suffix.value = suffix; el.suffixCount.textContent = '6 / 6'; }
    el.device.innerHTML = '<span class="readout-label">DEVICE</span><strong></strong><small></small>';
    el.device.querySelector('strong').textContent = identity.name + ' · 固件 ' + identity.version;
    el.device.querySelector('small').textContent = 'MAC ' + identity.mac.toUpperCase();
    setPhase('connected', '已确认 BOWTZ 设备。');
    if (rawBytes) await prepareImage();
  } catch (error) {
    link = undefined;
    el.device.innerHTML = '<span class="readout-label">DEVICE</span><strong>未确认设备</strong><small>请重试</small>';
    setPhase('idle', error.message);
  } finally { busy = false; draw(); }
});

async function prepareImage() {
  const ticket = ++generation;
  selected = undefined; draw();
  if (!rawBytes) { el.image.textContent = '尚未选择文件'; setPhase(phase); return; }
  const suffix = el.suffix.value.toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(suffix)) {
    el.image.textContent = '请先填写 6 位十六进制 ID'; el.suffixHint.textContent = '需要 0-9 或 A-F，共 6 位。'; return;
  }
  try {
    const customized = customizeBinName(rawBytes, suffix);
    const info = inspectBin(customized);
    const sha = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', customized)));
    if (ticket !== generation) return;
    selected = { bytes: customized, sha, ...info, suffix, fileName: rawFileName };
    el.image.textContent = rawFileName + ' · ' + customized.length.toLocaleString() + ' 字节\nCRC32 ' + info.checksum.toString(16).padStart(8, '0').toUpperCase() + ' · SHA-256\n' + sha;
    el.suffixHint.textContent = '名称已嵌入新版 BIN，文件 CRC32 已重新计算。';
    setPhase(link ? 'connected' : 'idle');
  } catch (error) {
    if (ticket === generation) { el.image.textContent = error.message; el.suffixHint.textContent = '当前文件不包含可自定义名称的新版固件标记。'; }
  } finally { draw(); }
}

el.bin.addEventListener('change', async () => {
  const file = el.bin.files[0];
  rawBytes = undefined; rawFileName = ''; selected = undefined;
  if (!file) { el.image.textContent = '尚未选择文件'; draw(); return; }
  try {
    if (!/\.bin$/i.test(file.name) || file.size > MAX_BIN) throw Error('请选择 192 KiB 以内的完整 .bin。');
    rawBytes = new Uint8Array(await file.arrayBuffer()); rawFileName = file.name;
    await prepareImage();
  } catch (error) { el.image.textContent = error.message; }
  draw();
});

el.suffix.addEventListener('input', () => {
  el.suffix.value = el.suffix.value.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 6);
  el.suffixCount.textContent = el.suffix.value.length + ' / 6';
  prepareImage();
});
el.confirm.addEventListener('change', draw);
el.cancel.addEventListener('click', () => aborter?.abort());

async function verify() {
  if (!target) return;
  if (!sawDisconnect) { report('END 已发送，但尚未检测到设备重启；请等待设备断开后再点“重连核对”。'); return; }
  setPhase('verifying', '正在重连并读取运行镜像信息。');
  const old = target;
  for (let attempt = 0; attempt < 5; ++attempt) {
    try { link = await open(device); break; }
    catch (error) {
      if (attempt === 4) { setPhase('reconnecting', '暂未重连；设备广播后再点“重连核对”。'); return; }
      await sleep(1500);
    }
  }
  let after = link.identity;
  if (old.nameSuffix && suffixOf(after) !== old.nameSuffix) {
    try { after = await refreshName(old.nameSuffix); }
    catch (error) { report('新版固件已上线，但名称持久化命令未响应：' + error.message); }
  }
  const code = classifyVerification(old.before, after, old);
  const messages = {
    verified: '升级确认：同一设备已上线，运行镜像大小和 CRC32 匹配。固件 ' + after.version + ' · IKT_TL_' + suffixOf(after),
    'already-matched': '设备镜像匹配，但升级前后镜像相同，无法仅凭读回证明本次重写。',
    unverified: '设备已上线，但该固件未报告镜像信息，升级结果未确认。',
    'wrong-device': '读回身份不一致，未确认升级。',
    mismatch: '设备已上线，但运行镜像与所选 BIN 不一致，升级未获确认。',
    recovery: '设备还在 Recovery，升级未获确认。',
  };
  report(messages[code]);
  el.device.querySelector('strong').textContent = after.name + ' · 固件 ' + after.version;
  el.device.querySelector('small').textContent = 'MAC ' + after.mac.toUpperCase();
  if (code === 'verified') staged = undefined;
  target = undefined; setPhase('connected'); el.confirm.checked = false; draw();
}

el.verify.addEventListener('click', async () => {
  if (!target || busy) return;
  busy = true; draw();
  try { await verify(); } catch (error) { report('核对未完成：' + error.message); }
  finally { busy = false; draw(); }
});

el.start.addEventListener('click', async () => {
  if (busy || staged || target || !link?.server.connected || !ready()) return;
  busy = true; el.progress.value = 0; draw();
  const { server, command: commandCharacteristic, ota } = link;
  const image = selected;
  let identity = link.identity;
  try {
    const status = await command(commandCharacteristic, 4);
    if (status.length < 16 || status[0] !== 1) throw Error('无法确认设备空闲。');
    if (status[2] & 0x11) throw Error('设备正在刷屏或传图，请等它空闲后再开始。');
    const desired = image.suffix;
    if (desired && suffixOf(identity) !== desired) {
      try { identity = await refreshName(desired); report('名称后缀已写入当前设备：IKT_TL_' + desired); }
      catch (error) { report('旧固件暂不支持在线改名，将由新版 BIN 在重启后应用 IKT_TL_' + desired + '。'); }
    }
    phase = 'sending'; aborter = new AbortController(); draw();
    report('开始发送完整 BIN 到备用区。价签保持等待页；发送完成后再点击红色“写入固件”。');
    const io = {
      connected: () => server.connected,
      write: (data) => deadline(() => ota.writeValueWithoutResponse(data), 5000, '写入 OTA'),
      barrier: () => deadline(() => ota.readValue(), 5000, '等待 BLE 数据送达'),
    };
    const result = await sendNativeBin(io, image.bytes, {
      signal: aborter.signal, deferCommit: true,
      onProgress: (sent, total) => { el.progress.value = Math.floor(sent * 100 / total); draw(); },
    });
    staged = { size: image.size, checksum: image.checksum, blocks: result.blocks, before: identity, nameSuffix: desired };
    setPhase('staged', '完整 BIN 已送入备用区。价签等待写入，点击红色按钮后才会复核并重启。');
  } catch (error) {
    if (aborter) { server.disconnect(); link = undefined; }
    setPhase('idle', '发送未完成：' + error.message);
  } finally { aborter = undefined; busy = false; if (!staged) phase = 'idle'; draw(); }
});

el.commit.addEventListener('click', async () => {
  if (busy || !staged || !link?.server.connected) return;
  busy = true; draw();
  const { server, ota } = link;
  const image = staged;
  sawDisconnect = false;
  target = { size: image.size, checksum: image.checksum, before: image.before, nameSuffix: image.nameSuffix };
  setPhase('finalizing', '已发送 END。设备正在复核备用区，屏幕按 20% 桶更新；请勿断电。');
  try {
    await commitNativeBin({
      connected: () => server.connected,
      write: (data) => deadline(() => ota.writeValueWithoutResponse(data), 5000, '提交 OTA'),
    }, image.blocks);
    report('END 已送达设备。等待复核完成、显示完成提示并重启。');
    for (let attempt = 0; attempt < 120 && !sawDisconnect; ++attempt) await sleep(250);
    if (sawDisconnect) { await sleep(900); await verify(); }
    else { setPhase('reconnecting', 'END 已发送，设备尚未断开；稍后检测到广播后点击“重连核对”。'); }
  } catch (error) {
    report('提交结果未知：' + error.message + '。不要重复点击 END，先等待或重连核对。');
  } finally { busy = false; draw(); }
});

el.compat.hidden = supported;
if (!supported) el.compat.textContent = '需要 HTTPS（或 localhost）和支持 Web Bluetooth 的桌面 Chrome / Edge。';
el.suffix.value = '000000'; el.suffixCount.textContent = '0 / 6';
draw();
