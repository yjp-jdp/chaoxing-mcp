#!/usr/bin/env node
// 学习通 MCP 服务（stdio）
// 工具全部基于实测接口；唯一的写操作是「存草稿」，默认 dry-run，不改变提交状态。
// 本开源版本不提供正式提交作业的工具。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'node:path';
import { ChaoxingClient, ChaoxingError } from './client.mjs';
import { qrStart, qrPoll, loginByAccount, importCookiesFromText, exportFromBrowser } from './login.mjs';

const client = new ChaoxingClient();
const qrSessionPath = () => path.join(path.dirname(client.cookiesPath), 'qr-session.json');

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (e) => ({
  isError: true,
  content: [{
    type: 'text',
    text: JSON.stringify({
      error: e instanceof ChaoxingError ? e.code : 'unexpected',
      message: e.message,
      ...(e instanceof ChaoxingError && e.detail ? { detail: e.detail } : {}),
    }, null, 2),
  }],
});

// 课程缓存（同一次进程内复用，避免每次重新拉 50 门课）
const worksCache = new Map();
async function worksOf(course) {
  const key = course.courseId + '/' + course.clazzId;
  if (!worksCache.has(key)) worksCache.set(key, await client.getWorks(course));
  return worksCache.get(key);
}

// 定位一条作业：可给 course+name / course+workId / 只给 workId（会扫全部课程）
async function resolveWork({ course, workId, name }) {
  const courses = await client.getCourses();
  const pool = course
    ? courses.filter((c) => c.name.includes(course))
    : courses;
  if (!pool.length) throw new ChaoxingError(`没有匹配「${course}」的课程`, 'course_not_found');
  const tried = [];
  for (const c of pool) {
    let works;
    try { works = await worksOf(c); } catch { continue; }
    let hit = null;
    if (workId) hit = works.find((w) => w.workId === String(workId));
    if (!hit && name) hit = works.find((w) => w.name === name) || works.find((w) => w.name.includes(name));
    if (hit) return { course: c, work: hit };
    tried.push(c.name);
  }
  throw new ChaoxingError(
    `没找到作业（workId=${workId ?? '-'} name=${name ?? '-'}）`,
    'work_not_found',
    { searchedCourses: tried.length, hint: '先调用 cx_assignments 查准确的课程名和作业名' });
}

const server = new McpServer({ name: 'chaoxing', version: '0.1.0' });

// ---------- 0. 登录 ----------
server.tool(
  'cx_login_status',
  '检查当前登录态。返回是否已登录、cookie 数量、课程数。过期时用 cx_login_qr_start / cx_login_account 重新登录。',
  {},
  async () => {
    try {
      const courses = await client.getCourses(true);
      return ok({ loggedIn: true, cookiesPath: client.cookiesPath, cookieCount: client.cookies.length, courses: courses.length });
    } catch (e) {
      return ok({ loggedIn: false, cookiesPath: client.cookiesPath, reason: e.message, fix: 'cx_login_qr_start（扫码）或 cx_login_account（账密）' });
    }
  },
);

server.tool(
  'cx_login_qr_start',
  '生成扫码登录二维码（不需要密码）。返回二维码图片路径；让用户用手机「学习通」App 扫码确认，然后调用 cx_login_qr_poll。',
  {},
  async () => {
    try {
      const r = await qrStart(qrSessionPath());
      return ok({ ...r, next: '扫码确认后调用 cx_login_qr_poll（用返回的 uuid/enc 也可以只传空）' });
    } catch (e) { return fail(e); }
  },
);

server.tool(
  'cx_login_qr_poll',
  '轮询扫码结果。用户扫码并确认后，会把 cookie 写入磁盘并刷新登录态。',
  {
    uuid: z.string().optional().describe('二维码 uuid（可省略，默认用最近一次 start 的会话）'),
    enc: z.string().optional().describe('二维码 enc（可省略）'),
  },
  async () => {
    try {
      const r = await qrPoll(qrSessionPath(), client.cookiesPath);
      if (r.loggedIn) {
        client.reload();
        let courses = null;
        try { courses = (await client.getCourses()).length; } catch {}
        return ok({ ...r, courses, verified: courses !== null });
      }
      return ok(r);
    } catch (e) { return fail(e); }
  },
);

