'use strict';
/* My Tomato P0 + 计时/SW（P1-3~P1-6、P1-8/P1-9）+ 数据安全（P1-2、P1-11、P1-12）+ 功能小 bug（P2-2）+ 跨午夜分配（P1-7）+ 性能（P2-3）+ 可访问性/跨午夜刷新（P2-4）+ 数据安全细节（P2-5）修复回归测试：提取 index.html 内嵌脚本，在 Node vm 中以 DOM/localStorage stub 运行。
   运行：node tests/run-tests.js */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const htmlPath = path.join(__dirname, '..', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const m = html.match(/<script>([\s\S]*)<\/script>/);
if (!m) { console.error('未找到内嵌脚本'); process.exit(1); }
const code = m[1];

// 1) 语法检查
new vm.Script(code, { filename: 'index-embedded.js' });
console.log('PASS 语法检查（vm.Script 编译）');

// ---- localStorage stub（支持 Object.keys 枚举）----
function makeStorage() {
  const store = new Map();
  const target = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: k => { store.delete(k); },
    _store: store,
    _failNextSet: false,
  };
  return new Proxy(target, {
    ownKeys: () => [...store.keys()],
    getOwnPropertyDescriptor: (t, k) => store.has(k)
      ? { enumerable: true, configurable: true, value: store.get(k) } : undefined,
    get: (t, k) => (k in t ? t[k] : store.get(k)),
  });
}
const localStorage = makeStorage();
const origSet = localStorage.setItem;

// ---- DOM stub ----
function makeCtx() {
  return new Proxy({}, {
    get: (t, k) => {
      if (k === 'measureText') return () => ({ width: 10 });
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k in t) return t[k];
      return () => {};
    },
    set: (t, k, v) => { t[k] = v; return true; },
  });
}
function makeEl() {
  const classes = new Set();
  const attrs = {};
  const el = {
    _attrs: attrs, _classes: classes,
    style: new Proxy({}, {
      get: (t, k) => (k in t ? t[k] : () => {}),
      set: (t, k, v) => { t[k] = v; return true; },
    }),
    dataset: {}, value: '', textContent: '', innerHTML: '', title: '',
    width: 300, height: 150, children: [], files: [],
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, force) => { const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c); return on; },
      contains: c => classes.has(c),
    },
    addEventListener() {}, removeEventListener() {},
    focus() { this._focused = true; if (this._doc) this._doc.activeElement = this; },
    click() {}, blur() {},
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute: k => (k in attrs ? attrs[k] : null),
    hasAttribute: k => k in attrs,
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) { return c; }, remove() {}, closest: () => null,
    querySelector: () => makeEl(), querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 100 }),
    getContext: () => makeCtx(), toDataURL: () => 'data:,',
    scrollIntoView() {},
  };
  return el;
}
const results = [];
function createSandbox(storage) {
  const els = new Map();
  const listeners = {};
  const documentStub = {
    getElementById: id => { if (!els.has(id)) { const e = makeEl(); e.id = id; e._doc = documentStub; els.set(id, e); } return els.get(id); },
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    createElement: () => makeEl(),
    addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    documentElement: makeEl(), body: makeEl(), activeElement: null,
  };
  const sandbox = {
  console, localStorage: storage, sessionStorage: makeStorage(),
  document: documentStub,
  navigator: {},
  location: { protocol: 'file:', reload() {} },
  Image: class { constructor() { this.onload = null; this.onerror = null; } },
  confirm: () => true, prompt: () => null,
  setInterval: () => 0, clearInterval: () => {},
  setTimeout, clearTimeout,
  requestAnimationFrame: () => 0,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  Blob: class {}, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
  __report: (name, ok, extra) => results.push({ name, ok, extra: extra || '' }),
  __storage: storage,
  __listeners: listeners,
  };
  sandbox.scrollTo = () => {};
  sandbox.scrollY = 0;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); };
  vm.createContext(sandbox);
  return sandbox;
}
const sandbox = createSandbox(localStorage);

