// 学习通登录模块：扫码 / 账密 / 粘贴导入 / 从浏览器导出
// 全部为纯 HTTP；账密加密算法从 passport2 的 util.js 还原（AES-128-CBC，key=iv="u2oh6Vu^HWe4_AES"）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';
const PASSPORT = 'https://passport2.chaoxing.com';
const AES_KEY = 'u2oh6Vu^HWe4_AES';

export function encryptByAES(message, key = AES_KEY) {
  const k = Buffer.from(key, 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', k, k); // iv = key
  return Buffer.concat([cipher.update(String(message), 'utf8'), cipher.final()]).toString('base64');
}

// ---------- 极简 cookie jar ----------
export class CookieJar {
  constructor(init = {}) { this.map = new Map(Object.entries(init)); }
  absorb(res) {
    const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const stored = [];
    for (const line of list) {
      const parts = line.split(';').map((s) => s.trim());
      const [pair, ...attrs] = parts;
      const idx = pair.indexOf('=');
      if (idx < 1) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      const a = {};
      for (const at of attrs) {
        const [k, v] = at.split('=');
        a[k.toLowerCase()] = v ?? '';
      }
      this.map.set(name, value);
      stored.push({
        name, value,
        domain: a.domain || '.chaoxing.com',
        path: a.path || '/',
        secure: /secure/i.test(at(attrs)),
        httpOnly: /httponly/i.test(at(attrs)),
        expires: a['max-age'] ? Date.now() / 1000 + Number(a['max-age']) : 0,
      });
    }
    return stored;
  }
  header() { return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  toJSON() { return Object.fromEntries(this.map); }
  static fromJSON(o) { return new CookieJar(o || {}); }
}
const at = (attrs) => attrs.join(';');

// ---------- 通用请求 ----------
async function jreq(jar, url, opts = {}) {
  const res = await fetch(url, {
    method: opts.method || 'GET',
    body: opts.body,
    headers: {
      'User-Agent': UA,
      Cookie: jar.header(),
      Referer: opts.referer || `${PASSPORT}/login?fid=12&refer=https%3A%2F%2Fi.chaoxing.com`,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(opts.body ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' } : {}),
      ...(opts.headers || {}),
    },
    redirect: 'manual',
  });
  jar.absorb(res);
  const isRedirect = res.status >= 300 && res.status < 400;
  return { status: res.status, location: res.headers.get('location'), text: isRedirect ? '' : await res.text() };
}

// ---------- cookie 落盘 ----------
export function saveCookies(list, cookiesPath) {
  const dir = path.dirname(cookiesPath);
  fs.mkdirSync(dir, { recursive: true });
  // 合并去重（同名同域只留一条）
  const map = new Map();
  let existing = [];
  if (fs.existsSync(cookiesPath)) {
    try { existing = JSON.parse(fs.readFileSync(cookiesPath, 'utf8')); } catch {}
    // 覆盖前先备份，防止误把有效登录态写坏
    const bak = `${cookiesPath}.bak`;
    try { fs.copyFileSync(cookiesPath, bak); } catch {}
  }
  for (const c of [...existing, ...list]) {
    if (!c || !c.name) continue;
    map.set(`${c.domain}|${c.name}`, {
      name: c.name, value: c.value,
      domain: c.domain || '.chaoxing.com', path: c.path || '/',
      secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly), expires: c.expires || 0,
    });
  }
  const out = [...map.values()];
  fs.writeFileSync(cookiesPath, JSON.stringify(out, null, 2), 'utf8');
  return out;
}

/** 覆盖前对比：哪些已有 cookie 被新值替换了 */
export function diffOverwritten(beforeList, afterList) {
  const before = new Map((beforeList || []).filter((c) => c?.name).map((c) => [`${c.domain}|${c.name}`, c.value]));
  const changed = [];
  for (const c of afterList || []) {
    const k = `${c.domain}|${c.name}`;
    if (before.has(k) && before.get(k) !== c.value) changed.push(c.name);
  }
  return [...new Set(changed)];
}

// ---------- A. 扫码登录 ----------
export async function qrStart(qrSessionPath) {
  const jar = new CookieJar();
  await jreq(jar, `${PASSPORT}/login?fid=12&refer=https%3A%2F%2Fi.chaoxing.com`);
  const r = await jreq(jar, `${PASSPORT}/refreshQRCode`, { method: 'POST', body: '' });
  const j = JSON.parse(r.text);
  if (!j.uuid) throw new Error('取二维码失败：' + r.text.slice(0, 200));

  const img = await fetch(`${PASSPORT}/createqr?uuid=${j.uuid}&fid=-1`, { headers: { 'User-Agent': UA, Cookie: jar.header() } });
  const buf = Buffer.from(await img.arrayBuffer());
  const imgPath = path.join(path.dirname(qrSessionPath), 'login-qr.png');
  fs.mkdirSync(path.dirname(imgPath), { recursive: true });
  fs.writeFileSync(imgPath, buf);

  fs.writeFileSync(qrSessionPath, JSON.stringify({
    uuid: j.uuid, enc: j.enc, jar: jar.toJSON(), at: Date.now(),
  }, null, 2), 'utf8');

  return {
    uuid: j.uuid, enc: j.enc,
    qrImagePath: imgPath,
    qrImageUrl: `${PASSPORT}/createqr?uuid=${j.uuid}&fid=-1`,
    howTo: '用手机「学习通」App 扫描 login-qr.png 里的二维码，确认登录后再调用 cx_login_qr_poll',
  };
}

export async function qrPoll(qrSessionPath, cookiesPath) {
  if (!fs.existsSync(qrSessionPath)) throw new Error('还没有进行中的扫码会话，请先调用 cx_login_qr_start');
  const s = JSON.parse(fs.readFileSync(qrSessionPath, 'utf8'));
  if (Date.now() - s.at > 5 * 60 * 1000) throw new Error('二维码已超过 5 分钟，请重新调用 cx_login_qr_start');

  const jar = CookieJar.fromJSON(s.jar);
  const r = await jreq(jar, `${PASSPORT}/getauthstatus/v2`, {
    method: 'POST', body: new URLSearchParams({ enc: s.enc, uuid: s.uuid, doubleFactorLogin: '0' }).toString(),
  });
  let j = {};
  try { j = JSON.parse(r.text); } catch {}

  if (!j.status) {
    // type: 2=会话失效 3=未登录(待扫描)
    return { loggedIn: false, raw: j, hint: j.type === 3 ? '等待扫码确认' : (j.mes || '未登录') };
  }

  // 登录成功：补访问主站把剩余 cookie 收齐
  const collected = [];
  const finish = async (url) => {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: jar.header() }, redirect: 'manual' });
    const list = jar.absorb(res);
    collected.push(...list);
    return res;
  };
  await finish(j.url || 'https://i.chaoxing.com/base');
  // 把 jar 里的都转成 cookie 条目
  const jarList = [...jar.map.entries()].map(([name, value]) => ({
    name, value, domain: '.chaoxing.com', path: '/', secure: true, httpOnly: false, expires: 0,
  }));
  const saved = saveCookies([...collected, ...jarList], cookiesPath);
  fs.writeFileSync(qrSessionPath, JSON.stringify({ ...s, done: true, at: s.at }, null, 2), 'utf8');
  return { loggedIn: true, cookieCount: saved.length, cookiesPath, userName: j.name || j.uname || null };
}

