import { MAX_BIN, OTA_SERVICE, OTA_DATA, INKTAG_SERVICE, INKTAG_COMMAND,
  BLE_NAME_COMMAND, inspectBin, prepareNamedBin, hex, parseIdentity, parseOtaStatus, parseOtaNotification, OTA_PHASE, checkSession,
  classifyVerification, sendNativeBin, commitNativeBin } from './protocol.mjs?v=name18';

const el = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]));
const supported = !!(window.isSecureContext && navigator.bluetooth && globalThis.crypto?.subtle);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let busy = false;
let chooserPending = false;
let chooserToken = 0;
let phase = 'idle';
let device;
let link;
let selected;
let rawBytes;
let rawFileName = '';
let suffixEdited = false;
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

function ready() { return !!(selected && el.confirm.checked && selected.suffix === el.suffix.value && /^[0-9A-F]{6}$/.test(el.suffix.value)); }

function draw() {
  const connected = !!link?.server.connected;
  el.connect.disabled = !supported || busy || chooserPending || connected || !!staged || !!target;
  el.connect.innerHTML = chooserPending ? '<span>...</span> 等待系统选择' : '<span>↗</span> 选择蓝牙设备';
  el.disconnect.hidden = !connected;
  el.disconnect.disabled = busy || !!staged || !!target;
  el.start.disabled = busy || chooserPending || !!staged || !!target || !connected || !link.canStage || !ready();
  el.commit.disabled = busy || !!target || !staged || !connected;
  el.cancel.disabled = !aborter || phase !== 'sending';
  el.verify.disabled = busy || chooserPending || !target;
  for (const name of ['bin', 'suffix', 'confirm']) el[name].disabled = busy || !!staged || !!target;
  el.progressValue.textContent = Math.round(Number(el.progress.value)) + '%';
}

async function deadline(task, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([task(), new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = Error(label + '超时。');
        error.name = 'TimeoutError';
        reject(error);
      }, milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function command(characteristic, opcode, payload = new Uint8Array()) {
  transaction = transaction % 255 + 1;
  const id = transaction;
  const frame = new Uint8Array(3 + payload.length);
  frame.set([opcode, id, 0x10]);
  frame.set(payload, 3);
  let handler, writeDone = false;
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
      characteristic.writeValueWithResponse(frame).then(() => { writeDone = true; }), answer,
    ]), 8000, opcode === 4 ? '发送前状态查询 GET_STATUS' : '设备命令');
    return response;
  } catch (error) {
    if (opcode === 4 && error.name === 'TimeoutError' && writeDone)
      throw Object.assign(Error('GET_STATUS 已写入，但未收到通知。'), { retryStatus: true });
    throw error;
  } finally {
    if (handler) characteristic.removeEventListener('characteristicvaluechanged', handler);
  }
}

