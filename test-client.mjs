// MCP 自测：启动服务 → 列工具 → 调几个只读工具 → 验证写工具默认 dry-run
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('./src/server.mjs', import.meta.url))],
  env: { ...process.env },
  stderr: 'inherit',
});

const client = new Client({ name: 'selftest', version: '0.0.1' }, { capabilities: {} });
await client.connect(transport);

const parse = (r) => {
  const t = r?.content?.find((c) => c.type === 'text')?.text ?? '';
  try { return JSON.parse(t); } catch { return t; }
};

const tools = await client.listTools();
console.log('=== 工具清单 ===');
for (const t of tools.tools) {
  const args = Object.keys(t.inputSchema?.properties || {});
  console.log(`  ${t.name}(${args.join(', ')})`);
}

console.log('\n=== cx_status ===');
const st = parse(await client.callTool({ name: 'cx_status', arguments: {} }));
console.log(JSON.stringify(st, null, 2).slice(0, 400));

console.log('\n=== cx_courses (keyword=大学语文) ===');
const cs = parse(await client.callTool({ name: 'cx_courses', arguments: { keyword: '大学语文' } }));
console.log(JSON.stringify(cs, null, 2).slice(0, 400));

console.log('\n=== cx_assignment_detail (大学语文/第二次小作业) ===');
const dt = parse(await client.callTool({ name: 'cx_assignment_detail', arguments: { course: '大学语文', name: '第二次小作业' } }));
console.log(JSON.stringify(dt, null, 2).slice(0, 900));

console.log('\n=== cx_save_draft（默认 dryRun）===');
const dr = parse(await client.callTool({
  name: 'cx_save_draft',
  arguments: { course: '大学语文', name: '第二次小作业', answers: { '406259627': '这是 MCP 自测的预览内容' } },
}));
console.log(JSON.stringify(dr, null, 2).slice(0, 700));

console.log('\n=== cx_class_tasks (通信工程导论) ===');
const tk = parse(await client.callTool({ name: 'cx_class_tasks', arguments: { course: '通信工程导论' } }));
console.log(JSON.stringify(tk, null, 2).slice(0, 600));

await client.close();
console.log('\n自测完成');
