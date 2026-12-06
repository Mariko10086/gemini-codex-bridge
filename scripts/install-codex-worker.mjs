#!/usr/bin/env node
// Cross-platform one-click installer/updater/uninstaller for codex-worker MCP + Antigravity Skill.
// Zero external dependencies; safely merges ~/.gemini/config/mcp_config.json without touching other servers.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/entry-point.mjs';
import { SAFE_DEFAULT_SANDBOXES, resolveWorkerCodexBinary } from '../lib/codex-exec-runner.mjs';

const SERVER_KEY = 'codex-worker';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function parseInstallerArgs(argv = []) {
  const opts = {
    allowFullAccess: undefined,
    defaultSandbox: undefined,
    allowedRoots: undefined,
    maxConcurrency: undefined,
    dryRun: false,
    uninstall: false,
    help: false,
    configDir: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value after ${arg}`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--allow-full-access') opts.allowFullAccess = true;
    else if (arg === '--no-full-access') opts.allowFullAccess = false;
    else if (arg === '--default-sandbox') opts.defaultSandbox = nextValue();
    else if (arg.startsWith('--default-sandbox=')) opts.defaultSandbox = arg.slice('--default-sandbox='.length);
    else if (arg === '--allowed-roots') opts.allowedRoots = nextValue();
    else if (arg.startsWith('--allowed-roots=')) opts.allowedRoots = arg.slice('--allowed-roots='.length);
    else if (arg === '--max-concurrency') opts.maxConcurrency = nextValue();
    else if (arg.startsWith('--max-concurrency=')) opts.maxConcurrency = arg.slice('--max-concurrency='.length);
    else if (arg === '--config-dir') opts.configDir = nextValue();
    else if (arg.startsWith('--config-dir=')) opts.configDir = arg.slice('--config-dir='.length);
    else throw new Error(`Unknown option: ${arg}. Run with --help to see supported options.`);
  }

  if (opts.defaultSandbox !== undefined && !SAFE_DEFAULT_SANDBOXES.includes(opts.defaultSandbox)) {
    throw new Error(
      `Invalid --default-sandbox "${opts.defaultSandbox}". Allowed values: ${SAFE_DEFAULT_SANDBOXES.join(', ')}.`,
    );
  }
  if (opts.maxConcurrency !== undefined) {
    const num = Number.parseInt(String(opts.maxConcurrency), 10);
    if (!Number.isInteger(num) || num < 1 || num > 2) {
      throw new Error('--max-concurrency must be 1 or 2.');
    }
    opts.maxConcurrency = String(num);
  }
  return opts;
}

function readExistingConfig(mcpConfigPath) {
  if (!fs.existsSync(mcpConfigPath)) return { mcpServers: {} };
  const raw = fs.readFileSync(mcpConfigPath, 'utf8');
  if (!raw.trim()) return { mcpServers: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Refusing to overwrite invalid JSON in ${mcpConfigPath}: ${error.message}. Fix the JSON syntax first.`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Refusing to overwrite ${mcpConfigPath}: root JSON value must be an object.`);
  }
  if (parsed.mcpServers !== undefined && (parsed.mcpServers === null || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers))) {
    throw new Error(`Refusing to overwrite ${mcpConfigPath}: "mcpServers" must be an object.`);
  }
  return { ...parsed, mcpServers: { ...(parsed.mcpServers ?? {}) } };
}

function atomicWriteUtf8(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

function toPosixStylePath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function probeCodexCli(env = process.env) {
  const binary = resolveWorkerCodexBinary(env);
  if (!binary) return { found: false, binary: null, version: null };
  try {
    const out = execFileSync(binary, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { found: true, binary, version: out.trim() || null };
  } catch (error) {
    return { found: true, binary, version: null, error: error.message };
  }
}

export function installCodexWorker({
  repoRoot = REPO_ROOT,
  configDir = path.join(os.homedir(), '.gemini', 'config'),
  allowFullAccess,
  defaultSandbox,
  allowedRoots,
  maxConcurrency,
  dryRun = false,
  env = process.env,
  skipProbe = false,
} = {}) {
  const resolvedConfigDir = path.resolve(configDir);
  const mcpConfigPath = path.join(resolvedConfigDir, 'mcp_config.json');
  const skillSrcPath = path.join(repoRoot, 'skills', 'codex-worker', 'SKILL.md');
  const skillDstPath = path.join(resolvedConfigDir, 'skills', 'codex-worker', 'SKILL.md');
  const serverEntryPath = toPosixStylePath(path.join(repoRoot, 'scripts', 'codex-worker-mcp.mjs'));

  if (!fs.existsSync(path.join(repoRoot, 'scripts', 'codex-worker-mcp.mjs'))) {
    throw new Error(`MCP server entrypoint not found: ${serverEntryPath}`);
  }
  if (!fs.existsSync(skillSrcPath)) {
    throw new Error(`Skill file not found: ${skillSrcPath}`);
  }

  const config = readExistingConfig(mcpConfigPath);
  const previousEntry = config.mcpServers[SERVER_KEY];
  const previousEnv =
    previousEntry && typeof previousEntry.env === 'object' && previousEntry.env !== null && !Array.isArray(previousEntry.env)
      ? { ...previousEntry.env }
      : {};

  // Preserve user-configured env keys (e.g., OPENAI_API_KEY, CODEX_MCP_BIN, existing opt-ins) on updates.
  const nextEnv = { ...previousEnv };
  nextEnv.CODEX_MCP_DEFAULT_SANDBOX =
    defaultSandbox ??
    (SAFE_DEFAULT_SANDBOXES.includes(previousEnv.CODEX_MCP_DEFAULT_SANDBOX)
      ? previousEnv.CODEX_MCP_DEFAULT_SANDBOX
      : 'read-only');
  nextEnv.CODEX_MCP_MAX_CONCURRENCY = maxConcurrency ?? previousEnv.CODEX_MCP_MAX_CONCURRENCY ?? '1';

  if (allowFullAccess === true) {
    nextEnv.CODEX_MCP_ALLOW_FULL_ACCESS = 'true';
  } else if (allowFullAccess === false) {
    delete nextEnv.CODEX_MCP_ALLOW_FULL_ACCESS;
  }

  if (allowedRoots !== undefined) {
    if (allowedRoots.trim()) nextEnv.CODEX_MCP_ALLOWED_ROOTS = allowedRoots.trim();
    else delete nextEnv.CODEX_MCP_ALLOWED_ROOTS;
  }

  config.mcpServers[SERVER_KEY] = {
    command: 'node',
    args: [serverEntryPath],
    env: nextEnv,
  };

  const formattedConfig = `${JSON.stringify(config, null, 2)}\n`;
  const skillContent = fs.readFileSync(skillSrcPath, 'utf8');

  if (!dryRun) {
    atomicWriteUtf8(mcpConfigPath, formattedConfig);
    atomicWriteUtf8(skillDstPath, skillContent);
  }

  const probe = skipProbe ? null : probeCodexCli(env);

  return {
    action: previousEntry ? 'updated' : 'installed',
    dryRun,
    mcpConfigPath,
    skillDstPath,
    entry: config.mcpServers[SERVER_KEY],
    codexProbe: probe,
  };
}

export function uninstallCodexWorker({
  configDir = path.join(os.homedir(), '.gemini', 'config'),
  dryRun = false,
} = {}) {
  const resolvedConfigDir = path.resolve(configDir);
  const mcpConfigPath = path.join(resolvedConfigDir, 'mcp_config.json');
  const skillDir = path.join(resolvedConfigDir, 'skills', 'codex-worker');
  const skillDstPath = path.join(skillDir, 'SKILL.md');

  let removedMcp = false;
  if (fs.existsSync(mcpConfigPath)) {
    const config = readExistingConfig(mcpConfigPath);
    if (Object.hasOwn(config.mcpServers, SERVER_KEY)) {
      delete config.mcpServers[SERVER_KEY];
      removedMcp = true;
      if (!dryRun) {
        atomicWriteUtf8(mcpConfigPath, `${JSON.stringify(config, null, 2)}\n`);
      }
    }
  }

  let removedSkill = false;
  if (fs.existsSync(skillDstPath)) {
    removedSkill = true;
    if (!dryRun) {
      fs.unlinkSync(skillDstPath);
      try {
        if (fs.readdirSync(skillDir).length === 0) fs.rmdirSync(skillDir);
      } catch {
        // Leave non-empty directory intact.
      }
    }
  }

  return {
    action: 'uninstalled',
    dryRun,
    mcpConfigPath,
    skillDstPath,
    removedMcp,
    removedSkill,
  };
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/install-codex-worker.mjs [options]

Install, update, or uninstall the codex-worker MCP server and Antigravity Skill.
Works on Windows, macOS, and Linux with zero npm dependencies.

Options:
  --allow-full-access            Opt in to CODEX_MCP_ALLOW_FULL_ACCESS=true (for WSL/GPU/cross-drive tasks)
  --no-full-access               Remove CODEX_MCP_ALLOW_FULL_ACCESS from MCP env
  --default-sandbox <mode>       Default sandbox: read-only (default) or workspace-write
  --allowed-roots <paths>        Restrict allowed project roots (separated by ; or ,)
  --max-concurrency <1|2>        Concurrency guardrail limit (default: 1)
  --config-dir <path>            Override Antigravity config dir (default: ~/.gemini/config)
  --dry-run                      Show planned changes without modifying any files
  --uninstall                    Remove codex-worker from mcp_config.json and delete the global skill
  -h, --help                     Show this help message
`);
}