server.tool(
  'cx_login_account',
  '用手机号/学号 + 密码登录（密码在本地用 AES-128-CBC 加密后提交，不落盘）。成功后写入 cookie 文件。',
  {
    phone: z.string().describe('手机号或学号'),
    password: z.string().describe('密码（仅在本次调用中使用，不会保存）'),
    fid: z.string().optional().describe('机构 id，默认 -1（自动识别）'),
  },
  async ({ phone, password, fid }) => {
    try {
      const r = await loginByAccount({ phone, password, fid: fid || '-1', cookiesPath: client.cookiesPath });
      if (r.loggedIn) {
        client.reload();
        let courses = null;
        try { courses = (await client.getCourses()).length; } catch {}
        return ok({ ...r, courses, verified: courses !== null });
      }
      return ok(r);
    } catch (e) { return fail(e); }
  },
);

server.tool(
  'cx_login_import',
  '从粘贴的文本里自动识别并导入学习通 cookie（浏览器 F12 的 Cookie 头、curl、抓包日志都行）。',
  { text: z.string().describe('包含 cookie 的原始文本') },
  async ({ text }) => {
    try {
      const r = importCookiesFromText(text, client.cookiesPath);
      client.reload();
      let courses = null;
      try { courses = (await client.getCourses()).length; } catch {}
      return ok({ ...r, courses, verified: courses !== null });
    } catch (e) { return fail(e); }
  },
);

server.tool(
  'cx_login_from_browser',
  '从本地已登录的调试浏览器（默认端口 9421）导出学习通 cookie 并保存。',
  { port: z.number().optional().describe('CDP 调试端口，默认 9421') },
  async ({ port }) => {
    try {
      const r = await exportFromBrowser({ port: port || 9421, cookiesPath: client.cookiesPath });
      client.reload();
      let courses = null;
      try { courses = (await client.getCourses()).length; } catch {}
      return ok({ ...r, courses, verified: courses !== null });
    } catch (e) { return fail(e); }
  },
);

// ---------- 1. 状态 ----------
server.tool(
  'cx_status',
  '检查学习通登录态是否可用：读取 cookies、拉课程列表、返回课程数量。任何操作前可先调它。',
  {},
  async () => {
    try {
      const courses = await client.getCourses();
      return ok({
        ok: true,
        cookiesPath: client.cookiesPath,
        cookieCount: client.cookies.length,
        fid: client.fid,
        courses: courses.length,
        cacheHint: '课程列表已缓存；如需刷新进程内缓存请重启服务',
      });
    } catch (e) { return fail(e); }
  },
);

// ---------- 2. 课程 ----------
server.tool(
  'cx_courses',
  '列出「我学的课」全部课程（含 courseId / clazzId / cpi，是后续所有操作的定位依据）。',
  { keyword: z.string().optional().describe('按课程名或教师名过滤，可空') },
  async ({ keyword }) => {
    try {
      let courses = await client.getCourses();
      if (keyword) courses = courses.filter((c) => c.name.includes(keyword) || (c.teacher || '').includes(keyword));
      return ok({ total: courses.length, courses });
    } catch (e) { return fail(e); }
  },
);

// ---------- 3. 全部作业 ----------
server.tool(
  'cx_assignments',
  '抓取全部课程的所有作业（自动翻页），可按课程过滤或只看待办。返回每条的课程、作业名、状态、剩余时间。',
  {
    course: z.string().optional().describe('课程名关键词，留空表示全部课程'),
    onlyTodo: z.boolean().optional().describe('只返回未交/打回的作业'),
  },
  async ({ course, onlyTodo }) => {
    try {
      const res = await client.getAllAssignments({ course: course || '', onlyTodo: Boolean(onlyTodo) });
      return ok(res);
    } catch (e) { return fail(e); }
  },
);

