import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createCodexExecRunner, resolveWorkerCodexBinary } from '../lib/codex-exec-runner.mjs';
import { installCodexWorker, parseInstallerArgs, uninstallCodexWorker } from '../scripts/install-codex-worker.mjs';
import { runCodexWorkerMcpServer } from '../scripts/codex-worker-mcp.mjs';

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdinText = '';
  child.stdin.on('data', chunk => {
    child.stdinText += chunk.toString('utf8');
  });
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit('close', null));
  };
  return child;
}

function createMcpHarness(runner) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  const waiters = [];
  let buf = '';

  output.setEncoding('utf8');
  output.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (waiters.length > 0) waiters.shift()(msg);
      else lines.push(msg);
    }
  });

  const serverDone = runCodexWorkerMcpServer({ input, output, runner });

  const nextResponse = () =>
    lines.length > 0
      ? Promise.resolve(lines.shift())
      : new Promise(resolve => waiters.push(resolve));

  const send = payload => {
    input.write(`${JSON.stringify(payload)}\n`);
  };

  async function request(id, method, params) {
    send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    return nextResponse();
  }

  async function init() {
    const res = await request(1, 'initialize', {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'antigravity', version: '2.0.0' },
      capabilities: {},
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return res;
  }

  async function close() {
    input.end();
    await serverDone;
  }

  return { request, send, init, close };
}