async function preflightStatus(server, characteristic) {
  try { return await command(characteristic,4); }
  catch (error) {
    if (!error.retryStatus || !server.connected) throw error;
    report('GET_STATUS 未收到通知，只重查一次设备状态，尚未发送 START。');
    await sleep(300);
    if (!server.connected) throw Error('重查前蓝牙已断开。');
    return command(characteristic,4);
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

const crcText = image => image.size ? image.size + ' B / ' + image.checksum.toString(16).padStart(8,'0').toUpperCase() : '未报告';
async function readOta(ota, label = '连接检测') {
  return parseOtaStatus(await deadline(() => ota.readValue(), 15000, label + ' · GATT 读回执'));
}

async function setupReceiver(connection) {
  const {ota, server} = connection;
  const initial = await readOta(ota);
  connection.version = initial.version;
  if (initial.version === 1) {
    connection.status = label => readOta(ota,label);
    return initial;
  }
  const mode = 'BZO' + initial.version;
  await deadline(() => ota.startNotifications(),8000,'订阅 ' + mode + ' 回执');
  let sequence = 0;
  connection.status = async (label,group) => {
    for (let attempt=0;attempt<3;attempt++) {
      if (!server.connected) throw Error(label + ' · 已断开');
      sequence = sequence % 255 + 1;
      const token = sequence;
      let handler, timer, disconnected;
      try {
        const answer = new Promise((resolve,reject) => {
          handler = event => {
            try {
              const result = parseOtaNotification(event.target.value,token,initial.version);
              if (result) resolve(result);
            } catch (error) { reject(error); }
          };
          disconnected = () => reject(Error(label + ' · 已断开'));
          ota.addEventListener('characteristicvaluechanged',handler);
          server.device?.addEventListener('gattserverdisconnected',disconnected);
        });
        const query = group && !attempt ? group(token) : Uint8Array.of(0xf0,0xfe,token);
        const [,state] = await Promise.all([
          deadline(() => ota.writeValueWithoutResponse(query),5000,label + ' · 查询发送'),
          Promise.race([answer,new Promise(resolve => {timer=setTimeout(()=>resolve(null),2500);})]),
        ]);
        if (state) return state;
        if (attempt<2) report(label + ' · 未收到通知，只重查状态（' + (attempt+1) + '/2）');
      } finally {
        clearTimeout(timer);
        ota.removeEventListener('characteristicvaluechanged',handler);
        server.device?.removeEventListener('gattserverdisconnected',disconnected);
      }
    }
    throw Error(label + ' · ' + mode + ' 回执超时');
  };
  if (initial.phase !== OTA_PHASE.idle) return initial;
  return connection.status(mode + ' 通知自检');
}

async function refreshName(identitySuffix) {
  const suffix = identitySuffix.toUpperCase();
  const payload = new TextEncoder().encode(suffix);
  const echo = await command(link.command, BLE_NAME_COMMAND, payload);
  if (new TextDecoder().decode(echo) !== suffix) throw Error('改名命令返回的 ID 不匹配。');
  const identity = parseIdentity(await command(link.command, 3));
  return identity;
}

function bluetoothError(error) {
  if (error?.name === 'NotFoundError') return '未选择设备，连接操作已取消。';
  if (error?.name === 'NotAllowedError') return '浏览器没有打开蓝牙选择器。请使用桌面 Chrome/Edge，并允许蓝牙权限；页面必须来自 HTTPS 或 localhost。';
  if (error?.name === 'SecurityError') return '当前页面没有 Web Bluetooth 权限。请改用 HTTPS 或 http://localhost。';
  return error?.message || String(error);
}

function disconnectDevice(message = '已断开设备连接。') {
  const old = device;
  if (old) old.removeEventListener('gattserverdisconnected', onDisconnected);
  try { old?.gatt?.disconnect(); } catch (_) {}
  device = undefined;
  link = undefined;
  staged = undefined;
  target = undefined;
  sawDisconnect = false;
  busy = false;
  setPhase('idle', message);
  el.device.innerHTML = '<span class="readout-label">DEVICE</span><strong>尚未连接</strong><small>等待桌面 Chrome / Edge</small>';
  draw();
}

function onDisconnected(event) {
  if (event.target !== device) return;
  if (target && (phase === 'finalizing' || phase === 'reconnecting' || phase === 'verifying')) {
    sawDisconnect = true;
    setPhase('reconnecting', '设备已断开，等待新版固件重新广播。');
    if (!busy) {
      busy = true; draw();
      sleep(900).then(() => verify()).catch((error) => report('自动重连核对未完成：' + error.message))
        .finally(() => { busy = false; draw(); });
    }
  } else if (!busy && !target) {
    link = undefined; staged = undefined; el.confirm.checked = false;
    setPhase('idle', '设备已断开，原会话已失效。');
  }
  draw();
}

el.connect.addEventListener('click', () => {
  if (!supported || busy || chooserPending || staged || target) return;
  // Call requestDevice before any await or promise continuation so Chrome keeps
  // the user-gesture permission required to open its native chooser.
  const token = ++chooserToken;
  chooserPending = true;
  report('正在请求浏览器蓝牙选择器。');
  draw();
  deadline(() => navigator.bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: [INKTAG_SERVICE, OTA_SERVICE],
  }), 20000, '选择蓝牙设备').then(async next => {
    if (token !== chooserToken) return;
    chooserPending = false;
    if (device) {
      device.removeEventListener('gattserverdisconnected', onDisconnected);
      try { device.gatt.disconnect(); } catch (_) {}
    }
    device = next;
    device.addEventListener('gattserverdisconnected', onDisconnected);
    busy = true;
    draw();
    link = await open(device);
    const identity = link.identity;
    const suffix = suffixOf(identity);
    if (!suffixEdited && suffix) { el.suffix.value = suffix; el.suffixCount.textContent = '6 / 6'; }
    report('设备自报名称：' + identity.name);
    el.device.innerHTML = '<span class="readout-label">DEVICE</span><strong></strong><small></small>';
    el.device.querySelector('strong').textContent = identity.name + ' · 固件 ' + identity.version;
    el.device.querySelector('small').textContent = 'MAC ' + identity.mac.toUpperCase();
    setPhase('connected', '已确认 BOWTZ ' + identity.version + ' · 运行镜像 ' + crcText(identity));
    try {
      const state = await setupReceiver(link);
      link.canStage = state.phase === OTA_PHASE.idle;
      report('BZO' + state.version + ' 接收端 · ' + (link.canStage ? '就绪' : '未空闲，等待上次会话退出') + ' · 下一块 ' + state.next + (state.mtu ? ' · MTU ' + state.mtu + ' · 连接间隔 ' + state.intervalMs + ' ms · 延迟事件数 ' + state.latency : ''));
    } catch (error) { el.device.querySelector('small').textContent += ' · ' + error.message; report(error.message); }
    if (rawBytes) await prepareImage();
  }).catch((error) => {
    if (token !== chooserToken) return;
    link = undefined;
    if (device) {
      device.removeEventListener('gattserverdisconnected', onDisconnected);
      try { device.gatt.disconnect(); } catch (_) {}
    }
    device = undefined;
    el.device.innerHTML = '<span class="readout-label">DEVICE</span><strong>未确认设备</strong><small>请重试</small>';
    setPhase('idle', bluetoothError(error));
  }).finally(() => {
    if (token !== chooserToken) return;
    chooserPending = false;
    busy = false;
    draw();
  });
});

