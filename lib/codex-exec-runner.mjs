// Minimal, compliant runner for official Codex CLI (`codex exec` / `codex exec resume`).
// - Uses only public Codex CLI subcommands (no private pipes, no daemon RPC, no token/auth file access).
// - Spawns native codex.exe directly without a shell; prompts always go through stdin (`-`).
// - Enforces a conservative single-concurrency guardrail by default (MAX_CONCURRENCY = 1).
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCodexExecutable } from './codex-binary.mjs';

export const SAFE_DEFAULT_SANDBOXES = ['read-only', 'workspace-write'];
export const ALLOWED_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
export const DEFAULT_WAIT_SECONDS = 25;
export const MAX_WAIT_SECONDS = 45;
export const MAX_PROMPT_BYTES = 128 * 1024;
export const MAX_PROGRESS_EVENTS = 60;
export const MAX_RETAINED_JOBS = 50;
export const MAX_MESSAGE_CHARS = 32000;
export const MAX_STDERR_CHARS = 4096;

const THREAD_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function truncateText(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

function parseBooleanEnv(value) {
  if (typeof value === 'boolean') return value;
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

function parseAllowedRoots(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[;,]/)
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => path.resolve(entry));
}

function isWithinRoot(targetPath, rootPath) {
  const relative = path.relative(rootPath, targetPath);
  if (!relative) return true;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function validateDirectory(dirPath, allowedRoots, label = 'cwd') {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error(`${label} must be a non-empty directory path.`);
  }
  const resolved = path.resolve(dirPath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`${label} does not exist or is not accessible: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} is not a directory: ${resolved}`);
  }
  if (allowedRoots.length > 0 && !allowedRoots.some(root => isWithinRoot(resolved, root))) {
    throw new Error(`${label} is outside CODEX_MCP_ALLOWED_ROOTS: ${resolved}`);
  }
  return resolved;
}

function summarizeJsonEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const at = new Date().toISOString();
  switch (event.type) {
    case 'thread.started':
      return { at, type: 'thread.started', summary: `Thread started: ${event.thread_id ?? 'unknown'}` };
    case 'turn.started':
      return { at, type: 'turn.started', summary: 'Turn started' };
    case 'turn.completed':
      return {
        at,
        type: 'turn.completed',
        summary: event.usage
          ? `Turn completed (in=${event.usage.input_tokens ?? 0}, out=${event.usage.output_tokens ?? 0})`
          : 'Turn completed',
      };
    case 'turn.failed':
      return {
        at,
        type: 'turn.failed',
        summary: truncateText(event.error?.message || event.message || 'Turn failed', 300),
      };
    case 'error':
      return {
        at,
        type: 'error',
        summary: truncateText(event.message || event.error?.message || 'Codex reported an error', 300),
      };
    case 'item.started':
    case 'item.completed': {
      const item = event.item;
      if (!item || typeof item !== 'object') return null;
      const phase = event.type === 'item.started' ? 'started' : 'completed';
      if (item.type === 'agent_message') {
        return {
          at,
          type: `agent_message.${phase}`,
          summary: truncateText(String(item.text ?? '').replace(/\s+/g, ' ').trim(), 240),
        };
      }
      if (item.type === 'command_execution') {
        const cmd = truncateText(String(item.command ?? ''), 160);
        const exitInfo = item.exit_code !== undefined ? ` (exit ${item.exit_code})` : '';
        return { at, type: `command.${phase}`, summary: `${cmd}${exitInfo}` };
      }
      if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes)
          ? item.changes.map(c => `${c.kind ?? 'edit'}:${c.path ?? ''}`).join(', ')
          : '';
        return { at, type: `file_change.${phase}`, summary: truncateText(changes || 'File change', 240) };
      }
      if (item.type === 'mcp_tool_call') {
        return {
          at,
          type: `mcp_tool.${phase}`,
          summary: `${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`,
        };
      }
      if (item.type === 'error') {
        return { at, type: 'item.error', summary: truncateText(String(item.message ?? 'Item error'), 240) };
      }
      if (item.type === 'reasoning') {
        return {
          at,
          type: `reasoning.${phase}`,
          summary: truncateText(String(item.text ?? '').replace(/\s+/g, ' ').trim(), 180),
        };
      }
      return { at, type: `${item.type ?? 'item'}.${phase}`, summary: `${item.type ?? 'item'} ${phase}` };
    }
    default:
      return null;
  }
}

