// 学习通（超星）纯 HTTP 客户端 —— 全部接口均为实测通过
// 不依赖浏览器；只需要一份从浏览器导出的 cookies.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';
const MOOC2 = 'https://mooc2-ans.chaoxing.com';
const MOOC1 = 'https://mooc1.chaoxing.com';
const MOBILE = 'https://mobilelearn.chaoxing.com';
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp']);

const stripTags = (s) => String(s || '').replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\s+/g, ' ').trim();

const unescapeAttr = (s) => String(s || '')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export class ChaoxingError extends Error {
  constructor(message, code = 'chaoxing_error', detail) {
    super(message); this.name = 'ChaoxingError'; this.code = code; this.detail = detail;
  }
}

export class ChaoxingClient {
  constructor(opts = {}) {
    this.cookiesPath = opts.cookiesPath || process.env.CHAOXING_COOKIES
      || path.join(os.homedir(), '.chaoxing-mcp', 'cookies.json');
    this.fid = String(opts.fid || process.env.CHAOXING_FID || '1641');
    // 请求节流：避免触发学习通反爬（9010）。可用 CHAOXING_THROTTLE_MS 调整。
    this.throttleMs = Number(opts.throttleMs ?? process.env.CHAOXING_THROTTLE_MS ?? 400);
    this._cookies = null;
    this._courses = null;
    this._tokenCache = new Map();
  }

  // ---------- 基础设施 ----------
  /** 登录态变更后清空所有缓存 */
  reload() {
    this._cookies = null;
    this._courses = null;
    this._tokenCache.clear();
  }

  get cookies() {
    if (this._cookies) return this._cookies;
    if (!fs.existsSync(this.cookiesPath)) {
      throw new ChaoxingError(
        `找不到 cookies 文件：${this.cookiesPath}。请先用 export-cookies.mjs 从已登录浏览器导出。`,
        'no_cookies');
    }
    this._cookies = JSON.parse(fs.readFileSync(this.cookiesPath, 'utf8'));
    return this._cookies;
  }

  cookieHeader(url) {
    const u = new URL(url);
    return this.cookies.filter((c) => {
      const d = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
      return u.hostname === d || u.hostname.endsWith('.' + d) || u.hostname === c.domain;
    }).map((c) => `${c.name}=${c.value}`).join('; ');
  }