el.disconnect.addEventListener('click', () => {
  if (busy || staged || target) return;
  ++chooserToken;
  chooserPending = false;
  disconnectDevice();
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
    const {bytes: customized, legacy} = prepareNamedBin(rawBytes, suffix);
    el.confirm.checked = false;
    const info = inspectBin(customized);
    const sha = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', customized)));
    if (ticket !== generation) return;
    selected = { bytes: customized, sha, ...info, suffix, fileName: rawFileName };
    el.image.textContent = rawFileName + ' · ' + customized.length.toLocaleString() + ' 字节\nCRC32 ' + info.checksum.toString(16).padStart(8, '0').toUpperCase() + ' · SHA-256\n' + sha;
    el.suffixHint.textContent = '目标名称：IKT_TL_' + suffix + (legacy ? ' · 旧固件可能优先使用已存 ID，建议选 5.3.18 或更新版本。' : ' · 已写入待发送副本，重连后核对。');
    setPhase(link ? 'connected' : 'idle');
  } catch (error) {
    if (ticket === generation) { el.image.textContent = error.message; el.suffixHint.textContent = '未准备好可发送的固件。'; }
  } finally { draw(); }
}

el.bin.addEventListener('change', async () => {
  const file = el.bin.files[0];
  const fileToken = ++generation;
  rawBytes = undefined; rawFileName = ''; selected = undefined;
  el.confirm.checked = false; draw();
  if (!file) { el.image.textContent = '尚未选择文件'; draw(); return; }
  try {
    if (!/\.bin$/i.test(file.name) || file.size > MAX_BIN) throw Error('请选择 192 KiB 以内的完整 .bin。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (fileToken !== generation) return;
    rawBytes = bytes; rawFileName = file.name;
    await prepareImage();
  } catch (error) { if (fileToken === generation) el.image.textContent = error.message; }
  draw();
});

el.suffix.addEventListener('input', () => {
  el.suffix.value = el.suffix.value.toUpperCase().slice(0, 6);
  suffixEdited = !!el.suffix.value;
  el.confirm.checked = false;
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
  const code = classifyVerification(old.before, after, old);
  report('升级前 ' + old.before.version + ' · ' + crcText(old.before) + '；目标 ' + crcText(old) + '；重连 ' + after.version + ' · ' + crcText(after));
  let nameError = '';
  if (code === 'verified' && old.nameSuffix) {
    const expected = 'IKT_TL_' + old.nameSuffix;
    report('名称核对 · 目标 ' + expected + ' · 重启读回 ' + after.name);
    if (after.name !== expected) {
      try {
        const updated = await refreshName(old.nameSuffix);
        if (classifyVerification(old.before,updated,old) !== 'verified') throw Error('设备或镜像已改变');
        after = updated;
        link.identity = updated;
        if (after.name !== expected) throw Error('名称读回不一致');
        report('设备信息已改名。旧版广播可能要等下一次重启才更新。');
      } catch (error) { nameError = '；名称未确认，期望 ' + expected + '：' + error.message; }
    }
    if (!nameError) suffixEdited = false;
  }
  const messages = {
    verified: '升级确认：同一设备已上线，运行镜像大小和 CRC32 匹配。固件 ' + after.version + ' · IKT_TL_' + suffixOf(after),
    'already-matched': '设备镜像匹配，但升级前后镜像相同，无法仅凭读回证明本次重写。',
    unverified: '设备已上线，但该固件未报告镜像信息，升级结果未确认。',
    'wrong-device': '读回身份不一致，未确认升级。',
    mismatch: '设备已上线，但运行镜像与所选 BIN 不一致，升级未获确认。',
    recovery: '设备还在 Recovery，升级未获确认。',
  };
  report(messages[code] + nameError);
  if (code === 'wrong-device') { disconnectDevice(messages[code]); return; }
  el.device.querySelector('strong').textContent = after.name + ' · 固件 ' + after.version;
  el.device.querySelector('small').textContent = 'MAC ' + after.mac.toUpperCase();
  staged = undefined;
  target = undefined; setPhase('connected'); el.confirm.checked = false;
  try { link.canStage = (await setupReceiver(link)).phase === OTA_PHASE.idle; }
  catch (error) { report(messages[code] + nameError + '；下一次升级：' + error.message); }
  draw();
}

el.verify.addEventListener('click', async () => {
  if (!target || busy) return;
  busy = true; draw();
  try { await verify(); } catch (error) { report('核对未完成：' + error.message); }
  finally { busy = false; draw(); }
});

el.start.addEventListener('click', async () => {
  if (busy || staged || target || !link?.server.connected || !link.canStage || !ready()) return;
  busy = true; el.progress.value = 0; draw();
  const { server, command: commandCharacteristic, ota } = link;
  const image = selected;
  const identity = link.identity;
  try {
    if (image.size === identity.size && image.checksum === identity.checksum)
      throw Error('运行镜像与目标完全相同，请选不同的 BIN。');
    const status = await preflightStatus(server, commandCharacteristic);
    if (status.length < 16 || status[0] !== 1) throw Error('无法确认设备空闲。');
    if (status[2] & 0x11) throw Error('设备正在刷屏或传图，请等它空闲后再开始。');
    const desired = image.suffix;
    report('名称 · 当前 ' + identity.name + ' → 目标 IKT_TL_' + desired);
    aborter = new AbortController();
    setPhase('sending', '开始发送 · 目标 ' + crcText(image) + '。进度按价签回执更新。'); draw();
    const {status: getStatus,version} = link;
    let lastConfirmed = 0, started = false;
    report(version===3 ? 'BZO3 单组确认 · 每次只发一组，收到进度才继续。' :
      'BZO' + version + ' 自适应限速 · 旧接收端仍受总时限约束。');
    const io = {
      connected: () => server.connected,
      write: async data => {
        const label = data.length===2 ? 'START' : '数据块 ' + (data[0]+256*data[1]);
        await deadline(() => ota.writeValueWithoutResponse(data), 5000, '写入 ' + label);
        if (data.length===2) { started=true;report('浏览器已发送 START，等待设备建会话。'); }
      },
      settleStart: () => sleep(version===1 ? 700 : 120),
      pause: sleep,
      readStatus: async (label,group) => {
        const begin = performance.now();
        const pending = setTimeout(() => report(label + ' · 已等 3 秒，上一确认块数 ' + lastConfirmed),3000);
        try {
          const ack = await getStatus(label,group);
          if (ack.version!==version) throw Error('回执协议发生变化');
          if (ack.next<=80 || Math.floor(ack.next/1024)!==Math.floor(lastConfirmed/1024))
            report(label + ' · 会话 ' + ack.session + ' · 下一块 ' + ack.next + ' · ' + Math.round(performance.now()-begin) + ' ms');
          if (ack.mtu && ack.next===2 && !lastConfirmed)
            report('BZO3 每组最多 ' + Math.min(14,Math.floor((ack.mtu-12)/16)) + ' 块 · 连接间隔 ' + ack.intervalMs + ' ms');
          lastConfirmed = ack.next;
          return ack;
        } catch(error) {
          throw Error(error.message + '；已确认 ' + lastConfirmed + ' 块，' + (started ? '未提交 END，请等价签退出本次 OTA。' : '尚未发 START。'));
        } finally { clearTimeout(pending); }
      },
    };
    const transferStartedAt = performance.now();
    const result = await sendNativeBin(io, image.bytes, {
      signal: aborter.signal,
      onRetry: (next,limit,reason,windowSize,gap) => report('下一块 ' + next + '，本批末尾 ' + (limit-1) + '，原因码 ' + reason + '；下批最多 ' + windowSize + ' 块' + (gap?'，间隔 '+gap+' ms':'')),
      onProgress: (sent, total) => {
        const elapsed = Math.max(0.001, (performance.now() - transferStartedAt) / 1000);
        const rate = sent / elapsed;
        const remaining = rate ? Math.max(0, (total - sent) / rate) : 0;
        const percent = Math.floor(sent * 100 / total);
        el.progress.value = percent;
        el.status.textContent = '价签确认接收 ' + percent + '% · ' + Math.ceil(sent/16) + '/' + image.blocks + ' 块' +
          (sent>=1024 ? ' · ' + (rate / 1024).toFixed(2) + ' KiB/s · 预计剩余 ' + Math.ceil(remaining) + ' 秒' : '');
        draw();
      },
    });
    staged = { ...result, checksum: image.checksum, before: identity, nameSuffix: desired };
    setPhase('staged', '价签会话 ' + result.session + ' 已收齐 ' + result.blocks + ' 块。请在 ' + Math.floor((result.until-performance.now())/1000) + ' 秒内点击“写入固件”。');
  } catch (error) {
    if (aborter) { server.disconnect(); link = undefined; el.confirm.checked = false; }
    const detail = aborter ? '发送未完成：' + error.message : '尚未发送 START：' + error.message;
    setPhase(link?.server.connected ? 'connected' : 'idle',detail);
  } finally { aborter = undefined; busy = false; draw(); }
});

el.commit.addEventListener('click', async () => {
  if (busy || !staged || !link?.server.connected || target) return;
  const { server, ota } = link;
  const image = staged;
  busy = true; sawDisconnect = false; draw();
  setPhase('finalizing', '核对价签会话和实际收包数量…');
  try {
    await commitNativeBin({
      connected: () => server.connected,
      readStatus: link.status,
      write: (data) => {
        target = image;
        staged = undefined;
        return deadline(() => ota.writeValueWithoutResponse(data), 5000, '提交 OTA');
      },
    }, image);
    report('浏览器已发送 END，等待价签确认。请勿断电。');
    let last = '', confirmed = false;
    const started = performance.now();
    while (!sawDisconnect && server.connected && performance.now() - started < 25000) {
      await sleep(350);
      if (sawDisconnect || !server.connected) break;
      const s = await link.status('END 后核对');
      checkSession(s, image);
      if (s.phase === OTA_PHASE.staged && performance.now()-started < 2500) continue;
      if (s.phase < OTA_PHASE.verifying) throw Error('价签没有确认 END，仍在等待写入');
      confirmed = true;
      const detail = '价签已接收 END · CRC32 复核 ' + Math.floor(s.verified*100/s.total) + '% · 屏幕已请求 ' + s.shown + '% · BUSY ' + s.busy;
      if (detail !== last) { report(detail); last = detail; }
      if (s.verified === s.total && s.phase >= OTA_PHASE.verified && s.shown === 100) {
        setPhase('reconnecting', '镜像复核通过，已请求完成画面。等待价签重启并重连核对，暂未确认升级。');
        return;
      }
    }
    if (server.connected && !sawDisconnect) setPhase('reconnecting', confirmed ? '已确认 END，尚未重启。请保留日志，不要重复提交。' : '未收到提交确认。');
  } catch (error) {
    if (!target) {
      staged = undefined; el.confirm.checked = false;
      setPhase(server.connected ? 'connected' : 'idle','提交前检查失败，未发 END：' + error.message);
    } else {
      setPhase('reconnecting','提交后：' + error.message + '。等待重启核对，不会重复提交。');
    }
  } finally {
    if (target && (sawDisconnect || !server.connected)) {
      sawDisconnect = true;
      try { await sleep(900); await verify(); } catch (error) { report('重连核对未完成：' + error.message); }
    }
    busy = false; draw();
  }
});

el.compat.hidden = supported;
if (!supported) el.compat.textContent = '需要 HTTPS（或 localhost）和支持 Web Bluetooth 的桌面 Chrome / Edge。';
el.suffix.value = ''; el.suffixCount.textContent = '0 / 6';
draw();

const serialSupported = !!(window.isSecureContext && navigator.serial);
let ttlSerial;
let ttlRawBytes;
let ttlRawFileName = '';
let ttlSelected;
let ttlBusy = false;
let ttlChooserPending = false;
let ttlChooserToken = 0;
let ttlGeneration = 0;

function ttlReport(message) {
  el.ttlStatus.textContent = message;
  el.ttlLog.textContent = (el.ttlLog.textContent + new Date().toLocaleTimeString() + '  ' + message + '\n').slice(-12000);
}
function ttlSetProgress(value) {
  el.ttlProgress.value = Math.max(0, Math.min(100, value));
  el.ttlProgressValue.textContent = Math.round(Number(el.ttlProgress.value)) + '%';
}
function ttlError(error) {
  if (error?.name === 'NotFoundError') return '未选择串口，操作已取消。';
  if (error?.name === 'NotAllowedError') return '浏览器没有打开串口选择器，请允许串口权限。';
  if (error?.name === 'SecurityError') return '当前页面没有 Web Serial 权限，请使用 HTTPS 或 localhost。';
  return error?.message || String(error);
}
function ttlDraw() {
  const opened = !!ttlSerial?.opened;
  el.ttlOpen.disabled = !serialSupported || ttlBusy || ttlChooserPending;
  el.ttlOpen.innerHTML = ttlChooserPending ? '<span>...</span> 等待系统选择' : '<span>↗</span> 选择串口';
  el.ttlClose.disabled = !opened || ttlBusy;
  el.ttlWrite.disabled = !opened || ttlBusy || !ttlSelected || ttlSelected.suffix !== el.ttlSuffix.value;
  el.ttlUnlock.disabled = !opened || ttlBusy;
  el.ttlErase.disabled = !opened || ttlBusy;
  el.ttlReset.disabled = !opened || ttlBusy;
  el.ttlBin.disabled = ttlBusy;
  el.ttlSuffix.disabled = ttlBusy;
}
function ttlSetTab(name) {
  const ble = name === 'ble';
  el.blePage.hidden = !ble;
  el.ttlPage.hidden = ble;
  el.bleTab.classList.toggle('active', ble);
  el.ttlTab.classList.toggle('active', !ble);
  const okay = ble ? supported : serialSupported;
  el.compat.hidden = okay;
  if (!okay) el.compat.textContent = ble ? '需要 HTTPS（或 localhost）和支持 Web Bluetooth 的桌面 Chrome / Edge。' : '需要 HTTPS（或 localhost）和支持 Web Serial 的桌面 Chrome / Edge。';
}
class TtlSerial {
  constructor(port) { this.port = port; this.writer = undefined; this.opened = false; }
  async open(baudRate) {
    await this.port.open({ baudRate, bufferSize: 240 });
    this.writer = this.port.writable.getWriter();
    this.opened = true;
  }
  async writeRaw(data) {
    if (!this.writer) throw Error('串口尚未打开。');
    await this.writer.write(data);
  }
  async reset(milliseconds) {
    await this.port.setSignals({ dataTerminalReady: true, requestToSend: true });
    await sleep(milliseconds);
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
  }
  async close() {
    this.opened = false;
    if (this.writer) { this.writer.releaseLock(); this.writer = undefined; }
    if (this.port) { try { await this.port.close(); } catch (_) {} }
  }
}
function ttlSwsWriteAddress(address, data) {
  const bit = new Uint8Array(10);
  const header = new Uint8Array([0x5a, (address >> 16) & 0xff, (address >> 8) & 0xff, address & 0xff, 0x00]);
  const packet = new Uint8Array((data.byteLength + 6) * 10);
  bit[0] = 0x80; bit[9] = 0xfe;
  const encode = (value, offset) => {
    let mask = 0x80;
    for (let index = 1; index <= 8; ++index, mask >>= 1) bit[index] = value & mask ? 0x80 : 0xfe;
    packet.set(bit, offset);
    bit[0] = 0xfe;
  };
  for (let i = 0; i < header.length; ++i) encode(header[i], i * 10);
  for (let i = 0; i < data.length; ++i) encode(data[i], (i + 5) * 10);
  bit.fill(0x80, 0, 9); packet.set(bit, (data.length + 5) * 10);
  return packet;
}
async function ttlWriteAddress(address, data) { await ttlSerial.writeRaw(ttlSwsWriteAddress(address, data)); }
async function ttlFlashByteCommand(command) {
  await ttlWriteAddress(0x0d, Uint8Array.of(0x00));
  await ttlWriteAddress(0x0c, Uint8Array.of(command & 0xff, 0x01));
}
async function ttlFlashWriteEnable() { await ttlFlashByteCommand(0x06); }
async function ttlFlashWakeUp() { await ttlFlashByteCommand(0xab); }
async function ttlFlashUnlock() {
  await ttlFlashWriteEnable(); await ttlWriteAddress(0x0d, Uint8Array.of(0x00));
  await ttlWriteAddress(0x0c, Uint8Array.of(0x01)); await ttlWriteAddress(0x0c, Uint8Array.of(0x00, 0x01));
  await ttlFlashWriteEnable(); await ttlWriteAddress(0x0d, Uint8Array.of(0x00));
  await ttlWriteAddress(0x0c, Uint8Array.of(0x01)); await ttlWriteAddress(0x0c, Uint8Array.of(0x00));
  await ttlWriteAddress(0x0c, Uint8Array.of(0x00, 0x01));
}
async function ttlFlashEraseAll() { await ttlFlashByteCommand(0x60); }
async function ttlWriteFifo(address, data) {
  await ttlWriteAddress(0x00b3, Uint8Array.of(0x80));
  await ttlWriteAddress(address, data);
  await ttlWriteAddress(0x00b3, Uint8Array.of(0x00));
}
async function ttlSectorErase(address) {
  await ttlFlashWriteEnable(); await ttlWriteAddress(0x0d, Uint8Array.of(0x00));
  await ttlWriteAddress(0x0c, Uint8Array.of(0x20));
  await ttlWriteAddress(0x0c, Uint8Array.of((address >> 16) & 0xff));
  await ttlWriteAddress(0x0c, Uint8Array.of((address >> 8) & 0xff));
  await ttlWriteAddress(0x0c, Uint8Array.of(address & 0xff, 0x01));
  await sleep(300);
}
async function ttlWriteFlashBlock(address, data) {
  await ttlFlashWriteEnable(); await ttlWriteAddress(0x0d, Uint8Array.of(0x00));
  const block = new Uint8Array(4 + data.length);
  block[0] = 0x02; block[1] = (address >> 16) & 0xff; block[2] = (address >> 8) & 0xff; block[3] = address & 0xff;
  block.set(data, 4); await ttlWriteFifo(0x0c, block); await ttlWriteAddress(0x0d, Uint8Array.of(0x01)); await sleep(10);
}
async function ttlSoftReset() { await ttlWriteAddress(0x06f, Uint8Array.of(0x20)); }
async function ttlActivate() {
  const stop = ttlSwsWriteAddress(0x0602, Uint8Array.of(0x05));
  ttlReport('复位并激活 TX-SWS...'); await ttlSerial.reset(100); await ttlSoftReset();
  const wait = Number(el.ttlActivate.value); const started = performance.now();
  while (performance.now() - started < wait) await ttlSerial.writeRaw(stop);
  await ttlWriteAddress(0x00b2, Uint8Array.of(55)); await ttlSerial.writeRaw(stop); await ttlFlashWakeUp();
}
async function ttlPrepare() {
  const ticket = ++ttlGeneration; ttlSelected = undefined; ttlDraw();
  if (!ttlRawBytes) { el.ttlImage.textContent = '尚未选择文件'; return; }
  const suffix = el.ttlSuffix.value.toUpperCase();
  if (suffix && !/^[0-9A-F]{6}$/.test(suffix)) { el.ttlSuffixHint.textContent = '需要 6 位 0-9 或 A-F。'; el.ttlImage.textContent = '等待有效 ID'; return; }
  try {
    const {bytes,legacy} = prepareNamedBin(ttlRawBytes,suffix); const info = inspectBin(bytes);
    const sha = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    if (ticket !== ttlGeneration) return;
    ttlSelected = { bytes, suffix, ...info };
    el.ttlImage.textContent = ttlRawFileName + ' · ' + bytes.length.toLocaleString() + ' 字节\nCRC32 ' + info.checksum.toString(16).padStart(8, '0').toUpperCase() + ' · SHA-256\n' + sha;
    el.ttlSuffixHint.textContent = suffix ? '目标名称：IKT_TL_' + suffix + (legacy ? ' · 旧设置可能覆盖此名称，建议选 5.3.18 或更新版本。' : ' · 已嵌入待写入副本。') : '未指定 ID，将使用已保存的名称或 MAC 后六位。';
  } catch (error) { if (ticket === ttlGeneration) { el.ttlImage.textContent = error.message; el.ttlSuffixHint.textContent = '请用原始 BIN；旧版需填六位 ID。'; } }
  ttlDraw();
}
async function ttlFlashWrite() {
  const firmware = ttlSelected.bytes; const total = firmware.length; let address = 0;
  await ttlFlashWriteEnable(); await ttlFlashUnlock(); await sleep(1500);
  while (address < total) {
    if ((address & 0x0fff) === 0) { ttlReport('擦除 Flash 扇区 0x' + address.toString(16).padStart(6, '0').toUpperCase()); await ttlSectorErase(address); }
    const length = Math.min(256, total - address);
    ttlReport('写入 Flash ' + length + ' 字节，地址 0x' + address.toString(16).padStart(6, '0').toUpperCase());
    await ttlWriteFlashBlock(address, firmware.subarray(address, address + length));
    address += length; ttlSetProgress(address * 100 / total);
  }
  ttlReport('写入完成，正在软复位。'); await ttlSoftReset(); ttlReport('TTL 线刷完成，设备正在重启。');
}
async function ttlAction(action, success) {
  if (!ttlSerial?.opened || ttlBusy) return;
  ttlBusy = true; ttlDraw();
  try { await ttlActivate(); await action(); ttlReport(success); }
  catch (error) { ttlReport('TTL 操作失败：' + ttlError(error)); }
  finally { ttlBusy = false; ttlDraw(); }
}

el.bleTab.addEventListener('click', () => ttlSetTab('ble'));
el.ttlTab.addEventListener('click', () => ttlSetTab('ttl'));
el.ttlOpen.addEventListener('click', () => {
  if (!serialSupported || ttlBusy || ttlChooserPending) return;
  const token = ++ttlChooserToken; ttlChooserPending = true; ttlDraw();
  deadline(() => navigator.serial.requestPort(),20000,'串口选择器等待').then(async (port) => {
    if (token !== ttlChooserToken) return; ttlSerial = new TtlSerial(port); await ttlSerial.open(Number(el.ttlBaud.value));
    el.ttlPortState.textContent = '串口已打开 · ' + el.ttlBaud.value + ' baud'; ttlReport('USB-TTL 串口已打开。');
  }).catch((error) => { if (token === ttlChooserToken) ttlReport(ttlError(error)); }).finally(() => { if (token === ttlChooserToken) { ttlChooserPending = false; ttlDraw(); } });
});
el.ttlClose.addEventListener('click', async () => { ++ttlChooserToken; if (ttlSerial) await ttlSerial.close(); ttlSerial = undefined; el.ttlPortState.textContent = '未打开串口'; ttlReport('串口已断开。'); ttlDraw(); });
el.ttlBin.addEventListener('change', async () => {
  const file = el.ttlBin.files[0];
  const ticket = ++ttlGeneration;
  ttlRawBytes = ttlSelected = undefined; ttlRawFileName = '';
  el.ttlImage.textContent = file ? '正在校验…' : '尚未选择文件';
  ttlDraw();
  if (!file) return;
  try {
    if (!file.name.toLowerCase().endsWith('.bin') || file.size > MAX_BIN) throw Error('请选择 192 KiB 以内的完整 .bin。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (ticket !== ttlGeneration) return;
    ttlRawBytes = bytes; ttlRawFileName = file.name;
    await ttlPrepare();
  } catch (error) { if (ticket === ttlGeneration) el.ttlImage.textContent = ttlError(error); }
});
el.ttlSuffix.addEventListener('input', () => { el.ttlSuffix.value = el.ttlSuffix.value.toUpperCase().slice(0, 6); el.ttlSuffixCount.textContent = el.ttlSuffix.value.length + ' / 6'; ttlPrepare(); });
el.ttlWrite.addEventListener('click', () => {
  if (!ttlSelected || el.ttlWrite.disabled || ttlSelected.suffix !== el.ttlSuffix.value) return;
  const name = ttlSelected.suffix ? 'IKT_TL_' + ttlSelected.suffix : '未指定 ID';
  ttlAction(ttlFlashWrite, 'TTL 发送完成 · ' + name + '。请在 BLE 页连接核对设备自报名称。');
});
el.ttlUnlock.addEventListener('click', () => ttlAction(async () => { await ttlFlashWriteEnable(); await ttlFlashUnlock(); await sleep(1500); }, 'Flash 已解锁。'));
el.ttlErase.addEventListener('click', () => ttlAction(async () => { await ttlFlashWriteEnable(); await ttlFlashEraseAll(); await sleep(3500); }, 'Flash 全片擦除完成。'));
el.ttlReset.addEventListener('click', () => ttlAction(ttlSoftReset, '设备已软复位。'));
el.ttlSuffixCount.textContent = el.ttlSuffix.value.length + ' / 6';
ttlSetTab('ble'); ttlDraw();