function normalizeDirForCompare(dirPath) {
  const resolved = path.resolve(dirPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readFirstLine(filePath, maxBytes = 512 * 1024) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunkSize = 16384;
    const chunks = [];
    let total = 0;
    while (total < maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes - total);
      const buffer = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, total);
      if (bytesRead <= 0) break;
      const slice = buffer.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(slice.subarray(0, nl));
        break;
      }
      chunks.push(slice);
      total += bytesRead;
    }
    return Buffer.concat(chunks).toString('utf8').trim();
  } finally {
    fs.closeSync(fd);
  }
}

function loadSessionTitleIndex(codexHome) {
  const titles = new Map();
  const indexPath = path.join(codexHome, 'session_index.jsonl');
  if (!fs.existsSync(indexPath)) return titles;
  try {
    const raw = fs.readFileSync(indexPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (typeof entry?.id === 'string' && typeof entry?.thread_name === 'string' && entry.thread_name.trim()) {
          titles.set(entry.id.trim().toLowerCase(), entry.thread_name.trim());
        }
      } catch {
        // Ignore malformed index lines.
      }
    }
  } catch {
    // Index is optional metadata.
  }
  return titles;
}

function collectRolloutFiles(sessionsDir, out = []) {
  if (!fs.existsSync(sessionsDir)) return out;
  const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(sessionsDir, entry.name);
    if (entry.isDirectory()) {
      collectRolloutFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const stat = fs.statSync(full);
        out.push({ path: full, mtimeMs: stat.mtimeMs });
      } catch {
        // Skip disappearing files.
      }
    }
  }
  return out;
}

export function listLocalCodexSessions({ env = process.env, cwd, limit = 15 } = {}) {
  const codexHome = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(os.homedir(), '.codex');
  const sessionsDir = path.join(codexHome, 'sessions');
  const cap = clampInt(limit, 1, 50, 15);
  const filterCwd = cwd ? normalizeDirForCompare(cwd) : null;
  const titles = loadSessionTitleIndex(codexHome);
  const files = collectRolloutFiles(sessionsDir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions = [];
  const seen = new Set();
  for (const file of files) {
    if (sessions.length >= cap) break;
    let firstLine;
    try {
      firstLine = readFirstLine(file.path);
    } catch {
      continue;
    }
    if (!firstLine) continue;
    let meta;
    try {
      meta = JSON.parse(firstLine);
    } catch {
      continue;
    }
    if (meta?.type !== 'session_meta' || !meta.payload || typeof meta.payload !== 'object') continue;
    const id = String(meta.payload.id || meta.payload.session_id || '').trim();
    const sessionCwd = typeof meta.payload.cwd === 'string' ? meta.payload.cwd.trim() : '';
    if (!id || !sessionCwd) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    if (filterCwd && normalizeDirForCompare(sessionCwd) !== filterCwd) continue;
    seen.add(key);
    sessions.push({
      thread_id: id,
      title: titles.get(key) || '',
      cwd: sessionCwd,
      created_at: meta.payload.timestamp || meta.timestamp || null,
      updated_at: new Date(file.mtimeMs).toISOString(),
    });
  }
  return {
    codex_home: codexHome,
    filter_cwd: cwd ? path.resolve(cwd) : null,
    sessions,
  };
}

function resolvePosixCodexBinary(env = process.env, { exists = fs.existsSync, access = fs.accessSync } = {}) {
  const pathRaw = String(env.PATH ?? '');
  const home = env.HOME || os.homedir();
  const extraDirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
  ];
  const dirs = [...new Set([...pathRaw.split(path.delimiter).filter(Boolean), ...extraDirs])];
  for (const dir of dirs) {
    const candidate = path.join(dir, 'codex');
    if (!exists(candidate)) continue;
    try {
      access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not executable; keep searching.
    }
  }
  return null;
}

