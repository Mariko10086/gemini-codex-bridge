#!/usr/bin/env node
// Minimal, zero-dependency MCP Stdio Server allowing Antigravity to orchestrate official Codex CLI.
// Transport: Stdio only (no HTTP/WS listener, no credential reading, official `codex exec` only).
import { isMainModule } from '../lib/entry-point.mjs';
import {
  ALLOWED_SANDBOXES,
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  createCodexExecRunner,
} from '../lib/codex-exec-runner.mjs';

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_VERSION = '0.1.0';
const MAX_LINE_BYTES = 2 * 1024 * 1024;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

export const TOOLS = [
  {
    name: 'codex_run',
    title: 'Run a Codex CLI task',
    description:
      'Start a new official `codex exec` task in a workspace directory. Returns immediately once completed or after wait_seconds (default 25s) with job_id and thread_id so long tasks never hit MCP timeouts.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Clear task instructions for Codex CLI (passed via stdin).',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          description: 'Absolute path to the target project directory.',
        },
        sandbox: {
          type: 'string',
          enum: ALLOWED_SANDBOXES,
          description:
            'Sandbox policy: "read-only" for analysis/review (default), "workspace-write" for editing files in cwd, or "danger-full-access" (requires CODEX_MCP_ALLOW_FULL_ACCESS=true) when the task must invoke WSL, GPU services, or write outside cwd.',
        },
        model: {
          type: 'string',
          minLength: 1,
          description: 'Optional Codex model override; omit to use your default Codex CLI config.',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run Codex in a new managed Git worktree to isolate file edits from your main working tree.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional extra directories writable alongside cwd.',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: false,
          description: 'Allow running outside a Git repository.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Do not persist session history files on disk (prevents later codex_resume).',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description: `Seconds to wait before returning running status (0-${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}).`,
        },
      },
      required: ['prompt', 'cwd'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'codex_resume',
    title: 'Continue a Codex CLI session',
    description:
      'Continue a previous Codex CLI session (`codex exec resume`) with follow-up instructions. Pass either an explicit thread_id (from codex_sessions or an earlier codex_run) or set use_last=true to automatically continue the most recently active session in cwd.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: {
          type: 'string',
          minLength: 1,
          description: 'Codex thread_id from codex_sessions or an earlier codex_run. Omit when use_last=true.',
        },
        use_last: {
          type: 'boolean',
          default: false,
          description: 'If true, runs `codex exec resume --last` to continue the latest Codex session in cwd (helpful after switching to a new session in Codex CLI).',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Follow-up prompt for Codex CLI (passed via stdin).',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          description: 'Absolute path to the project directory for this session.',
        },
        sandbox: {
          type: 'string',
          enum: ALLOWED_SANDBOXES,
          description:
            'Optional sandbox policy override ("read-only", "workspace-write", or opt-in "danger-full-access" for WSL/GPU/cross-drive tasks).',
        },
        model: {
          type: 'string',
          minLength: 1,
          description: 'Optional model override for this turn.',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run in a new managed Git worktree.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional extra writable directories (applied via sandbox_workspace_write.writable_roots).',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: false,
          description: 'Allow running outside a Git repository.',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description: `Seconds to wait before returning running status (0-${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}).`,
        },
      },
      required: ['prompt', 'cwd'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'codex_fork',
    title: 'Fork an existing Codex CLI session',
    description:
      'Fork an existing Codex session (`codex exec fork <thread_id>`) into a new thread_id while inheriting its full conversation context. Ideal when the original session is currently open in a Codex window and holds an active writer lock.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: {
          type: 'string',
          minLength: 1,
          description: 'Source Codex thread_id from codex_sessions to fork.',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Task instructions to run in the newly forked session (passed via stdin).',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          description: 'Absolute path to the project directory.',
        },
        sandbox: {
          type: 'string',
          enum: ALLOWED_SANDBOXES,
          description:
            'Optional sandbox policy override ("read-only", "workspace-write", or opt-in "danger-full-access" for WSL/GPU/cross-drive tasks).',
        },
        model: {
          type: 'string',
          minLength: 1,
          description: 'Optional model override for this turn.',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run the forked session in a new managed Git worktree.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional extra writable directories (applied via sandbox_workspace_write.writable_roots).',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: false,
          description: 'Allow running outside a Git repository.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Do not persist the forked session to disk.',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description: `Seconds to wait before returning running status (0-${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}).`,
        },
      },
      required: ['thread_id', 'prompt', 'cwd'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'codex_sessions',
    title: 'List local Codex CLI sessions',
    description:
      'Read-only lookup of existing local Codex CLI sessions sorted by last modified time. Pass cwd to find active/recent thread_ids for a specific project (including long-running or newly switched sessions). Does not read any credential files.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          minLength: 1,
          description: 'Optional absolute project directory to filter sessions by exact workspace path.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 15,
          description: 'Maximum number of recent sessions to return (1-50, default 15).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'codex_status',
    title: 'Inspect Codex task status',
    description:
      'Non-blocking status check. Pass job_id to inspect progress events and final message for one job, or omit job_id to list recent jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          minLength: 1,
          description: 'Optional job_id to inspect in detail.',
        },
        tail_events: {
          type: 'integer',
          minimum: 0,
          maximum: 60,
          default: 12,
          description: 'Number of recent progress events to include when job_id is set.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: 'Number of recent jobs to return when job_id is omitted.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'codex_wait',
    title: 'Wait for a Codex task',
    description:
      'Wait up to timeout_seconds (max 45s) for a running Codex job to finish, returning updated progress events and final output if complete.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          minLength: 1,
          description: 'The running job_id to wait on.',
        },
        timeout_seconds: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description: `Maximum seconds to wait in this call (1-${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}).`,
        },
        tail_events: {
          type: 'integer',
          minimum: 0,
          maximum: 60,
          default: 12,
          description: 'Number of recent progress events to return.',
        },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'codex_cancel',
    title: 'Cancel a running Codex task',
    description: 'Terminate a currently running Codex CLI task by job_id.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          minLength: 1,
          description: 'The job_id to cancel.',
        },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'codex_doctor',
    title: 'Check Codex CLI readiness',
    description:
      'Read-only health check verifying native codex.exe path, CLI version, sandbox defaults, and concurrency guardrail status. Does not read any credential files.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