// ---------- 4. 作业详情 ----------
server.tool(
  'cx_assignment_detail',
  '查看单条作业的详情：题目原文、题型、作答时间窗、是否已过期、能否提交、当前已存答案。',
  {
    course: z.string().optional().describe('课程名关键词（建议提供，否则要扫全部课程）'),
    name: z.string().optional().describe('作业名（可写一部分）'),
    workId: z.string().optional().describe('作业 ID（更精确，可替代 name）'),
  },
  async (args) => {
    try {
      if (!args.name && !args.workId) throw new ChaoxingError('需要 name 或 workId', 'bad_argument');
      const { course, work } = await resolveWork(args);
      const d = await client.getAssignmentDetail(work.detailUrl);
      return ok({
        course: course.name, name: work.name, status: work.status,
        pageKind: d.pageKind, canSubmit: d.canSubmit,
        window: d.window, expiresAt: d.expiresAt, expired: d.expired,
        questions: d.questions,
      });
    } catch (e) { return fail(e); }
  },
);

// ---------- 5. 课堂任务 ----------
server.tool(
  'cx_class_tasks',
  '查看某门课的课堂任务/活动（签到、测验、投票等）：进行中的明细 + 已结束数量。',
  { course: z.string().describe('课程名关键词') },
  async ({ course }) => {
    try {
      const courses = await client.getCourses();
      const hits = courses.filter((c) => c.name.includes(course));
      if (!hits.length) throw new ChaoxingError(`没有匹配「${course}」的课程`, 'course_not_found');
      const out = [];
      for (const c of hits) out.push(await client.getClassTasks(c));
      return ok({ total: out.length, tasks: out });
    } catch (e) { return fail(e); }
  },
);

// ---------- 6. 上传文件 ----------
server.tool(
  'cx_upload_file',
  '把本地文件上传到超星 CDN，返回可直接嵌进答案的 HTML 片段（图片→直链，其它→附件 objectId 链接）。只上传，不改作业。',
  {
    filePath: z.string().describe('本地文件的绝对路径'),
    course: z.string().optional().describe('用于取上传令牌的课程名（默认取第一门课）'),
    name: z.string().optional().describe('用于取上传令牌的作业名'),
    workId: z.string().optional().describe('用于取上传令牌的作业 ID'),
  },
  async ({ filePath, ...rest }) => {
    try {
      let detailUrl;
      if (rest.name || rest.workId) {
        const { work } = await resolveWork(rest);
        detailUrl = work.detailUrl;
      } else {
        // 找任意一条「可作答」的作业来拿 token
        const courses = await client.getCourses();
        const pool = rest.course ? courses.filter((c) => c.name.includes(rest.course)) : courses;
        for (const c of pool) {
          let works = [];
          try { works = await worksOf(c); } catch { continue; }
          for (const w of works) {
            try {
              const d = await client.getAssignmentDetail(w.detailUrl);
              if (d.hasForm) { detailUrl = w.detailUrl; break; }
            } catch { /* 换下一条 */ }
          }
          if (detailUrl) break;
        }
        if (!detailUrl) throw new ChaoxingError('没找到可作答的作业，无法获取上传令牌', 'no_upload_token');
      }
      const res = await client.uploadFile(filePath, detailUrl);
      return ok(res);
    } catch (e) { return fail(e); }
  },
);

// ---------- 7. 存草稿 ----------
server.tool(
  'cx_save_draft',
  '把答案保存为草稿（可反复覆盖，不改提交状态）。answers 的键是题目 qid，值可以是纯文本或 HTML。默认 dryRun=true 只预览。',
  {
    course: z.string().optional().describe('课程名关键词'),
    name: z.string().optional().describe('作业名'),
    workId: z.string().optional().describe('作业 ID'),
    answers: z.record(z.string()).describe('{ qid: 答案内容 }；内容可以是纯文本或 HTML（如上传拿到的 <img>）'),
    dryRun: z.boolean().optional().describe('默认 true：只返回将要发送的内容，不发请求'),
  },
  async ({ course, name, workId, answers, dryRun }) => {
    try {
      if (!name && !workId) throw new ChaoxingError('需要 name 或 workId', 'bad_argument');
      const { course: c, work } = await resolveWork({ course, name, workId });
      const res = await client.saveWork({
        detailUrl: work.detailUrl,
        answers: answers || {},
        draft: true,
        dryRun: dryRun !== false,
      });
      return ok({ ...res, course: c.name, work: work.name });
    } catch (e) { return fail(e); }
  },
);


const transport = new StdioServerTransport();
await server.connect(transport);