test('codex_run parses JSONL events, writes prompt to stdin, and reads -o output', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-test-'));
  let capturedArgs = null;
  let capturedChild = null;

  const runner = createCodexExecRunner({
    resolveBinary: () => 'C:\\fake\\codex.exe',
    spawnImpl: (_exe, args) => {
      capturedArgs = args;
      capturedChild = makeFakeChild();
      const outIdx = args.indexOf('-o');
      const outFile = args[outIdx + 1];
      setImmediate(() => {
        capturedChild.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: '11111111-2222-3333-4444-555555555555' })}\n`);
        capturedChild.stdout.write(`${JSON.stringify({ type: 'turn.started' })}\n`);
        capturedChild.stdout.write('non-json warning line\n');
        capturedChild.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'streamed answer' } })}\n`);
        capturedChild.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } })}\n`);
        fs.writeFileSync(outFile, 'final file answer', 'utf8');
        capturedChild.emit('close', 0);
      });
      return capturedChild;
    },
  });

  try {
    const result = await runner.startTask({
      prompt: 'Inspect README',
      cwd: tmpDir,
      sandbox: 'workspace-write',
      worktree: true,
      wait_seconds: 5,
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.thread_id, '11111111-2222-3333-4444-555555555555');
    assert.equal(result.last_message, 'final file answer');
    assert.equal(result.usage.output_tokens, 20);
    assert.equal(capturedChild.stdinText, 'Inspect README');
    assert.ok(capturedArgs.includes('--approve-for-me'));
    assert.ok(!capturedArgs.includes('-s') && !capturedArgs.includes('--sandbox'), 'workspace-write must not combine -s/--sandbox with --approve-for-me');
    assert.ok(capturedArgs.includes('--worktree'));
    assert.equal(capturedArgs.at(-1), '-');
  } finally {
    runner.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('single-concurrency guardrail blocks second concurrent job until wait or cancel', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-conc-'));
  const children = [];

  const runner = createCodexExecRunner({
    resolveBinary: () => 'C:\\fake\\codex.exe',
    maxConcurrency: 1,
    spawnImpl: () => {
      const child = makeFakeChild();
      children.push(child);
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' })}\n`);
      });
      return child;
    },
  });

  try {
    const running = await runner.startTask({ prompt: 'Long task', cwd: tmpDir, wait_seconds: 0 });
    assert.equal(running.status, 'running');

    assert.throws(
      () => runner.startTask({ prompt: 'Second task', cwd: tmpDir, wait_seconds: 0 }),
      /Concurrency guardrail active/,
    );

    const cancelled = await runner.cancelTask(running.job_id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(children[0].killed, true);
  } finally {
    runner.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('codex_resume constructs official exec resume arguments and respects allowed roots', async () => {
  const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-allow-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-deny-'));
  let resumeArgs = null;

  const runner = createCodexExecRunner({
    resolveBinary: () => 'C:\\fake\\codex.exe',
    allowedRoots: [allowedDir],
    spawnImpl: (_exe, args) => {
      resumeArgs = args;
      const child = makeFakeChild();
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'resumed ok' } })}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });

  try {
    assert.throws(
      () => runner.startTask({ prompt: 'Escape', cwd: outsideDir }),
      /outside CODEX_MCP_ALLOWED_ROOTS/,
    );

    const res = await runner.resumeTask({
      thread_id: '11111111-2222-3333-4444-555555555555',
      prompt: 'Fix the failing test',
      cwd: allowedDir,
      wait_seconds: 5,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.last_message, 'resumed ok');
    assert.equal(resumeArgs[0], 'exec');
    assert.equal(resumeArgs[1], 'resume');
    assert.equal(resumeArgs.at(-2), '11111111-2222-3333-4444-555555555555');
    assert.equal(resumeArgs.at(-1), '-');
  } finally {
    runner.shutdown();
    fs.rmSync(allowedDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('MCP stdio protocol handles initialize, tools/list, codex_doctor, and codex_run/wait', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-mcp-'));
  let activeChild = null;

  const runner = createCodexExecRunner({
    resolveBinary: () => 'C:\\fake\\codex.exe',
    execFileImpl: (_exe, _args, _opts, cb) => cb(null, 'codex-cli 0.174.0\n', ''),
    spawnImpl: () => {
      activeChild = makeFakeChild();
      setTimeout(() => {
        activeChild.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: '99999999-8888-7777-6666-555555555555' })}\n`);
        activeChild.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'done via wait' } })}\n`);
        activeChild.emit('close', 0);
      }, 60);
      return activeChild;
    },
  });

  const mcp = createMcpHarness(runner);
  try {
    const initRes = await mcp.init();
    assert.equal(initRes.result.serverInfo.name, 'codex-worker');

    const listRes = await mcp.request(2, 'tools/list');
    const names = listRes.result.tools.map(t => t.name);
    assert.deepEqual(names, ['codex_run', 'codex_resume', 'codex_fork', 'codex_sessions', 'codex_status', 'codex_wait', 'codex_cancel', 'codex_doctor']);

    const docRes = await mcp.request(3, 'tools/call', { name: 'codex_doctor', arguments: {} });
    assert.equal(docRes.result.structuredContent.ready, true);
    assert.equal(docRes.result.structuredContent.reads_auth_files, false);

    const runRes = await mcp.request(4, 'tools/call', {
      name: 'codex_run',
      arguments: { prompt: 'Check status', cwd: tmpDir, wait_seconds: 0 },
    });
    assert.equal(runRes.result.structuredContent.status, 'running');
    const jobId = runRes.result.structuredContent.job_id;

    const waitRes = await mcp.request(5, 'tools/call', {
      name: 'codex_wait',
      arguments: { job_id: jobId, timeout_seconds: 5 },
    });
    assert.equal(waitRes.result.structuredContent.status, 'completed');
    assert.equal(waitRes.result.structuredContent.last_message, 'done via wait');

    const badSandbox = await mcp.request(6, 'tools/call', {
      name: 'codex_run',
      arguments: { prompt: 'Bad', cwd: tmpDir, sandbox: 'danger-full-access' },
    });
    assert.equal(badSandbox.result.isError, true);
  } finally {
    await mcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('codex_sessions filters by cwd with titles and codex_resume supports use_last', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-test-'));
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proj-a-'));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proj-b-'));
  const sessionsSub = path.join(codexHome, 'sessions', '2026', '12', '06');
  fs.mkdirSync(sessionsSub, { recursive: true });

  fs.writeFileSync(
    path.join(codexHome, 'session_index.jsonl'),
    `${JSON.stringify({ id: 'aaaa-1111', thread_name: 'Refactor API', updated_at: '2026-12-06T09:00:00Z' })}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(sessionsSub, 'rollout-1-aaaa-1111.jsonl'),
    `${JSON.stringify({ type: 'session_meta', payload: { id: 'aaaa-1111', cwd: projA, timestamp: '2026-12-06T08:00:00Z' } })}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(sessionsSub, 'rollout-2-bbbb-2222.jsonl'),
    `${JSON.stringify({ type: 'session_meta', payload: { id: 'bbbb-2222', cwd: projB, timestamp: '2026-12-06T08:30:00Z' } })}\n`,
    'utf8',
  );

  let lastArgs = null;
  const runner = createCodexExecRunner({
    env: { ...process.env, CODEX_HOME: codexHome },
    resolveBinary: () => 'C:\\fake\\codex.exe',
    spawnImpl: (_exe, args) => {
      lastArgs = args;
      const child = makeFakeChild();
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'aaaa-1111' })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'continued last' } })}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });

  try {
    const listedA = runner.listSessions({ cwd: projA });
    assert.equal(listedA.sessions.length, 1);
    assert.equal(listedA.sessions[0].thread_id, 'aaaa-1111');
    assert.equal(listedA.sessions[0].title, 'Refactor API');

    const resumed = await runner.resumeTask({
      use_last: true,
      prompt: 'Continue work',
      cwd: projA,
      wait_seconds: 5,
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.thread_id, 'aaaa-1111');
    assert.equal(resumed.last_message, 'continued last');
    assert.ok(lastArgs.includes('--last'));
    assert.equal(lastArgs.at(-1), '-');
  } finally {
    runner.shutdown();
    fs.rmSync(codexHome, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
  }
});