// ---- 追加的测试代码（与应用同一作用域，可访问 state / 校验 / 保存函数）----
const tests = `
;(function runTests() {
  const ok = (name, cond, extra) => __report(name, !!cond, extra);
  const clone = o => JSON.parse(JSON.stringify(o));

  // ===== P0-1 sessionStartAt =====
  // 开始专注写入数字毫秒后保存，重新校验必须通过（不再自锁）
  state.timer = freshTimer(false);
  state.timer.sessionStartAt = Date.now();
  state.timer.running = true;
  state.timer.startedAt = Date.now();
  ok('P0-1 开始专注后 saveQuiet 成功', saveQuiet() === true);
  const disk1 = JSON.parse(localStorage.getItem(KEY));
  ok('P0-1 落盘 sessionStartAt 为数字', typeof disk1.timer.sessionStartAt === 'number');
  ok('P0-1 落盘数据 validateRawState 通过', validateRawState(disk1).ok,
     JSON.stringify(validateRawState(disk1).errors));
  ok('P0-1 落盘数据 validateState(归一化) 通过', validateState(normalizeState(disk1)).ok);

  // 旧 ISO 字符串数据：原始校验兼容、归一化统一为数字、再校验通过
  const legacy = clone(disk1);
  const isoMs = Date.now() - 60000;
  legacy.timer.sessionStartAt = new Date(isoMs).toISOString();
  ok('P0-1 旧 ISO 数据 validateRawState 兼容', validateRawState(legacy).ok,
     JSON.stringify(validateRawState(legacy).errors));
  const legacyNorm = normalizeState(clone(legacy));
  ok('P0-1 旧 ISO 归一化为数字毫秒且时刻不变', legacyNorm.timer.sessionStartAt === isoMs);
  ok('P0-1 旧 ISO 归一化后 validateState 通过', validateState(legacyNorm).ok);
  ok('P0-1 旧 ISO 归一化后可再次落盘校验', validateRawState(legacyNorm).ok,
     JSON.stringify(validateRawState(legacyNorm).errors));
  // 非法 sessionStartAt 仍拒绝
  const badTimer = clone(disk1); badTimer.timer.sessionStartAt = 'not-a-time';
  ok('P0-1 非法 sessionStartAt 被拒绝', !validateRawState(badTimer).ok);
  const badTimer2 = clone(disk1); badTimer2.timer.sessionStartAt = { evil: 1 };
  ok('P0-1 对象型 sessionStartAt 被拒绝', !validateRawState(badTimer2).ok);

  // ===== P0-2 导入 XSS / 颜色注入 =====
  const base = () => {
    const st = normalizeState(createDefaultState());
    st.timer = freshTimer(false);
    st.tasks = [{ id: 'task_1', name: '数学', content: '', subject: '', subjectId: '',
      priority: '普通', due: '2026-12-31', estimate: 30, done: false, archived: false,
      completed: null, created: '2026-12-23' }];
    st.sessions = [{ id: 'ses_1', date: '2026-12-23', minutes: 25, mode: 'pomodoro',
      taskId: 'task_1', subject: '', subjectId: '', taskName: '数学', isManual: false,
      createdAt: new Date().toISOString(), scheduleId: '',
      startedAt: new Date(Date.now() - 1500000).toISOString(), endedAt: new Date().toISOString() }];
    return st;
  };
  ok('P0-2 合法备份通过原始校验', validateRawState(base()).ok,
     JSON.stringify(validateRawState(base()).errors));

  let evil = base(); evil.tasks[0].due = '<img src=x onerror=alert(1)>';
  ok('P0-2 恶意 due 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.tasks[0].due = '2026-02-30';
  ok('P0-2 不存在日期 due 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.tasks[0].due = '';
  ok('P0-2 空 due 合法', validateRawState(evil).ok);

  evil = base(); evil.subjects[0].id = '"><svg onload=alert(1)>';
  ok('P0-2 恶意科目 id 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.sessions[0].id = '"><svg onload=alert(1)>';
  ok('P0-2 恶意记录 id 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.tasks[0].id = '__proto__';
  ok('P0-2 __proto__ 任务 id 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.sessions[0].subjectId = '__proto__';
  ok('P0-2 __proto__ subjectId 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.tasks[0].id = '550e8400-e29b-41d4-a716-446655440000';
  ok('P0-2 UUID 形式 id 合法', validateRawState(evil).ok,
     JSON.stringify(validateRawState(evil).errors));

  evil = base(); evil.subjects[0].color = 'red;position:fixed;inset:0;z-index:9999';
  ok('P0-2 CSS 注入 color 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.subjects[0].color = 'url(https://attacker.example/px)';
  ok('P0-2 url() color 被拒绝', !validateRawState(evil).ok);
  evil = base(); evil.subjects[0].color = '#ff6b8b';
  ok('P0-2 小写 hex color 合法', validateRawState(evil).ok);
  // 归一化层兜底：非法颜色回退默认色
  const normEvil = normalizeState((() => { const e = base(); e.subjects[0].color = 'url(x)'; return e; })());
  ok('P0-2 归一化非法颜色回退默认色', normEvil.subjects[0].color === '#94A3B8');

  // 渲染层转义（即使数据绕过校验进内存，taskHTML 也不产生可执行标记）
  const evilTask = { id: '"><svg onload=alert(1)>', name: '<b>x</b>', content: '<script>1</scr' + 'ipt>',
    subject: '<i>s</i>', subjectId: '', priority: '普通', due: '<img src=x onerror=alert(1)>',
    estimate: 30, done: false, archived: false };
  const htmlOut = taskHTML(evilTask);
  ok('P0-2 taskHTML 不含未转义 img/svg/script',
     !htmlOut.includes('<img') && !htmlOut.includes('<svg') && !htmlOut.includes('<script>'),
     htmlOut.slice(0, 200));
  ok('P0-2 taskHTML due 已转义', htmlOut.includes('&lt;img'));

  // ===== P0-3 多标签页覆盖 + 保存失败 =====
  // 本页基线与磁盘一致时正常保存
  state.tasks = [];
  ok('P0-3 正常保存成功', saveQuiet() === true);
  const diskBefore = localStorage.getItem(KEY);
  // 模拟其他标签页写入（直接改磁盘，不经本页基线）
  const other = JSON.parse(diskBefore);
  other.tasks.push({ id: 'task_other', name: '其他标签页任务', content: '', subject: '', subjectId: '',
    priority: '普通', due: '', estimate: 10, done: false, archived: false, completed: null, created: '2026-12-23' });
  localStorage.setItem(KEY, JSON.stringify(other));
  // 本页再保存：必须拒绝且不覆盖其他标签页数据
  state.tasks.push({ id: 'task_mine', name: '本页任务', content: '', subject: '', subjectId: '',
    priority: '普通', due: '', estimate: 10, done: false, archived: false, completed: null, created: '2026-12-23' });
  ok('P0-3 冲突时 saveQuiet 返回 false', saveQuiet() === false);
  ok('P0-3 冲突时 save 返回 false（调用方不会报成功）', save() === false);
  const diskAfter = JSON.parse(localStorage.getItem(KEY));
  ok('P0-3 其他标签页数据未被覆盖',
     diskAfter.tasks.some(t => t.id === 'task_other') && !diskAfter.tasks.some(t => t.id === 'task_mine'));
  // storage 事件监听已注册
  ok('P0-3 已注册 storage 事件监听', (__listeners.storage || []).length >= 1);

  // 刷新基线（模拟刷新页面后）可继续保存
  refreshDiskBaseline();
  ok('P0-3 基线刷新后保存恢复', saveQuiet() === true);

  // 存在未完成导入事务标记时普通保存被拒绝
  localStorage.setItem('myTomato_txn_state', JSON.stringify({
    txnId: 'txn_test', phase: 'writing', prevHash: 'x', prevLen: 1, nextHash: 'y', nextLen: 2 }));
  state.tasks.push({ id: 'task_txn', name: '事务期任务', content: '', subject: '', subjectId: '',
    priority: '普通', due: '', estimate: 10, done: false, archived: false, completed: null, created: '2026-12-23' });
  ok('P0-3 导入事务标记存在时保存被拒绝', saveQuiet() === false);
  localStorage.removeItem('myTomato_txn_state');
  ok('P0-3 事务标记清除后保存恢复', saveQuiet() === true);

  // 保存抛错（配额）返回 false，不报成功
  const realSet = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  state.tasks.push({ id: 'task_quota', name: '配额任务', content: '', subject: '', subjectId: '',
    priority: '普通', due: '', estimate: 10, done: false, archived: false, completed: null, created: '2026-12-23' });
  let quotaResult;
  try { quotaResult = save(); } finally { localStorage.setItem = realSet; }
  ok('P0-3 保存抛错时 save 返回 false', quotaResult === false);
  ok('P0-3 保存抛错后磁盘未写入该任务',
     !JSON.parse(localStorage.getItem(KEY)).tasks.some(t => t.id === 'task_quota'));
  // 恢复后可保存（基线未被失败写入污染）
  ok('P0-3 保存失败后重试成功', saveQuiet() === true);

  // ===== 补充：v5 迁移（含旧 ISO sessionStartAt 与非 hex 颜色）=====
  const v5 = base();
  v5.schemaVersion = 5;
  delete v5.schedules;
  v5.sessions.forEach(r => { delete r.scheduleId; });
  delete v5.timer.scheduleId;
  v5.timer.sessionStartAt = new Date(Date.now() - 120000).toISOString();
  v5.subjects[0].color = 'red';
  try {
    const migrated = migrateV5toV6(clone(v5));
    ok('补充 v5 迁移 sessionStartAt 统一为数字', typeof migrated.timer.sessionStartAt === 'number');
    ok('补充 v5 迁移颜色回退 hex', isHexColor(migrated.subjects[0].color));
    let rawOk = true; try { assertRawCompliant(migrated, '迁移结果'); } catch (e) { rawOk = false; }
    ok('补充 v5 迁移结果通过严格原始校验', rawOk);
    ok('补充 v5 迁移比对无差异', compareMigration(v5, migrated).length === 0,
       JSON.stringify(compareMigration(v5, migrated)));
  } catch (e) {
    ok('补充 v5 迁移不抛错', false, String(e && e.message || e));
  }

  // ===== 补充：导入事务提交后普通保存不误判冲突 =====
  const importRes = commitStateTransaction(base(), {});
  ok('补充 导入事务提交成功', !!(importRes && importRes.ok && importRes.state === 'committed'),
     JSON.stringify(importRes));
  ok('补充 导入后 saveQuiet 成功（基线已同步）', saveQuiet() === true);

  // ===== 本批 A-D：计时正确性 =====
  const notifyCalls = [];
  window.Notification = class {
    static permission = 'granted';
    constructor(title, opts) { notifyCalls.push({ title, body: opts && opts.body, via: 'constructor' }); }
  };
  const resetTimerState = () => {
    state.sessions = []; state.tasks = [];
    state.settings.focus = 25; state.settings.brk = 5; state.settings.longBreak = 15; state.settings.longEvery = 4;
    state.timer = freshTimer(false); mode = 'pomodoro';
  };

  // A：休息到期 tick 必须发通知（旧代码先退出休息再判断，通知不可达）
  resetTimerState(); notifyCalls.length = 0;
  state.timer.phase = 'break'; state.timer.running = true;
  state.timer.remaining = 300; state.timer.planned = 300;
  state.timer.startedAt = Date.now() - 301000;
  tick();
  ok('A 休息到期后回到专注空闲', state.timer.phase === 'focus' && !state.timer.running);
  ok('A 休息结束通知已发出', notifyCalls.some(c => /休息结束/.test(c.body || '')),
     JSON.stringify(notifyCalls));
  // 回前台校准监听已注册
  ok('A 已注册 visibilitychange 校准', (__listeners.visibilitychange || []).length >= 1);
  ok('A 已注册 pageshow 校准', (__listeners.pageshow || []).length >= 1);
  ok('A 已注册 focus 校准', (__listeners.focus || []).length >= 1);
  // visibilitychange 触发即结算到期休息
  resetTimerState(); notifyCalls.length = 0;
  document.hidden = false;
  state.timer.phase = 'longBreak'; state.timer.running = true;
  state.timer.remaining = 900; state.timer.planned = 900;
  state.timer.startedAt = Date.now() - 901000;
  (__listeners.visibilitychange || []).forEach(fn => fn());
  ok('A 回前台立即结算到期长休息', state.timer.phase === 'focus' && !state.timer.running);
  ok('A 回前台结算也发通知', notifyCalls.some(c => /休息结束/.test(c.body || '')));
  // 专注到期通知文案与自动休息一致
  resetTimerState(); notifyCalls.length = 0;
  state.timer.running = true; state.timer.remaining = 60; state.timer.planned = 1500;
  state.timer.startedAt = Date.now() - 61000; state.timer.sessionStartAt = Date.now() - 1500000;
  tick();
  ok('A 专注到期自动进入休息', state.timer.phase === 'break' && state.timer.running);
  ok('A 专注完成通知已发出', notifyCalls.some(c => /自动进入休息/.test(c.body || '')),
     JSON.stringify(notifyCalls));
  // 通知构造器抛错不中断 tick
  resetTimerState();
  window.Notification = class { static permission = 'granted'; constructor() { throw new Error('mobile ctor'); } };
  state.timer.phase = 'break'; state.timer.running = true;
  state.timer.remaining = 300; state.timer.planned = 300;
  state.timer.startedAt = Date.now() - 301000;
  let tickThrew = false;
  try { tick(); } catch (_) { tickThrew = true; }
  ok('A 通知抛错不中断 tick', !tickThrew && state.timer.phase === 'focus');
  // 优先 SW showNotification（异步断言在 Node 侧完成）
  window.__swNotifyCalls = [];
  window.Notification = class {
    static permission = 'granted';
    constructor() { throw new Error('不应走构造器'); }
  };
  navigator.serviceWorker = {
    getRegistration: () => Promise.resolve({
      showNotification: (title, opts) => {
        window.__swNotifyCalls.push({ title, body: opts && opts.body });
        return Promise.resolve();
      },
    }),
  };
  notifyTimer('休息结束，可以开始下一轮专注了！');
  window.__notifyPromise = new Promise(r => setTimeout(r, 20));
  // 恢复构造器 stub 供后续同步断言
  window.Notification = class {
    static permission = 'granted';
    constructor(title, opts) { notifyCalls.push({ title, body: opts && opts.body, via: 'constructor' }); }
  };
  delete navigator.serviceWorker;

  // B：到期瞬间点暂停 -> 结算整轮，不存 remaining=0 暂停态
  resetTimerState();
  state.timer.running = true; state.timer.remaining = 60; state.timer.planned = 1500;
  state.timer.startedAt = Date.now() - 61000; state.timer.sessionStartAt = Date.now() - 1500000;
  startPause();
  ok('B 到期瞬间暂停改为结算', state.sessions.length === 1 && state.sessions[0].minutes === 25);
  ok('B 结算后进入休息而非暂停态', state.timer.phase === 'break' && state.timer.running);
  // 已暂停在 0 秒点继续 -> 结算，不重置为完整时长
  resetTimerState();
  state.timer.running = false; state.timer.remaining = 0; state.timer.planned = 1500;
  state.timer.elapsed = 0; state.timer.sessionStartAt = Date.now() - 1500000;
  startPause();
  ok('B 暂停在0秒继续改为结算', state.sessions.length === 1 && state.sessions[0].minutes === 25);
  ok('B 结算后不重置为新一轮专注', state.timer.phase === 'break');
  // 休息暂停在 0 秒点继续 -> 退出休息
  resetTimerState();
  state.timer.phase = 'break'; state.timer.running = false;
  state.timer.remaining = 0; state.timer.planned = 300;
  startPause();
  ok('B 休息暂停在0秒继续退出休息', state.timer.phase === 'focus' && !state.timer.running);

  // C：暂停中改时长不丢进度，新时长下一轮生效
  resetTimerState();
  state.timer.running = false; state.timer.remaining = 300; state.timer.planned = 1500;
  state.timer.elapsed = 0; state.timer.sessionStartAt = Date.now() - 1200000;
  updateTimerSetting('focusMins', 45);
  ok('C 暂停改专注时长保留 remaining/planned',
     state.timer.remaining === 300 && state.timer.planned === 1500);
  ok('C 新专注时长已存入设置', state.settings.focus === 45);
  // 未开始时改时长立即应用到当前计时器
  resetTimerState();
  updateTimerSetting('focusMins', 30);
  ok('C 未开始改时长立即生效', state.timer.remaining === 1800 && state.timer.planned === 1800);
  // 暂停的休息改休息时长不丢进度
  resetTimerState();
  state.timer.phase = 'break'; state.timer.running = false;
  state.timer.remaining = 60; state.timer.planned = 300; state.timer.sessionStartAt = null;
  updateTimerSetting('breakMins', 10);
  ok('C 暂停改休息时长保留 remaining/planned',
     state.timer.remaining === 60 && state.timer.planned === 300 && state.settings.brk === 10);

  // D：恢复结算保留模式 + 番茄周期计数
  resetTimerState();
  mode = 'pomodoro'; // 模拟刚加载时全局 mode 还是默认值
  state.timer.mode = 'countdown'; state.timer.pomodoroCount = 2;
  state.timer.running = true; state.timer.remaining = 60; state.timer.planned = 1500;
  state.timer.startedAt = Date.now() - 3600000; state.timer.sessionStartAt = Date.now() - 5040000;
  ok('D 倒计时恢复结算触发', recoverStaleTimer() === true);
  ok('D 恢复后仍是倒计时模式', state.timer.mode === 'countdown');
  ok('D 倒计时不计番茄周期', state.timer.pomodoroCount === 2);
  ok('D 倒计时记录模式正确', state.sessions.length === 1 && state.sessions[0].mode === 'countdown');
  resetTimerState();
  state.timer.mode = 'pomodoro'; state.timer.pomodoroCount = 2;
  state.timer.running = true; state.timer.remaining = 60; state.timer.planned = 1500;
  state.timer.startedAt = Date.now() - 3600000; state.timer.sessionStartAt = Date.now() - 5040000;
  ok('D 番茄恢复结算触发', recoverStaleTimer() === true);
  ok('D 恢复结算番茄周期 +1', state.timer.pomodoroCount === 3);
  ok('D 恢复结算不自动启动休息', state.timer.phase === 'focus' && !state.timer.running);

  // ===== 第三批 P1-2：__proto__ 等科目名统计聚合 =====
  const protoSegs = [
    { minutes: 30, session: { subjectId: '', subject: '__proto__' } },
    { minutes: 20, session: { subjectId: '', subject: 'constructor' } },
    { minutes: 10, session: { subjectId: '', subject: 'toString' } },
    { minutes: 5, session: { subjectId: '', subject: '__proto__' } },
  ];
  const protoEntries = aggregateSubjectMinutes(protoSegs);
  ok('P1-2 __proto__ 科目统计正常聚合',
     protoEntries.some(e => e.name === '__proto__' && e.minutes === 35), JSON.stringify(protoEntries));
  ok('P1-2 constructor/toString 科目统计不消失',
     protoEntries.some(e => e.name === 'constructor' && e.minutes === 20)
     && protoEntries.some(e => e.name === 'toString' && e.minutes === 10));
  ok('P1-2 聚合不污染 Object.prototype', ({}).minutes === undefined && Object.prototype.minutes === undefined);

  // ===== 第三批 P1-11：导入校验上限 =====
  const todayStr = localDateStr(new Date());
  const freshSession = (patch) => {
    const st = base();
    st.sessions[0].date = todayStr;
    st.sessions[0].startedAt = new Date(Date.now() - 25 * 60000).toISOString();
    st.sessions[0].endedAt = new Date().toISOString();
    st.sessions[0].createdAt = new Date().toISOString();
    Object.assign(st.sessions[0], patch || {});
    return st;
  };
  ok('P1-11 合法记录仍通过', validateRawState(freshSession()).ok,
     JSON.stringify(validateRawState(freshSession()).errors));
  ok('P1-11 minutes 极端值被拒绝', !validateRawState(freshSession({ minutes: 1e12 })).ok);
  ok('P1-11 跨度极端值被拒绝', !validateRawState(freshSession({
    date: '0001-01-01', startedAt: '0001-01-01T00:00:00.000Z', endedAt: '9999-12-31T00:00:00.000Z',
  })).ok);
  ok('P1-11 minutes 与区间严重不一致被拒绝', !validateRawState(freshSession({ minutes: 10000 })).ok);
  ok('P1-11 补录 minutes<=1440 偏差容忍', validateRawState(freshSession({ minutes: 1440, isManual: true })).ok,
     JSON.stringify(validateRawState(freshSession({ minutes: 1440, isManual: true })).errors));
  ok('P1-11 date 与起止不一致被拒绝', !validateRawState(freshSession({ date: '2020-01-01' })).ok);
  ok('P1-11 极端跨度分段不逐日展开',
     splitSessionByDay({ minutes: 25, date: todayStr,
       startedAt: '0001-01-01T00:00:00.000Z', endedAt: '9999-12-31T00:00:00.000Z' }).length === 1);

  let badSet = base(); badSet.settings.focus = '25';
  ok('P1-11 settings 数字字段类型错误被拒绝', !validateRawState(badSet).ok);
  badSet = base(); badSet.settings = 'evil';
  ok('P1-11 settings 非对象被拒绝', !validateRawState(badSet).ok);
  badSet = base(); badSet.settings.dailyGoal = 100; // 旧界面曾可保存越界值：不进保护态，归一化钳制
  ok('P1-11 settings 越界旧值不误杀', validateRawState(badSet).ok
     && normalizeState(clone(badSet)).settings.dailyGoal === 24);
  badSet = base(); badSet.settings.theme = '__proto__'; badSet.settings.bg = '__proto__'; badSet.settings.color = 'red';
  const normSet = normalizeState(clone(badSet));
  ok('P1-11 settings 非法 theme/bg/color 归一化回退',
     normSet.settings.theme === 'library' && normSet.settings.bg === 'solid' && isHexColor(normSet.settings.color));

  const manyTasks = base();
  manyTasks.tasks = Array.from({ length: DATA_LIMITS.tasks + 1 }, (_, i) => ({
    id: 'task_' + i, name: 't', content: '', subject: '', subjectId: '', priority: '普通',
    due: '', estimate: 1, done: false, archived: false, completed: null, created: todayStr }));
  ok('P1-11 集合数量超上限被拒绝',
     validateRawState(manyTasks).errors.some(e => e.includes('上限')));
  const longContent = base(); longContent.tasks[0].content = 'x'.repeat(50001);
  ok('P1-11 超长文本字段被拒绝', !validateRawState(longContent).ok);

  // 未知字段白名单剥离（含顶层 __proto__）
  const withUnknown = base();
  withUnknown.evilField = 'x'; withUnknown.tasks[0].evilField = 'x';
  withUnknown.sessions[0].evilField = 'x'; withUnknown.settings.evilField = 'x';
  withUnknown.subjects[0].evilField = 'x'; withUnknown.timer.evilField = 'x';
  const stripped = normalizeState(clone(withUnknown));
  ok('P1-11 未知字段被剥离', !JSON.stringify(stripped).includes('evilField'));
  const protoTop = JSON.parse(JSON.stringify(base()).slice(0, -1) + ',"__proto__":{"polluted":1}}');
  const strippedProto = normalizeState(protoTop);
  ok('P1-11 顶层 __proto__ 被剥离且不污染',
     !Object.prototype.hasOwnProperty.call(strippedProto, '__proto__') && ({}).polluted === undefined);
  // v5 含未知字段仍可迁移且比对无差异
  const v5u = base(); v5u.schemaVersion = 5; delete v5u.schedules;
  v5u.sessions.forEach(r => { delete r.scheduleId; r.date = todayStr;
    r.startedAt = new Date(Date.now() - 25 * 60000).toISOString(); r.endedAt = new Date().toISOString(); });
  delete v5u.timer.scheduleId;
  v5u.evilField = 'x'; v5u.tasks[0].evilField = 'x';
  try {
    const migU = migrateV5toV6(clone(v5u));
    ok('P1-11 v5 未知字段迁移不误杀', compareMigration(v5u, migU).length === 0
       && validateRawState(migU).ok, JSON.stringify(compareMigration(v5u, migU)));
  } catch (e) { ok('P1-11 v5 未知字段迁移不误杀', false, String(e && e.message || e)); }


  // ===== 第四批 P2-2：功能小 bug =====
  // 1 月历跳月：1/31 下月到 2 月、3/31 上月到 2 月、跨年
  ok('P2-2 1月31日下月到2月', (() => { const d = shiftMonthFirst(new Date(2026, 0, 31), 1);
    return d.getFullYear() === 2026 && d.getMonth() === 1 && d.getDate() === 1; })());
  ok('P2-2 3月31日上月到2月', shiftMonthFirst(new Date(2026, 2, 31), -1).getMonth() === 1);
  ok('P2-2 12月下月跨年', (() => { const d = shiftMonthFirst(new Date(2026, 11, 15), 1);
    return d.getFullYear() === 2027 && d.getMonth() === 0; })());

  // 2 归档任务勾选：数据层拒绝且不改状态，渲染禁用
  const archTask = { id: 'task_arch', name: '归档', content: '', subject: '', subjectId: '',
    priority: '普通', due: '', estimate: 30, done: false, archived: true, completed: null, created: todayStr };
  state.tasks = [archTask];
  const archRes = toggleTaskDone('task_arch');
  ok('P2-2 归档任务勾选被拒绝', !archRes.ok && archTask.done === false && archTask.completed === null);
  ok('P2-2 归档任务勾选按钮禁用', taskHTML(archTask).includes('disabled'));
  archTask.archived = false;
  ok('P2-2 取消归档后可勾选', toggleTaskDone('task_arch').ok && archTask.done === true);
  toggleTaskDone('task_arch');

  // 3 补录时长校验：可小于跨度（休息），不可超过跨度/上限
  ok('P2-2 补录时长等于跨度合法', recordMinutesError(25, 25) === '');
  ok('P2-2 补录时长小于跨度合法', recordMinutesError(20, 25) === '');
  ok('P2-2 补录时长超过跨度被拒绝', recordMinutesError(1440, 25) !== '');
  ok('P2-2 补录时长 0/超上限被拒绝', recordMinutesError(0, 25) !== '' && recordMinutesError(1441, 1440) !== '');

  // 4 关联计划记录改日期自动解绑并重算；同日/未改日期不解绑
  const planTask = { id: 'task_plan', name: '计划任务', content: '', subject: '', subjectId: '',
    priority: '普通', due: '', estimate: 30, done: false, archived: false, completed: null, created: todayStr };
  state.tasks = [planTask];
  state.schedules = [];
  const schRes = createSchedule({ taskId: 'task_plan', date: todayStr, mode: 'flexible', plannedMinutes: 25 });
  const sch = schRes.schedule;
  const linkedRec = { id: 'ses_linked', date: todayStr, minutes: 25, mode: 'pomodoro', taskId: 'task_plan',
    subject: '', subjectId: '', taskName: '计划任务', isManual: false, scheduleId: sch.id,
    startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), createdAt: new Date().toISOString() };
  state.sessions = [linkedRec];
  ok('P2-2 解绑前计划进度计入', scheduleProgress(sch.id) === 25);
  ok('P2-2 同日编辑不解绑', detachScheduleIfDateMoved(linkedRec, todayStr, todayStr) === false
     && linkedRec.scheduleId === sch.id);
  const nextWeek = dateMinus(todayStr, -7);
  ok('P2-2 改到计划日期外自动解绑', detachScheduleIfDateMoved(linkedRec, nextWeek, todayStr) === true
     && linkedRec.scheduleId === '' && scheduleProgress(sch.id) === 0);

  // 5 数值钳制：预计 0 保留、负数归 0、超上限截断、非法归 0
  ok('P2-2 预计时长 0 保留', clampEstimate(0) === 0 && clampEstimate('0') === 0);
  ok('P2-2 预计时长负数/超限/非法钳制',
     clampEstimate(-5) === 0 && clampEstimate(999999) === 100000 && clampEstimate('abc') === 0);

  // 6 排序与今日待办：逾期优先、组内优先级、无截止紧急排在普通未来前、已完成沉底
  const mkTask = (id, due, priority, done) => ({ id, name: id, content: '', subject: '', subjectId: '',
    priority, due, estimate: 30, done: !!done, archived: false, completed: null, created: '2026-01-01' });
  const sortInput = [
    mkTask('future-normal', '2026-12-30', '普通'), mkTask('today-normal', '2026-12-23', '普通'),
    mkTask('overdue-normal', '2026-12-20', '普通'), mkTask('nodue-urgent', '', '紧急'),
    mkTask('today-urgent', '2026-12-23', '紧急'), mkTask('done-overdue', '2026-12-01', '紧急', true),
    mkTask('overdue-urgent', '2026-12-21', '紧急'),
  ];
  const sortedIds = [...sortInput].sort((a, b) => compareTasks(a, b, '2026-12-23')).map(t => t.id);
  ok('P2-2 排序逾期/今日/优先级/完成沉底',
     JSON.stringify(sortedIds) === JSON.stringify(['overdue-urgent', 'overdue-normal', 'today-urgent',
       'today-normal', 'nodue-urgent', 'future-normal', 'done-overdue']), sortedIds.join(','));
  state.tasks = sortInput.map(t => ({ ...t, due: t.due === '2026-12-23' ? todayStr
    : (t.due && t.due < '2026-12-23' ? dateMinus(todayStr, 1) : dateMinus(todayStr, -7)) }));
  renderHome();
  const homeHtml = document.getElementById('homeTasks').innerHTML;
  ok('P2-2 今日待办只含逾期与今日到期',
     homeHtml.includes('overdue-urgent') && homeHtml.includes('today-normal')
     && !homeHtml.includes('future-normal') && !homeHtml.includes('nodue-urgent'));

  // 7 自定义范围反序交换
  const rangeSwap = normalizeCustomRange('2026-12-23', '2026-12-01');
  ok('P2-2 自定义范围反序自动交换', rangeSwap.swapped && rangeSwap.start === '2026-12-01' && rangeSwap.end === '2026-12-23');
  ok('P2-2 自定义范围正序不交换', !normalizeCustomRange('2026-12-01', '2026-12-23').swapped);

  // 10 PNG 长科目名截断（measureText 按字符宽 stub）
  const fakeCtx = { measureText: t => ({ width: String(t).length * 10 }) };
  ok('P2-2 PNG 长科目名截断', truncateCanvasText(fakeCtx, '高等数学强化冲刺班', 50) === '高等数学…');
  ok('P2-2 PNG 短科目名不截断', truncateCanvasText(fakeCtx, '政治', 50) === '政治');


  // ===== 第五批 P1-7：跨午夜实际分配与次数口径 =====
  {
    const d1 = '2026-12-23', d2 = '2026-12-24', d3 = '2026-12-25';
    const at = (day, h, mi) => new Date(day + 'T00:00:00').getTime() + (h * 60 + mi) * 60000;
    // 23:50 开始、23:55 暂停、次日 00:10 恢复、00:30 完成：实际 5 / 20
    state.sessions = [];
    state.timer = freshTimer(false);
    Object.assign(state.timer, { mode: 'pomodoro', phase: 'focus', running: true,
      sessionStartAt: at(d1, 23, 50), startedAt: at(d1, 23, 50),
      remaining: 1500, planned: 1500, elapsed: 0, daySeconds: {} });
    accumulateRunSegment(state.timer, at(d1, 23, 55)); // 暂停累计第一段
    state.timer.running = true;
    state.timer.startedAt = at(d2, 0, 10);
    state.timer.remaining = 1200;
    refreshDiskBaseline();
    finishTimer(false, { endAtMs: at(d2, 0, 30), secs: 1500, recovered: true });
    const rec = state.sessions[state.sessions.length - 1];
    ok('P1-7 结算写入 daySeconds 实际分配', rec && rec.daySeconds
       && rec.daySeconds[d1] === 300 && rec.daySeconds[d2] === 1200,
       JSON.stringify(rec && rec.daySeconds));
    const segs = splitSessionByDay(rec);
    ok('P1-7 跨午夜精确分配 5/20', segs.length === 2
       && segs[0].date === d1 && segs[0].minutes === 5
       && segs[1].date === d2 && segs[1].minutes === 20, JSON.stringify(segs));
    ok('P1-7 含 daySeconds 记录通过原始校验', validateRawState((() => {
      const st = base(); st.sessions = [clone(rec)]; return st; })()).ok);

    // 暂停跨整天：中间日无分段、0 分钟；多次暂停累计；恰好午夜结束不产生次日分段
    const map = {};
    addRunSegment(map, at(d1, 23, 50), at(d1, 23, 55));
    addRunSegment(map, at(d3, 0, 10), at(d3, 0, 30));
    const crossDay = { ...clone(rec), date: d3, daySeconds: map,
      startedAt: new Date(at(d1, 23, 50)).toISOString(),
      endedAt: new Date(at(d3, 0, 30)).toISOString() };
    ok('P1-7 暂停跨整天中间日 0 分钟', sessionMinutesOnDate(crossDay, d2) === 0
       && splitSessionByDay(crossDay).every(seg => seg.date !== d2));
    const midMap = {};
    addRunSegment(midMap, at(d1, 23, 50), at(d2, 0, 0));
    ok('P1-7 恰好午夜结束只记前日', midMap[d1] === 600 && !(d2 in midMap));

    // 旧记录无 daySeconds：保持墙钟比例回退（40 分钟跨度记 25 分钟 ≈ 6/19）
    const legacyRec = { ...clone(rec) }; delete legacyRec.daySeconds;
    const legacySegs = splitSessionByDay(legacyRec);
    ok('P1-7 旧记录比例回退不变', legacySegs.length === 2
       && legacySegs[0].minutes === 6 && legacySegs[1].minutes === 19,
       JSON.stringify(legacySegs));

    // 导入校验：合法通过，非法日期/__proto__/负数/总和不一致拒绝
    let imp = base(); imp.sessions[0].daySeconds = { '2026-12-23': 1500 };
    ok('P1-7 导入合法 daySeconds 通过', validateRawState(imp).ok,
       JSON.stringify(validateRawState(imp).errors));
    imp = base(); imp.sessions[0].daySeconds = JSON.parse('{"__proto__":1500}');
    ok('P1-7 导入 __proto__ 键被拒绝', !validateRawState(imp).ok);
    imp = base(); imp.sessions[0].daySeconds = { '2026-02-30': 1500 };
    ok('P1-7 导入非法日期键被拒绝', !validateRawState(imp).ok);
    imp = base(); imp.sessions[0].daySeconds = { '2026-12-23': -5, '2026-12-24': 1505 };
    ok('P1-7 导入负秒数被拒绝', !validateRawState(imp).ok);
    imp = base(); imp.sessions[0].daySeconds = { '2026-12-23': 600 };
    ok('P1-7 导入总和与 minutes 不一致被拒绝', !validateRawState(imp).ok);
    imp = base(); imp.timer.daySeconds = { 'bad': 10 };
    ok('P1-7 timer 非法 daySeconds 被拒绝', !validateRawState(imp).ok);
    imp = base(); imp.timer.daySeconds = null;
    ok('P1-7 timer daySeconds null（旧轮次未知）合法', validateRawState(imp).ok);

    // 补录/编辑：时长=跨度精确重算，小于跨度清除不留矛盾分段
    const manualExact = manualDaySeconds(at(d1, 23, 50), at(d2, 0, 15), 25);
    ok('P1-7 补录跨午夜精确拆分', manualExact && manualExact[d1] === 600 && manualExact[d2] === 900);
    ok('P1-7 补录时长小于跨度不写分配', manualDaySeconds(at(d1, 23, 50), at(d2, 0, 15), 20) === undefined);
    // 编辑日期用过去两天：未来补录已被 P2-5 拦截，不能再用今天深夜的未来时刻
    const e1 = dateMinus(today(), 2), e2 = dateMinus(today(), 1);
    const editRec = { id: 'ses_edit', date: e2, minutes: 25, mode: 'pomodoro', taskId: '',
      subject: '', subjectId: '', taskName: '自由专注', isManual: false,
      createdAt: new Date().toISOString(), scheduleId: '',
      startedAt: new Date(at(e1, 23, 50)).toISOString(),
      endedAt: new Date(at(e2, 0, 15)).toISOString(),
      daySeconds: { [e1]: 300, [e2]: 1200 } };
    state.sessions = [editRec];
    document.getElementById('recEditId').value = 'ses_edit';
    document.getElementById('recDate').value = e1;
    document.getElementById('recStartTime').value = '23:50';
    document.getElementById('recEndTime').value = '00:30';
    document.getElementById('recMinutes').value = '20'; // 小于 40 分钟跨度
    document.getElementById('recMode').value = 'pomodoro';
    document.getElementById('recSubject').value = '';
    document.getElementById('recTaskName').value = '自由专注';
    refreshDiskBaseline();
    document.getElementById('recordForm').onsubmit({ preventDefault() {} });
    ok('P1-7 编辑改时长后清除矛盾 daySeconds', editRec.minutes === 20 && !('daySeconds' in editRec),
       JSON.stringify(editRec.daySeconds));

    // 次数口径三处一致：跨午夜番茄在触及的两天各计 1 次（首页/计时页/统计共用 helper）
    const yest = dateMinus(today(), 1);
    state.sessions = [{ id: 'ses_cross', date: today(), minutes: 25, mode: 'pomodoro',
      taskId: '', subject: '', subjectId: '', taskName: '自由专注', isManual: false,
      createdAt: new Date().toISOString(), scheduleId: '',
      startedAt: new Date(at(yest, 23, 50)).toISOString(),
      endedAt: new Date(at(today(), 0, 30)).toISOString(),
      daySeconds: { [yest]: 300, [today()]: 1200 } }];
    ok('P1-7 番茄次数触及日口径', pomodoroCountInRange(yest, yest) === 1
       && pomodoroCountInRange(today(), today()) === 1
       && pomodoroCountInRange(yest, today()) === 1);
    renderHome();
    ok('P1-7 首页今日番茄含跨午夜记录',
       document.getElementById('homeMetrics').innerHTML.includes('1 个'));
    renderTimer();
    ok('P1-7 计时页今日番茄与首页一致',
       document.getElementById('timerToday').textContent === '1 个番茄');
    ok('P1-7 统计周报使用同一计数 helper',
       pomodoroCountInRange(weekStart(today()), weekEnd(today())) >= 1);
  }

  // ===== 第三批 P1-12：备份占用 / 删除 / 全部清空 =====
  localStorage.setItem(PRE_IMPORT_BACKUP_KEY, 'abc');
  localStorage.setItem(IMPORT_SOURCE_BACKUP_KEY, 'abcd');
  localStorage.setItem(MIGRATE_BACKUP_PREFIX + '20260101-000000000', 'xy');
  localStorage.setItem(RESCUE_KEY_PREFIX + '1', 'z');
  localStorage.setItem(TXN_STATE_KEY, '{}');
  localStorage.setItem('other_app_key', 'keep');
  const entries = listBackupEntries();
  ok('P1-12 备份列表含五类备份', entries.length === 5, JSON.stringify(entries));
  ok('P1-12 备份占用字符数正确',
     entries.find(e => e.key === IMPORT_SOURCE_BACKUP_KEY).chars === 4);
  ok('P1-12 占用格式化', formatStorageSize(512) === '1.0 KB');
  ok('P1-12 删除单份备份', deleteBackupKey(IMPORT_SOURCE_BACKUP_KEY) === true
     && localStorage.getItem(IMPORT_SOURCE_BACKUP_KEY) === null);
  ok('P1-12 主数据不能经备份删除入口删除', deleteBackupKey(KEY) === false);
  ok('P1-12 非备份键不能删除', deleteBackupKey('other_app_key') === false
     && localStorage.getItem('other_app_key') === 'keep');
  renderBackupList();
  // P2-5 起事务开始拒绝既有标记：后续导入测试前先清掉这条模拟标记
  localStorage.removeItem(TXN_STATE_KEY);
  ok('P1-12 备份列表渲染含删除按钮',
     document.getElementById('backupList').innerHTML.includes('data-del-backup'));

  // 导入源备份大小上限：超限不另存，小文件正常存
  const bigSrc = commitStateTransaction(base(), { sourceText: 'x'.repeat(IMPORT_SOURCE_BACKUP_MAX_CHARS + 1) });
  ok('P1-12 超大导入源不另存备份', !!(bigSrc && bigSrc.ok)
     && localStorage.getItem(IMPORT_SOURCE_BACKUP_KEY) === null);
  const smallSrc = commitStateTransaction(base(), { sourceText: '{"small":true}' });
  ok('P1-12 小导入源正常备份', !!(smallSrc && smallSrc.ok)
     && localStorage.getItem(IMPORT_SOURCE_BACKUP_KEY) === '{"small":true}');

  // ===== P2-4 可访问性与跨午夜刷新 =====
  {
    ok('P2-4 toast 重要消息 assertive', toastLiveLevel('保存失败，请重试') === 'assertive'
      && toastLiveLevel('检测到其他标签页修改了数据；本页保存已暂停') === 'assertive');
    ok('P2-4 toast 普通消息 polite', toastLiveLevel('任务已保存') === 'polite');

    // 弹窗：打开移焦、Tab 陷阱、Esc 关闭、焦点恢复
    const trigger = document.createElement('button'); trigger._doc = document;
    const modal = document.getElementById('recordModal');
    const mBtn1 = document.createElement('button'); mBtn1._doc = document; mBtn1.style = {};
    const mBtn2 = document.createElement('button'); mBtn2._doc = document; mBtn2.style = {};
    const recSubjectEl = document.getElementById('recSubject'); recSubjectEl.style = {};
    modal.querySelectorAll = () => [recSubjectEl, mBtn1, mBtn2];
    document.activeElement = trigger;
    openModal('recordModal', 'recSubject');
    ok('P2-4 弹窗打开加 open 且焦点移入首字段',
      modal.classList.contains('open') && document.activeElement === recSubjectEl);
    const kd = __listeners.keydown[__listeners.keydown.length - 1];
    document.activeElement = mBtn2;
    let prevented = false;
    kd({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
    ok('P2-4 Tab 在末尾陷阱回首个', prevented && document.activeElement === recSubjectEl);
    kd({ key: 'Tab', shiftKey: true, preventDefault: () => {} });
    ok('P2-4 Shift+Tab 在首个陷阱到末尾', document.activeElement === mBtn2);
    kd({ key: 'Escape', preventDefault: () => {} });
    ok('P2-4 Esc 关闭弹窗且焦点恢复触发元素',
      !modal.classList.contains('open') && document.activeElement === trigger);

    // 切换按钮 aria-pressed 同步
    const origQSA = document.querySelectorAll;
    const mkBtn = (key, val) => { const b = document.createElement('button');
      b.dataset = { [key]: val }; return b; };
    const modeBtns = [mkBtn('mode', 'pomodoro'), mkBtn('mode', 'countdown')];
    document.querySelectorAll = sel => (sel === '[data-mode]' ? modeBtns : []);
    syncPressedButtons('[data-mode]', 'mode', 'countdown');
    ok('P2-4 模式按钮 aria-pressed 与 active 同步',
      modeBtns[0].getAttribute('aria-pressed') === 'false' && !modeBtns[0].classList.contains('active')
      && modeBtns[1].getAttribute('aria-pressed') === 'true' && modeBtns[1].classList.contains('active'));

    // 导航 aria-current 同步
    const navBtns = [mkBtn('page', 'home'), mkBtn('page', 'stats')];
    document.querySelectorAll = sel => (sel === '[data-page]' ? navBtns : []);
    const savedPage2 = currentPage;
    showPage('stats');
    ok('P2-4 导航 aria-current 只在当前页',
      navBtns[0].getAttribute('aria-current') === null
      && navBtns[1].getAttribute('aria-current') === 'page'
      && navBtns[1].classList.contains('active'));
    document.querySelectorAll = origQSA;
    currentPage = savedPage2;

    // 按钮 aria-label 带名称上下文且转义
    const evilTask = { id: 'task_a11y', name: '高数<刷题>', content: '内容', subject: '高等数学',
      subjectId: 'subj_math', priority: '普通', due: today(), estimate: 30, done: false, archived: false };
    const th = taskHTML(evilTask);
    ok('P2-4 勾选按钮 aria-label 含任务名且转义',
      th.includes('标记完成任务「高数&lt;刷题&gt;」') && !th.includes('高数<刷题>'));
    ok('P2-4 展开按钮 aria-label 含任务名', th.includes('展开任务「高数&lt;刷题&gt;」内容'));
    state.tasks.push(evilTask);
    renderTasks();
    const taskListHtml = document.getElementById('taskList').innerHTML;
    ok('P2-4 任务操作按钮 aria-label 含任务名',
      taskListHtml.includes('编辑任务「高数&lt;刷题&gt;」')
      && taskListHtml.includes('删除任务「高数&lt;刷题&gt;」')
      && taskListHtml.includes('归档任务「高数&lt;刷题&gt;」'));
    state.tasks = state.tasks.filter(t => t.id !== 'task_a11y');

    renderSettings();
    const subjHtml = document.getElementById('subjectMgrList').innerHTML;
    ok('P2-4 科目按钮 aria-label 含科目名',
      subjHtml.includes('重命名科目「') && subjHtml.includes('修改科目「'));

    // 图表文本替代
    drawBars('homeChart', [{ label: '1/1', minutes: 30 }, { label: '1/2', minutes: 60 }], false);
    const homeLabel = document.getElementById('homeChart').getAttribute('aria-label') || '';
    ok('P2-4 柱状图 aria-label 含总量与逐项',
      document.getElementById('homeChart').getAttribute('role') === 'img'
      && homeLabel.includes('共 1小时30分钟') && homeLabel.includes('1/2 1小时'), homeLabel);
    drawSubjectPie('subjectPieCanvas', [{ name: '高等数学', minutes: 30, color: '#f00' }], 30);
    const pieLabel = document.getElementById('subjectPieCanvas').getAttribute('aria-label') || '';
    ok('P2-4 饼图 aria-label 含科目占比', pieLabel.includes('高等数学') && pieLabel.includes('100.0%'), pieLabel);

    const recA11y = { id: 'ses_a11y', date: today(), minutes: 25, mode: 'pomodoro',
      subject: '高等数学', subjectId: 'subj_math', taskId: '', taskName: '刷题', scheduleId: '',
      startedAt: new Date().toISOString(), endedAt: new Date(Date.now() + 25 * 60000).toISOString() };
    state.sessions.push(recA11y);
    statsState.selectedDate = today(); statsFollowToday = true;
    renderStats();
    const recHtml = document.getElementById('statsRecordList').innerHTML;
    ok('P2-4 记录按钮 aria-label 含任务/科目/日期',
      recHtml.includes('编辑专注记录「刷题 · 高等数学 · ' + today())
      && recHtml.includes('删除专注记录「刷题'));
    const heatEl = document.getElementById('heatmap');
    ok('P2-4 热力图 aria-label 与隐藏摘要',
      (heatEl.getAttribute('aria-label') || '').includes('学习活跃度热力图')
      && document.getElementById('heatmapSummary').textContent.includes('最近 12 周')
      && heatEl.innerHTML.includes('aria-hidden="true"'));
    state.sessions = state.sessions.filter(r => r.id !== 'ses_a11y');
    invalidateSessionIndex();

    // 跨午夜：跟随视图推进（含跨月）
    statsFollowToday = true; customFollowToday = true;
    chartFollowMonth = true; calFollowMonth = true; calFollowToday = true;
    statsState.selectedDate = '2026-12-31';
    statsState.customStart = '2026-12-25'; statsState.customEnd = '2026-12-31';
    statsState.chartMonth = new Date(2026, 11, 1);
    calMonth = new Date(2026, 11, 1);
    calSelectedDate = '2026-12-31';
    ok('P2-4 跨午夜 handleDateChange 执行', handleDateChange('2026-12-31', '2027-01-01') === true);
    ok('P2-4 跟随今天的统计日期推进', statsState.selectedDate === '2027-01-01');
    ok('P2-4 自定义范围整体平移',
      statsState.customStart === '2026-12-26' && statsState.customEnd === '2027-01-01');
    ok('P2-4 跟随本月的图表/日历月份推进',
      statsState.chartMonth.getFullYear() === 2027 && statsState.chartMonth.getMonth() === 0
      && calMonth.getFullYear() === 2027 && calMonth.getMonth() === 0);
    ok('P2-4 跟随今天的日历选中日推进', calSelectedDate === '2027-01-01');

    // 跨午夜：手动历史日期不跳走
    statsFollowToday = false; customFollowToday = false;
    chartFollowMonth = false; calFollowMonth = false; calFollowToday = false;
    statsState.selectedDate = '2026-12-20';
    statsState.customStart = '2026-12-01'; statsState.customEnd = '2026-12-07';
    statsState.chartMonth = new Date(2026, 10, 1);
    calMonth = new Date(2026, 10, 1);
    calSelectedDate = '2026-12-20';
    handleDateChange('2027-01-01', '2027-01-02');
    ok('P2-4 手动历史日期跨午夜不跳走',
      statsState.selectedDate === '2026-12-20'
      && statsState.customEnd === '2026-12-07'
      && statsState.chartMonth.getMonth() === 10
      && calMonth.getMonth() === 10
      && calSelectedDate === '2026-12-20');
    // 恢复跟随状态，避免影响后续
    statsFollowToday = true; customFollowToday = true;
    chartFollowMonth = true; calFollowMonth = true;
    statsState.selectedDate = today();
    statsState.customStart = dateMinus(today(), 6); statsState.customEnd = today();
    statsState.chartMonth = new Date(); calMonth = new Date();
  }


  // ===== P2-3 性能：统计索引 / 只渲染当前页 / tick 轻量 / 背景缓存 / resize 防抖 =====
  {
    const savedSessions = state.sessions;
    const savedTimer = state.timer;
    const savedPage = currentPage;
    const mkSes = (id, date, minutes, start, end, extra) => Object.assign({
      id, date, minutes, mode: 'pomodoro', taskId: '', subject: '数学', subjectId: '',
      taskName: '数学', isManual: false, createdAt: start, scheduleId: '',
      startedAt: start, endedAt: end
    }, extra || {});
    state.sessions = [
      mkSes('ses_a', '2026-12-20', 25, '2026-12-20T09:00:00', '2026-12-20T09:25:00'),
      // 跨午夜精确分配 5/20
      mkSes('ses_b', '2026-12-22', 25, '2026-12-21T23:50:00', '2026-12-22T00:30:00',
        { daySeconds: { '2026-12-21': 300, '2026-12-22': 1200 } }),
      // 旧记录无 daySeconds：墙钟比例回退
      mkSes('ses_c', '2026-12-22', 25, '2026-12-21T23:50:00', '2026-12-22T00:30:00'),
      mkSes('ses_d', '2026-12-22', 50, '2026-12-22T14:00:00', '2026-12-22T14:50:00',
        { mode: 'countdown' }),
    ];
    invalidateSessionIndex();
    const oldMins = d => state.sessions.reduce((a, s) =>
      a + splitSessionByDay(s).filter(g => g.date === d).reduce((x, g) => x + g.minutes, 0), 0);
    const probeDates = ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23'];
    ok('P2-3 索引 minsOnDate 与旧算法一致（含跨午夜/daySeconds）',
      probeDates.every(d => Math.abs(minsOnDate(d) - oldMins(d)) < 1e-9),
      probeDates.map(d => d + '=' + minsOnDate(d) + '/' + oldMins(d)).join(' '));
    ok('P2-3 索引 segmentsInRange 顺序与总量不变',
      segmentsInRange('2026-12-21', '2026-12-22').map(g => g.session.id).join(',')
        === 'ses_b,ses_b,ses_c,ses_c,ses_d');
    ok('P2-3 索引 sessionsTouchingRange/pomodoro 计数不变',
      sessionsTouchingRange('2026-12-21', '2026-12-21').map(s => s.id).join(',') === 'ses_b,ses_c'
      && pomodoroCountInRange('2026-12-22', '2026-12-22') === 2);
    ok('P2-3 索引复用同一对象', getSegmentIndex() === getSegmentIndex());

    // 索引失效：push（长度变）/ 删除（换数组）/ 原地编辑+保存 / 导入事务
    const before22 = minsOnDate('2026-12-22');
    state.sessions.push(mkSes('ses_e', '2026-12-22', 10, '2026-12-22T20:00:00', '2026-12-22T20:10:00'));
    ok('P2-3 新增记录后索引失效', minsOnDate('2026-12-22') === before22 + 10);
    state.sessions = state.sessions.filter(s => s.id !== 'ses_e');
    ok('P2-3 删除记录后索引失效', minsOnDate('2026-12-22') === before22);
    state.sessions[0].minutes = 35; // 原地编辑，同引用同长度
    ok('P2-3 原地编辑保存后索引失效', saveQuiet() === true && minsOnDate('2026-12-20') === 35);
    state.sessions[0].minutes = 25; saveQuiet();
    const idxBefore = getSegmentIndex();
    state.timer = freshTimer(false); saveQuiet(); // 与 sessions 无关的保存
    ok('P2-3 无关保存不重建索引', getSegmentIndex() === idxBefore);
    const imp = base();
    imp.sessions = [mkSes('ses_imp', '2026-12-19', 40, '2026-12-19T09:00:00', '2026-12-19T09:40:00')];
    const impRes = commitStateTransaction(imp, {});
    ok('P2-3 导入后索引失效', !!(impRes && impRes.ok) && minsOnDate('2026-12-19') === 40
      && minsOnDate('2026-12-22') === 0);

    // 只渲染当前页 + 切页渲染目标页
    const counts = { home: 0, timer: 0, tasks: 0, stats: 0, calendar: 0, settings: 0 };
    const origRenders = { renderHome, renderTimer, renderTasks, renderStats, renderCalendar, renderSettings };
    renderHome = () => counts.home++;
    renderTimer = () => counts.timer++;
    renderTasks = () => counts.tasks++;
    renderStats = () => counts.stats++;
    renderCalendar = () => counts.calendar++;
    renderSettings = () => counts.settings++;
    currentPage = 'tasks';
    renderAll();
    ok('P2-3 renderAll 只渲染当前页',
      counts.tasks === 1 && counts.home === 0 && counts.timer === 0
      && counts.stats === 0 && counts.calendar === 0 && counts.settings === 0,
      JSON.stringify(counts));
    showPage('home');
    ok('P2-3 切页渲染目标页', counts.home === 1 && currentPage === 'home');
    renderHome = origRenders.renderHome; renderTimer = origRenders.renderTimer;
    renderTasks = origRenders.renderTasks; renderStats = origRenders.renderStats;
    renderCalendar = origRenders.renderCalendar; renderSettings = origRenders.renderSettings;

    // tick 轻量：运行中不做今日统计；暂停时不重绘计时页
    state.sessions = savedSessions; invalidateSessionIndex();
    state.timer = freshTimer(false);
    state.timer.running = true;
    state.timer.startedAt = Date.now();
    state.timer.remaining = 1500; state.timer.planned = 1500;
    currentPage = 'timer';
    let statCalls = 0;
    const origMinsOnDate = minsOnDate, origPomo = pomodoroCountInRange;
    minsOnDate = d => { statCalls++; return origMinsOnDate(d); };
    pomodoroCountInRange = (a, b) => { statCalls++; return origPomo(a, b); };
    tick();
    ok('P2-3 tick 运行中不全量统计今日分钟', statCalls === 0, 'calls=' + statCalls);
    minsOnDate = origMinsOnDate; pomodoroCountInRange = origPomo;
    let timerRenders = 0;
    const origRenderTimer2 = renderTimer;
    renderTimer = () => timerRenders++;
    state.timer.running = false;
    tick();
    ok('P2-3 tick 暂停/空闲不重绘计时页', timerRenders === 0);
    renderTimer = origRenderTimer2;

    // 背景缓存：同背景重复 apply 不再探针；已验证背景切回不再探针
    let imgCount = 0, lastProbe = null;
    const OrigImage = Image;
    Image = class { constructor() { imgCount++; lastProbe = this; } };
    const savedBg = state.settings.bg;
    _verifiedBgKeys.clear(); _appliedBgKey = null;
    state.settings.bg = 'morning_study';
    applyBackground(); applyBackground(); applyBackground();
    ok('P2-3 背景未变不重复探针', imgCount === 1, 'img=' + imgCount);
    if (lastProbe && lastProbe.onload) lastProbe.onload();
    state.settings.bg = 'solid'; applyBackground();
    state.settings.bg = 'morning_study'; applyBackground();
    ok('P2-3 已验证背景切回不探针', imgCount === 1, 'img=' + imgCount);
    Image = OrigImage;
    state.settings.bg = savedBg; _appliedBgKey = null; applyBackground();

    // resize 防抖：连发 3 次只重绘一次（异步断言，见文件末尾汇总前 await）
    let barDraws = 0;
    const origDrawBars = drawBars;
    drawBars = id => { if (id === 'homeChart') barDraws++; };
    currentPage = 'home';
    scheduleResizeRender(); scheduleResizeRender(); scheduleResizeRender();
    __resizePromise = new Promise(resolve => setTimeout(() => {
      drawBars = origDrawBars;
      resolve(barDraws);
    }, 260));

    // 合成基准：5000 条 sessions，旧算法（115 个日期逐个全量拆分）vs 索引
    const bench = [];
    const baseMs = new Date(2024, 0, 1, 9, 0, 0).getTime();
    for (let i = 0; i < 5000; i++) {
      const start = new Date(baseMs + (i % 700) * 86400000 + (i % 8) * 3600000);
      const end = new Date(start.getTime() + 25 * 60000);
      bench.push(mkSes('ses_bench_' + i, localDateStr(end), 25,
        start.toISOString(), end.toISOString()));
    }
    state.sessions = bench;
    const benchDates = Array.from({ length: 115 }, (_, i) =>
      localDateStr(new Date(baseMs + i * 6 * 86400000)));
    const tOld0 = Date.now();
    let oldSum = 0;
    benchDates.forEach(d => { oldSum += bench.reduce((a, s) =>
      a + splitSessionByDay(s).filter(g => g.date === d).reduce((x, g) => x + g.minutes, 0), 0); });
    const oldMs = Date.now() - tOld0;
    invalidateSessionIndex();
    const tNew0 = Date.now();
    const tFp0 = Date.now(); sessionsFingerprint(bench); const fpMs = Date.now() - tFp0;
    getSegmentIndex();
    const buildMs = Date.now() - tNew0;
    let newSum = 0;
    benchDates.forEach(d => { newSum += minsOnDate(d); });
    const newMs = Date.now() - tNew0;
    const tStats0 = Date.now();
    renderStats();
    const statsMs = Date.now() - tStats0;
    console.log('BENCH 5000 sessions: 旧算法115日期=' + oldMs + 'ms 指纹=' + fpMs + 'ms 索引构建=' + buildMs + 'ms 构建+115查询=' + newMs + 'ms renderStats(热索引)=' + statsMs + 'ms');
    ok('P2-3 基准结果一致且索引显著更快',
      Math.abs(oldSum - newSum) < 1e-6 && newMs < oldMs,
      'old=' + oldMs + 'ms new=' + newMs + 'ms sum=' + oldSum + '/' + newSum);

    state.sessions = savedSessions;
    state.timer = savedTimer;
    currentPage = savedPage;
    invalidateSessionIndex();
  }



  // ===== 第八批 P2-5：数据安全细节 =====
  {
    // 1) 既有事务标记：导入拒绝且不覆盖标记/主数据/导入前备份
    refreshDiskBaseline();
    saveQuiet();
    const mainBefore = localStorage.getItem(KEY);
    localStorage.setItem(PRE_IMPORT_BACKUP_KEY, 'pre-existing-backup');
    const markerRaw = JSON.stringify({ txnId: 'txn_other', phase: 'writing',
      prevHash: 'x', prevLen: 1, nextHash: 'y', nextLen: 2 });
    localStorage.setItem(TXN_STATE_KEY, markerRaw);
    const markerRes = commitStateTransaction(base(), {});
    ok('P2-5 既有事务标记时导入被拒绝', !!(markerRes && !markerRes.ok && markerRes.markerExists),
       JSON.stringify(markerRes));
    ok('P2-5 拒绝导入不覆盖标记与主数据',
      localStorage.getItem(TXN_STATE_KEY) === markerRaw
      && localStorage.getItem(KEY) === mainBefore
      && localStorage.getItem(PRE_IMPORT_BACKUP_KEY) === 'pre-existing-backup');
    localStorage.removeItem(TXN_STATE_KEY);
    // 保护态旧快照 previousRaw 被忽略：导入前备份必须是磁盘实际值
    const diskNow = localStorage.getItem(KEY);
    const prevRes = commitStateTransaction(base(), { previousRaw: 'stale-loadFailure-raw' });
    ok('P2-5 导入前备份为磁盘实际值而非旧快照',
      !!(prevRes && prevRes.ok) && localStorage.getItem(PRE_IMPORT_BACKUP_KEY) === diskNow);

    // 2) audit/revisions 超过 200 拒绝（不再静默 slice 截断）
    const mkAudit = n => Array.from({ length: n }, () => ({
      at: new Date().toISOString(), type: 'created', actor: 'user', detail: {} }));
    let auditState = base();
    auditState.schedules = [{ id: 'sch_1', audit: mkAudit(AUDIT_MAX + 1), revisions: [] }];
    ok('P2-5 audit 超过上限被拒绝',
      validateRawState(auditState).errors.some(e => e.includes('audit') && e.includes('上限')),
      JSON.stringify(validateRawState(auditState).errors.slice(0, 3)));
    auditState = base();
    auditState.schedules = [{ id: 'sch_1', audit: mkAudit(AUDIT_MAX), revisions: mkAudit(AUDIT_MAX + 1) }];
    ok('P2-5 revisions 超过上限被拒绝',
      validateRawState(auditState).errors.some(e => e.includes('revisions') && e.includes('上限')));
    auditState = base();
    auditState.schedules = [{ id: 'sch_1', audit: mkAudit(AUDIT_MAX), revisions: [] }];
    ok('P2-5 audit 恰好上限不报上限错误',
      !validateRawState(auditState).errors.some(e => e.includes('上限')));

    // 2b) v5 畸形字段不被默认值吞掉；合法 v5 不误杀
    const mkV5 = () => { const v = base(); v.schemaVersion = 5; delete v.schedules;
      v.sessions.forEach(r => delete r.scheduleId); delete v.timer.scheduleId; return v; };
    ok('P2-5 合法 v5 通过原始校验', validateV5RawState(mkV5()).ok,
       JSON.stringify(validateV5RawState(mkV5()).errors));
    let badV5 = mkV5(); badV5.tasks[0].name = 123;
    ok('P2-5 v5 任务 name 非字符串被拒绝', !validateV5RawState(badV5).ok);
    badV5 = mkV5(); badV5.tasks[0].done = 'yes';
    ok('P2-5 v5 done 非布尔被拒绝且迁移抛错', !validateV5RawState(badV5).ok
      && (() => { try { migrateV5toV6(clone(badV5)); return false; } catch (_) { return true; } })());
    badV5 = mkV5(); badV5.sessions[0].minutes = '25';
    ok('P2-5 v5 minutes 非数字被拒绝', !validateV5RawState(badV5).ok);
    badV5 = mkV5(); badV5.settings.focus = '25';
    ok('P2-5 v5 settings 类型错误被拒绝', !validateV5RawState(badV5).ok);
    badV5 = mkV5(); badV5.subjects[0].name = 42;
    ok('P2-5 v5 科目 name 非字符串被拒绝', !validateV5RawState(badV5).ok);
    const cmpOld = mkV5(); cmpOld.tasks[0].done = 'yes';
    const cmpNext = normalizeState(clone(base()));
    ok('P2-5 迁移比对报告类型改写',
      compareMigration(cmpOld, cmpNext).some(d => d.includes('done') && d.includes('类型')));

    // 3) 救援副本按内容去重：同内容反复创建不新建、不挤掉其他内容
    storageKeysSafe().filter(k => k.indexOf(RESCUE_KEY_PREFIX) === 0)
      .forEach(k => localStorage.removeItem(k));
    createRescueCopy('rescue-A'); createRescueCopy('rescue-A'); createRescueCopy('rescue-A');
    let rescueVals = storageKeysSafe().filter(k => k.indexOf(RESCUE_KEY_PREFIX) === 0)
      .map(k => localStorage.getItem(k));
    ok('P2-5 同内容救援副本只留一份', rescueVals.length === 1 && rescueVals[0] === 'rescue-A',
       JSON.stringify(rescueVals));
    createRescueCopy('rescue-B'); createRescueCopy('rescue-C'); createRescueCopy('rescue-A');
    rescueVals = storageKeysSafe().filter(k => k.indexOf(RESCUE_KEY_PREFIX) === 0)
      .map(k => localStorage.getItem(k)).sort();
    ok('P2-5 重复内容不挤掉其他救援副本',
      JSON.stringify(rescueVals) === JSON.stringify(['rescue-A', 'rescue-B', 'rescue-C']),
      JSON.stringify(rescueVals));
    ok('P2-5 内容哈希区分不同内容', contentHash('rescue-A') !== contentHash('rescue-B'));

    // 3b) 主数据为空但有备份：提示恢复（不进保护态）
    const mainSaved = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
    localStorage.setItem(PRE_IMPORT_BACKUP_KEY, mainSaved || '{}');
    const emptyLoaded = load();
    ok('P2-5 主数据为空但有备份时提示恢复',
      emptyMainBackupCount >= 1 && loadFailure === null
      && migrationReport.warnings.some(w => w.includes('本地备份')),
      'count=' + emptyMainBackupCount);
    if (mainSaved) localStorage.setItem(KEY, mainSaved);
    emptyMainBackupCount = 0;
    refreshDiskBaseline();

    // 4) safe storage：读抛错时界面刷新不中断
    const realGet = localStorage.getItem;
    localStorage.getItem = () => { throw new Error('denied'); };
    let safeThrew = false;
    try { refreshPreImportRestoreButton(); } catch (_) { safeThrew = true; }
    const safeVal = storageGetSafe(KEY);
    localStorage.getItem = realGet;
    ok('P2-5 存储读抛错不中断初始化刷新', !safeThrew && safeVal === null);
    storageUnavailable = false;

    // 5) 保护态禁用普通导出 + 导入确认摘要 + 下载延迟回收
    loadFailure = { raw: '{}', diskRaw: '{}', message: 'test', kind: 'corrupt', reason: 'data-corrupt' };
    refreshRescueBanner();
    ok('P2-5 保护态导出按钮禁用', document.getElementById('exportData').disabled === true);
    let objectUrls = 0;
    const realCreate = URL.createObjectURL;
    URL.createObjectURL = () => { objectUrls++; return 'blob:x'; };
    document.getElementById('exportData').onclick();
    URL.createObjectURL = realCreate;
    ok('P2-5 保护态导出被拦截不生成空备份', objectUrls === 0);
    loadFailure = null;
    refreshRescueBanner();
    ok('P2-5 解除保护态后导出按钮恢复', document.getElementById('exportData').disabled === false);
    const summary = describeImportData(base(), 2048);
    ok('P2-5 导入确认摘要含版本计数最新记录大小',
      summary.includes('v6') && summary.includes('1 个任务') && summary.includes('1 条专注记录')
      && summary.includes('最新记录') && summary.includes('KB'), summary);
    ok('P2-5 下载延迟回收 object URL',
      downloadBlob.toString().includes('setTimeout') && downloadBlob.toString().includes('1000'));

    // 6) uid 唯一性与引用完整性
    const uidSet = new Set(Array.from({ length: 1000 }, () => uid('task')));
    ok('P2-5 uid 千次生成无重复且字符安全',
      uidSet.size === 1000 && [...uidSet].every(id => isSafeId(id)));
    let refState = base();
    refState.subjects.push({ ...clone(refState.subjects[0]), id: 'subj_dup' });
    ok('P2-5 科目重名导入被拒绝',
      validateRawState(refState).errors.some(e => e.includes('科目名称重复')));
    refState = base(); refState.tasks[0].subjectId = 'subj_missing';
    ok('P2-5 任务 subjectId 悬空被拒绝', !validateRawState(refState).ok);
    refState = base(); refState.sessions[0].subjectId = 'subj_missing';
    ok('P2-5 记录 subjectId 悬空被拒绝', !validateRawState(refState).ok);
    refState = base(); refState.sessions[0].taskId = 'task_deleted';
    const danglingTask = validateRawState(refState);
    ok('P2-5 已删任务历史记录只警告不拒绝', danglingTask.ok
      && danglingTask.warnings.some(w => w.includes('任务已删除')),
      JSON.stringify(danglingTask.errors));
    refState = base(); refState.timer.taskId = 'task_missing';
    ok('P2-5 timer taskId 悬空被拒绝', !validateRawState(refState).ok);
    refState = base(); refState.timer.scheduleId = 'sch_missing';
    ok('P2-5 timer scheduleId 悬空被拒绝', !validateRawState(refState).ok);
    refState = base(); refState.sessions[0].scheduleId = 'sch_deleted';
    ok('P2-5 已删计划历史记录不拒绝', validateRawState(refState).ok,
       JSON.stringify(validateRawState(refState).errors));

    // 6b) 重命名只按 ID 同步；筛选按 ID
    const savedStateParts = clone({ subjects: state.subjects, tasks: state.tasks,
      sessions: state.sessions, schedules: state.schedules, timer: state.timer });
    state.subjects = [
      { id: 'subj_a', name: '数学', color: '#FF6B8B', enabled: true, archived: false, builtIn: false },
      { id: 'subj_b', name: '数学', color: '#5AC8FA', enabled: true, archived: false, builtIn: false },
    ];
    state.tasks = [
      { id: 'task_a', name: 'A', subject: '数学', subjectId: 'subj_a' },
      { id: 'task_b', name: 'B', subject: '数学', subjectId: 'subj_b' },
      { id: 'task_legacy', name: 'L', subject: '数学', subjectId: '' },
    ];
    state.sessions = [{ id: 'ses_a', subject: '数学', subjectId: 'subj_a' },
      { id: 'ses_b', subject: '数学', subjectId: 'subj_b' }];
    state.schedules = [{ id: 'sch_a', subject: '数学', subjectId: 'subj_a' }];
    state.timer = { ...freshTimer(false), subject: '数学', subjectId: 'subj_a' };
    const renameRes = renameSubject('subj_a', '高等数学');
    ok('P2-5 重命名只同步同 ID 引用',
      renameRes.ok && state.tasks[0].subject === '高等数学'
      && state.tasks[1].subject === '数学' && state.tasks[2].subject === '数学'
      && state.sessions[0].subject === '高等数学' && state.sessions[1].subject === '数学'
      && state.schedules[0].subject === '高等数学' && state.timer.subject === '高等数学');
    ok('P2-5 重命名为已有科目名被拒绝', !renameSubject('subj_a', '数学').ok);
    // 筛选按 ID：选项值是 id，选 subj_b 只出 B 任务
    state.tasks.forEach(t => Object.assign(t, { content: '', priority: '普通', due: '',
      estimate: 10, done: false, archived: false, completed: null, created: today() }));
    document.getElementById('taskFilter').value = 'all';
    document.getElementById('taskSubjectFilter').value = 'subj_b';
    renderTasks();
    const filterHtml = document.getElementById('taskSubjectFilter').innerHTML;
    const listHtml = document.getElementById('taskList').innerHTML;
    ok('P2-5 任务筛选选项按科目 ID', filterHtml.includes('value="subj_b"'));
    ok('P2-5 任务筛选按 ID 不串同名科目',
      listHtml.includes('data-edit="task_b"') && !listHtml.includes('data-edit="task_a"'));
    Object.assign(state, savedStateParts);
    invalidateSessionIndex();

    // 7) 补录未来拒绝、重叠检测
    const nowMs = Date.now();
    ok('P2-5 未来补录被拒绝',
      manualRecordTimeError(nowMs + 3600000, nowMs + 5100000, nowMs).includes('未来'));
    ok('P2-5 过去补录不拦截',
      manualRecordTimeError(nowMs - 3600000, nowMs - 2100000, nowMs) === '');
    const savedSessions2 = state.sessions;
    state.sessions = [{ id: 'ses_overlap', startedAt: new Date(nowMs - 3600000).toISOString(),
      endedAt: new Date(nowMs - 2100000).toISOString() }];
    ok('P2-5 重叠记录可检出且排除自身',
      findOverlappingSessions(nowMs - 3000000, nowMs - 1500000, '').length === 1
      && findOverlappingSessions(nowMs - 3000000, nowMs - 1500000, 'ses_overlap').length === 0
      && findOverlappingSessions(nowMs - 7200000, nowMs - 5400000, '').length === 0);
    state.sessions = savedSessions2;
    invalidateSessionIndex();
    refreshDiskBaseline();
  }


  // ===== 自动安排第一批：设置默认值 / 旧数据兼容 / 生成 / 幂等 / 顺延 =====
  {
    const savedParts = { tasks: state.tasks, schedules: state.schedules,
      subjects: state.subjects, settings: state.settings, sessions: state.sessions, timer: state.timer };
    const resetPlanState = () => {
      state.tasks = []; state.schedules = []; state.subjects = []; state.sessions = [];
      state.settings = { ...createDefaultState().settings };
      state.settings.plan.review = false; // 旧批次计数隔离：复习专项测试再显式开启
      state.timer = freshTimer(false);
      invalidateSessionIndex();
    };
    resetPlanState();

    // 默认值：28 考研 / 每天 360 / 冲刺至 2027-01-05 / 政治 0
    const dp = defaultPlanSettings();
    ok('自动安排 默认考试日期 2027-12-18', dp.examDate === '2027-12-18');
    ok('自动安排 默认每日 360 分钟', dp.dailyMinutes === 360);
    ok('自动安排 默认冲刺开启且结束日 2027-01-05', dp.sprintEnabled === true && dp.sprintEndDate === '2027-01-05');
    ok('自动安排 默认日常配比 180/90/90/0',
      dp.ratios.math === 180 && dp.ratios.english === 90 && dp.ratios.auto === 90 && dp.ratios.politics === 0);
    ok('自动安排 默认冲刺配比 120/30/210/0',
      dp.sprintRatios.math === 120 && dp.sprintRatios.english === 30
      && dp.sprintRatios.auto === 210 && dp.sprintRatios.politics === 0);

    // 旧备份无 settings.plan：原始校验通过、归一化补默认、不进保护态口径
    const oldBackup = normalizeState(createDefaultState());
    oldBackup.timer = freshTimer(false);
    delete oldBackup.settings.plan;
    ok('自动安排 旧备份无 plan 原始校验通过', validateRawState(clone(oldBackup)).ok,
      JSON.stringify(validateRawState(clone(oldBackup)).errors));
    const oldNorm = normalizeState(clone(oldBackup));
    ok('自动安排 旧备份归一化补 plan 默认值',
      oldNorm.settings.plan.dailyMinutes === 360 && oldNorm.settings.plan.sprintEndDate === '2027-01-05');
    ok('自动安排 旧备份归一化后校验通过', validateState(oldNorm).ok);
    // 畸形 plan：归一化钳制回落；类型错误原始校验拒绝
    const badPlan = normalizePlanSettings({ dailyMinutes: 99999, examDate: 'x', sprintEndDate: '2027-02-30',
      ratios: { math: -5, english: 'a', politics: 60 } });
    ok('自动安排 畸形 plan 归一化钳制',
      badPlan.dailyMinutes === 1440 && badPlan.examDate === '2027-12-18'
      && badPlan.sprintEndDate === '2027-01-05' && badPlan.ratios.math === 0
      && badPlan.ratios.english === 90 && badPlan.ratios.politics === 60);
    const evilPlan = clone(oldNorm); evilPlan.settings.plan = 'evil';
    ok('自动安排 plan 非对象被原始校验拒绝', !validateRawState(evilPlan).ok);
    const evilRatio = clone(oldNorm); evilRatio.settings.plan.ratios.math = '<script>';
    ok('自动安排 配比非数字被原始校验拒绝', !validateRawState(evilRatio).ok);

    // 配比分配：冲刺日 / 日常日 / 政治 0 / 总时长折算
    const allocSprint = planAllocationForDate('2027-01-05');
    const byKey = arr => Object.fromEntries(arr.map(x => [x.key, x.minutes]));
    ok('自动安排 冲刺最后一天配比 120/30/210/0',
      JSON.stringify(byKey(allocSprint)) === JSON.stringify({ math: 120, english: 30, auto: 210, politics: 0 }));
    ok('自动安排 冲刺后一天切日常配比 180/90/90/0',
      JSON.stringify(byKey(planAllocationForDate('2027-01-06')))
        === JSON.stringify({ math: 180, english: 90, auto: 90, politics: 0 }));
    state.settings.plan.dailyMinutes = 180;
    ok('自动安排 每日总时长折算配比',
      JSON.stringify(byKey(planAllocationForDate('2027-01-05')))
        === JSON.stringify({ math: 60, english: 15, auto: 105, politics: 0 }));
    state.settings.plan.dailyMinutes = 360;

    // 跨界生成 14 天：2026-12-30 起，冲刺 7 天（至 01-05）+ 日常 7 天
    const gen1 = generateAutoPlan(14, '2026-12-30');
    ok('自动安排 跨界生成 42 条（每天 3 科）', gen1.ok && gen1.created === 42 && gen1.skipped === 0,
      JSON.stringify(gen1));
    ok('自动安排 政治配比 0 不生成计划/任务/科目',
      !state.schedules.some(sc => sc.subject === '政治')
      && !state.tasks.some(t => t.subject === '政治')
      && !state.subjects.some(x => x.name === '政治'));
    ok('自动安排 自动创建 3 个科目', gen1.createdSubjects === 3 && state.subjects.length === 3);
    ok('自动安排 阶段任务复用（冲刺/日常分任务共 5 个）',
      gen1.createdTasks === 5 && state.tasks.length === 5,
      state.tasks.map(t => t.name).join('、'));
    const planOn = (date, subj) => state.schedules.find(sc => sc.date === date && sc.subject === subj);
    ok('自动安排 01-05 仍冲刺配比与期末任务',
      planOn('2027-01-05', '自动控制原理').plannedMinutes === 210
      && planOn('2027-01-05', '自动控制原理').taskName.includes('期末复习'));
    ok('自动安排 01-06 切日常配比与系统复习任务',
      planOn('2027-01-06', '自动控制原理').plannedMinutes === 90
      && planOn('2027-01-06', '数学二').plannedMinutes === 180
      && planOn('2027-01-06', '英语二').plannedMinutes === 90
      && planOn('2027-01-06', '自动控制原理').taskName.includes('系统复习'));
    ok('自动安排 生成计划均为 flexible 且带自动安排备注',
      state.schedules.every(sc => sc.mode === 'flexible' && sc.note === '自动安排'));

    // 幂等：重复生成不重复建计划/任务/科目
    const gen2 = generateAutoPlan(14, '2026-12-30');
    ok('自动安排 重复生成幂等（0 新建 42 跳过）',
      gen2.created === 0 && gen2.skipped === 42 && state.schedules.length === 42
      && state.tasks.length === 5 && state.subjects.length === 3);
    // 已有手动计划不被覆盖/删除
    const manualTask = { id: 'task_manual_plan', name: '手动任务', content: '', subject: '数学二',
      subjectId: state.subjects.find(x => x.name === '数学二').id, priority: '普通', due: '',
      estimate: 45, done: false, archived: false, completed: null, created: today() };
    state.tasks.push(manualTask);
    const manualSch = createSchedule({ taskId: manualTask.id, date: '2026-12-30',
      mode: 'flexible', plannedMinutes: 45, note: '手动' }).schedule;
    generateAutoPlan(14, '2026-12-30');
    const manualAfter = findSchedule(manualSch.id);
    ok('自动安排 不覆盖已有手动计划',
      !!manualAfter && manualAfter.plannedMinutes === 45 && manualAfter.status === 'planned');

    // 今日计划筛选：只含今天、排除已取消/历史只读
    resetPlanState();
    const tToday = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const scToday = createSchedule({ taskId: tToday.id, date: today(), mode: 'flexible', plannedMinutes: 120 }).schedule;
    createSchedule({ taskId: tToday.id, date: addDaysToDateStr(today(), 1), mode: 'flexible', plannedMinutes: 60 });
    const scCanceled = createSchedule({ taskId: tToday.id, date: today(), mode: 'flexible', plannedMinutes: 30 }).schedule;
    transitionSchedule(scCanceled.id, 'cancel', { confirm: true });
    ok('自动安排 今日计划只含今天未取消计划',
      todaySchedules().length === 1 && todaySchedules()[0].id === scToday.id);
    renderTodayPlan();
    const todayHtml = document.getElementById('todayPlanList').innerHTML;
    ok('自动安排 今日计划渲染含分组与去专注/完成/跳过',
      todayHtml.includes('数学二') && todayHtml.includes('data-plan-focus')
      && todayHtml.includes('data-plan-done') && todayHtml.includes('data-plan-skip'));
    transitionSchedule(scToday.id, 'done');
    renderTodayPlan();
    ok('自动安排 已完成计划有区分样式与状态文案',
      document.getElementById('todayPlanList').innerHTML.includes('is-done')
      && document.getElementById('todayPlanList').innerHTML.includes('已完成'));

    // 逾期顺延：两条逾期同任务 → 今天新建一条、旧计划 skip、重复点击幂等
    resetPlanState();
    const tOver = ensurePlanTask(PLAN_SUBJECTS[2], '自动控制原理·期末复习（至第六章PID）', 210,
      ensurePlanSubject(PLAN_SUBJECTS[2]).subject).task;
    createSchedule({ taskId: tOver.id, date: addDaysToDateStr(today(), -2), mode: 'flexible', plannedMinutes: 210 });
    createSchedule({ taskId: tOver.id, date: addDaysToDateStr(today(), -1), mode: 'flexible', plannedMinutes: 210 });
    ok('自动安排 逾期计划可检出 2 条', overdueSchedules().length === 2);
    const carry1 = carryOverOverdue();
    ok('自动安排 一键顺延新建今天 1 条并关闭旧计划 2 条',
      carry1.carried === 1 && carry1.closedOld === 2 && overdueSchedules().length === 0
      && todaySchedules().length === 1 && todaySchedules()[0].plannedMinutes === 210);
    ok('自动安排 顺延旧计划为 skipped 保留历史',
      state.schedules.filter(sc => sc.date < today()).every(sc => sc.status === 'skipped'));
    const carry2 = carryOverOverdue();
    ok('自动安排 重复顺延幂等', carry2.carried === 0 && carry2.closedOld === 0
      && todaySchedules().length === 1);
    // 今天已有同任务计划时只关闭旧计划不重复新建
    createSchedule({ taskId: tOver.id, date: addDaysToDateStr(today(), -3), mode: 'flexible', plannedMinutes: 90 });
    const carry3 = carryOverOverdue();
    ok('自动安排 今天已有计划时顺延不重复新建',
      carry3.carried === 0 && carry3.closedOld === 1 && todaySchedules().length === 1);

    // 政治启用（配比 >0）后正常生成
    resetPlanState();
    state.settings.plan.sprintEnabled = false;
    state.settings.plan.ratios = { math: 180, english: 60, auto: 60, politics: 60 };
    const genPol = generateAutoPlan(1, today());
    ok('自动安排 政治配比大于 0 后生成政治计划',
      genPol.created === 4 && state.schedules.some(sc => sc.subject === '政治' && sc.plannedMinutes === 60));

    // 导出兼容：plan 随 settings 落盘，读回校验通过
    refreshDiskBaseline();
    ok('自动安排 保存成功且 plan 进导出数据', saveQuiet() === true
      && JSON.parse(localStorage.getItem(KEY)).settings.plan.ratios.politics === 60);
    ok('自动安排 落盘数据原始校验通过',
      validateRawState(JSON.parse(localStorage.getItem(KEY))).ok);


    // ===== 计划视图第二批：日/周汇总、分组、未安排、冲突、改期 =====
    // 周一至周日：跨月（2026-12-28 周一 → 2027-01-03 周日）与跨年
    ok('计划视图 周一至周日跨月跨年',
      JSON.stringify(planWeekDates('2026-12-31')) === JSON.stringify(
        ['2026-12-28','2026-12-29','2026-12-30','2026-12-31','2027-01-01','2027-01-02','2027-01-03']));
    ok('计划视图 周日起点归到本周一',
      planWeekDates('2027-01-03')[0] === '2026-12-28'
      && planWeekDates('2027-01-04')[0] === '2027-01-04');

    resetPlanState();
    const mkTask = (id, name, subj) => {
      const t = { id, name, content: '', subject: subj, subjectId: '', priority: '普通',
        due: '', estimate: 60, done: false, archived: false, completed: null, created: today() };
      state.tasks.push(t); return t;
    };
    const dayD = addDaysToDateStr(today(), -1); // 昨天：灵活计划已到期
    const tMath = mkTask('task_pv_math', '数学极限', '数学二');
    const tEng = mkTask('task_pv_eng', '英语单词', '英语二');
    const tFree = mkTask('task_pv_free', '未安排任务', '数学二');
    const scDone = createSchedule({ taskId: tMath.id, date: dayD, mode: 'flexible', plannedMinutes: 120 }).schedule;
    transitionSchedule(scDone.id, 'done');
    const scSkip = createSchedule({ taskId: tEng.id, date: dayD, mode: 'flexible', plannedMinutes: 30 }).schedule;
    transitionSchedule(scSkip.id, 'skip');
    createSchedule({ taskId: tMath.id, date: dayD, mode: 'flexible', plannedMinutes: 60 }); // 已到期未完成
    const scCancel = createSchedule({ taskId: tEng.id, date: addDaysToDateStr(today(), 2), mode: 'flexible', plannedMinutes: 45 }).schedule;
    transitionSchedule(scCancel.id, 'cancel', { confirm: true });
    // 实际时长：昨天 90 分钟 session（daySeconds 口径）
    state.sessions = [{ id: 'ses_pv', date: dayD, minutes: 90, mode: 'pomodoro', taskId: tMath.id,
      subject: '数学二', subjectId: '', taskName: '数学极限', isManual: false,
      createdAt: new Date().toISOString(), scheduleId: '',
      startedAt: dayD + 'T09:00:00', endedAt: dayD + 'T10:30:00',
      daySeconds: { [dayD]: 5400 } }];
    invalidateSessionIndex();
    const daySum = planDaySummary(dayD);
    ok('计划视图 日汇总计划数/完成数/预计/实际',
      daySum.total === 3 && daySum.done === 1 && daySum.plannedMinutes === 210
      && daySum.actualMinutes === 90, JSON.stringify(daySum));
    ok('计划视图 完成率口径 done/(done+skipped+到期未完成)',
      daySum.completion.denom === 3 && Math.abs(daySum.completion.rate - 1 / 3) < 1e-9);
    const futureSum = planDaySummary(addDaysToDateStr(today(), 5));
    ok('计划视图 无计划日完成率为 null', futureSum.total === 0 && futureSum.completion.rate === null);
    const cancelDay = planDaySummary(addDaysToDateStr(today(), 2));
    ok('计划视图 已取消不计计划数与完成率分母',
      cancelDay.total === 0 && cancelDay.canceled === 1 && cancelDay.completion.denom === 0);
    const weekSum = planWeekSummary(dayD);
    ok('计划视图 周汇总计划/实际/完成率',
      weekSum.dates.length === 7 && weekSum.plannedMinutes === 210
      && weekSum.actualMinutes === 90 && weekSum.done === 1
      && Math.abs(weekSum.completion.rate - 1 / 3) < 1e-9, JSON.stringify(weekSum));
    // 科目分组计数
    const groups = groupSchedulesBySubject(schedulesOnDate(dayD));
    const gMath = groups.find(g => g.name === '数学二');
    const gEng = groups.find(g => g.name === '英语二');
    ok('计划视图 科目分组待完成/已完成计数',
      gMath.planned === 1 && gMath.done === 1 && gEng.planned === 0 && gEng.done === 0
      && gEng.items.length === 1);

    // 未安排：无未来计划才算未安排；手动安排后移出；不自动分配
    ok('计划视图 未安排含无计划任务', unplannedTasks().some(t => t.id === tFree.id));
    const arrangeDate = addDaysToDateStr(today(), 3);
    const arranged = manualArrangeTask(tFree.id, { date: arrangeDate, mode: 'flexible', plannedMinutes: 75 });
    ok('计划视图 未安排手动安排生成灵活计划',
      arranged.ok && arranged.schedule.date === arrangeDate
      && arranged.schedule.plannedMinutes === 75 && arranged.schedule.mode === 'flexible');
    ok('计划视图 安排后不再未安排', !unplannedTasks().some(t => t.id === tFree.id));

    // 固定模式：自动算时长 + 冲突提醒 + 确认强行保存
    const fixedDate = addDaysToDateStr(today(), 4);
    const fixed1 = manualArrangeTask(tMath.id,
      { date: fixedDate, mode: 'fixed', startTime: '09:00', endTime: '11:00' });
    ok('计划视图 固定模式自动计算时长',
      fixed1.ok && fixed1.schedule.plannedMinutes === 120);
    const conflict = manualArrangeTask(tEng.id,
      { date: fixedDate, mode: 'fixed', startTime: '10:00', endTime: '12:00' });
    ok('计划视图 固定冲突提醒不静默保存',
      !conflict.ok && conflict.needsConfirm === true && conflict.conflicts.length === 1
      && conflict.conflicts[0].overlapMinutes === 60
      && !state.schedules.some(sc => sc.taskId === tEng.id && sc.date === fixedDate));
    const forced = manualArrangeTask(tEng.id,
      { date: fixedDate, mode: 'fixed', startTime: '10:00', endTime: '12:00' },
      { allowConflict: true });
    ok('计划视图 确认冲突后强行保存', forced.ok && forced.schedule.mode === 'fixed');

    // 改期未到期：原地 update，写 revisions，任务状态不变
    const beforeTaskState = JSON.stringify(state.tasks.map(t => [t.id, t.done, t.archived]));
    const moved = rescheduleSchedule(arranged.schedule.id,
      { date: addDaysToDateStr(today(), 6), mode: 'flexible', plannedMinutes: 90 });
    ok('计划视图 未到期改期原地更新',
      moved.ok && moved.via === 'update' && moved.schedule.id === arranged.schedule.id
      && moved.schedule.date === addDaysToDateStr(today(), 6)
      && moved.schedule.plannedMinutes === 90 && moved.schedule.revisions.length === 1);
    ok('计划视图 日期切换/改期不改变任务状态',
      JSON.stringify(state.tasks.map(t => [t.id, t.done, t.archived])) === beforeTaskState);
    // 改期逾期：旧计划 skip 保留 + 新建；目标日已有同任务计划时拒绝且旧计划保留
    const overdueSc = state.schedules.find(sc => sc.date === dayD && sc.status === 'planned');
    const dupResched = rescheduleSchedule(overdueSc.id,
      { date: fixedDate, mode: 'flexible', plannedMinutes: 60 });
    ok('计划视图 逾期改期目标日已有同任务计划被拒绝',
      !dupResched.ok && findSchedule(overdueSc.id).status === 'planned');
    const resched = rescheduleSchedule(overdueSc.id,
      { date: today(), mode: 'flexible', plannedMinutes: 60 });
    ok('计划视图 逾期改期 skip 旧计划加新建',
      resched.ok && resched.via === 'skipAndCreate'
      && findSchedule(overdueSc.id).status === 'skipped'
      && resched.schedule.date === today() && resched.schedule.status === 'planned');

    // 状态流转不回归：取消未到期、删除未到期、恢复已取消
    const scTmp = manualArrangeTask(tEng.id,
      { date: addDaysToDateStr(today(), 7), mode: 'flexible', plannedMinutes: 20 }).schedule;
    ok('计划视图 取消未到期计划', transitionSchedule(scTmp.id, 'cancel', { confirm: true }).ok);
    ok('计划视图 恢复已取消计划', transitionSchedule(scTmp.id, 'restore').ok
      && findSchedule(scTmp.id).status === 'planned');
    ok('计划视图 删除未到期计划', deleteSchedule(scTmp.id).ok && !findSchedule(scTmp.id));

    // 渲染：日视图分组/已结束折叠/回到今天；周视图 7 天；未安排列表
    planSelectedDate = dayD; planFollowToday = false; taskPageView = 'day';
    renderPlanViews();
    const dayHtml = document.getElementById('planDayContent').innerHTML;
    ok('计划视图 日视图渲染分组与汇总',
      dayHtml.includes('数学二') && dayHtml.includes('待完成') && dayHtml.includes('实际学习')
      && dayHtml.includes('已结束'));
    ok('计划视图 非今天显示回到今天',
      document.getElementById('planBackToday').hidden === false);
    planSelectedDate = today(); planFollowToday = true;
    renderPlanDay();
    ok('计划视图 今天不显示回到今天',
      document.getElementById('planBackToday').hidden === true);
    taskPageView = 'week'; planWeekAnchor = dayD; planFollowWeek = false;
    renderPlanViews();
    const weekHtml = document.getElementById('planWeekContent').innerHTML;
    ok('计划视图 周视图渲染 7 天与本周汇总',
      (weekHtml.match(/data-plan-week-day=/g) || []).length === 7
      && weekHtml.includes('本周计划时长') && weekHtml.includes('完成率'));
    const unplannedHtml = document.getElementById('planUnplannedList').innerHTML;
    ok('计划视图 未安排区域渲染安排入口',
      unplannedHtml.includes('data-plan-arrange') || unplannedHtml.includes('没有未安排任务'));
    taskPageView = 'list'; planFollowWeek = true;
    // id 无重复（静态检查在文件级测试另行覆盖时以此兜底）
    ok('计划视图 保存兼容校验通过', (() => {
      refreshDiskBaseline();
      return saveQuiet() === true
        && validateRawState(JSON.parse(localStorage.getItem(KEY))).ok;
    })());


    // ===== 计划批量操作：取消跳过 / 取消自动计划 / 整体推迟一天 =====
    resetPlanState();
    generateAutoPlan(14, today());
    const autoToday = todaySchedules()[0];
    transitionSchedule(autoToday.id, 'skip');
    renderTodayPlan();
    const homeHtml1 = document.getElementById('todayPlanList').innerHTML;
    ok('批量 首页已跳过显示取消跳过入口', homeHtml1.includes('取消跳过')
      && homeHtml1.includes('data-plan-restore'));
    ok('批量 首页待完成显示取消入口与整体推迟/取消自动计划工具栏',
      homeHtml1.includes('data-plan-cancel') && homeHtml1.includes('整体推迟一天')
      && homeHtml1.includes('取消未来自动计划'));
    ok('批量 取消跳过恢复为待完成',
      transitionSchedule(autoToday.id, 'undoSkip').ok
      && findSchedule(autoToday.id).status === 'planned');
    // 日视图行：跳过→取消跳过、取消→恢复、完成→撤销完成
    const rowTask = state.tasks[0];
    const rowSkip = createSchedule({ taskId: rowTask.id, date: addDaysToDateStr(today(), 20),
      mode: 'flexible', plannedMinutes: 30 }).schedule;
    transitionSchedule(rowSkip.id, 'skip');
    ok('批量 日视图已跳过行显示取消跳过',
      planRowHTML(findSchedule(rowSkip.id), rowSkip.date).includes('取消跳过'));
    const rowCancel = createSchedule({ taskId: rowTask.id, date: addDaysToDateStr(today(), 21),
      mode: 'flexible', plannedMinutes: 30 }).schedule;
    transitionSchedule(rowCancel.id, 'cancel', { confirm: true });
    ok('批量 日视图已取消行显示恢复',
      planRowHTML(findSchedule(rowCancel.id), rowCancel.date).includes('>恢复<'));
    const rowDone = createSchedule({ taskId: rowTask.id, date: addDaysToDateStr(today(), 22),
      mode: 'flexible', plannedMinutes: 30 }).schedule;
    transitionSchedule(rowDone.id, 'done');
    ok('批量 日视图已完成行显示撤销完成',
      planRowHTML(findSchedule(rowDone.id), rowDone.date).includes('撤销完成'));
    ok('批量 自动计划识别只认自动安排标记',
      isAutoSchedule({ note: '自动安排' }) && !isAutoSchedule({ note: '手动安排' })
      && !isAutoSchedule({ note: '逾期顺延（原计划 2026-12-23）' }) && !isAutoSchedule({ note: '' }));

    // 批量取消：只取消未完成自动计划，不误删手动/已完成/已跳过，不删任务
    resetPlanState();
    generateAutoPlan(14, today());
    const manualKeep = manualArrangeTask(state.tasks[0].id,
      { date: today(), mode: 'flexible', plannedMinutes: 45 }).schedule;
    const doneAuto = state.schedules.find(sc => sc.date === today() && isAutoSchedule(sc));
    transitionSchedule(doneAuto.id, 'done');
    const skipAuto = state.schedules.find(sc => sc.date === addDaysToDateStr(today(), 1) && isAutoSchedule(sc));
    transitionSchedule(skipAuto.id, 'skip');
    const taskCountBefore = state.tasks.length;
    const cancelRes = cancelAutoSchedules(today());
    ok('批量 取消自动计划数量（42-完成1-跳过1）',
      cancelRes.ok && cancelRes.canceled === 40 && cancelRes.failed === 0, JSON.stringify(cancelRes));
    ok('批量 取消自动计划不误删手动计划',
      findSchedule(manualKeep.id).status === 'planned');
    ok('批量 取消自动计划不动已完成/已跳过且不删任务',
      findSchedule(doneAuto.id).status === 'done'
      && findSchedule(skipAuto.id).status === 'skipped'
      && state.tasks.length === taskCountBefore
      && state.schedules.filter(sc => sc.status === 'canceled').length === 40);

    // 整体推迟 14 天：间隔/时长保留，今天清空，尾部多出一天，写 revisions
    resetPlanState();
    state.settings.plan.restDays = []; // 本组测连续日推迟，休息日另有专测
    state.settings.plan.sprintEndDate = addDaysToDateStr(today(), 6);
    generateAutoPlan(14, today());
    const sprintLastAuto = state.schedules.find(sc => sc.date === addDaysToDateStr(today(), 6)
      && sc.subject === '自动控制原理');
    const minutesBefore = state.schedules.reduce((a, sc) => a + sc.plannedMinutes, 0);
    const shiftRes = shiftSchedulesFrom(today());
    ok('批量 整体推迟 42 条全部移动', shiftRes.ok && shiftRes.moved === 42
      && shiftRes.skipped === 0, JSON.stringify(shiftRes));
    ok('批量 推迟后今天无待完成计划且范围为明天起 14 天',
      !state.schedules.some(sc => sc.date === today() && sc.status === 'planned')
      && state.schedules.every(sc => sc.date >= addDaysToDateStr(today(), 1)
        && sc.date <= addDaysToDateStr(today(), 14)));
    ok('批量 推迟保留总时长与每日间隔',
      state.schedules.reduce((a, sc) => a + sc.plannedMinutes, 0) === minutesBefore
      && [1, 7, 14].every(off => state.schedules.filter(
        sc => sc.date === addDaysToDateStr(today(), off)).length === 3));
    ok('批量 推迟跨冲刺界保留原配比不重新生成',
      findSchedule(sprintLastAuto.id).date === addDaysToDateStr(today(), 7)
      && findSchedule(sprintLastAuto.id).plannedMinutes === 210);
    ok('批量 推迟写 revisions 审计',
      state.schedules.every(sc => sc.revisions.length === 1
        && sc.revisions[0].reason === 'shiftAllOneDay'));

    // 某天休息：从未来某日起推迟，之前不动
    resetPlanState();
    state.settings.plan.restDays = [];
    generateAutoPlan(14, today());
    const restDay = addDaysToDateStr(today(), 3);
    const restRes = shiftSchedulesFrom(restDay);
    ok('批量 休息日整体推迟只动该日起计划',
      restRes.ok && restRes.moved === 33
      && state.schedules.filter(sc => sc.date < restDay).length === 9
      && !state.schedules.some(sc => sc.date === restDay && sc.status === 'planned')
      && state.schedules.some(sc => sc.date === addDaysToDateStr(today(), 14)));
    planSelectedDate = restDay; planFollowToday = false; taskPageView = 'day';
    renderPlanDay();
    ok('批量 日视图未来日期显示这一天休息整体推迟',
      document.getElementById('planDayContent').innerHTML.includes('这一天休息，整体推迟一天'));
    planSelectedDate = today(); planFollowToday = true; taskPageView = 'list';

    // 已完成/跳过/取消/逾期不动
    resetPlanState();
    const bt = { id: 'task_batch', name: '批量任务', content: '', subject: '数学二', subjectId: '',
      priority: '普通', due: '', estimate: 60, done: false, archived: false,
      completed: null, created: today() };
    state.tasks.push(bt);
    const mk = (date, min) => createSchedule({ taskId: bt.id, date, mode: 'flexible',
      plannedMinutes: min }).schedule;
    const overdueKeep = mk(addDaysToDateStr(today(), -1), 60);
    const doneKeep = mk(today(), 60); transitionSchedule(doneKeep.id, 'done');
    const skipKeep = mk(today(), 30); transitionSchedule(skipKeep.id, 'skip');
    const cancelKeep = mk(addDaysToDateStr(today(), 1), 30);
    transitionSchedule(cancelKeep.id, 'cancel', { confirm: true });
    const moveA = mk(today(), 90);
    const moveB = mk(addDaysToDateStr(today(), 1), 90);
    const shift2 = shiftSchedulesFrom(today());
    ok('批量 推迟只动未完成计划（2 条）', shift2.ok && shift2.moved === 2);
    ok('批量 已完成/跳过/取消/逾期计划不动',
      findSchedule(doneKeep.id).date === today() && findSchedule(doneKeep.id).status === 'done'
      && findSchedule(skipKeep.id).date === today() && findSchedule(skipKeep.id).status === 'skipped'
      && findSchedule(cancelKeep.id).date === addDaysToDateStr(today(), 1)
      && findSchedule(cancelKeep.id).status === 'canceled'
      && findSchedule(overdueKeep.id).date === addDaysToDateStr(today(), -1)
      && findSchedule(overdueKeep.id).status === 'planned');
    ok('批量 推迟后日期各加一天',
      findSchedule(moveA.id).date === addDaysToDateStr(today(), 1)
      && findSchedule(moveB.id).date === addDaysToDateStr(today(), 2));

    // 同日重复：目标日已有同任务已完成计划，保留两条时长不丢并报告
    resetPlanState();
    state.tasks.push({ ...bt });
    const dupMove = mk(today(), 90);
    const dupDone = mk(addDaysToDateStr(today(), 1), 60);
    transitionSchedule(dupDone.id, 'done');
    const dupRes = shiftSchedulesFrom(today());
    ok('批量 同日重复保留两条并报告',
      dupRes.ok && dupRes.moved === 1 && dupRes.duplicates === 1
      && schedulesOnDate(addDaysToDateStr(today(), 1)).length === 2
      && schedulesOnDate(addDaysToDateStr(today(), 1))
        .reduce((a, sc) => a + sc.plannedMinutes, 0) === 150);

    // 固定冲突：未确认不移动，确认后移动且起止时间保留
    resetPlanState();
    state.tasks.push({ ...bt });
    const fixedMove = createSchedule({ taskId: bt.id, date: addDaysToDateStr(today(), 1),
      mode: 'fixed', startTime: '09:00', endTime: '11:00' }).schedule;
    const fixedBlock = createSchedule({ taskId: bt.id, date: addDaysToDateStr(today(), 2),
      mode: 'fixed', startTime: '10:00', endTime: '12:00' }).schedule;
    transitionSchedule(fixedBlock.id, 'done');
    const conflictPv = shiftPreview(addDaysToDateStr(today(), 1));
    ok('批量 推迟预览检出固定冲突',
      conflictPv.count === 1 && conflictPv.conflicts.length === 1
      && conflictPv.conflicts[0].overlapMinutes === 60);
    const conflictRes = shiftSchedulesFrom(addDaysToDateStr(today(), 1));
    ok('批量 固定冲突未确认不移动',
      !conflictRes.ok && conflictRes.needsConfirm === true
      && findSchedule(fixedMove.id).date === addDaysToDateStr(today(), 1));
    const forcedShift = shiftSchedulesFrom(addDaysToDateStr(today(), 1), { allowConflict: true });
    ok('批量 确认冲突后推迟且固定起止保留',
      forcedShift.ok && forcedShift.moved === 1
      && findSchedule(fixedMove.id).date === addDaysToDateStr(today(), 2)
      && findSchedule(fixedMove.id).startTime === '09:00'
      && findSchedule(fixedMove.id).endTime === '11:00'
      && findSchedule(fixedMove.id).plannedMinutes === 120);
    ok('批量 无可推迟计划时明确报错',
      !shiftSchedulesFrom(addDaysToDateStr(today(), 30)).ok);
    ok('批量操作后保存兼容校验通过', (() => {
      refreshDiskBaseline();
      return saveQuiet() === true
        && validateRawState(JSON.parse(localStorage.getItem(KEY))).ok;
    })());


    // ===== 自适应调整批：起始日 / 休息日 / 结转剩余 / 配比调整 / 撤销推迟 =====
    // 起始日默认：18:00 界
    ok('自适应 17:59 默认今天开始',
      defaultGenerateStart(new Date(2026, 11, 23, 17, 59)) === '2026-12-23');
    ok('自适应 18:00 默认明天开始',
      defaultGenerateStart(new Date(2026, 11, 23, 18, 0)) === '2026-12-24');
    ok('自适应 上午默认今天开始',
      defaultGenerateStart(new Date(2026, 11, 23, 9, 0)) === '2026-12-23');
    // 休息日默认周日 + 旧设置兼容补默认
    ok('自适应 默认周日休息且自适应开',
      JSON.stringify(defaultPlanSettings().restDays) === '[0]'
      && defaultPlanSettings().adaptive === true
      && defaultPlanSettings().lastShift === null);
    const oldPlanNorm = normalizePlanSettings({ dailyMinutes: 360 });
    ok('自适应 旧 plan 设置补休息日/自适应/推迟记录默认',
      JSON.stringify(oldPlanNorm.restDays) === '[0]' && oldPlanNorm.adaptive === true
      && oldPlanNorm.lastShift === null);
    ok('自适应 休息日全选按不休息处理',
      normalizePlanSettings({ restDays: [0,1,2,3,4,5,6] }).restDays.length === 0
      && normalizePlanSettings({ restDays: [0,0,9,'x',3] }).restDays.join(',') === '0,3');
    const evilRest = clone(oldNorm); evilRest.settings.plan = { ...defaultPlanSettings(), restDays: 'sun' };
    ok('自适应 restDays 非数组被原始校验拒绝', !validateRawState(evilRest).ok);
    // 14 个学习日跳过周日：2026-12-24(周四)起，跳过 12-27、01-03 两个周日，至 01-08
    const learnDates = planLearningDates('2026-12-24', 14, [0]);
    ok('自适应 14 学习日跳过周日且跨度顺延',
      learnDates.length === 14 && learnDates[0] === '2026-12-24'
      && learnDates[learnDates.length - 1] === '2027-01-08'
      && !learnDates.includes('2026-12-27') && !learnDates.includes('2027-01-03'));
    ok('自适应 起始日是休息日自动顺延到下一学习日',
      planLearningDates('2026-12-27', 1, [0])[0] === '2026-12-28');
    // 生成跳过休息日 + 冲刺跨界仍按实际日期
    resetPlanState();
    const genRest = generateAutoPlan(14, '2026-12-24', { adaptive: false });
    ok('自适应 生成 14 学习日共 42 条且周日无计划',
      genRest.created === 42 && genRest.endDate === '2027-01-08'
      && !state.schedules.some(sc => sc.date === '2026-12-27' || sc.date === '2027-01-03'));
    ok('自适应 休息日跨冲刺界配比分段不变',
      state.schedules.find(sc => sc.date === '2027-01-05' && sc.subject === '自动控制原理').plannedMinutes === 210
      && state.schedules.find(sc => sc.date === '2027-01-06' && sc.subject === '自动控制原理').plannedMinutes === 90);
    // 部分完成结转：合并进今天同任务计划
    resetPlanState();
    const ct = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const partialOld = createSchedule({ taskId: ct.id, date: addDaysToDateStr(today(), -1),
      mode: 'flexible', plannedMinutes: 120 }).schedule;
    state.sessions.push({ id: 'sess_partial', date: addDaysToDateStr(today(), -1), minutes: 50,
      mode: 'pomodoro', taskId: ct.id, subject: '数学二', subjectId: ct.subjectId,
      taskName: ct.name, scheduleId: partialOld.id, createdAt: new Date().toISOString() });
    const todayPlan = createSchedule({ taskId: ct.id, date: today(), mode: 'flexible',
      plannedMinutes: 120, note: '自动安排' }).schedule;
    const unstartedOld = createSchedule({ taskId: ct.id, date: addDaysToDateStr(today(), -2),
      mode: 'flexible', plannedMinutes: 90 }).schedule;
    const groups1 = overduePlanGroups();
    ok('自适应 逾期分部分完成与未开始两类',
      groups1.partial.length === 1 && groups1.partial[0].remaining === 70
      && groups1.unstarted.length === 1 && groups1.remainingMinutes === 70);
    const carryP = carryOverPartial();
    ok('自适应 结转剩余合并进今天计划 120→190',
      carryP.ok && carryP.carried === 1 && carryP.merged === 1 && carryP.created === 0
      && findSchedule(todayPlan.id).plannedMinutes === 190);
    ok('自适应 结转原计划 skip 且 closedBy=carryOver 保留历史',
      findSchedule(partialOld.id).status === 'skipped'
      && findSchedule(partialOld.id).closedBy === 'carryOver'
      && findSchedule(partialOld.id).audit.some(a => a.type === 'carryOver'));
    ok('自适应 结转写合并 audit/revision',
      findSchedule(todayPlan.id).audit.some(a => a.type === 'carryOverIn')
      && findSchedule(todayPlan.id).revisions.some(r => r.reason === 'carryOverRemaining'));
    const carryP2 = carryOverPartial();
    ok('自适应 重复结转幂等且未开始计划不受影响',
      carryP2.carried === 0 && findSchedule(todayPlan.id).plannedMinutes === 190
      && findSchedule(unstartedOld.id).status === 'planned');
    // 部分完成结转：今天无同任务计划时新建
    resetPlanState();
    const ct2 = ensurePlanTask(PLAN_SUBJECTS[1], '英语二·单词', 30,
      ensurePlanSubject(PLAN_SUBJECTS[1]).subject).task;
    const partialOld2 = createSchedule({ taskId: ct2.id, date: addDaysToDateStr(today(), -1),
      mode: 'flexible', plannedMinutes: 30 }).schedule;
    state.sessions.push({ id: 'sess_partial2', date: addDaysToDateStr(today(), -1), minutes: 10,
      mode: 'pomodoro', taskId: ct2.id, subject: '英语二', subjectId: ct2.subjectId,
      taskName: ct2.name, scheduleId: partialOld2.id, createdAt: new Date().toISOString() });
    const carryP3 = carryOverPartial();
    const createdCarry = state.schedules.find(sc => sc.date === today() && sc.status === 'planned');
    ok('自适应 结转无今日计划时新建剩余 20 分钟',
      carryP3.created === 1 && createdCarry && createdCarry.plannedMinutes === 20
      && createdCarry.note.indexOf('结转剩余') === 0);
    // 未开始不走结转、整条顺延不处理部分完成
    resetPlanState();
    const ct3 = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const partialOnly = createSchedule({ taskId: ct3.id, date: addDaysToDateStr(today(), -1),
      mode: 'flexible', plannedMinutes: 120 }).schedule;
    state.sessions.push({ id: 'sess_partial3', date: addDaysToDateStr(today(), -1), minutes: 60,
      mode: 'pomodoro', taskId: ct3.id, subject: '数学二', subjectId: ct3.subjectId,
      taskName: ct3.name, scheduleId: partialOnly.id, createdAt: new Date().toISOString() });
    const carryUnstartedOnly = carryOverOverdue();
    ok('自适应 整条顺延不处理部分完成计划',
      carryUnstartedOnly.carried === 0 && carryUnstartedOnly.closedOld === 0
      && findSchedule(partialOnly.id).status === 'planned');
    renderTodayPlan();
    const overdueHtml = document.getElementById('todayPlanOverdue').innerHTML;
    ok('自适应 首页逾期区显示结转剩余入口',
      overdueHtml.includes('data-plan-carry-partial') && overdueHtml.includes('结转剩余'));
    // 配比调整：无数据不调整
    resetPlanState();
    const adjNone = planAdaptiveAdjustments(today());
    ok('自适应 无近7天数据不调整配比',
      adjNone.hasData === false
      && adjNone.items.every(x => x.factor === 1));
    // 欠账上调封顶 +30%、超额下调封底 -20%、总时长不变
    resetPlanState();
    state.settings.plan.sprintEnabled = false;
    const at = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·基础阶段（武忠祥）', 180,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const ae = ensurePlanTask(PLAN_SUBJECTS[1], '英语二·单词', 90,
      ensurePlanSubject(PLAN_SUBJECTS[1]).subject).task;
    const past = addDaysToDateStr(today(), -3);
    createSchedule({ taskId: at.id, date: past, mode: 'flexible', plannedMinutes: 700 });
    createSchedule({ taskId: ae.id, date: past, mode: 'flexible', plannedMinutes: 100 });
    state.sessions.push({ id: 'sess_adj_math', date: past, minutes: 70, mode: 'pomodoro',
      taskId: at.id, subject: '数学二', subjectId: at.subjectId, taskName: at.name,
      scheduleId: '', createdAt: new Date().toISOString() });
    state.sessions.push({ id: 'sess_adj_eng', date: past, minutes: 300, mode: 'pomodoro',
      taskId: ae.id, subject: '英语二', subjectId: ae.subjectId, taskName: ae.name,
      scheduleId: '', createdAt: new Date().toISOString() });
    invalidateSessionIndex();
    const adj = planAdaptiveAdjustments(today());
    const adjByKey = Object.fromEntries(adj.items.map(x => [x.key, x]));
    ok('自适应 欠账科目权重上调封顶 +30%',
      adj.hasData && adjByKey.math.factor === 1.3);
    ok('自适应 超额科目权重下调封底 -20%',
      adjByKey.english.factor === 0.8);
    const allocAdj = planAllocationForDate(today(), { factors: adj.factors });
    const allocBase = planAllocationForDate(today());
    ok('自适应 调整后数学多排英语少排且总时长不变',
      allocAdj.find(x => x.key === 'math').minutes > allocBase.find(x => x.key === 'math').minutes
      && allocAdj.find(x => x.key === 'english').minutes < allocBase.find(x => x.key === 'english').minutes
      && allocAdj.reduce((a, x) => a + x.minutes, 0) === 360);
    ok('自适应 政治配比 0 不被调整启用',
      allocAdj.find(x => x.key === 'politics').minutes === 0);
    // 撤销推迟：成功移回 + 清除记录
    resetPlanState();
    state.settings.plan.restDays = [];
    generateAutoPlan(14, today(), { adaptive: false });
    const datesBeforeShift = state.schedules.map(sc => sc.id + '@' + sc.date).sort().join(',');
    shiftSchedulesFrom(today());
    ok('自适应 推迟记录 lastShift 持久化结构',
      !!state.settings.plan.lastShift && state.settings.plan.lastShift.items.length === 42);
    renderTodayPlan();
    ok('自适应 首页显示撤销推迟入口',
      document.getElementById('todayPlanList').innerHTML.includes('data-plan-undo-shift'));
    const undoRes = undoLastShift();
    ok('自适应 撤销推迟全部移回原日期',
      undoRes.ok && undoRes.moved === 42 && undoRes.failed === 0
      && state.schedules.map(sc => sc.id + '@' + sc.date).sort().join(',') === datesBeforeShift
      && state.settings.plan.lastShift === null);
    ok('自适应 无记录时撤销明确报错', !undoLastShift().ok);
    // 撤销推迟：部分已变更报告失败、保留失败条目
    resetPlanState();
    state.settings.plan.restDays = [];
    generateAutoPlan(2, today(), { adaptive: false });
    shiftSchedulesFrom(today());
    const changedOne = state.schedules[0];
    transitionSchedule(changedOne.id, 'skip');
    const undoPartial = undoLastShift();
    ok('自适应 撤销推迟已变更条目报告失败',
      undoPartial.moved === 5 && undoPartial.failed === 1
      && state.settings.plan.lastShift.items.length === 1
      && findSchedule(changedOne.id).status === 'skipped');
    // 撤销推迟固定冲突：未确认不移动，确认后移回
    resetPlanState();
    const ut = { id: 'task_undo', name: '撤销任务', content: '', subject: '数学二', subjectId: '',
      priority: '普通', due: '', estimate: 60, done: false, archived: false,
      completed: null, created: today() };
    state.tasks.push(ut);
    const fixedUndo = createSchedule({ taskId: ut.id, date: addDaysToDateStr(today(), 1),
      mode: 'fixed', startTime: '09:00', endTime: '11:00' }).schedule;
    shiftSchedulesFrom(addDaysToDateStr(today(), 1));
    const blocker = createSchedule({ taskId: ut.id, date: addDaysToDateStr(today(), 1),
      mode: 'fixed', startTime: '10:00', endTime: '12:00' }).schedule;
    transitionSchedule(blocker.id, 'done');
    const undoConflict = undoLastShift();
    ok('自适应 撤销推迟固定冲突未确认不移动',
      !undoConflict.ok && undoConflict.needsConfirm === true
      && findSchedule(fixedUndo.id).date === addDaysToDateStr(today(), 2));
    const undoForced = undoLastShift({ allowConflict: true });
    ok('自适应 确认冲突后撤销移回且起止保留',
      undoForced.ok && undoForced.moved === 1
      && findSchedule(fixedUndo.id).date === addDaysToDateStr(today(), 1)
      && findSchedule(fixedUndo.id).startTime === '09:00');
    // 保存兼容：新设置字段落盘校验通过
    refreshDiskBaseline();
    ok('自适应 保存兼容校验通过', saveQuiet() === true
      && validateRawState(JSON.parse(localStorage.getItem(KEY))).ok
      && JSON.stringify(JSON.parse(localStorage.getItem(KEY)).settings.plan.restDays) === '[0]');


    // ===== 复习提醒批：间隔重复链 / 上限 / 休息日 / 英语不触发 / 撤销取消 =====
    ok('复习 默认开启且旧设置补默认开',
      defaultPlanSettings().review === true
      && normalizePlanSettings({ dailyMinutes: 360 }).review === true
      && normalizePlanSettings({ review: false }).review === false);
    const evilReview = clone(oldNorm);
    evilReview.settings.plan = { ...defaultPlanSettings(), review: 'yes' };
    ok('复习 review 非布尔被原始校验拒绝', !validateRawState(evilReview).ok);
    ok('复习 时长 30% 取整到5分钟且钳制 15-60',
      reviewMinutesFor(200) === 60 && reviewMinutesFor(120) === 35
      && reviewMinutesFor(90) === 25 && reviewMinutesFor(30) === 15
      && reviewMinutesFor(300) === 60);

    // 链式四轮：间隔相对完成日 1/3/7/15，基数时长不逐轮缩水，第4轮后终止
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    const rt = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 200,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const rBase = createSchedule({ taskId: rt.id, date: today(), mode: 'flexible',
      plannedMinutes: 200, note: '自动安排' }).schedule;
    const rDone1 = transitionSchedule(rBase.id, 'done');
    ok('复习 完成生成第1轮（+1天 60分钟 flexible）',
      rDone1.review.created === true && rDone1.review.round === 1
      && rDone1.review.schedule.date === addDaysToDateStr(today(), 1)
      && rDone1.review.schedule.plannedMinutes === 60
      && rDone1.review.schedule.mode === 'flexible'
      && rDone1.review.schedule.taskId === rt.id
      && isReviewSchedule(rDone1.review.schedule));
    const r1 = rDone1.review.schedule;
    const rDone2 = transitionSchedule(r1.id, 'done');
    ok('复习 第1轮完成链式生成第2轮（+3天）',
      rDone2.review.created === true && rDone2.review.round === 2
      && rDone2.review.schedule.date === addDaysToDateStr(today(), 3)
      && rDone2.review.schedule.plannedMinutes === 60);
    const rDone3 = transitionSchedule(rDone2.review.schedule.id, 'done');
    ok('复习 第2轮完成生成第3轮（+7天）',
      rDone3.review.created === true && rDone3.review.round === 3
      && rDone3.review.schedule.date === addDaysToDateStr(today(), 7));
    const rDone4 = transitionSchedule(rDone3.review.schedule.id, 'done');
    ok('复习 第3轮完成生成第4轮（+15天）',
      rDone4.review.created === true && rDone4.review.round === 4
      && rDone4.review.schedule.date === addDaysToDateStr(today(), 15));
    const rDone5 = transitionSchedule(rDone4.review.schedule.id, 'done');
    ok('复习 第4轮完成不再生成',
      rDone5.review.created === false && rDone5.review.reason === 'finalRound'
      && state.schedules.filter(sc => isReviewSchedule(sc)).length === 4);

    // 番茄结算自动完成同样触发
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    const at2 = ensurePlanTask(PLAN_SUBJECTS[2], '自动控制原理·期末复习（至第六章PID）', 210,
      ensurePlanSubject(PLAN_SUBJECTS[2]).subject).task;
    const autoSc = createSchedule({ taskId: at2.id, date: today(), mode: 'flexible',
      plannedMinutes: 120, note: '自动安排' }).schedule;
    state.sessions.push({ id: 'sess_review_auto', date: today(), minutes: 120,
      mode: 'pomodoro', taskId: at2.id, subject: '自动控制原理', subjectId: at2.subjectId,
      taskName: at2.name, scheduleId: autoSc.id,
      startedAt: today() + 'T09:00:00', endedAt: today() + 'T11:00:00',
      createdAt: new Date().toISOString() });
    const syncReview = syncScheduleAfterSession(autoSc.id);
    ok('复习 番茄结算自动完成触发第1轮（120→35分钟）',
      syncReview.autoDone === true && syncReview.review.created === true
      && syncReview.review.schedule.plannedMinutes === 35
      && syncReview.review.schedule.date === addDaysToDateStr(today(), 1));

    // 英语二单词不触发；开关关闭不触发且已有复习不动
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    const et = ensurePlanTask(PLAN_SUBJECTS[1], '英语二·单词', 30,
      ensurePlanSubject(PLAN_SUBJECTS[1]).subject).task;
    const engSc = createSchedule({ taskId: et.id, date: today(), mode: 'flexible',
      plannedMinutes: 30, note: '自动安排' }).schedule;
    const engDone = transitionSchedule(engSc.id, 'done');
    ok('复习 英语二单词完成不生成复习链',
      engDone.review.created === false && engDone.review.reason === 'englishDaily'
      && !state.schedules.some(sc => isReviewSchedule(sc)));
    const mt2 = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const mathSc = createSchedule({ taskId: mt2.id, date: today(), mode: 'flexible',
      plannedMinutes: 120, note: '自动安排' }).schedule;
    state.settings.plan.review = false;
    const offDone = transitionSchedule(mathSc.id, 'done');
    ok('复习 开关关闭不生成新复习',
      offDone.review.created === false && offDone.review.reason === 'reviewOff'
      && !state.schedules.some(sc => isReviewSchedule(sc)));

    // 幂等：同任务同轮次已有未取消复习不重复；撤销完成取消复习后可重新生成
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    const it = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const dayA = createSchedule({ taskId: it.id, date: today(), mode: 'flexible',
      plannedMinutes: 120, note: '自动安排' }).schedule;
    const dayB = createSchedule({ taskId: it.id, date: today(), mode: 'flexible',
      plannedMinutes: 120, note: '自动安排' }).schedule;
    transitionSchedule(dayA.id, 'done');
    const dupDoneReview = transitionSchedule(dayB.id, 'done');
    ok('复习 同任务同轮次幂等不重复生成',
      dupDoneReview.review.created === false && dupDoneReview.review.reason === 'exists'
      && state.schedules.filter(sc => isReviewSchedule(sc)
        && sc.status !== 'canceled').length === 1);
    const reviewToCancel = state.schedules.find(sc => isReviewSchedule(sc));
    const undoReview = transitionSchedule(dayA.id, 'undoDone', { confirm: true });
    ok('复习 撤销完成取消其生成的未完成复习并报告',
      undoReview.ok && undoReview.reviewCancel.canceled === 1
      && findSchedule(reviewToCancel.id).status === 'canceled');
    const redoReview = transitionSchedule(dayA.id, 'done');
    ok('复习 撤销后重新完成可再生成第1轮',
      redoReview.review.created === true
      && state.schedules.filter(sc => isReviewSchedule(sc)
        && sc.status === 'planned').length === 1);

    // 休息日顺延：目标日设为休息日 → 下一学习日
    resetPlanState();
    state.settings.plan.review = true;
    const restTarget = addDaysToDateStr(today(), 1);
    state.settings.plan.restDays = [dateObj(restTarget).getDay()];
    const wt = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const wSc = createSchedule({ taskId: wt.id, date: today(), mode: 'flexible',
      plannedMinutes: 120, note: '自动安排' }).schedule;
    const wDone = transitionSchedule(wSc.id, 'done');
    ok('复习 落在休息日顺延到下一学习日',
      wDone.review.created === true
      && wDone.review.schedule.date === addDaysToDateStr(today(), 2)
      && wDone.review.deferredReason === 'rest');

    // 每日上限 90：目标日已有 60 分钟复习，再加 60 超限 → 顺延次日
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    const capTask = ensurePlanTask(PLAN_SUBJECTS[2], '自动控制原理·期末复习（至第六章PID）', 210,
      ensurePlanSubject(PLAN_SUBJECTS[2]).subject).task;
    createSchedule({ taskId: capTask.id, date: addDaysToDateStr(today(), 1),
      mode: 'flexible', plannedMinutes: 60,
      note: '复习·第1轮（源计划 sch_existing，基数 200 分钟）' });
    const ct4 = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 200,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const capSc = createSchedule({ taskId: ct4.id, date: today(), mode: 'flexible',
      plannedMinutes: 200, note: '自动安排' }).schedule;
    const capDone = transitionSchedule(capSc.id, 'done');
    ok('复习 每日上限90超限顺延到下一学习日',
      capDone.review.created === true
      && capDone.review.schedule.date === addDaysToDateStr(today(), 2)
      && capDone.review.deferredReason === 'cap'
      && reviewMinutesOnDate(addDaysToDateStr(today(), 1)) === 60
      && reviewMinutesOnDate(addDaysToDateStr(today(), 2)) === 60);

    // 徽标与今日汇总；与自动生成并存（复习不占生成幂等名额）
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    state.settings.plan.sprintEnabled = false;
    const bt2 = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·基础阶段（武忠祥）', 180,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const todayReview = createSchedule({ taskId: bt2.id, date: today(), mode: 'flexible',
      plannedMinutes: 35, note: '复习·第2轮（源计划 sch_x，基数 120 分钟）' }).schedule;
    renderTodayPlan();
    ok('复习 今日计划徽标与今日复习汇总',
      document.getElementById('todayPlanList').innerHTML.includes('复习·第2轮')
      && document.getElementById('todayPlanSummary').textContent.includes('今日复习 1 项'));
    ok('复习 日视图行徽标',
      planRowHTML(findSchedule(todayReview.id), today()).includes('复习·第2轮'));
    const genWithReview = generateAutoPlan(1, today(), { adaptive: false });
    ok('复习 与自动生成并存不互相顶掉',
      genWithReview.created === 3
      && state.schedules.some(sc => sc.date === today() && sc.note === '自动安排'
        && sc.subject === '数学二')
      && findSchedule(todayReview.id).status === 'planned');
    // 保存兼容：review 随 settings 落盘且原始校验通过
    refreshDiskBaseline();
    ok('复习 保存兼容校验通过', saveQuiet() === true
      && validateRawState(JSON.parse(localStorage.getItem(KEY))).ok
      && JSON.parse(localStorage.getItem(KEY)).settings.plan.review === true);


    // ===== 整体检查批：数据往返不变量 / 连续番茄关联 / 复习身份 =====
    currentPage = 'tasks'; // 隔离 resize 防抖的 drawBars 计数（save 只重绘当前页）
    const ocAssertRoundTrip = name => {
      const v = validateRawState(clone(state));
      ok(name, v.ok, JSON.stringify(v.errors || []));
    };
    // P0：结转写入 closedBy=carryOver 后保存/重载/导入校验必须通过（防自锁）
    resetPlanState();
    const ocTask = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const ocOld = createSchedule({ taskId: ocTask.id, date: addDaysToDateStr(today(), -1),
      mode: 'flexible', plannedMinutes: 120 }).schedule;
    state.sessions.push({ id: 'sess_rt', date: addDaysToDateStr(today(), -1), minutes: 50,
      mode: 'pomodoro', taskId: ocTask.id, subject: '数学二', subjectId: ocTask.subjectId,
      taskName: ocTask.name, scheduleId: ocOld.id, isManual: false,
      startedAt: new Date(Date.now() - 86400000).toISOString(), endedAt: new Date(Date.now() - 86300000).toISOString(),
      createdAt: new Date().toISOString() });
    carryOverPartial();
    ocAssertRoundTrip('整体检查 结转后数据往返校验通过不自锁');
    generateAutoPlan(3, today(), { adaptive: false });
    ocAssertRoundTrip('整体检查 生成后数据往返校验通过');
    shiftSchedulesFrom(today(), { allowConflict: true });
    ocAssertRoundTrip('整体检查 整体推迟后数据往返校验通过');
    undoLastShift({ allowConflict: true });
    ocAssertRoundTrip('整体检查 撤销推迟后数据往返校验通过');
    cancelAutoSchedules(today());
    ocAssertRoundTrip('整体检查 批量取消后数据往返校验通过');

    // P1：连续番茄完成长计划（休息结束不丢 scheduleId/subjectId，达标自动完成+复习）
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    state.settings.focus = 25;
    const ocLongTask = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 50,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    const longPlan = createSchedule({ taskId: ocLongTask.id, date: today(), mode: 'flexible',
      plannedMinutes: 50, note: '自动安排' }).schedule;
    state.timer = freshTimer(false);
    Object.assign(state.timer, { taskId: ocLongTask.id, subject: '数学二', subjectId: ocLongTask.subjectId,
      scheduleId: longPlan.id, planned: 1500, remaining: 0, elapsed: 1500,
      sessionStartAt: Date.now() - 1500000, startedAt: Date.now() - 1500000, running: true });
    finishTimer(false);
    ok('整体检查 第一轮后进休息且保留计划关联',
      isBreakPhase(state.timer) && state.timer.scheduleId === longPlan.id
      && state.timer.subjectId === ocLongTask.subjectId && scheduleProgress(longPlan.id) === 25);
    exitBreakToFocus('休息结束');
    ok('整体检查 休息结束下一轮仍关联同一计划',
      state.timer.scheduleId === longPlan.id && state.timer.taskId === ocLongTask.id
      && state.timer.subjectId === ocLongTask.subjectId);
    Object.assign(state.timer, { planned: 1500, remaining: 0, elapsed: 1500,
      sessionStartAt: Date.now() - 1500000, startedAt: Date.now() - 1500000, running: true });
    finishTimer(false);
    ok('整体检查 连续番茄达标自动完成并生成复习',
      findSchedule(longPlan.id).status === 'done'
      && state.schedules.some(sc => isReviewSchedule(sc) && reviewInfoOf(sc).round === 1));
    ocAssertRoundTrip('整体检查 连续番茄结算后数据往返校验通过');
    // 非今天计划关联在开始/继承时被清掉
    const stalePlan = createSchedule({ taskId: ocLongTask.id, date: addDaysToDateStr(today(), -1),
      mode: 'flexible', plannedMinutes: 30 }).schedule;
    ok('整体检查 昨天计划不能作为新一轮关联',
      validTimerScheduleId(stalePlan.id, ocLongTask.id, null) === ''
      && validTimerScheduleId(stalePlan.id, ocLongTask.id, Date.now() - 86400000) === stalePlan.id);

    // 逾期复习结转/顺延保留复习身份；跳过复习后可重新生成
    resetPlanState();
    state.settings.plan.review = true;
    state.settings.plan.restDays = [];
    const ocReviewTask = ensurePlanTask(PLAN_SUBJECTS[2], '自动控制原理·期末复习（至第六章PID）', 210,
      ensurePlanSubject(PLAN_SUBJECTS[2]).subject).task;
    const rvOld = createSchedule({ taskId: ocReviewTask.id, date: addDaysToDateStr(today(), -1),
      mode: 'flexible', plannedMinutes: 60,
      note: '复习·第1轮（源计划 sch_src，基数 210 分钟）' }).schedule;
    carryOverOverdue();
    const rvNew = state.schedules.find(sc => sc.date === today() && sc.status === 'planned');
    ok('整体检查 逾期复习顺延保留轮次身份',
      rvNew && isReviewSchedule(rvNew) && reviewInfoOf(rvNew).round === 1);
    ocAssertRoundTrip('整体检查 复习顺延后数据往返校验通过');
    transitionSchedule(rvNew.id, 'skip');
    const srcPlan = createSchedule({ taskId: ocReviewTask.id, date: today(), mode: 'flexible',
      plannedMinutes: 210, note: '自动安排' }).schedule;
    const doneSrc = transitionSchedule(srcPlan.id, 'done');
    ok('整体检查 跳过复习后下次完成可重新生成同轮次',
      doneSrc.review && doneSrc.review.created === true && doneSrc.review.round === 1);

    // 手动安排过去日期拒绝；历史固定计划不挡冲突；推迟落休息日可预览
    resetPlanState();
    const ocManualTask = ensurePlanTask(PLAN_SUBJECTS[0], '数学二·极限（武忠祥）', 120,
      ensurePlanSubject(PLAN_SUBJECTS[0]).subject).task;
    ok('整体检查 手动安排过去日期被拒绝',
      manualArrangeTask(ocManualTask.id, { date: addDaysToDateStr(today(), -1), mode: 'flexible', plannedMinutes: 60 }).ok === false);
    // 固定时段放明天：放今天上午时，下午运行已到期、不可推迟，测试会随运行时刻翻转
    const ocFixedDate = addDaysToDateStr(today(), 1);
    const histFixed = createSchedule({ taskId: ocManualTask.id, date: ocFixedDate, mode: 'fixed',
      startTime: '09:00', endTime: '10:00' }).schedule;
    transitionSchedule(histFixed.id, 'done');
    const newFixed = manualArrangeTask(ocManualTask.id, { date: ocFixedDate, mode: 'fixed',
      startTime: '09:30', endTime: '10:30' });
    ok('整体检查 与已完成固定计划重叠不要求冲突确认', newFixed.ok === true);
    const ocRestDate = addDaysToDateStr(today(), 2);
    state.settings.plan.restDays = [new Date(ocRestDate + 'T12:00:00').getDay()];
    ok('整体检查 推迟预览报告落入休息日条数', shiftPreview(today()).restLanding >= 1);
    // staleAutoDone 徽标
    const staleSc = findSchedule(newFixed.schedule.id);
    staleSc.staleAutoDone = true;
    ok('整体检查 自动完成依据变化有徽标提示',
      planRowHTML(staleSc, today()).includes('自动完成依据已变化'));
    staleSc.staleAutoDone = false;
    // 生成重新启用归档科目有报告；同名异科任务不复用
    resetPlanState();
    const archSubj = ensurePlanSubject(PLAN_SUBJECTS[0]).subject;
    archSubj.archived = true; archSubj.enabled = false;
    const otherSubj = ensurePlanSubject(PLAN_SUBJECTS[1]).subject;
    state.tasks.push({ id: 'task_other_subj', name: '数学二·极限（武忠祥）', content: '',
      subject: otherSubj.name, subjectId: otherSubj.id, priority: '普通', due: '',
      estimate: 60, done: false, archived: false, completed: null, created: today() });
    state.settings.plan.sprintEnabled = true;
    const genReact = generateAutoPlan(1, today(), { adaptive: false });
    ok('整体检查 生成报告重新启用科目且同名异科不复用',
      genReact.reactivatedSubjects.includes('数学二')
      && state.schedules.filter(sc => sc.note === '自动安排' && sc.subject === '数学二')
        .every(sc => sc.taskId !== 'task_other_subj'));
    ocAssertRoundTrip('整体检查 生成报告场景数据往返校验通过');
    currentPage = 'home';

    Object.assign(state, savedParts);
    invalidateSessionIndex();
    refreshDiskBaseline();
  }

  // 全部清空：所有 myTomato_ 键消失，其他应用键保留（放最后，会删主数据）
  const clearRes = clearAllAppData();
  ok('P1-12 全部清空成功', clearRes.ok === true && clearRes.remaining.length === 0);
  ok('P1-12 全部清空后各 KEY 不存在',
     [KEY, PRE_IMPORT_BACKUP_KEY, IMPORT_SOURCE_BACKUP_KEY, TXN_STATE_KEY,
      MIGRATE_BACKUP_PREFIX + '20260101-000000000', RESCUE_KEY_PREFIX + '1']
       .every(k => localStorage.getItem(k) === null));
  ok('P1-12 全部清空不误删其他键', localStorage.getItem('other_app_key') === 'keep');
})();
`;

