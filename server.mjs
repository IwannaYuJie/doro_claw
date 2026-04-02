import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = __dirname;
const STATIC_DIR = path.join(ROOT, 'webui', 'public');
const STATE_DIR = path.join(ROOT, 'webui', '.state');
const MODEL_CONFIG_FILE = path.join(STATE_DIR, 'model-config.json');
const WORKSPACE_CONFIG_FILE = path.join(STATE_DIR, 'workspace-config.json');
const PORT = Number(process.env.PORT || 3769);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_FILE_SIZE = 1024 * 1024 * 2;
const IS_WINDOWS_NODE = process.platform === 'win32';
const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.css', '.scss',
  '.html', '.yml', '.yaml', '.toml', '.env', '.txt', '.py', '.go', '.rs', '.java',
  '.kt', '.swift', '.sh', '.sql', '.xml', '.svg', '.ini'
]);
const tasks = new Map();
let nextTaskId = 1;
let workspaceRoot = ROOT;

await fs.mkdir(STATE_DIR, { recursive: true });

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function sendText(res, statusCode, payload, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function defaultModelConfig() {
  return {
    enabled: false,
    provider: 'openai',
    baseUrl: '',
    apiKey: '',
    model: '',
    systemPrompt: 'You are a sharp coding assistant working inside a local web workbench. Be concise, helpful, and action-oriented.',
    maxTokens: 2048,
    temperature: 0.2,
    anthropicVersion: '2023-06-01',
  };
}

function defaultWorkspaceConfig() {
  return {
    workspaceRoot: ROOT,
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  return JSON.parse(raw);
}

function normalizeUserPath(input, basePath = workspaceRoot) {
  const raw = String(input || '').trim();
  if (!raw) {
    return basePath;
  }
  if (IS_WINDOWS_NODE) {
    const mntMatch = raw.match(/^\/mnt\/([a-zA-Z])\/(.*)$/);
    if (mntMatch) {
      return `${mntMatch[1].toUpperCase()}:\\${mntMatch[2].replace(/\//g, '\\')}`;
    }
  }
  return raw;
}

async function loadWorkspaceConfig() {
  try {
    const raw = await fs.readFile(WORKSPACE_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      workspaceRoot: normalizeUserPath(parsed.workspaceRoot || ROOT, ROOT),
    };
  } catch {
    return defaultWorkspaceConfig();
  }
}

async function persistWorkspaceConfig(nextWorkspaceRoot) {
  const payload = {
    workspaceRoot: nextWorkspaceRoot,
  };
  await fs.writeFile(WORKSPACE_CONFIG_FILE, JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

async function setWorkspaceRoot(nextPath) {
  const candidate = normalizeUserPath(nextPath, workspaceRoot);
  const resolved = path.resolve(candidate);
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) {
    throw new Error('目标不是目录');
  }
  workspaceRoot = resolved;
  await persistWorkspaceConfig(resolved);
  return workspaceRoot;
}

function getWorkspaceRoot() {
  return workspaceRoot;
}

function resolveSafePath(target = '.') {
  const requested = target.trim() || '.';
  const resolved = path.resolve(getWorkspaceRoot(), requested);
  const relative = path.relative(getWorkspaceRoot(), resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Path escapes workspace');
  }
  return resolved;
}

function toWorkspacePath(absolutePath) {
  return path.relative(getWorkspaceRoot(), absolutePath) || '.';
}

function normalizeModelConfig(raw = {}) {
  const defaults = defaultModelConfig();
  return {
    enabled: Boolean(raw.enabled),
    provider: raw.provider === 'claude' ? 'claude' : 'openai',
    baseUrl: String(raw.baseUrl || defaults.baseUrl).trim(),
    apiKey: String(raw.apiKey || defaults.apiKey).trim(),
    model: String(raw.model || defaults.model).trim(),
    systemPrompt: String(raw.systemPrompt || defaults.systemPrompt).trim(),
    maxTokens: Math.max(256, Math.min(8192, Number(raw.maxTokens || defaults.maxTokens) || defaults.maxTokens)),
    temperature: Math.max(0, Math.min(2, Number(raw.temperature ?? defaults.temperature))),
    anthropicVersion: String(raw.anthropicVersion || defaults.anthropicVersion).trim() || defaults.anthropicVersion,
  };
}

async function loadModelConfig() {
  try {
    const raw = await fs.readFile(MODEL_CONFIG_FILE, 'utf8');
    return normalizeModelConfig(JSON.parse(raw));
  } catch {
    return defaultModelConfig();
  }
}

async function saveModelConfig(config) {
  const normalized = normalizeModelConfig(config);
  await fs.writeFile(MODEL_CONFIG_FILE, JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

function getWorkspaceHistoryFile() {
  const key = Buffer.from(getWorkspaceRoot()).toString('base64url');
  return path.join(STATE_DIR, `chat-history-${key}.json`);
}

function validateModelConfig(config, force = false) {
  if (!config.enabled && !force) return null;
  if (!config.baseUrl) return '缺少 baseUrl';
  if (!config.apiKey) return '缺少 apiKey';
  if (!config.model) return '缺少 model';
  return null;
}

function buildOpenAIEndpoint(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

function buildClaudeEndpoint(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (/\/messages$/i.test(trimmed)) return trimmed;
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

function buildModelsEndpoint(baseUrl, provider) {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (provider === 'claude') {
    if (/\/models$/i.test(trimmed)) return trimmed;
    if (/\/messages$/i.test(trimmed)) return trimmed.replace(/\/messages$/i, '/models');
    if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/models`;
    return `${trimmed}/v1/models`;
  }
  if (/\/models$/i.test(trimmed)) return trimmed;
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed.replace(/\/chat\/completions$/i, '/models');
  if (/\/responses$/i.test(trimmed)) return trimmed.replace(/\/responses$/i, '/models');
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/models`;
  return `${trimmed}/v1/models`;
}

function normalizeModelList(payload) {
  const data = Array.isArray(payload?.data) ? payload.data : [];
  return data
    .map(item => ({
      id: item?.id || '',
      ownedBy: item?.owned_by || item?.display_name || item?.type || '',
      createdAt: item?.created_at || item?.created || null,
      raw: item,
    }))
    .filter(item => item.id);
}

function extractOpenAIText(payload) {
  const choice = payload?.choices?.[0]?.message?.content;
  if (typeof choice === 'string') return choice;
  if (Array.isArray(choice)) {
    return choice
      .map(part => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text') return part.text || '';
        return '';
      })
      .join('')
      .trim();
  }
  return '';
}

function extractClaudeText(payload) {
  const content = payload?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => (part?.type === 'text' ? part.text || '' : ''))
    .join('')
    .trim();
}

function toOpenAIMessages(history, systemPrompt) {
  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  history.forEach(item => {
    if (item.role === 'user' || item.role === 'assistant') {
      messages.push({ role: item.role, content: item.text });
    }
  });
  return messages;
}

function toClaudeMessages(history) {
  return history
    .filter(item => item.role === 'user' || item.role === 'assistant')
    .map(item => ({
      role: item.role,
      content: [{ type: 'text', text: item.text }],
    }));
}

async function callModelApi(config, history) {
  const validationError = validateModelConfig(config);
  if (validationError) {
    throw new Error(validationError);
  }

  const endpoint = config.provider === 'claude'
    ? buildClaudeEndpoint(config.baseUrl)
    : buildOpenAIEndpoint(config.baseUrl);

  if (config.provider === 'claude') {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': config.anthropicVersion,
      },
      body: JSON.stringify({
        model: config.model,
        system: config.systemPrompt || undefined,
        max_tokens: config.maxTokens,
        temperature: config.temperature,
        messages: toClaudeMessages(history),
      }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Claude API ${response.status}: ${text.slice(0, 500)}`);
    }
    const payload = JSON.parse(text);
    return {
      reply: extractClaudeText(payload),
      mode: 'claude',
    };
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      temperature: config.temperature,
      max_tokens: config.maxTokens,
      messages: toOpenAIMessages(history, config.systemPrompt),
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`OpenAI API ${response.status}: ${text.slice(0, 500)}`);
  }
  const payload = JSON.parse(text);
  return {
    reply: extractOpenAIText(payload),
    mode: 'openai',
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function toWslPath(absolutePath) {
  if (!IS_WINDOWS_NODE) return absolutePath;
  const normalized = absolutePath.replace(/\\/g, '/');
  const match = normalized.match(/^([A-Za-z]):\/(.*)$/);
  if (!match) return normalized;
  return `/mnt/${match[1].toLowerCase()}/${match[2]}`;
}

function buildShellExecution(command, cwd = '.') {
  const resolvedCwd = resolveSafePath(cwd);
  if (IS_WINDOWS_NODE) {
    return {
      command: 'wsl.exe',
      args: ['bash', '-lc', `cd ${shellQuote(toWslPath(resolvedCwd))} && ${command}`],
      cwd: undefined,
      displayCwd: toWorkspacePath(resolvedCwd),
    };
  }
  return {
    command: '/bin/bash',
    args: ['-lc', command],
    cwd: resolvedCwd,
    displayCwd: toWorkspacePath(resolvedCwd),
  };
}

function isProbablyTextFile(filePath) {
  return TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

async function getDirectoryTree(relativePath = '.', depth = 2) {
  const absolutePath = resolveSafePath(relativePath);
  const entries = await fs.readdir(absolutePath, { withFileTypes: true });
  const sorted = entries
    .filter(entry => !entry.name.startsWith('.git'))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  const tree = [];

  for (const entry of sorted) {
    const abs = path.join(absolutePath, entry.name);
    const rel = toWorkspacePath(abs);
    const base = {
      name: entry.name,
      path: rel,
      type: entry.isDirectory() ? 'directory' : 'file',
    };
    if (entry.isDirectory() && depth > 0) {
      try {
        base.children = await getDirectoryTree(rel, depth - 1);
      } catch {
        base.children = [];
      }
    }
    tree.push(base);
  }

  return tree;
}

async function countFilesInProject() {
  const stack = ['.'];
  let totalFiles = 0;
  let tsFiles = 0;
  let jsFiles = 0;

  while (stack.length > 0) {
    const rel = stack.pop();
    if (!rel) continue;
    const abs = resolveSafePath(rel);
    let entries = [];
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const childRel = path.join(rel, entry.name);
      if (entry.isDirectory()) {
        stack.push(childRel);
        continue;
      }
      totalFiles += 1;
      if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) tsFiles += 1;
      if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) jsFiles += 1;
    }
  }

  return { totalFiles, tsFiles, jsFiles };
}

async function getProjectSummary() {
  const counts = await countFilesInProject();
  const topLevel = await fs.readdir(getWorkspaceRoot(), { withFileTypes: true });
  const directories = topLevel
    .filter(entry => entry.isDirectory() && entry.name !== '.git')
    .map(entry => entry.name);
  return {
    name: 'Nalong Workbench',
    workspaceRoot: getWorkspaceRoot(),
    legacySnapshotDetected: getWorkspaceRoot() === ROOT,
    directories,
    counts,
    port: PORT,
    host: HOST,
    appRoot: ROOT,
  };
}

async function readTextFile(relativePath) {
  const absolutePath = resolveSafePath(relativePath);
  const stat = await fs.stat(absolutePath);
  if (stat.size > MAX_FILE_SIZE) {
    throw new Error('File too large to edit in browser');
  }
  const content = await fs.readFile(absolutePath, 'utf8');
  return {
    path: toWorkspacePath(absolutePath),
    content,
    size: stat.size,
    updatedAt: stat.mtime.toISOString(),
  };
}

async function saveTextFile(relativePath, content) {
  const absolutePath = resolveSafePath(relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content, 'utf8');
  return readTextFile(relativePath);
}

function runRgSearch(query) {
  return new Promise((resolve, reject) => {
    const execution = IS_WINDOWS_NODE
      ? {
          command: 'wsl.exe',
          args: ['bash', '-lc', `cd ${shellQuote(toWslPath(getWorkspaceRoot()))} && if command -v rg >/dev/null 2>&1; then rg -n --hidden --glob '!.git' ${shellQuote(query)} .; else grep -RIn --exclude-dir=.git ${shellQuote(query)} .; fi`],
          options: { maxBuffer: 1024 * 1024 * 5 },
        }
      : {
          command: 'rg',
          args: ['-n', '--hidden', '--glob', '!.git', query, getWorkspaceRoot()],
          options: { cwd: getWorkspaceRoot(), maxBuffer: 1024 * 1024 * 5 },
        };

    execFile(
      execution.command,
      execution.args,
      execution.options,
      (error, stdout, stderr) => {
        if (error && error.code !== 1) {
          reject(new Error(stderr || error.message));
          return;
        }
        const results = stdout
          .split('\n')
          .filter(Boolean)
          .slice(0, 200)
          .map(line => {
            const match = line.match(/^(.+?):(\d+):(.*)$/);
            if (!match) return null;
            return {
              path: match[1].replace(/\\/g, '/').replace(/^\.\//, ''),
              line: Number(match[2]),
              preview: match[3].trim(),
            };
          })
          .filter(Boolean);
        resolve(results);
      },
    );
  });
}

function createTask(command, cwd = '.') {
  const taskId = String(nextTaskId++);
  const execution = buildShellExecution(command, cwd);
  const task = {
    id: taskId,
    command,
    cwd: execution.displayCwd,
    status: 'running',
    output: '',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    code: null,
    pid: null,
  };

  const child = spawn(execution.command, execution.args, {
    cwd: execution.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  task.pid = child.pid;
  tasks.set(taskId, { ...task, child });

  const appendOutput = chunk => {
    const current = tasks.get(taskId);
    if (!current) return;
    current.output = `${current.output}${chunk}`.slice(-20000);
    tasks.set(taskId, current);
  };

  child.stdout.on('data', chunk => appendOutput(chunk.toString('utf8')));
  child.stderr.on('data', chunk => appendOutput(chunk.toString('utf8')));
  child.on('close', code => {
    const current = tasks.get(taskId);
    if (!current) return;
    if (current.status !== 'stopped') {
      current.status = code === 0 ? 'done' : 'failed';
    }
    current.code = code;
    current.finishedAt = new Date().toISOString();
    tasks.set(taskId, current);
  });
  child.on('error', error => {
    const current = tasks.get(taskId);
    if (!current) return;
    current.status = 'failed';
    current.output = `${current.output}\n${error.message}`.trim();
    current.finishedAt = new Date().toISOString();
    tasks.set(taskId, current);
  });

  return taskId;
}

function serializeTask(task) {
  const { child, ...rest } = task;
  return rest;
}

async function runForegroundCommand(command, cwd = '.') {
  const execution = buildShellExecution(command, cwd);
  return new Promise((resolve, reject) => {
    execFile(
      execution.command,
      execution.args,
      {
        cwd: execution.cwd,
        maxBuffer: 1024 * 1024 * 8,
        timeout: 1000 * 60,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            code: error.code ?? 1,
            stdout,
            stderr: stderr || error.message,
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

async function searchWeb(query) {
  const endpoint = `https://duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const response = await fetch(endpoint, {
    headers: {
      'User-Agent': 'Mozilla/5.0 NalongWorkbench/0.1',
    },
  });
  const html = await response.text();
  const matches = [...html.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .slice(0, 8)
    .map(match => ({
      url: match[1],
      title: match[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
    }));
  return matches;
}

async function fetchWebPage(url) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 NalongWorkbench/0.1',
    },
  });
  const contentType = response.headers.get('content-type') || '';
  const raw = await response.text();
  const text = contentType.includes('text/html')
    ? raw.replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    : raw;
  return {
    url,
    status: response.status,
    contentType,
    text: text.slice(0, 16000),
  };
}

async function pickWorkspaceDirectory() {
  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dialog.Description = "选择项目目录"',
        '$dialog.ShowNewFolderButton = $true',
        '$dialog.UseDescriptionForTitle = $true',
        '$dialog.SelectedPath = ' + JSON.stringify(getWorkspaceRoot()),
        '$result = $dialog.ShowDialog()',
        'if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
        '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '  Write-Output $dialog.SelectedPath',
        '}',
      ].join('; ');

      execFile(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', script],
        { timeout: 1000 * 60 * 5, windowsHide: false, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            if ((stdout || '').trim()) {
              resolve((stdout || '').trim());
              return;
            }
            reject(new Error(stderr || error.message));
            return;
          }
          resolve((stdout || '').trim());
        },
      );
    });
  }

  if (process.platform === 'darwin') {
    return new Promise((resolve, reject) => {
      execFile(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择项目目录")'],
        { timeout: 1000 * 60 * 5, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(stderr || error.message));
            return;
          }
          resolve((stdout || '').trim());
        },
      );
    });
  }

  return new Promise((resolve, reject) => {
    execFile(
      'bash',
      ['-lc', "if command -v zenity >/dev/null 2>&1; then zenity --file-selection --directory --title='选择项目目录'; elif command -v kdialog >/dev/null 2>&1; then kdialog --getexistingdirectory; else exit 2; fi"],
      { timeout: 1000 * 60 * 5, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr || '当前环境不支持图形化目录选择'));
          return;
        }
        resolve((stdout || '').trim());
      },
    );
  });
}