test('codex_fork branches session context and active writer conflict gives actionable guidance', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-fork-'));
  let capturedArgs = null;
  let mode = 'conflict';

  const runner = createCodexExecRunner({
    resolveBinary: () => 'C:\\fake\\codex.exe',
    spawnImpl: (_exe, args) => {
      capturedArgs = args;
      const child = makeFakeChild();
      setImmediate(() => {
        if (mode === 'conflict') {
          child.stderr.write('Error: thread-store conflict: already has an active writer\n');
          child.emit('close', 1);
        } else {
          child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'forked-9999' })}\n`);
          child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'forked ok' } })}\n`);
          child.emit('close', 0);
        }
      });
      return child;
    },
  });

  try {
    const failed = await runner.resumeTask({
      thread_id: 'origin-1111',
      prompt: 'Try resume while open',
      cwd: tmpDir,
      wait_seconds: 5,
    });
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /codex_fork/);
    assert.match(failed.error, /active writer lock/);

    mode = 'fork';
    const forked = await runner.forkTask({
      thread_id: 'origin-1111',
      prompt: 'Continue on forked branch',
      cwd: tmpDir,
      sandbox: 'workspace-write',
      wait_seconds: 5,
    });
    assert.equal(forked.status, 'completed');
    assert.equal(forked.thread_id, 'forked-9999');
    assert.equal(forked.last_message, 'forked ok');
    assert.equal(capturedArgs[0], 'exec');
    assert.equal(capturedArgs[1], 'fork');
    assert.ok(capturedArgs.includes('sandbox_mode="workspace-write"'));
    assert.equal(capturedArgs.at(-2), 'origin-1111');
    assert.equal(capturedArgs.at(-1), '-');
  } finally {
    runner.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('danger-full-access requires opt-in env flag and supports add_dirs on fork/resume', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-full-'));
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-extra-'));
  const calls = [];

  const runner = createCodexExecRunner({
    env: { ...process.env, CODEX_MCP_DEFAULT_SANDBOX: 'danger-full-access', CODEX_MCP_ALLOW_FULL_ACCESS: 'true' },
    resolveBinary: () => 'C:\\fake\\codex.exe',
    execFileImpl: (_exe, _args, _opts, cb) => cb(null, 'codex-cli 0.174.0\n', ''),
    spawnImpl: (_exe, args) => {
      calls.push(args);
      const child = makeFakeChild();
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'full-1234' })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ok' } })}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });

  try {
    const doc = await runner.doctor();
    assert.equal(doc.default_sandbox, 'read-only');
    assert.equal(doc.allow_full_access, true);

    await runner.startTask({
      prompt: 'Run WSL GPU server',
      cwd: tmpDir,
      sandbox: 'danger-full-access',
      wait_seconds: 5,
    });
    assert.ok(calls[0].includes('-s') && calls[0].includes('danger-full-access'));
    assert.ok(!calls[0].includes('--approve-for-me'));

    await runner.forkTask({
      thread_id: 'origin-1111',
      prompt: 'Fork with WSL and extra dir',
      cwd: tmpDir,
      sandbox: 'danger-full-access',
      add_dirs: [extraDir],
      wait_seconds: 5,
    });
    assert.ok(calls[1].includes('sandbox_mode="danger-full-access"'));
    assert.ok(calls[1].some(arg => arg.startsWith('sandbox_workspace_write.writable_roots=')));
  } finally {
    runner.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(extraDir, { recursive: true, force: true });
  }
});

test('resolveWorkerCodexBinary finds codex on POSIX PATH and respects CODEX_MCP_BIN', () => {
  const posixBin = path.join('/usr/local/bin', 'codex');
  const found = resolveWorkerCodexBinary(
    { PATH: `/opt/custom/bin${path.delimiter}/usr/local/bin`, HOME: '/Users/tester' },
    {
      platform: 'darwin',
      exists: p => p === posixBin,
      access: () => {},
    },
  );
  assert.equal(found, posixBin);

  const override = resolveWorkerCodexBinary(
    { CODEX_MCP_BIN: '/custom/path/codex' },
    {
      platform: 'linux',
      exists: p => p === path.resolve('/custom/path/codex'),
    },
  );
  assert.equal(override, path.resolve('/custom/path/codex'));
});

test('install-codex-worker safely merges mcp_config.json, preserves env on update, and uninstalls cleanly', () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-install-'));
  const mcpPath = path.join(cfgDir, 'mcp_config.json');

  try {
    fs.writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { 'other-server': { command: 'python', args: ['a.py'] } }, extraField: true }, null, 2),
      'utf8',
    );

    const parsed = parseInstallerArgs(['--allow-full-access', '--default-sandbox=workspace-write', '--max-concurrency', '1']);
    assert.equal(parsed.allowFullAccess, true);
    assert.equal(parsed.defaultSandbox, 'workspace-write');

    const first = installCodexWorker({
      configDir: cfgDir,
      allowFullAccess: true,
      allowedRoots: 'D:/code',
      skipProbe: true,
    });
    assert.equal(first.action, 'installed');
    assert.ok(fs.existsSync(first.skillDstPath));

    const saved1 = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    assert.equal(saved1.extraField, true);
    assert.deepEqual(saved1.mcpServers['other-server'], { command: 'python', args: ['a.py'] });
    assert.equal(saved1.mcpServers['codex-worker'].env.CODEX_MCP_ALLOW_FULL_ACCESS, 'true');
    assert.equal(saved1.mcpServers['codex-worker'].env.CODEX_MCP_ALLOWED_ROOTS, 'D:/code');

    // Add custom key like OPENAI_API_KEY and rerun installer without flags; it must preserve custom keys.
    saved1.mcpServers['codex-worker'].env.OPENAI_API_KEY = 'sk-test-placeholder';
    fs.writeFileSync(mcpPath, JSON.stringify(saved1, null, 2), 'utf8');

    const second = installCodexWorker({ configDir: cfgDir, skipProbe: true });
    assert.equal(second.action, 'updated');
    const saved2 = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    assert.equal(saved2.mcpServers['codex-worker'].env.OPENAI_API_KEY, 'sk-test-placeholder');
    assert.equal(saved2.mcpServers['codex-worker'].env.CODEX_MCP_ALLOW_FULL_ACCESS, 'true');

    // Uninstall removes only codex-worker and its skill.
    const removed = uninstallCodexWorker({ configDir: cfgDir });
    assert.equal(removed.removedMcp, true);
    assert.equal(removed.removedSkill, true);
    assert.equal(fs.existsSync(first.skillDstPath), false);
    const saved3 = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    assert.equal(saved3.mcpServers['codex-worker'], undefined);
    assert.deepEqual(saved3.mcpServers['other-server'], { command: 'python', args: ['a.py'] });

    // Refuse to overwrite corrupted JSON.
    fs.writeFileSync(mcpPath, '{ broken json', 'utf8');
    assert.throws(() => installCodexWorker({ configDir: cfgDir, skipProbe: true }), /invalid JSON/i);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});