try {
  vm.runInContext(code + tests, sandbox, { filename: 'index-embedded.js' });
} catch (e) {
  console.error('运行失败:', e && e.stack || e);
  process.exit(1);
}

// ===== 补充：每日文案轮换 =====
try {
  const sandbox3 = createSandbox(makeStorage());
  vm.runInContext(code + `
  // 每日文案轮换：池数量、同日稳定、相邻不同、阶段切换
  __report('每日文案主池至少60组且字段齐全',
    DAILY_COPY.length >= 60 && DAILY_COPY.every(c => c.length === 5 && c.every(s => s && s.length >= 4)),
    'len=' + DAILY_COPY.length);
  {
    const plan = getPlanSettings();
    const bak = { restDays: plan.restDays, sprintEnabled: plan.sprintEnabled, sprintEndDate: plan.sprintEndDate };
    plan.restDays = []; plan.sprintEnabled = true; plan.sprintEndDate = '2027-01-05';
    const a1 = dailyCopyFor('2027-03-01'), a2 = dailyCopyFor('2027-03-01');
    __report('每日文案同日刷新稳定', a1.quote === a2.quote && a1.title === a2.title);
    let adjacentDiff = true; const seen = new Set();
    for (let i = 0; i < 64; i++) {
      const d = dateMinus('2027-03-01', -i);
      const c = dailyCopyFor(d);
      if (i && c.quote === dailyCopyFor(dateMinus(d, 1)).quote) adjacentDiff = false;
      seen.add(c.quote);
    }
    __report('每日文案相邻天不同且64天不重复', adjacentDiff && seen.size === 64, 'seen=' + seen.size);
    plan.restDays = [0];
    __report('每日文案冲刺期优先期末文案',
      DAILY_COPY_SPRINT.some(c => c[0] === dailyCopyFor('2026-12-24').quote));
    __report('每日文案休息日显示休息文案',
      DAILY_COPY_REST.some(c => c[0] === dailyCopyFor('2026-12-27').quote)); // 周日
    __report('每日文案目标达成显示完成文案',
      DAILY_COPY_DONE.some(c => c[0] === dailyCopyFor('2027-03-01', { goalDone: true }).quote));
    __report('每日文案跨午夜日期切换即换文案',
      dailyCopyFor('2027-03-01').quote !== dailyCopyFor('2027-03-02').quote
      && typeof renderDailyCopy === 'function');
    plan.restDays = bak.restDays; plan.sprintEnabled = bak.sprintEnabled; plan.sprintEndDate = bak.sprintEndDate;
  }

  `, sandbox3, { filename: 'index-embedded-copy.js' });
} catch (e) {
  results.push({ name: '补充 每日文案运行', ok: false, extra: String(e && e.stack || e) });
}