  async req(url, opts = {}) {
    const abs = new URL(url, MOOC1).href;
    const res = await fetch(abs, {
      method: opts.method || 'GET',
      body: opts.body,
      headers: {
        'User-Agent': UA,
        Cookie: this.cookieHeader(abs),
        Referer: opts.referer || abs,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        ...(opts.body ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' } : {}),
        ...(opts.headers || {}),
      },
      redirect: 'manual',
    });
    const isRedirect = res.status >= 300 && res.status < 400;
    const text = isRedirect ? '' : await res.text();
    return { status: res.status, location: res.headers.get('location'), text, contentType: res.headers.get('content-type') || '' };
  }

  static isAntispider(url, text) {
    return /antispiderShowVerify|antispider/i.test(url || '')
      || /输入图片中的验证码|【9010】|9010/.test((text || '').slice(0, 4000));
  }

  async follow(url, referer, max = 6) {
    let cur = new URL(url, MOOC1).href;
    let r = await this.req(cur, { referer });
    for (let i = 0; i < max && r.status >= 300 && r.status < 400 && r.location; i++) {
      cur = new URL(r.location, cur).href;
      r = await this.req(cur, { referer: referer || url });
    }
    if (ChaoxingClient.isAntispider(cur, r.text)) {
      throw new ChaoxingError(
        '被学习通反爬拦截（9010 需要图片验证码）。不是接口变了，是请求太频繁。请停 10~30 分钟后再试，并降低频率。',
        'antispider_blocked',
        { url: cur.slice(0, 120) });
    }
    return { ...r, url: cur };
  }

  sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // ---------- 课程 ----------
  async getCourses(force = false) {
    if (this._courses && !force) return this._courses;
    const body = new URLSearchParams({
      courseType: 1, courseFolderId: 0, query: '', pageHeader: 'stuPageHeader', single: '',
      superstarClass: 2, isFirefly: 0, courseLevelLabelId: 0, fid: '', from: '',
    }).toString();
    const r = await this.req(`${MOOC2}/mooc2-ans/visit/courselistdata`, {
      method: 'POST', body, referer: `${MOOC2}/visit/interaction`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    });
    const out = [];
    const seen = new Set();
    for (const m of r.text.matchAll(/<div class="course clearfix([^"]*)"[^>]*info="(\d+)_(\d+)"[^>]*id="c_(\d+)"[^>]*>([\s\S]*?)(?=<div class="course clearfix|$)/g)) {
      const [, , clazzId, cpi, courseId, body2] = m;
      const key = courseId + '/' + clazzId;
      if (seen.has(key)) continue;
      seen.add(key);
      const name = (body2.match(/class="course-name[^"]*"[^>]*title="([^"]*)"/) || [])[1] || '';
      const titles = [...body2.matchAll(/<p class="[^"]*line2[^"]*"[^>]*title="([^"]*)"/g)].map((x) => x[1]);
      out.push({
        courseId, clazzId, cpi,
        name: unescapeAttr(name).replace(/&nbsp;/g, ' ').trim(),
        school: (titles[0] || '').trim(),
        teacher: (titles[1] || '').replace(/&nbsp;/g, ' ').trim(),
      });
    }
    if (!out.length) throw new ChaoxingError('课程列表为空：cookie 可能已过期', 'cookie_expired');
    this._courses = out;
    return out;
  }

  findCourse(keyword) {
    const k = String(keyword || '').trim();
    if (!k) throw new ChaoxingError('需要提供课程名关键词', 'bad_argument');
    const list = [...this._tokenCache.keys()].length ? null : null;
    return null;
  }

  // ---------- 课程令牌 ----------
  async courseTokens(course) {
    const key = course.courseId + '/' + course.clazzId;
    const hit = this._tokenCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.value;
    const entry = `${MOOC1}/visit/stucoursemiddle?courseid=${course.courseId}&clazzid=${course.clazzId}&cpi=${course.cpi}&ismooc2=1&v=2`;
    if (this.throttleMs) await this.sleep(this.throttleMs);
    const r = await this.follow(entry, entry);
    if (r.status !== 200) {
      throw new ChaoxingError(
        `打开课程页失败（HTTP ${r.status}）`,
        r.status === 202 ? 'antispider_blocked' : 'course_page_failed',
        { status: r.status, hint: r.status === 202 ? '202 通常是反爬页面，等一会儿再试' : undefined });
    }
    const q = new URL(r.url).searchParams;
    const value = {
      pageUrl: r.url,
      t: q.get('t'),
      stuenc: q.get('enc'),
      workEnc: (r.text.match(/id="workEnc"[^>]*value="([0-9a-f]*)"/) || [])[1],
    };
    this._tokenCache.set(key, { at: Date.now(), value });
    return value;
  }

  // ---------- 作业列表 ----------
  parseWorkItems(html) {
    return [...html.matchAll(/<li\b[^>]*\bdata="([^"]*)"[^>]*>([\s\S]*?)<\/li>/g)].map((m) => {
      const detailUrl = unescapeAttr(m[1]);
      const inner = m[2];
      return {
        workId: (detailUrl.match(/workId=(\d+)/) || [])[1] || '',
        answerId: (detailUrl.match(/answerId=(\d+)/) || [])[1] || '',
        name: stripTags((inner.match(/class="overHidden2[^"]*"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || ''),
        status: stripTags((inner.match(/class="status[^"]*"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || ''),
        remain: stripTags((inner.match(/class="time[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || ''),
        detailUrl,
      };
    }).filter((x) => x.workId);
  }

  async getWorks(course) {
    const tk = await this.courseTokens(course);
    const base = `${MOOC1}/mooc2/work/list?courseId=${course.courseId}&classId=${course.clazzId}&cpi=${course.cpi}&ut=s&t=${tk.t}&stuenc=${tk.stuenc}&enc=${tk.workEnc}`;
    const out = [];
    const seen = new Set();
    let empty = 0;
    for (let page = 1; page <= 30; page++) {
      const r = await this.req(page === 1 ? base : `${base}&pageNum=${page}`, { referer: tk.pageUrl });
      if (r.status !== 200) break;
      let added = 0;
      for (const it of this.parseWorkItems(r.text)) {
        const key = it.workId + '|' + it.name;
        if (seen.has(key)) continue;
        seen.add(key); out.push(it); added++;
      }
      if (added === 0) { if (++empty >= 2) break; } else empty = 0;
    }
    return out;
  }

  async getAllAssignments({ course: courseKeyword = '', onlyTodo = false } = {}) {
    const courses = await this.getCourses();
    const picked = courseKeyword
      ? courses.filter((c) => c.name.includes(courseKeyword) || (c.teacher || '').includes(courseKeyword))
      : courses;
    if (!picked.length) throw new ChaoxingError(`没有匹配「${courseKeyword}」的课程`, 'course_not_found');
    const rows = [];
    for (const c of picked) {
      let works = [];
      try { works = await this.getWorks(c); } catch (e) {
        rows.push({ course: c.name, courseId: c.courseId, clazzId: c.clazzId, error: e.message });
        continue;
      }
      for (const w of works) {
        rows.push({
          course: c.name, courseId: c.courseId, clazzId: c.clazzId,
          workId: w.workId, name: w.name, status: w.status, remain: w.remain,
        });
      }
    }
    const isTodo = (s) => /未完成|未交|未提交|打回/.test(s || '');
    const items = rows.filter((r) => r.workId);
    const failed = rows.filter((r) => r.error);
    const blocked = failed.filter((r) => /antispider|9010|反爬|验证码/.test(r.error));
    if (blocked.length && items.length === 0) {
      throw new ChaoxingError(
        `全部课程都被反爬拦截（${blocked.length}/${picked.length}）。请停 10~30 分钟再试，或调大 CHAOXING_THROTTLE_MS。`,
        'antispider_blocked', { blocked: blocked.length });
    }
    return {
      courses: picked.length,
      total: items.length,
      byStatus: items.reduce((a, r) => { const k = r.status || '(无标记)'; a[k] = (a[k] || 0) + 1; return a; }, {}),
      items: onlyTodo ? items.filter((r) => isTodo(r.status)) : items,
      ...(failed.length ? {
        incomplete: true,
        failedCourses: failed.map((r) => ({ course: r.course, error: r.error })),
        warn: `${failed.length} 门课没取到（可能被反爬拦截），结果不完整`,
      } : {}),
    };
  }

  // ---------- 作业详情 ----------
  async getAssignmentDetail(detailUrl) {
    const r = await this.follow(detailUrl, MOOC1);
    if (r.status !== 200) throw new ChaoxingError(`打开作业页失败（HTTP ${r.status}）`, 'detail_failed');
    const html = r.text;
    const pageKind = /\/work\/preview/.test(r.url) ? 'preview' : /\/work\/view/.test(r.url) ? 'view'
      : /\/work\/dowork|\/work\/answer/.test(r.url) ? 'answer' : 'other';

    const plain = stripTags(html);
    const windowText = (plain.match(/作答时间[:：]\s*([0-9:.\- ]+\s*至\s*[0-9:.\- ]+)/) || [])[1] || '';
    const now = new Date();
    let expiresAt = null;
    const wm = windowText.match(/(\d{4}-)?(\d{2}-\d{2})\s*(\d{2}:\d{2})\s*至\s*(\d{4}-)?(\d{2}-\d{2})\s*(\d{2}:\d{2})/);
    if (wm) {
      const year = wm[4] ? Number(wm[4].slice(0, 4)) : now.getFullYear();
      expiresAt = new Date(`${year}-${wm[5]}T${wm[6]}:00`);
    }

    // 提交表单
    const formTag = (html.match(/<form[^>]*id="submitForm"[^>]*>/i) || [])[0] || '';
    const actionRaw = (formTag.match(/action="([^"]*)"/) || [])[1];
    const action = actionRaw ? new URL(unescapeAttr(actionRaw), r.url).href : null;
    const method = (formTag.match(/method="([^"]*)"/) || [])[1] || 'post';
    const fields = {};
    if (action) {
      const end = html.indexOf('</form>', html.indexOf('id="submitForm"'));
      const block = html.slice(html.indexOf('id="submitForm"'), end > -1 ? end : html.length);
      for (const m of block.matchAll(/<(input|textarea)[^>]*>/gi)) {
        const name = (m[0].match(/name="([^"]*)"/) || [])[1];
        if (!name) continue;
        fields[name] = unescapeAttr((m[0].match(/value="([^"]*)"/) || [])[1] || '');
      }
    }

    // 题目
    const questions = [];
    const blocks = [...html.matchAll(/<div\b[^>]*class="[^"]*questionLi[^"]*"[^>]*>([\s\S]*?)(?=<div\b[^>]*class="[^"]*questionLi|$)/g)];
    for (const b of blocks) {
      const head = b[0].match(/<div\b[^>]*class="[^"]*questionLi[^"]*"[^>]*>/);
      if (!head) continue;
      const qid = (head[0].match(/id="question(\d+)"/) || [])[1];
      if (!qid || questions.some((q) => q.qid === qid)) continue;
      const stem = stripTags((b[1].match(/<h3[\s\S]*?<\/h3>/) || [''])[0]).slice(0, 600);
      questions.push({
        qid,
        type: (head[0].match(/typeName="([^"]*)"/) || [])[1] || '',
        typeCode: (html.match(new RegExp(`id="answertype${qid}"[^>]*value="([^"]*)"`)) || [])[1] || '',
        stem,
        stored: fields[`answer${qid}`] ?? null,
      });
    }

    return {
      url: r.url.replace(/(enc|t|answerId|standardEnc)=[0-9a-f]+/gi, '$1=***'),
      pageKind,
      canSubmit: Boolean(action),
      window: windowText,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      expired: expiresAt ? expiresAt < now : null,
      questions,
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [
        k, /enc|token/i.test(k) ? '***' : v,
      ])),
      hasForm: Boolean(action),
      _action: action,
      _method: method,
      _pageUrl: r.url,
      _html: html,
    };
  }

  // ---------- 课堂任务 ----------
  async getClassTasks(course) {
    const url = `${MOBILE}/v2/apis/active/student/activelist?fid=${this.fid}&courseId=${course.courseId}&classId=${course.clazzId}&showNotStartedActive=0`;
    const r = await this.req(url, { referer: `${MOBILE}/page/active/stuActiveList`, headers: { Accept: 'application/json, text/plain, */*' } });
    let j;
    try { j = JSON.parse(r.text); } catch { throw new ChaoxingError('课堂任务接口返回非 JSON', 'tasks_bad_json'); }
    const list = j?.data?.activeList || [];
    const map = (a) => ({
      id: a.id, type: a.activeType || a.type,
      name: a.nameOne || a.nameFour || '', startTime: a.startTime || '',
      releaseNum: a.releaseNum, attendNum: a.attendNum,
    });
    return {
      course: course.name,
      ongoing: list.filter((a) => a.status === 1).map(map),
      endedCount: list.filter((a) => a.status === 2).length,
    };
  }

  // ---------- 上传 ----------
  async getUploadTokens(detailUrl) {
    const d = await this.getAssignmentDetail(detailUrl);
    const m = d._html.match(/UEDITOR_CONFIG\.imageUrl\s*=\s*ServerHost\.uploadDomain\s*\+\s*"([^"]+)"/);
    if (!m) throw new ChaoxingError('该作业页没有上传入口（可能不可作答/已结束）', 'no_upload');
    return { base: `${MOOC1}/upload-ans`, configPath: m[1], pageUrl: d._pageUrl };
  }

  async uploadFile(filePath, detailUrl) {
    if (!fs.existsSync(filePath)) throw new ChaoxingError(`文件不存在：${filePath}`, 'file_not_found');
    const t = await this.getUploadTokens(detailUrl);
    const ext = path.extname(filePath).toLowerCase();
    const isImage = IMAGE_EXT.has(ext);
    const endpoint = t.base + (isImage ? t.configPath : t.configPath.replace('/ueditorupload/upload', '/ueditorupload/attachment'));
    const buf = fs.readFileSync(filePath);
    const fd = new FormData();
    fd.append('upfile', new Blob([buf], { type: isImage ? `image/${ext.replace('.', '').replace('jpg', 'jpeg')}` : 'application/octet-stream' }), path.basename(filePath));
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'User-Agent': UA, Cookie: this.cookieHeader(t.base + '/'), Referer: t.pageUrl, 'X-Requested-With': 'XMLHttpRequest' },
      body: fd,
    });
    const text = await res.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    if (!j || j.state !== 'SUCCESS') throw new ChaoxingError(`上传失败：${text.slice(0, 200)}`, 'upload_failed');
    if (isImage) {
      const html = `<p><img src="${j.url}" /></p>`;
      return { kind: 'image', url: j.url, size: buf.length, html, embed: html };
    }
    const readUrl = `${t.base}${j.url}`;
    const html = `<p><a href="${readUrl}" target="_blank">${j.original}</a></p>`;
    return { kind: 'attachment', objectId: j.objectid, objectIdEnc: j.objectIdEnc, readUrl, name: j.original, size: j.size, html, embed: html };
  }

  // ---------- 保存 / 提交 ----------
  static buildAnswerValue(text) {
    const s = String(text ?? '');
    if (!s.trim()) return JSON.stringify([{ answer: '' }]);      // 空答案保持原样格式
    if (/^\s*\[\s*\{/.test(s)) return s;                        // 已是 JSON
    if (/<(p|div|br|span|img|ol|ul|li|table)[\s>/]/i.test(s)) return JSON.stringify([{ answer: s }]);
    const html = s.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br/>')}</p>`).join('');
    return JSON.stringify([{ answer: html }]);
  }

  async saveWork({ detailUrl, answers = {}, draft = false, dryRun = true }) {
    const d = await this.getAssignmentDetail(detailUrl);
    if (!d.hasForm) {
      throw new ChaoxingError(
        `这个作业页是「${d.pageKind}」类型，没有提交表单，无法保存/提交（可能已结束或只能查看）`,
        'not_submittable', { pageKind: d.pageKind, url: d.url });
    }
    const qids = d.questions.map((q) => q.qid);
    const payload = {};
    for (const [k, v] of Object.entries(d.fields)) payload[k] = v === '***' ? '' : v;
    // 敏感字段需要真实值，从原始 HTML 里重新取
    const raw = (id) => (d._html.match(new RegExp(`id="${id}"[^>]*value="([^"]*)"`)) || [])[1] || '';
    for (const hidden of ['standardEnc', 'enc_work', 'totalQuestionNum', 'workTimesEnc']) {
      if (hidden in payload) payload[hidden] = raw(hidden);
    }
    payload['answerwqbid'] = qids.map((q) => q + ',').join('');
    for (const q of d.questions) {
      payload[`answer${q.qid}`] = answers[q.qid] !== undefined
        ? ChaoxingClient.buildAnswerValue(answers[q.qid])
        : (d.fields[`answer${q.qid}`] || '[]');
    }
    payload['pyFlag'] = draft ? '1' : '';
    const missing = d.questions.filter((q) => answers[q.qid] === undefined).map((q) => q.qid);

    const version = (() => {
      const m = d._action.match(/[?&]version=(\d+)/);
      return m ? Number(m[1]) + 1 : 1;
    })();
    const url = `${d._action}&ua=pc&formType=${d._method}&saveStatus=1&version=${version}${draft ? '&pyFlag=1' : ''}`;
    const body = new URLSearchParams(payload).toString();

    const summary = {
      action: draft ? '存草稿' : '正式提交',
      questions: d.questions.map((q) => ({ qid: q.qid, type: q.type, willWrite: payload[`answer${q.qid}`].slice(0, 200) })),
      missingAnswers: missing,
      expired: d.expired,
      window: d.window,
      endpoint: url.replace(/(token|totalQuestionNum|enc_work|standardEnc|workTimesEnc)=[0-9a-z]+/gi, '$1=***'),
    };

    if (dryRun) return { dryRun: true, sent: false, ...summary };

    if (d.expired === true) throw new ChaoxingError('作答窗口已过期，服务端大概率会拒绝', 'expired', { window: d.window });
    const res = await this.req(url, { method: 'POST', body, referer: d._pageUrl });
    let json = null; try { json = JSON.parse(res.text); } catch {}
    return {
      dryRun: false, sent: true, ...summary,
      httpStatus: res.status,
      response: json || res.text.slice(0, 500),
      success: Boolean(json && json.status === true),
    };
  }
}

export function pickCourse(courses, keyword) {
  const k = String(keyword || '').trim();
  if (!k) return null;
  const exact = courses.find((c) => c.name === k);
  if (exact) return exact;
  const hit = courses.filter((c) => c.name.includes(k));
  if (hit.length === 1) return hit[0];
  if (hit.length > 1) throw new ChaoxingError(`「${k}」匹配到 ${hit.length} 门课，请写更具体`, 'ambiguous_course', { matches: hit.map((c) => c.name) });
  return null;
}