async function loadChatHistory() {
  try {
    const raw = await fs.readFile(getWorkspaceHistoryFile(), 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function storeChatHistory(history) {
  await fs.writeFile(getWorkspaceHistoryFile(), JSON.stringify(history.slice(-80), null, 2), 'utf8');
}

function buildLocalAssistantReply(message, summary) {
  const lower = message.toLowerCase();
  if (lower.includes('项目') || lower.includes('repo') || lower.includes('仓库')) {
    return `这仓库现在是个源码切片 我已经把它包进 web 工作台里了 根目录有 ${summary.directories.length} 个一级目录 目前统计到 ${summary.counts.totalFiles} 个文件 其中 TS/TSX 大概 ${summary.counts.tsFiles} 个`;
  }
  if (lower.includes('命令') || lower.includes('shell') || lower.includes('终端')) {
    return '右侧终端面板直接跑就行 长命令可以切后台 结果会进任务列表';
  }
  if (lower.includes('文件') || lower.includes('编辑')) {
    return '左边点文件 中间能直接改 右上角保存就落盘';
  }
  if (lower.includes('搜索') || lower.includes('web')) {
    return '右下角带网页搜索和网页抓取 搜代码用顶部代码搜索框更快';
  }
  return '本地模式先把核心工具都接好了 聊天这块如果你后面配模型 key 我还能继续给它升级成真 agent';
}

function buildModelHistory(history, message) {
  return [
    ...history.slice(-20),
    { role: 'user', text: message, at: new Date().toISOString() },
  ];
}

await (async () => {
  const config = await loadWorkspaceConfig();
  try {
    const resolved = path.resolve(config.workspaceRoot || ROOT);
    const stat = await fs.stat(resolved);
    workspaceRoot = stat.isDirectory() ? resolved : ROOT;
  } catch {
    workspaceRoot = ROOT;
  }
})();

async function handleChat(message) {
  const summary = await getProjectSummary();
  const history = await loadChatHistory();
  const config = await loadModelConfig();
  const modelHistory = buildModelHistory(history, message);
  let reply = '';
  let mode = 'local-core';
  let providerError = null;

  if (config.enabled) {
    try {
      const result = await callModelApi(config, modelHistory);
      reply = result.reply || '接口回了空内容 你看看模型那边是不是把输出裁了';
      mode = result.mode;
    } catch (error) {
      providerError = error instanceof Error ? error.message : '模型调用失败';
    }
  }

  if (!reply) {
    reply = buildLocalAssistantReply(message, summary);
  }

  const nextHistory = [
    ...history,
    { role: 'user', text: message, at: new Date().toISOString() },
    { role: 'assistant', text: reply, at: new Date().toISOString() },
  ];
  await storeChatHistory(nextHistory);
  return {
    reply,
    history: nextHistory,
    mode,
    providerError,
  };
}

async function testModelConfig(config) {
  const normalized = {
    ...normalizeModelConfig(config),
    enabled: true,
  };
  const validationError = validateModelConfig(normalized, true);
  if (validationError) {
    throw new Error(validationError);
  }
  const result = await callModelApi(normalized, [
    { role: 'user', text: 'reply with OK only', at: new Date().toISOString() },
  ]);
  return {
    ok: true,
    mode: result.mode,
    reply: result.reply,
  };
}

async function listRemoteModels(config) {
  const normalized = {
    ...normalizeModelConfig(config),
    enabled: true,
  };
  const validationError = validateModelConfig(normalized, true);
  if (validationError) {
    throw new Error(validationError);
  }

  const endpoint = buildModelsEndpoint(normalized.baseUrl, normalized.provider);
  const headers = normalized.provider === 'claude'
    ? {
        'x-api-key': normalized.apiKey,
        'anthropic-version': normalized.anthropicVersion,
      }
    : {
        authorization: `Bearer ${normalized.apiKey}`,
      };

  const response = await fetch(endpoint, {
    headers,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`拉模型列表失败 ${response.status}: ${text.slice(0, 500)}`);
  }
  const payload = JSON.parse(text);
  return {
    endpoint,
    models: normalizeModelList(payload),
  };
}

async function serveStatic(req, res, pathname) {
  const target = pathname === '/' ? '/index.html' : pathname;
  const absolutePath = path.join(STATIC_DIR, target);
  if (!absolutePath.startsWith(STATIC_DIR)) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  try {
    const content = await fs.readFile(absolutePath);
    const ext = path.extname(absolutePath).toLowerCase();
    const typeMap = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
    };
    sendText(res, 200, content, typeMap[ext] || 'application/octet-stream');
  } catch {
    sendText(res, 404, 'Not found');
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const pathname = url.pathname;

    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, port: PORT, host: HOST });
      return;
    }

    if (pathname === '/api/project/summary' && req.method === 'GET') {
      sendJson(res, 200, await getProjectSummary());
      return;
    }

    if (pathname === '/api/workspace' && req.method === 'GET') {
      sendJson(res, 200, {
        workspaceRoot: getWorkspaceRoot(),
        appRoot: ROOT,
      });
      return;
    }

    if (pathname === '/api/workspace' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.path) {
        sendJson(res, 400, { error: 'Missing path' });
        return;
      }
      const nextRoot = await setWorkspaceRoot(body.path);
      sendJson(res, 200, {
        ok: true,
        workspaceRoot: nextRoot,
        appRoot: ROOT,
      });
      return;
    }

    if (pathname === '/api/workspace/pick' && req.method === 'POST') {
      const selectedPath = await pickWorkspaceDirectory();
      if (!selectedPath) {
        sendJson(res, 200, { ok: false, cancelled: true });
        return;
      }
      const nextRoot = await setWorkspaceRoot(selectedPath);
      sendJson(res, 200, {
        ok: true,
        cancelled: false,
        workspaceRoot: nextRoot,
        appRoot: ROOT,
      });
      return;
    }

    if (pathname === '/api/model-config' && req.method === 'GET') {
      sendJson(res, 200, await loadModelConfig());
      return;
    }

    if (pathname === '/api/model-config' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, await saveModelConfig(body));
      return;
    }

    if (pathname === '/api/model-config/test' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, await testModelConfig(body));
      return;
    }

    if (pathname === '/api/model-config/models' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, await listRemoteModels(body));
      return;
    }

    if (pathname === '/api/files/tree' && req.method === 'GET') {
      const target = url.searchParams.get('path') || '.';
      const depth = Number(url.searchParams.get('depth') || 2);
      sendJson(res, 200, { tree: await getDirectoryTree(target, depth) });
      return;
    }

    if (pathname === '/api/files/read' && req.method === 'GET') {
      const target = url.searchParams.get('path');
      if (!target) {
        sendJson(res, 400, { error: 'Missing path' });
        return;
      }
      const absolutePath = resolveSafePath(target);
      if (!isProbablyTextFile(absolutePath)) {
        sendJson(res, 400, { error: 'Only text-like files are editable in browser' });
        return;
      }
      sendJson(res, 200, await readTextFile(target));
      return;
    }

    if (pathname === '/api/files/write' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.path || typeof body.content !== 'string') {
        sendJson(res, 400, { error: 'Missing file payload' });
        return;
      }
      sendJson(res, 200, await saveTextFile(body.path, body.content));
      return;
    }

    if (pathname === '/api/search/code' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.query) {
        sendJson(res, 400, { error: 'Missing query' });
        return;
      }
      sendJson(res, 200, { results: await runRgSearch(body.query) });
      return;
    }

    if (pathname === '/api/commands/run' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.command) {
        sendJson(res, 400, { error: 'Missing command' });
        return;
      }
      if (body.background) {
        const taskId = createTask(body.command, body.cwd || '.');
        sendJson(res, 200, { background: true, taskId });
        return;
      }
      sendJson(res, 200, await runForegroundCommand(body.command, body.cwd || '.'));
      return;
    }

    if (pathname === '/api/tasks' && req.method === 'GET') {
      sendJson(res, 200, {
        tasks: [...tasks.values()]
          .map(task => serializeTask(task))
          .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt)),
      });
      return;
    }

    if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/stop') && req.method === 'POST') {
      const taskId = pathname.split('/')[3];
      const task = tasks.get(taskId);
      if (!task) {
        sendJson(res, 404, { error: 'Task not found' });
        return;
      }
      task.child?.kill('SIGTERM');
      task.status = 'stopped';
      task.finishedAt = new Date().toISOString();
      tasks.set(taskId, task);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/web/search' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.query) {
        sendJson(res, 400, { error: 'Missing query' });
        return;
      }
      sendJson(res, 200, { results: await searchWeb(body.query) });
      return;
    }

    if (pathname === '/api/web/fetch' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) {
        sendJson(res, 400, { error: 'Missing url' });
        return;
      }
      sendJson(res, 200, await fetchWebPage(body.url));
      return;
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.message) {
        sendJson(res, 400, { error: 'Missing message' });
        return;
      }
      sendJson(res, 200, await handleChat(body.message));
      return;
    }

    if (pathname === '/api/chat/history' && req.method === 'GET') {
      sendJson(res, 200, { history: await loadChatHistory() });
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (error) {
    sendJson(res, 500, {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Nalong Workbench running at http://${HOST}:${PORT}`);
});