// ---------- B. 账号密码登录 ----------
export async function loginByAccount({ phone, password, fid = '-1', cookiesPath }) {
  if (!phone || !password) throw new Error('需要用户名(手机号/学号)和密码');
  const jar = new CookieJar();
  await jreq(jar, `${PASSPORT}/login?fid=${fid}&refer=https%3A%2F%2Fi.chaoxing.com`);

  const body = new URLSearchParams({
    fid: String(fid),
    uname: encryptByAES(phone),
    password: encryptByAES(password),
    refer: 'https://i.chaoxing.com',
    t: 'true',
    forbidotherlogin: '0',
    validate: '',
    doubleFactorLogin: '0',
    independentId: '0',
    independentNameId: '0',
  }).toString();

  const r = await jreq(jar, `${PASSPORT}/fanyalogin`, { method: 'POST', body });
  let j = {};
  try { j = JSON.parse(r.text); } catch {}
  if (!j.status) {
    return { loggedIn: false, raw: j, hint: j.msg2 || j.mes || j.msg || '登录失败' };
  }
  // 跟一次主站，收齐 cookie
  const target = !j.url ? 'https://i.chaoxing.com/base'
    : (j.url.startsWith('http') ? j.url : `${PASSPORT}${j.url.startsWith('/') ? '' : '/'}${j.url}`);
  const res = await fetch(target, { headers: { 'User-Agent': UA, Cookie: jar.header() }, redirect: 'manual' });
  const setList = jar.absorb(res);
  const jarList = [...jar.map.entries()].map(([name, value]) => ({
    name, value, domain: '.chaoxing.com', path: '/', secure: true, httpOnly: false, expires: 0,
  }));
  const saved = saveCookies([...setList, ...jarList], cookiesPath);
  return { loggedIn: true, cookieCount: saved.length, cookiesPath, userName: j.name || j.uname || null, needCaptcha: Boolean(j.needVcode) };
}