if (isMainModule(import.meta.url)) {
  try {
    const opts = parseInstallerArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }

    if (opts.uninstall) {
      const res = uninstallCodexWorker({ configDir: opts.configDir, dryRun: opts.dryRun });
      const tag = res.dryRun ? '[DRY RUN] ' : '';
      process.stdout.write(
        `${tag}Uninstall complete:\n` +
        `  MCP entry (${res.mcpConfigPath}): ${res.removedMcp ? 'removed' : 'not present'}\n` +
        `  Global skill (${res.skillDstPath}): ${res.removedSkill ? 'removed' : 'not present'}\n` +
        'Reload MCP Servers or restart Antigravity to apply.\n',
      );
      process.exit(0);
    }

    const res = installCodexWorker({
      configDir: opts.configDir,
      allowFullAccess: opts.allowFullAccess,
      defaultSandbox: opts.defaultSandbox,
      allowedRoots: opts.allowedRoots,
      maxConcurrency: opts.maxConcurrency,
      dryRun: opts.dryRun,
    });

    const tag = res.dryRun ? '[DRY RUN] ' : '';
    process.stdout.write(
      `${tag}codex-worker ${res.action} successfully!\n` +
      `  MCP config : ${res.mcpConfigPath}\n` +
      `  Global skill: ${res.skillDstPath}\n` +
      `  Entrypoint : ${res.entry.args[0]}\n` +
      `  Env        : ${JSON.stringify(res.entry.env)}\n`,
    );

    if (res.codexProbe?.found) {
      process.stdout.write(
        `  Codex CLI  : ${res.codexProbe.version ?? 'found (version check failed)'} (${res.codexProbe.binary})\n`,
      );
    } else {
      process.stdout.write(
        '  Codex CLI  : NOT FOUND on PATH. Install @openai/codex and run `codex login`, or set CODEX_MCP_BIN.\n',
      );
    }
    process.stdout.write('\nNext step: Restart Antigravity or click Additional Options (...) > MCP Servers to refresh.\n');
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exit(1);
  }
}