function validateArgs(args, tool) {
  if (!isObject(args)) throw new Error('Tool arguments must be a JSON object.');
  const { properties = {}, required = [] } = tool.inputSchema;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) {
      throw new Error(`Unknown argument: ${key}`);
    }
    const spec = properties[key];
    const value = args[key];
    if (spec.type === 'string') {
      if (typeof value !== 'string') throw new Error(`${key} must be a string.`);
      if (spec.minLength && !value.trim()) throw new Error(`${key} must not be empty.`);
      if (spec.enum && !spec.enum.includes(value)) {
        throw new Error(`${key} must be one of: ${spec.enum.join(', ')}.`);
      }
    } else if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean.`);
    } else if (spec.type === 'integer') {
      if (!Number.isInteger(value)) throw new Error(`${key} must be an integer.`);
      if (spec.minimum !== undefined && value < spec.minimum) {
        throw new Error(`${key} must be >= ${spec.minimum}.`);
      }
      if (spec.maximum !== undefined && value > spec.maximum) {
        throw new Error(`${key} must be <= ${spec.maximum}.`);
      }
    } else if (spec.type === 'array') {
      if (!Array.isArray(value)) throw new Error(`${key} must be an array.`);
      for (const item of value) {
        if (typeof item !== 'string' || !item.trim()) {
          throw new Error(`${key} items must be non-empty strings.`);
        }
      }
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key)) {
      throw new Error(`Missing required argument: ${key}`);
    }
  }
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export async function runCodexWorkerMcpServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  runner = createCodexExecRunner({ env }),
} = {}) {
  let protocolVersion = null;
  let initialized = false;
  let stopped = false;
  let buffer = '';
  const pending = new Map();
  let resolveDone;
  const done = new Promise(resolve => {
    resolveDone = resolve;
  });

  function writeLine(payload) {
    if (stopped || output.destroyed || output.writableEnded) return;
    output.write(`${JSON.stringify(payload)}\n`);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const controller of pending.values()) {
      controller.abort(new Error('MCP server closed.'));
    }
    pending.clear();
    runner.shutdown();
    input.off('data', onData);
    input.off('end', stop);
    input.off('close', stop);
    input.off('error', stop);
    output.off('error', stop);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    resolveDone();
  }

  async function executeTool(name, args, signal) {
    switch (name) {
      case 'codex_run':
        return runner.startTask(args, { signal });
      case 'codex_resume':
        return runner.resumeTask(args, { signal });
      case 'codex_fork':
        return runner.forkTask(args, { signal });
      case 'codex_sessions':
        return runner.listSessions(args);
      case 'codex_status':
        return args.job_id
          ? runner.getTask(args.job_id, { tailEvents: args.tail_events })
          : runner.listTasks({ limit: args.limit });
      case 'codex_wait':
        return runner.waitTask(args.job_id, {
          timeoutSeconds: args.timeout_seconds,
          tailEvents: args.tail_events,
          signal,
        });
      case 'codex_cancel':
        return runner.cancelTask(args.job_id);
      case 'codex_doctor':
        return runner.doctor();
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(message) {
    if (!isObject(message) || message.jsonrpc !== '2.0') {
      writeLine(rpcError(null, -32600, 'Invalid JSON-RPC request.'));
      return;
    }
    const hasId = Object.hasOwn(message, 'id');
    if (hasId && !validId(message.id)) {
      writeLine(rpcError(null, -32600, 'Invalid JSON-RPC request ID.'));
      return;
    }
    if (typeof message.method !== 'string') {
      if (hasId) writeLine(rpcError(message.id, -32600, 'JSON-RPC method must be a string.'));
      return;
    }

    const { id, method, params } = message;

    // Notifications (no id)
    if (!hasId) {
      if (method === 'notifications/initialized' && protocolVersion) {
        initialized = true;
      } else if (method === 'notifications/cancelled' && isObject(params) && validId(params.requestId)) {
        pending.get(params.requestId)?.abort(new Error('Request cancelled by client.'));
      }
      return;
    }

    if (method === 'ping') {
      writeLine(rpcResult(id, {}));
      return;
    }

    if (method === 'initialize') {
      if (protocolVersion) {
        writeLine(rpcError(id, -32600, 'Server is already initialized.'));
        return;
      }
      const requested = params?.protocolVersion;
      if (typeof requested !== 'string') {
        writeLine(rpcError(id, -32602, 'initialize requires protocolVersion.'));
        return;
      }
      protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
      writeLine(
        rpcResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'codex-worker',
            title: 'Codex CLI Worker',
            version: SERVER_VERSION,
          },
          instructions:
            'Use codex_sessions({ cwd }) first if the user already has an ongoing Codex CLI conversation in this project or recently switched to a new session ID. ' +
            'Use codex_resume({ thread_id, cwd, prompt }) (or use_last=true for the latest session in cwd) to continue an existing Codex conversation, or codex_run to start a fresh task. ' +
            'If codex_resume reports an active writer lock ("already has an active writer") because the user still has that Codex window open, use codex_fork({ thread_id, cwd, prompt }) to inherit its full context on a new thread_id without closing the user’s window, or ask the user to close that window first. ' +
            'Use sandbox="read-only" for analysis/review, sandbox="workspace-write" (with optional add_dirs/worktree) for repo edits, and sandbox="danger-full-access" ONLY when the user explicitly needs WSL, GPU services, or cross-drive execution (requires CODEX_MCP_ALLOW_FULL_ACCESS=true). ' +
            'If a call returns status="running", poll patiently with codex_wait using the returned job_id instead of starting duplicate tasks (single-concurrency guardrail is active).',
        }),
      );
      return;
    }

    if (!initialized) {
      writeLine(rpcError(id, -32000, 'Complete MCP initialization before calling methods.'));
      return;
    }

    if (method === 'tools/list') {
      writeLine(rpcResult(id, { tools: TOOLS }));
      return;
    }

    if (method === 'tools/call') {
      if (!isObject(params) || typeof params.name !== 'string') {
        writeLine(rpcError(id, -32602, 'tools/call requires a tool name.'));
        return;
      }
      const tool = TOOLS.find(item => item.name === params.name);
      if (!tool) {
        writeLine(rpcError(id, -32602, `Unknown tool: ${params.name}`));
        return;
      }
      const args = params.arguments === undefined ? {} : params.arguments;
      const controller = new AbortController();
      pending.set(id, controller);
      try {
        validateArgs(args, tool);
        const value = await executeTool(tool.name, args, controller.signal);
        if (!controller.signal.aborted) {
          writeLine(
            rpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
              structuredContent: value,
            }),
          );
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const messageText = error instanceof Error ? error.message : 'Tool execution failed.';
          writeLine(
            rpcResult(id, {
              content: [{ type: 'text', text: messageText }],
              isError: true,
            }),
          );
        }
      } finally {
        pending.delete(id);
      }
      return;
    }

    writeLine(rpcError(id, -32601, `Method not found: ${method}`));
  }

  function onData(chunk) {
    if (stopped) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES && !buffer.includes('\n')) {
      writeLine(rpcError(null, -32700, 'MCP input line exceeds size limit.'));
      stop();
      return;
    }
    let idx;
    while (!stopped && (idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeLine(rpcError(null, -32700, 'Invalid JSON.'));
        continue;
      }
      handleMessage(parsed).catch(err => {
        process.stderr.write(`[codex-worker] unexpected handler error: ${err?.message ?? err}\n`);
      });
    }
  }

  input.setEncoding('utf8');
  input.on('data', onData);
  input.on('end', stop);
  input.on('close', stop);
  input.on('error', stop);
  output.on('error', stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await done;
}

if (isMainModule(import.meta.url)) {
  await runCodexWorkerMcpServer();
}