// ===== 补充：旧 ISO 数据整页重载不进保护态 =====
try {
  const storage2 = makeStorage();
  const now = Date.now();
  const legacyState = {
    schemaVersion: 6, tasks: [], schedules: [], sessions: [],
    subjects: [{ id: 'subj_math', name: '高等数学', color: '#FF6B8B', enabled: true, archived: false, builtIn: true }],
    settings: { dailyGoal: 4, weeklyGoal: 25, focus: 25, brk: 5, longBreak: 15, longEvery: 4, color: '#355B50', theme: 'library', bg: 'solid' },
    timer: { mode: 'pomodoro', phase: 'focus', running: false, startedAt: null,
      sessionStartAt: new Date(now - 300000).toISOString(), remaining: 1200, elapsed: 300,
      planned: 1500, taskId: '', subject: '', subjectId: '', pomodoroCount: 0, scheduleId: '' },
  };
  storage2.setItem('myTomato_v1_data', JSON.stringify(legacyState));
  const sandbox2 = createSandbox(storage2);
  vm.runInContext(code + `
    __report('补充 旧 ISO 数据重载不进保护态', loadFailure === null,
      loadFailure ? loadFailure.message : '');
    __report('补充 重载后 sessionStartAt 为数字毫秒', typeof state.timer.sessionStartAt === 'number');
    __report('补充 重载后保存成功', saveQuiet() === true);
    __report('补充 重载保存后磁盘为数字毫秒',
      typeof JSON.parse(localStorage.getItem(KEY)).timer.sessionStartAt === 'number');
  `, sandbox2, { filename: 'index-embedded-reload.js' });
} catch (e) {
  results.push({ name: '补充 旧 ISO 重载运行', ok: false, extra: String(e && e.stack || e) });
}