// ---------- C. 粘贴导入（F12 / 抓包复制都行） ----------
export function importCookiesFromText(text, cookiesPath) {
  const t = String(text || '');
  const found = new Map();
  // name=value 形式（cookie 面板 / curl 头）
  for (const m of t.matchAll(/(?:^|[;\s"'`])([A-Za-z_][A-Za-z0-9_.-]{1,40})=([^\s;"'`]+)/g)) {
    found.set(m[1], m[2]);
  }
  const KEY = ['_uid', '_d', 'UID', 'uf', 'xxtenc', 'fid', 'vc3', 'p_auth_token', 'cx_p_token', 'JSESSIONID', 'route', 'spaceFid', 'spaceFidEnc', 'spaceRoleId', 'space_version', 'DSSTASH_LOG', 'tl', 'jrose', 'INGRESSCOOKIE'];
  const list = [...found.entries()]
    .filter(([k]) => KEY.includes(k))
    .map(([name, value]) => ({ name, value, domain: '.chaoxing.com', path: '/', secure: true, httpOnly: false, expires: 0 }));
  if (!list.length) throw new Error('没从文本里识别出学习通 cookie（至少要有 _uid / _d / uf 之一）');
  const core = list.filter((c) => ['_uid', '_d', 'uf', 'UID', 'xxtenc'].includes(c.name)).length;
  if (core < 2) throw new Error('识别到的核心 cookie 太少（至少需要 _uid/_d/uf 里 2 个），为安全起见不写入');
  let before = [];
  if (fs.existsSync(cookiesPath)) { try { before = JSON.parse(fs.readFileSync(cookiesPath, 'utf8')); } catch {} }
  const saved = saveCookies(list, cookiesPath);
  const overwritten = diffOverwritten(before, saved);
  return {
    imported: list.map((c) => c.name),
    cookieCount: saved.length,
    cookiesPath,
    overwroteExisting: overwritten,
    backup: `${cookiesPath}.bak`,
    warn: overwritten.length ? `这些已有 cookie 被新值替换了：${overwritten.join(', ')}。如果新值不对，可用备份文件还原。` : null,
  };
}

// ---------- D. 从本地调试浏览器导出 ----------
export async function exportFromBrowser({ port = 9421, cookiesPath }) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('调试浏览器里没有可用的页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  await new Promise((r, rej) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const r = await send('Network.getAllCookies');
  ws.close();
  const all = r.result?.cookies || [];
  const keep = all.filter((c) => /chaoxing\.com|cldisk\.com|mycospxk\.com/i.test(c.domain))
    .map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      secure: c.secure, httpOnly: c.httpOnly, expires: c.expires,
    }));
  if (!keep.length) throw new Error('浏览器里没有学习通 cookie（可能没登录，或调试端口不对）');
  const saved = saveCookies(keep, cookiesPath);
  return { cookieCount: saved.length, cookiesPath, port };
}