export function resolveWorkerCodexBinary(
  env = process.env,
  { platform = process.platform, exists = fs.existsSync, access = fs.accessSync } = {},
) {
  const override = env.CODEX_MCP_BIN || env.CLAUDE_CODEX_BRIDGE_CODEX_BIN;
  if (override) {
    const resolved = path.resolve(override);
    if (!exists(resolved)) return null;
    return resolved;
  }
  if (platform === 'win32') {
    return resolveCodexExecutable({ env, exists });
  }
  return resolvePosixCodexBinary(env, { exists, access });
}

export function createCodexExecRunner({
  env = process.env,
  spawnImpl = spawn,
  execFileImpl = execFile,
  resolveBinary = () => resolveWorkerCodexBinary(env),
  defaultSandbox,
  allowFullAccess,
  maxConcurrency,
  allowedRoots,
} = {}) {
  const effectiveDefaultSandbox = SAFE_DEFAULT_SANDBOXES.includes(defaultSandbox)
    ? defaultSandbox
    : SAFE_DEFAULT_SANDBOXES.includes(env.CODEX_MCP_DEFAULT_SANDBOX)
      ? env.CODEX_MCP_DEFAULT_SANDBOX
      : 'read-only';

  const fullAccessEnabled =
    allowFullAccess !== undefined
      ? Boolean(allowFullAccess)
      : parseBooleanEnv(env.CODEX_MCP_ALLOW_FULL_ACCESS);

  const concurrencyLimit = clampInt(
    maxConcurrency ?? env.CODEX_MCP_MAX_CONCURRENCY,
    1,
    2,
    1,
  );

  const roots = Array.isArray(allowedRoots)
    ? allowedRoots.map(r => path.resolve(r))
    : parseAllowedRoots(env.CODEX_MCP_ALLOWED_ROOTS);

  const jobs = new Map();
  const jobOrder = [];

  function runningJobs() {
    const active = [];
    for (const job of jobs.values()) {
      if (job.status === 'running') active.push(job);
    }
    return active;
  }

  function pruneOldJobs() {
    while (jobOrder.length > MAX_RETAINED_JOBS) {
      const oldestId = jobOrder[0];
      const oldest = jobs.get(oldestId);
      if (!oldest || oldest.status !== 'running') {
        jobOrder.shift();
        if (oldest) {
          cleanupOutputFile(oldest.outputFile);
          jobs.delete(oldestId);
        }
      } else {
        break;
      }
    }
  }

  function cleanupOutputFile(filePath) {
    if (!filePath) return;
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Best-effort cleanup of temp output file.
    }
  }

  function ensureBinary() {
    const executable = resolveBinary();
    if (!executable) {
      throw new Error(
        'Native Codex executable was not found. Install @openai/codex or set CODEX_MCP_BIN to codex.exe.',
      );
    }
    if (process.platform === 'win32' && !/\.exe$/i.test(executable) && spawnImpl === spawn) {
      throw new Error('CODEX_MCP_BIN must point to a native .exe binary, not a .cmd/.ps1 shim.');
    }
    return executable;
  }

  function formatJob(job, { tailEvents = 12, includePrompt = false } = {}) {
    const count = clampInt(tailEvents, 0, MAX_PROGRESS_EVENTS, 12);
    const result = {
      job_id: job.id,
      mode: job.mode,
      status: job.status,
      thread_id: job.threadId,
      cwd: job.cwd,
      sandbox: job.sandbox,
      model: job.model,
      worktree: job.worktree,
      started_at: job.startedAt,
      updated_at: job.updatedAt,
      finished_at: job.finishedAt,
      elapsed_ms: (job.finishedAtMs ?? Date.now()) - job.startedAtMs,
      exit_code: job.exitCode,
      last_message: job.lastMessage ? truncateText(job.lastMessage, MAX_MESSAGE_CHARS) : null,
      usage: job.usage,
      error: job.error,
      recent_events: count > 0 ? job.events.slice(-count) : [],
      event_count: job.events.length,
    };
    if (includePrompt) result.prompt_preview = truncateText(job.prompt, 400);
    if (job.stderrTail) result.stderr_tail = job.stderrTail;
    return result;
  }

  function enforceConcurrencyGuardrail() {
    const active = runningJobs();
    if (active.length >= concurrencyLimit) {
      const busy = active[0];
      throw new Error(
        `Concurrency guardrail active (limit=${concurrencyLimit}). ` +
        `Job ${busy.id} (thread_id=${busy.threadId ?? 'pending'}, cwd=${busy.cwd}) is still running. ` +
        'Wait for it with codex_wait, inspect it with codex_status, or stop it with codex_cancel first.',
      );
    }
  }

  function validatePrompt(prompt) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('prompt must be a non-empty string.');
    }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
      throw new Error(`prompt exceeds ${MAX_PROMPT_BYTES} UTF-8 bytes.`);
    }
  }

  function validateOptionalModel(model) {
    if (model === undefined || model === null || model === '') return null;
    if (typeof model !== 'string' || !MODEL_PATTERN.test(model.trim())) {
      throw new Error('model has an invalid format.');
    }
    return model.trim();
  }

  function launch({
    mode,
    prompt,
    cwd,
    sandbox,
    model,
    worktree = false,
    skipGitRepoCheck = false,
    ephemeral = false,
    addDirs = [],
    threadId = null,
    useLast = false,
    waitSeconds = DEFAULT_WAIT_SECONDS,
    signal,
  }) {
    validatePrompt(prompt);
    enforceConcurrencyGuardrail();
    const executable = ensureBinary();
    const resolvedCwd = validateDirectory(cwd, roots, 'cwd');
    const resolvedModel = validateOptionalModel(model);

    const effectiveSandbox = sandbox ?? effectiveDefaultSandbox;
    if (!ALLOWED_SANDBOXES.includes(effectiveSandbox)) {
      throw new Error(`Unsupported sandbox "${effectiveSandbox}". Allowed: ${ALLOWED_SANDBOXES.join(', ')}.`);
    }
    if (effectiveSandbox === 'danger-full-access' && !fullAccessEnabled) {
      throw new Error(
        'sandbox="danger-full-access" is disabled by default for safety. ' +
        'Set CODEX_MCP_ALLOW_FULL_ACCESS=true in mcp_config.json to opt in when tasks need WSL, GPU, local servers, or cross-drive access.',
      );
    }

    const resolvedAddDirs = [];
    if (Array.isArray(addDirs)) {
      for (const dir of addDirs) {
        resolvedAddDirs.push(validateDirectory(dir, roots, 'add_dirs entry'));
      }
    }

    if (mode === 'resume') {
      if (useLast && threadId) {
        throw new Error('Provide either thread_id or use_last=true, not both.');
      }
      if (!useLast) {
        if (typeof threadId !== 'string' || !THREAD_ID_PATTERN.test(threadId.trim())) {
          throw new Error('Provide a valid thread_id, or set use_last=true to resume the latest session in cwd.');
        }
      }
    } else if (mode === 'fork') {
      if (typeof threadId !== 'string' || !THREAD_ID_PATTERN.test(threadId.trim())) {
        throw new Error('thread_id must be a valid Codex session UUID or thread identifier to fork.');
      }
    }

    const jobId = crypto.randomUUID();
    const outputFile = path.join(os.tmpdir(), `agy-codex-last-${jobId}.txt`);
    const args = [];

    if (mode === 'run') {
      args.push('exec', '--json', '-o', outputFile, '-C', resolvedCwd);
      // In codex-cli 0.174+, `--approve-for-me` implies workspace-write and conflicts with `-s/--sandbox`.
      if (effectiveSandbox === 'workspace-write') {
        args.push('--approve-for-me');
      } else {
        args.push('-s', effectiveSandbox);
      }
      if (resolvedModel) args.push('-m', resolvedModel);
      if (worktree) args.push('--worktree');
      if (skipGitRepoCheck) args.push('--skip-git-repo-check');
      if (ephemeral) args.push('--ephemeral');
      for (const dir of resolvedAddDirs) args.push('--add-dir', dir);
      args.push('-');
    } else if (mode === 'resume') {
      args.push('exec', 'resume', '--json', '-o', outputFile);
      if (useLast) args.push('--last');
      if (resolvedModel) args.push('-m', resolvedModel);
      if (worktree) args.push('--worktree');
      if (skipGitRepoCheck) args.push('--skip-git-repo-check');
      if (ephemeral) args.push('--ephemeral');
      if (sandbox) {
        args.push('-c', `sandbox_mode="${effectiveSandbox}"`);
      }
      if (resolvedAddDirs.length > 0) {
        args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(resolvedAddDirs)}`);
      }
      if (!useLast) args.push(threadId.trim());
      args.push('-');
    } else {
      args.push('exec', 'fork', '--json', '-o', outputFile);
      if (resolvedModel) args.push('-m', resolvedModel);
      if (worktree) args.push('--worktree');
      if (skipGitRepoCheck) args.push('--skip-git-repo-check');
      if (ephemeral) args.push('--ephemeral');
      if (sandbox) {
        args.push('-c', `sandbox_mode="${effectiveSandbox}"`);
      }
      if (resolvedAddDirs.length > 0) {
        args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(resolvedAddDirs)}`);
      }
      args.push(threadId.trim(), '-');
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let resolveDone;
    const donePromise = new Promise(resolve => {
      resolveDone = resolve;
    });

    const job = {
      id: jobId,
      mode,
      prompt,
      cwd: resolvedCwd,
      sandbox: mode === 'run' ? effectiveSandbox : (sandbox ?? 'inherited'),
      model: resolvedModel,
      worktree: Boolean(worktree),
      threadId: mode === 'resume' && !useLast ? threadId.trim() : null,
      status: 'running',
      startedAtMs: nowMs,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAtMs: null,
      finishedAt: null,
      exitCode: null,
      lastMessage: null,
      usage: null,
      error: null,
      stderrTail: '',
      events: [],
      outputFile,
      child: null,
      donePromise,
      cancelRequested: false,
    };

    const pushEvent = entry => {
      if (!entry) return;
      job.events.push(entry);
      if (job.events.length > MAX_PROGRESS_EVENTS) {
        job.events.splice(0, job.events.length - MAX_PROGRESS_EVENTS);
      }
      job.updatedAt = entry.at;
    };

    let child;
    try {
      child = spawnImpl(executable, args, {
        cwd: resolvedCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      cleanupOutputFile(outputFile);
      throw new Error(`Failed to start Codex CLI: ${error.message}`);
    }

    job.child = child;
    jobs.set(jobId, job);
    jobOrder.push(jobId);
    pruneOldJobs();

    let stdoutBuffer = '';
    const processLine = rawLine => {
      const line = rawLine.trim();
      if (!line) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        // Ignore non-JSON diagnostic lines gracefully.
        return;
      }
      if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id.trim()) {
        job.threadId = event.thread_id.trim();
      } else if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        job.lastMessage = event.item.text;
      } else if (event.type === 'turn.completed' && event.usage && typeof event.usage === 'object') {
        job.usage = event.usage;
      } else if (event.type === 'turn.failed' || event.type === 'error') {
        const msg = event.error?.message || event.message;
        if (typeof msg === 'string' && msg.trim()) job.error = msg.trim();
      }
      pushEvent(summarizeJsonEvent(event));
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk;
      let idx;
      while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, idx);
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        processLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      job.stderrTail = (job.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
      job.updatedAt = new Date().toISOString();
    });

    const finalize = (code, spawnError = null) => {
      if (job.status !== 'running') return;
      if (stdoutBuffer.trim()) {
        processLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      try {
        if (fs.existsSync(outputFile)) {
          const fromFile = fs.readFileSync(outputFile, 'utf8').trim();
          if (fromFile) job.lastMessage = fromFile;
        }
      } catch {
        // Fallback to JSONL-extracted lastMessage.
      } finally {
        cleanupOutputFile(outputFile);
        job.outputFile = null;
      }

      job.exitCode = typeof code === 'number' ? code : null;
      job.finishedAtMs = Date.now();
      job.finishedAt = new Date(job.finishedAtMs).toISOString();
      job.updatedAt = job.finishedAt;
      job.child = null;

      if (job.cancelRequested) {
        job.status = 'cancelled';
        if (!job.error) job.error = 'Task was cancelled by caller.';
      } else if (spawnError) {
        job.status = 'failed';
        job.error = spawnError.message || 'Codex process failed to execute.';
      } else if (code === 0) {
        job.status = 'completed';
      } else {
        job.status = 'failed';
        const combinedDiag = `${job.error ?? ''}\n${job.stderrTail ?? ''}`;
        if (/already has an active writer|thread-store conflict/i.test(combinedDiag)) {
          job.error =
            'Session write-lock conflict: an open Codex CLI/Desktop window is currently holding the active writer lock for this session. ' +
            'Either close that Codex window and retry codex_resume, or call codex_fork with the same thread_id to branch off its full conversation context without closing your window.';
        } else if (!job.error) {
          job.error = `Codex exited with code ${code ?? 'unknown'}.`;
        }
      }
      resolveDone(job);
    };

    child.on('error', error => finalize(null, error));
    child.on('close', code => finalize(code, null));

    child.stdin.on('error', () => {
      // Child may exit before reading stdin; close handler reports the status.
    });
    child.stdin.end(prompt, 'utf8');

    const waitCap = clampInt(waitSeconds, 0, MAX_WAIT_SECONDS, DEFAULT_WAIT_SECONDS);
    return waitForJobInternal(job, waitCap, signal);
  }

  async function waitForJobInternal(job, timeoutSeconds, signal) {
    if (job.status !== 'running' || timeoutSeconds <= 0) {
      return formatJob(job);
    }
    await new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutSeconds * 1000);
      signal?.addEventListener('abort', done, { once: true });
      job.donePromise.then(done);
    });
    return formatJob(job);
  }

  function startTask(params, { signal } = {}) {
    return launch({
      mode: 'run',
      prompt: params.prompt,
      cwd: params.cwd,
      sandbox: params.sandbox,
      model: params.model,
      worktree: Boolean(params.worktree),
      skipGitRepoCheck: Boolean(params.skip_git_repo_check),
      ephemeral: Boolean(params.ephemeral),
      addDirs: params.add_dirs,
      waitSeconds: params.wait_seconds,
      signal,
    });
  }

  function resumeTask(params, { signal } = {}) {
    return launch({
      mode: 'resume',
      threadId: params.thread_id ?? null,
      useLast: Boolean(params.use_last),
      prompt: params.prompt,
      cwd: params.cwd,
      sandbox: params.sandbox,
      model: params.model,
      worktree: Boolean(params.worktree),
      addDirs: params.add_dirs,
      skipGitRepoCheck: Boolean(params.skip_git_repo_check),
      ephemeral: Boolean(params.ephemeral),
      waitSeconds: params.wait_seconds,
      signal,
    });
  }

  function forkTask(params, { signal } = {}) {
    return launch({
      mode: 'fork',
      threadId: params.thread_id,
      prompt: params.prompt,
      cwd: params.cwd,
      sandbox: params.sandbox,
      model: params.model,
      worktree: Boolean(params.worktree),
      addDirs: params.add_dirs,
      skipGitRepoCheck: Boolean(params.skip_git_repo_check),
      ephemeral: Boolean(params.ephemeral),
      waitSeconds: params.wait_seconds,
      signal,
    });
  }

  function listSessions(params = {}) {
    if (params.cwd && roots.length > 0) {
      validateDirectory(params.cwd, roots, 'cwd');
    }
    return listLocalCodexSessions({ env, cwd: params.cwd, limit: params.limit });
  }

  function getTask(jobId, { tailEvents = 12 } = {}) {
    const job = jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}. Call codex_status without job_id to list recent jobs.`);
    }
    return formatJob(job, { tailEvents, includePrompt: true });
  }

  function listTasks({ limit = 10 } = {}) {
    const cap = clampInt(limit, 1, MAX_RETAINED_JOBS, 10);
    const items = [...jobs.values()]
      .reverse()
      .slice(0, cap)
      .map(job => ({
        job_id: job.id,
        mode: job.mode,
        status: job.status,
        thread_id: job.threadId,
        cwd: job.cwd,
        sandbox: job.sandbox,
        started_at: job.startedAt,
        finished_at: job.finishedAt,
        elapsed_ms: (job.finishedAtMs ?? Date.now()) - job.startedAtMs,
        prompt_preview: truncateText(job.prompt, 120),
      }));
    return {
      running_count: runningJobs().length,
      max_concurrency: concurrencyLimit,
      jobs: items,
    };
  }

  async function waitTask(jobId, { timeoutSeconds = DEFAULT_WAIT_SECONDS, tailEvents = 12, signal } = {}) {
    const job = jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}.`);
    }
    const waitCap = clampInt(timeoutSeconds, 1, MAX_WAIT_SECONDS, DEFAULT_WAIT_SECONDS);
    await waitForJobInternal(job, waitCap, signal);
    return formatJob(job, { tailEvents });
  }

  async function cancelTask(jobId) {
    const job = jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}.`);
    }
    if (job.status !== 'running' || !job.child) {
      return {
        ...formatJob(job),
        note: `Job was already ${job.status}.`,
      };
    }
    job.cancelRequested = true;
    try {
      job.child.kill();
    } catch {
      // Child may have exited concurrently.
    }
    await waitForJobInternal(job, 3);
    return formatJob(job);
  }

  async function doctor() {
    const executable = resolveBinary();
    let version = null;
    let versionError = null;
    if (executable) {
      await new Promise(resolve => {
        try {
          execFileImpl(executable, ['--version'], { windowsHide: true, timeout: 5000, env }, (err, stdout, stderr) => {
            if (err) {
              versionError = err.message || String(stderr || 'Failed to read version');
            } else {
              version = String(stdout || '').trim() || null;
            }
            resolve();
          });
        } catch (err) {
          versionError = err.message;
          resolve();
        }
      });
    }
    return {
      ready: Boolean(executable && version && !versionError),
      codex_executable: executable,
      codex_version: version,
      version_error: versionError,
      compliance_mode: 'official-codex-exec-only',
      reads_auth_files: false,
      default_sandbox: effectiveDefaultSandbox,
      allow_full_access: fullAccessEnabled,
      max_concurrency: concurrencyLimit,
      running_jobs: runningJobs().length,
      allowed_roots: roots,
      node_version: process.version,
      platform: process.platform,
    };
  }

  function shutdown() {
    for (const job of jobs.values()) {
      if (job.status === 'running' && job.child) {
        job.cancelRequested = true;
        try {
          job.child.kill();
        } catch {
          // Ignore shutdown kill errors.
        }
      }
      cleanupOutputFile(job.outputFile);
      job.outputFile = null;
    }
  }

  return {
    startTask,
    resumeTask,
    forkTask,
    listSessions,
    getTask,
    listTasks,
    waitTask,
    cancelTask,
    doctor,
    shutdown,
  };
}