// ===== P2-5：存储被禁用时整页仍渲染并进入保护态 =====
try {
  const deniedStorage = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('denied'); },
    removeItem: () => { throw new Error('denied'); },
  };
  const sandbox3 = createSandbox(deniedStorage);
  vm.runInContext(code + `
    __report('P2-5 存储禁用时脚本不中断且进保护态', loadFailure !== null,
      loadFailure ? loadFailure.message : 'no loadFailure');
    __report('P2-5 存储禁用时标记不可用', storageUnavailable === true);
    __report('P2-5 存储禁用时界面已渲染', !!document.getElementById('homeMetrics'));
  `, sandbox3, { filename: 'index-embedded-denied.js' });
} catch (e) {
  results.push({ name: 'P2-5 存储禁用重载运行', ok: false, extra: String(e && e.stack || e) });
}

// ===== E：Service Worker 逻辑测试（stub caches/fetch）=====
async function runSwTests() {
  const swCode = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
  new vm.Script(swCode, { filename: 'sw.js' });
  const ok = (name, cond, extra) => results.push({ name, ok: !!cond, extra: extra || '' });
  ok('E CACHE 已 bump 到 r4', swCode.includes("const CACHE = 'mytomato-r4'"));
  ok('P2-3 SW 预缓存单入口（无 ./ 重复）',
    swCode.includes("'./index.html'") && !/^\s*'\.\/',/m.test(swCode)
    && swCode.includes("networkFirst(request, ['./index.html'], event)"));
  ok('E 页面监听 SW 更新提示', html.includes('controllerchange') && html.includes('新版本已就绪'));
  ok('E 注册失败有提示', html.includes('离线功能未启用'));
  ok('P2-2 统计范围 5 列网格', html.includes('grid-template-columns:repeat(5,minmax(0,1fr))'));
  ok('P2-2 科目管理行用主题变量', html.includes('.subject-mgr-item{') && html.includes('background:var(--bg);'));
  ok('P2-2 横幅玻璃拟态无深色实底', html.includes('background-color:rgba(255,252,245,.16)') && !html.includes('background-color:#33413a'));
  ok('P2-2 PNG 页脚随画布高度', html.includes('70, c.height - 50'));
  ok('P2-4 弹窗语义 role/aria-modal/labelledby',
    (html.match(/role="dialog" aria-modal="true" aria-labelledby=/g) || []).length === 4);
  ok('P2-4 toast aria-live 初始 polite',
    html.includes('id="toast" role="status" aria-live="polite" aria-atomic="true"'));
  ok('P2-4 导航/切换按钮初始 aria 状态',
    html.includes('data-page="home" aria-current="page"')
    && html.includes('data-mode="pomodoro" aria-pressed="true"')
    && html.includes('data-range="day" aria-pressed="true"'));
  ok('P2-4 表单标签关联',
    html.includes('for="dailyGoal"') && html.includes('for="weeklyGoal"')
    && html.includes('id="taskFilter" aria-label="按状态筛选任务"')
    && html.includes('id="customStart" aria-label="自定义范围开始日期"'));
  ok('P2-4 canvas role=img 初始标签', (html.match(/<canvas[^>]*role="img"/g) || []).length >= 3);
  ok('P2-4 触控热区 44px（伪元素扩热区）',
    html.includes('.check:after{content:"";position:absolute;inset:-12px}')
    && html.includes('.color-dot:after{content:"";position:absolute;inset:-9px}')
    && html.includes('min-height:44px'));
  ok('P2-4 focus-visible 含 textarea', html.includes('textarea:focus-visible'));
  ok('P2-4 prefers-reduced-motion', html.includes('@media (prefers-reduced-motion: reduce)'));
  ok('P2-4 小屏日历与输入 16px 防缩放',
    html.includes('@media(max-width:380px)') && html.includes('.custom-range-row input{font-size:16px'));
  ok('计划视图 页面 id 无重复', (() => {
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
    return new Set(ids).size === ids.length;
  })());
  ok('计划视图 日/周/未安排入口与 aria-pressed',
    html.includes('data-plan-view="day" aria-pressed="false"')
    && html.includes('data-plan-view="week" aria-pressed="false"')
    && html.includes('id="planUnplannedCard"')
    && html.includes('id="scheduleModal" role="dialog"'));
  ok('P2-4 toast 移动端避开底部导航',
    html.includes('.toast{bottom:calc(88px + env(safe-area-inset-bottom))}'));
  // 首页励志横幅玻璃拟态：半透明 + backdrop blur，不得回退深色实底
  const bannerBlocks = [...html.matchAll(/(?:^|\n)(?::root\[data-theme="night"\] )?\.motivation-banner\{([^}]*)\}/g)].map(m => m[1]);
  const bannerBlurs = bannerBlocks.flatMap(b => [...b.matchAll(/backdrop-filter:[^;]*blur\((\d+)px\)/g)].map(m => Number(m[1])));
  ok('横幅透明无模糊背景清晰透出（无 backdrop blur 或 blur≤2）',
    bannerBlocks.length >= 2
    && bannerBlurs.every(b => b <= 2)
    && bannerBlocks.every(b => !/backdrop-filter/.test(b) || /blur\([0-2]px\)/.test(b)));
  const bannerAlpha = Number((html.match(/\.motivation-banner\{[^}]*background-color:rgba\(255,252,245,([\d.]+)\)/) || [])[1]);
  const bannerNightAlpha = Number((html.match(/data-theme="night"\] \.motivation-banner\{[^}]*background-color:rgba\(28,42,36,([\d.]+)\)/) || [])[1]);
  ok('横幅近无底玻璃 alpha≤.20 且衬底渐变≤.14 透出背景',
    bannerAlpha > 0 && bannerAlpha <= .20
    && bannerNightAlpha > 0 && bannerNightAlpha <= .20
    && !/\.motivation-banner\{[^}]*min-height:(?:9\d|\d{3,})px/.test(html)
    && /\.motivation-banner\{[^}]*align-items:center/.test(html)
    && html.includes('rgba(255,252,245,.14) 100%')
    && !html.includes('rgba(255,252,245,.58) 100%')
    && !html.includes('background-color:#33413a')
    && !html.includes('rgba(25,28,25,.74)'));
  ok('横幅深色文字与夜间玻璃样式',
    html.includes('.motivation-banner .banner-quote{color:#26332b')
    && html.includes(':root[data-theme="night"] .motivation-banner{')
    && html.includes('background-color:rgba(28,42,36,.20)'));
  ok('横幅不再单独铺背景图遮住全局背景',
    !html.includes("bg === 'dream_shore' ? `url("));
  // iOS Safari date/time 固有最小宽度撑开 grid 列：全局锁宽 + 容器列 minmax(0,1fr)
  ok('date/time 输入框防溢出 appearance:none+!important锁宽（iOS真机）',
    html.includes('-webkit-appearance:none;appearance:none;')
    && html.includes('max-width:100%!important;min-width:0!important')
    && html.includes('.field input[type="date"],.field input[type="time"]{width:100%!important}')
    && html.includes('::-webkit-date-and-time-value{text-align:left;margin:0}')
    && html.includes('.field{display:grid;grid-template-columns:minmax(0,1fr)')
    && html.includes('.field input,.field select,.field textarea{width:100%;max-width:100%;min-width:0;box-sizing:border-box;'));
  ok('各处日期/表单容器列可收缩不溢出',
    html.includes('.plan-date-nav input[type=date]{flex:1 1 140px;min-width:0;max-width:100%')
    && html.includes('.form-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)')
    && html.includes('.plan-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)')
    && !html.includes('style="min-width:180px"'));
  ok('整体检查 布局网格列可收缩与安全区',
    html.includes('grid-template-columns:repeat(7,minmax(0,1fr))')
    && html.includes('calc(76px + env(safe-area-inset-bottom))')
    && html.includes('safe-area-inset-left'));
  ok('整体检查 热区与弹窗滚动锁定',
    html.includes('.task-title-btn{') && html.includes('min-height:44px;\n}')
    && html.includes("document.body.style.overflow = 'hidden'")
    && html.includes('.toast{position:fixed;bottom:26px;pointer-events:none'));
  ok('整体检查 横幅衬底已减弱防洗白与饼图标签钳制',
    html.includes('rgba(255,252,245,.14) 100%') && !html.includes('rgba(255,252,245,.58)')
    && html.includes('ctx.measureText(label).width')
    && html.includes("w < 420 ? `${pct.toFixed(1)}%`"));
  ok('整体检查 SW 只接管首页导航且弱网后台更新',
    swCode.includes("url.pathname.endsWith('/index.html')")
    && swCode.includes('networkPromise.then'));
  const ORIGIN = 'https://example.com';
  const keyOf = k => {
    const raw = typeof k === 'string' ? k : k.url;
    const u = new URL(raw, ORIGIN + '/my-tomato/');
    return u.pathname.replace(/\/$/, '/index.html');
  };
  function makeSw(fetchImpl) {
    const store = new Map();
    const timers = [];
    const cache = {
      match: async k => {
        const hit = store.get(keyOf(k));
        return hit ? hit.clone() : undefined;
      },
      put: async (k, res) => { store.set(keyOf(k), res.clone()); },
      addAll: async urls => { for (const u of urls) store.set(keyOf(u), new Response('core:' + u)); },
    };
    const listeners = {};
    const sandbox = {
      console, URL, Response, Promise,
      setTimeout: (fn, ms) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
      fetch: fetchImpl,
      caches: {
        open: async () => cache,
        keys: async () => ['mytomato-r3'],
        delete: async () => true,
      },
    };
    sandbox.self = sandbox;
    sandbox.location = { origin: ORIGIN };
    sandbox.skipWaiting = async () => {};
    sandbox.clients = { claim: async () => {} };
    sandbox.addEventListener = (ev, fn) => { listeners[ev] = fn; };
    vm.createContext(sandbox);
    vm.runInContext(swCode, sandbox, { filename: 'sw.js' });
    const fire = req => {
      const ev = { request: req, _res: null, _wait: [],
        respondWith(p) { this._res = Promise.resolve(p); },
        waitUntil(p) { this._wait.push(Promise.resolve(p)); } };
      listeners.fetch(ev);
      return ev;
    };
    return { store, cache, timers, fire, listeners };
  }
  const navReq = { method: 'GET', mode: 'navigate', destination: 'document', url: ORIGIN + '/my-tomato/' };
  const manifestReq = { method: 'GET', mode: 'cors', destination: 'manifest', url: ORIGIN + '/my-tomato/manifest.webmanifest' };
  const iconReq = { method: 'GET', mode: 'no-cors', destination: 'image', url: ORIGIN + '/my-tomato/icon-192.png' };

  // 导航 ok：返回新版并写入缓存（离线不再是旧版）
  {
    const sw = makeSw(async () => new Response('NEW-INDEX', { status: 200 }));
    await sw.cache.put('./index.html', new Response('OLD-INDEX'));
    const ev = sw.fire({ ...navReq });
    const res = await ev._res;
    ok('E 导航 ok 返回新版', (await res.text()) === 'NEW-INDEX');
    const cached = await sw.cache.match('./index.html');
    ok('E 导航 ok 写入离线缓存', cached && (await cached.text()) === 'NEW-INDEX');
  }
  // 导航 500：回退缓存，不把错误页给用户
  {
    const sw = makeSw(async () => new Response('SERVER ERROR', { status: 500 }));
    await sw.cache.put('./index.html', new Response('OLD-INDEX'));
    const res = await sw.fire({ ...navReq })._res;
    ok('E 导航 500 回退缓存', (await res.text()) === 'OLD-INDEX');
  }
  // 导航断网：回退缓存
  {
    const sw = makeSw(async () => { throw new Error('offline'); });
    await sw.cache.put('./index.html', new Response('OLD-INDEX'));
    const res = await sw.fire({ ...navReq })._res;
    ok('E 导航断网回退缓存', (await res.text()) === 'OLD-INDEX');
  }
  // 导航超时：回退缓存（手动触发超时定时器）
  {
    const sw = makeSw(() => new Promise(() => {}));
    await sw.cache.put('./index.html', new Response('OLD-INDEX'));
    const ev = sw.fire({ ...navReq });
    await new Promise(r => setImmediate(r));
    sw.timers.forEach(fn => fn());
    const res = await ev._res;
    ok('E 导航超时回退缓存', (await res.text()) === 'OLD-INDEX');
  }
  // manifest 网络优先：新版生效并写缓存；500 回退缓存
  {
    const sw = makeSw(async () => new Response('NEW-MANIFEST', { status: 200 }));
    await sw.cache.put('./manifest.webmanifest', new Response('OLD-MANIFEST'));
    const res = await sw.fire({ ...manifestReq })._res;
    ok('E manifest 返回新版', (await res.text()) === 'NEW-MANIFEST');
    const cached = await sw.cache.match('./manifest.webmanifest');
    ok('E manifest 写入缓存', cached && (await cached.text()) === 'NEW-MANIFEST');
  }
  {
    const sw = makeSw(async () => new Response('ERR', { status: 500 }));
    await sw.cache.put('./manifest.webmanifest', new Response('OLD-MANIFEST'));
    const res = await sw.fire({ ...manifestReq })._res;
    ok('E manifest 500 回退缓存', (await res.text()) === 'OLD-MANIFEST');
  }
  // 安装预缓存后断网导航（./ 与 ./index.html 两种 URL）都能打开
  {
    const sw = makeSw(async () => { throw new Error('offline'); });
    const installEv = { _wait: [], waitUntil(p) { this._wait.push(Promise.resolve(p)); } };
    sw.listeners.install(installEv);
    await Promise.all(installEv._wait);
    ok('P2-3 SW 安装预缓存 6 个文件', sw.store.size === 6, 'size=' + sw.store.size);
    const resRoot = await sw.fire({ ...navReq })._res;
    ok('P2-3 SW 断网导航 ./ 回退单入口缓存',
      (await resRoot.text()) === 'core:./index.html');
    const resIndex = await sw.fire({ ...navReq, url: ORIGIN + '/my-tomato/index.html' })._res;
    ok('P2-3 SW 断网导航 index.html 回退缓存',
      (await resIndex.text()) === 'core:./index.html');
  }
  // 静态资源 SWR：先给缓存，后台更新
  {
    const sw = makeSw(async () => {
      const r = new Response('NEW-ICON', { status: 200 });
      Object.defineProperty(r, 'type', { value: 'basic' });
      return r;
    });
    await sw.cache.put(iconReq, new Response('OLD-ICON'));
    const ev = sw.fire({ ...iconReq });
    const res = await ev._res;
    ok('E 静态资源先返回缓存', (await res.text()) === 'OLD-ICON');
    await Promise.all(ev._wait);
    const cached = await sw.cache.match(iconReq);
    ok('E 静态资源后台已更新缓存', cached && (await cached.text()) === 'NEW-ICON');
  }
}

(async () => {
  try {
    if (sandbox.__notifyPromise) await sandbox.__notifyPromise;
    if (sandbox.__resizePromise) {
      const draws = await sandbox.__resizePromise;
      results.push({ name: 'P2-3 resize 防抖只重绘一次', ok: draws === 1, extra: 'draws=' + draws });
    }
    results.push({
      name: 'A 优先 SW showNotification',
      ok: Array.isArray(sandbox.__swNotifyCalls) && sandbox.__swNotifyCalls.length === 1
        && /休息结束/.test(sandbox.__swNotifyCalls[0].body || ''),
      extra: JSON.stringify(sandbox.__swNotifyCalls || []),
    });
    await runSwTests();
  } catch (e) {
    results.push({ name: 'E SW 测试运行', ok: false, extra: String(e && e.stack || e) });
  }
  let failed = 0;
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : ' :: ' + r.extra}`);
    if (!r.ok) failed++;
  }
  console.log(`\n共 ${results.length} 项，失败 ${failed} 项`);
  process.exit(failed ? 1 : 0);
})();
