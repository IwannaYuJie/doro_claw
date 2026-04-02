const state = {
  currentFile: null,
  tree: [],
  modelConfig: null,
};

const els = {
  healthBadge: document.getElementById('health-badge'),
  fileCount: document.getElementById('file-count'),
  tsCount: document.getElementById('ts-count'),
  projectMeta: document.getElementById('project-meta'),
  treeRoot: document.getElementById('tree-root'),
  refreshTree: document.getElementById('refresh-tree'),
  workspaceForm: document.getElementById('workspace-form'),
  workspaceInput: document.getElementById('workspace-input'),
  workspaceStatus: document.getElementById('workspace-status'),
  pickWorkspace: document.getElementById('pick-workspace'),
  editor: document.getElementById('editor'),
  currentFile: document.getElementById('current-file'),
  saveFile: document.getElementById('save-file'),
  codeSearchForm: document.getElementById('code-search-form'),
  codeSearchInput: document.getElementById('code-search-input'),
  searchResults: document.getElementById('search-results'),
  chatLog: document.getElementById('chat-log'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  cwdInput: document.getElementById('cwd-input'),
  commandInput: document.getElementById('command-input'),
  commandOutput: document.getElementById('command-output'),
  runCommand: document.getElementById('run-command'),
  runCommandBg: document.getElementById('run-command-bg'),
  taskList: document.getElementById('task-list'),
  refreshTasks: document.getElementById('refresh-tasks'),
  webSearchForm: document.getElementById('web-search-form'),
  webSearchInput: document.getElementById('web-search-input'),
  webSearchResults: document.getElementById('web-search-results'),
  webFetchForm: document.getElementById('web-fetch-form'),
  webFetchInput: document.getElementById('web-fetch-input'),
  webFetchOutput: document.getElementById('web-fetch-output'),
  modelEnabled: document.getElementById('model-enabled'),
  modelProvider: document.getElementById('model-provider'),
  modelBaseUrl: document.getElementById('model-base-url'),
  modelApiKey: document.getElementById('model-api-key'),
  modelName: document.getElementById('model-name'),
  modelMaxTokens: document.getElementById('model-max-tokens'),
  modelTemperature: document.getElementById('model-temperature'),
  modelAnthropicVersion: document.getElementById('model-anthropic-version'),
  modelSystemPrompt: document.getElementById('model-system-prompt'),
  saveModelConfig: document.getElementById('save-model-config'),
  testModelConfig: document.getElementById('test-model-config'),
  loadModelList: document.getElementById('load-model-list'),
  modelStatus: document.getElementById('model-status'),
  modelModeBadge: document.getElementById('model-mode-badge'),
  modelList: document.getElementById('model-list'),
};

async function api(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
    },
    ...options,
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || '请求失败');
  }
  return payload;
}

function formatError(error) {
  if (error instanceof Error) return error.message;
  return String(error || '请求失败');
}

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function getModelConfigFromForm() {
  return {
    enabled: els.modelEnabled.checked,
    provider: els.modelProvider.value,
    baseUrl: els.modelBaseUrl.value.trim(),
    apiKey: els.modelApiKey.value.trim(),
    model: els.modelName.value.trim(),
    maxTokens: Number(els.modelMaxTokens.value || 2048),
    temperature: Number(els.modelTemperature.value || 0.2),
    anthropicVersion: els.modelAnthropicVersion.value.trim(),
    systemPrompt: els.modelSystemPrompt.value.trim(),
  };
}

function applyModelConfigToForm(config) {
  state.modelConfig = config;
  els.modelEnabled.checked = Boolean(config.enabled);
  els.modelProvider.value = config.provider || 'openai';
  els.modelBaseUrl.value = config.baseUrl || '';
  els.modelApiKey.value = config.apiKey || '';
  els.modelName.value = config.model || '';
  els.modelMaxTokens.value = config.maxTokens ?? 2048;
  els.modelTemperature.value = config.temperature ?? 0.2;
  els.modelAnthropicVersion.value = config.anthropicVersion || '2023-06-01';
  els.modelSystemPrompt.value = config.systemPrompt || '';
  updateModelBadge(config.enabled ? config.provider : 'local-core');
}

function updateModelBadge(mode) {
  els.modelModeBadge.textContent = mode || 'local-core';
}

function renderModelList(models, endpoint) {
  if (!models.length) {
    els.modelList.innerHTML = '<div class="empty-state">没拉到模型</div>';
    return;
  }
  els.modelList.innerHTML = models.map(item => `
    <div class="search-result">
      <strong>${escapeHtml(item.id)}</strong>
      <p>${escapeHtml(item.ownedBy || '')}</p>
      <p>${escapeHtml(String(item.createdAt || ''))}</p>
      <button class="inline-link" data-use-model="${escapeHtml(item.id)}">用这个模型</button>
    </div>
  `).join('');
  els.modelStatus.textContent = `模型列表已更新\n${endpoint}\n共 ${models.length} 个`;
  els.modelList.querySelectorAll('[data-use-model]').forEach(button => {
    button.addEventListener('click', () => {
      els.modelName.value = button.dataset.useModel;
      els.modelStatus.textContent = `已回填模型\n${button.dataset.useModel}`;
    });
  });
}

function renderMeta(summary) {
  els.projectMeta.innerHTML = `
    <span class="badge">${summary.workspaceRoot}</span>
    <span class="badge">${summary.directories.join(' · ')}</span>
    <span class="badge">legacy snapshot: ${summary.legacySnapshotDetected ? 'yes' : 'no'}</span>
  `;
  els.workspaceInput.value = summary.workspaceRoot;
  els.workspaceStatus.textContent = `当前工作区\n${summary.workspaceRoot}\napp root\n${summary.appRoot}`;
  els.fileCount.textContent = summary.counts.totalFiles;
  els.tsCount.textContent = summary.counts.tsFiles;
}

function renderTree(nodes, container, level = 0) {
  container.innerHTML = '';
  nodes.forEach(node => {
    if (node.type === 'directory') {
      const details = document.createElement('details');
      details.className = 'tree-folder';
      details.open = level < 1;

      const summary = document.createElement('summary');
      summary.className = 'tree-item';
      summary.style.paddingLeft = `${10 + level * 10}px`;
      summary.innerHTML = `
        <span class="folder-arrow">▶</span>
        <span>📁</span>
        <span>${node.name}</span>
      `;
      details.appendChild(summary);

      const childGroup = document.createElement('div');
      childGroup.className = 'tree-folder-body';
      if (Array.isArray(node.children) && node.children.length) {
        renderTree(node.children, childGroup, level + 1);
      } else {
        childGroup.innerHTML = '<div class="empty-state">空目录</div>';
      }
      details.appendChild(childGroup);
      container.appendChild(details);
      return;
    }

    const item = document.createElement('div');
    item.className = `tree-item ${state.currentFile === node.path ? 'active' : ''}`;
    item.style.paddingLeft = `${10 + level * 10}px`;
    item.innerHTML = `
      <span>📄</span>
      <span>${node.name}</span>
    `;
    item.addEventListener('click', () => openFile(node.path));
    container.appendChild(item);
  });
}

async function loadSummary() {
  const [health, summary] = await Promise.all([
    api('/api/health'),
    api('/api/project/summary'),
  ]);
  els.healthBadge.textContent = health.ok ? '在线' : '异常';
  els.healthBadge.className = health.ok ? 'ok' : 'fail';
  renderMeta(summary);
}

async function loadModelConfig() {
  const payload = await api('/api/model-config');
  applyModelConfigToForm(payload);
  els.modelStatus.textContent = payload.enabled
    ? `已启用 ${payload.provider}\n${payload.baseUrl}\nmodel: ${payload.model}`
    : '还没配模型';
}

async function loadTree() {
  const payload = await api('/api/files/tree?path=.&depth=3');
  state.tree = payload.tree;
  renderTree(payload.tree, els.treeRoot);
}

async function openFile(filePath) {
  const payload = await api(`/api/files/read?path=${encodeURIComponent(filePath)}`);
  state.currentFile = payload.path;
  els.currentFile.textContent = `${payload.path} · ${payload.size} bytes`;
  els.editor.value = payload.content;
  renderTree(state.tree, els.treeRoot);
}

async function switchWorkspace(event) {
  event.preventDefault();
  const nextPath = els.workspaceInput.value.trim();
  if (!nextPath) return;
  const payload = await api('/api/workspace', {
    method: 'POST',
    body: JSON.stringify({ path: nextPath }),
  });
  state.currentFile = null;
  els.currentFile.textContent = '还没打开文件';
  els.editor.value = '';
  els.searchResults.innerHTML = '<div class="empty-state">先搜点东西</div>';
  els.workspaceStatus.textContent = `切过去了\n${payload.workspaceRoot}`;
  await Promise.all([loadSummary(), loadTree(), loadChatHistory(), loadTasks()]);
}

async function pickWorkspace() {
  els.workspaceStatus.textContent = '等你选目录';
  const payload = await api('/api/workspace/pick', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  if (payload.cancelled) {
    els.workspaceStatus.textContent = '你刚刚取消了';
    return;
  }
  els.workspaceInput.value = payload.workspaceRoot;
  state.currentFile = null;
  els.currentFile.textContent = '还没打开文件';
  els.editor.value = '';
  els.searchResults.innerHTML = '<div class="empty-state">先搜点东西</div>';
  els.workspaceStatus.textContent = `切过去了\n${payload.workspaceRoot}`;
  await Promise.all([loadSummary(), loadTree(), loadChatHistory(), loadTasks()]);
}

async function saveCurrentFile() {
  if (!state.currentFile) {
    alert('先开个文件');
    return;
  }
  await api('/api/files/write', {
    method: 'POST',
    body: JSON.stringify({
      path: state.currentFile,
      content: els.editor.value,
    }),
  });
  els.currentFile.textContent = `${state.currentFile} · 已保存`;
}

function renderSearchResults(results) {
  if (!results.length) {
    els.searchResults.innerHTML = '<div class="empty-state">没搜到</div>';
    return;
  }
  els.searchResults.innerHTML = results.map(result => `
    <div class="search-result">
      <strong>${escapeHtml(result.path)}:${result.line}</strong>
      <p>${escapeHtml(result.preview)}</p>
      <button class="inline-link" data-open-file="${escapeHtml(result.path)}">打开文件</button>
    </div>
  `).join('');
  els.searchResults.querySelectorAll('[data-open-file]').forEach(button => {
    button.addEventListener('click', () => openFile(button.dataset.openFile));
  });
}

async function searchCode(event) {
  event.preventDefault();
  const query = els.codeSearchInput.value.trim();
  if (!query) return;
  const payload = await api('/api/search/code', {
    method: 'POST',
    body: JSON.stringify({ query }),
  });
  renderSearchResults(payload.results);
}

function appendChat(role, text, at = new Date().toISOString()) {
  const item = document.createElement('article');
  item.className = `chat-message ${role}`;
  item.innerHTML = `
    <header>
      <strong>${role === 'assistant' ? '奶龙工作台' : '你'}</strong>
      <time>${new Date(at).toLocaleString()}</time>
    </header>
    <div>${escapeHtml(text).replaceAll('\n', '<br/>')}</div>
  `;
  els.chatLog.appendChild(item);
  els.chatLog.scrollTop = els.chatLog.scrollHeight;
}

async function loadChatHistory() {
  const payload = await api('/api/chat/history');
  els.chatLog.innerHTML = '';
  if (!payload.history.length) {
    appendChat('assistant', '活已经接上了 左边看文件 右边跑命令 想问项目也能聊');
    return;
  }
  payload.history.forEach(message => appendChat(message.role, message.text, message.at));
}

async function sendChat(event) {
  try {
    event.preventDefault();
    const message = els.chatInput.value.trim();
    if (!message) return;
    appendChat('user', message);
    els.chatInput.value = '';
    const payload = await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
    updateModelBadge(payload.mode);
    appendChat('assistant', payload.reply);
    if (payload.providerError) {
      els.modelStatus.textContent = `模型调用翻车了\n${payload.providerError}\n已经自动退回本地模式`;
    }
  } catch (error) {
    const message = formatError(error);
    els.modelStatus.textContent = `聊天请求失败\n${message}`;
    appendChat('assistant', `接口炸了\n${message}`);
  }
}

async function runCommand(background) {
  const command = els.commandInput.value.trim();
  if (!command) return;
  const payload = await api('/api/commands/run', {
    method: 'POST',
    body: JSON.stringify({
      command,
      cwd: els.cwdInput.value.trim() || '.',
      background,
    }),
  });
  if (background) {
    els.commandOutput.textContent = `已丢后台 任务 ${payload.taskId}`;
    await loadTasks();
    return;
  }
  const output = [
    `code: ${payload.code}`,
    payload.stdout ? `stdout:\n${payload.stdout}` : '',
    payload.stderr ? `stderr:\n${payload.stderr}` : '',
  ].filter(Boolean).join('\n\n');
  els.commandOutput.textContent = output || '没输出';
}

function renderTasks(tasks) {
  if (!tasks.length) {
    els.taskList.innerHTML = '<div class="empty-state">现在没任务</div>';
    return;
  }
  els.taskList.innerHTML = tasks.map(task => `
    <div class="task-card">
      <header>
        <strong>#${task.id} ${escapeHtml(task.command)}</strong>
        <span class="badge">${task.status}</span>
      </header>
      <div class="task-meta">${escapeHtml(task.cwd)} · pid ${task.pid || '-'}</div>
      <pre class="terminal-output">${escapeHtml(task.output || '还没输出')}</pre>
      ${task.status === 'running' ? `<div class="task-actions"><button data-stop-task="${task.id}" class="ghost-btn">停掉</button></div>` : ''}
    </div>
  `).join('');
  els.taskList.querySelectorAll('[data-stop-task]').forEach(button => {
    button.addEventListener('click', async () => {
      await api(`/api/tasks/${button.dataset.stopTask}/stop`, { method: 'POST' });
      await loadTasks();
    });
  });
}

async function loadTasks() {
  const payload = await api('/api/tasks');
  renderTasks(payload.tasks);
}

function renderWebSearch(results) {
  if (!results.length) {
    els.webSearchResults.innerHTML = '<div class="empty-state">没搜到</div>';
    return;
  }
  els.webSearchResults.innerHTML = results.map(item => `
    <div class="web-result">
      <strong>${escapeHtml(item.title || item.url)}</strong>
      <p><a class="web-link" href="${item.url}" target="_blank" rel="noreferrer">${item.url}</a></p>
    </div>
  `).join('');
}

async function handleWebSearch(event) {
  event.preventDefault();
  const query = els.webSearchInput.value.trim();
  if (!query) return;
  const payload = await api('/api/web/search', {
    method: 'POST',
    body: JSON.stringify({ query }),
  });
  renderWebSearch(payload.results);
}

async function handleWebFetch(event) {
  event.preventDefault();
  const url = els.webFetchInput.value.trim();
  if (!url) return;
  const payload = await api('/api/web/fetch', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
  els.webFetchOutput.textContent = `${payload.url}\nstatus: ${payload.status}\ncontent-type: ${payload.contentType}\n\n${payload.text}`;
}

async function saveModelConfig() {
  try {
    const payload = await api('/api/model-config', {
      method: 'POST',
      body: JSON.stringify(getModelConfigFromForm()),
    });
    applyModelConfigToForm(payload);
    els.modelStatus.textContent = payload.enabled
      ? `已保存\nprovider: ${payload.provider}\nmodel: ${payload.model || '(没填模型名)' }`
      : '已保存 现在还是本地模式';
  } catch (error) {
    els.modelStatus.textContent = `保存失败\n${formatError(error)}`;
  }
}

async function testModelConfig() {
  try {
    const draft = getModelConfigFromForm();
    els.modelStatus.textContent = '在测接口 别急';
    const payload = await api('/api/model-config/test', {
      method: 'POST',
      body: JSON.stringify(draft),
    });
    updateModelBadge(payload.mode);
    els.modelStatus.textContent = `连通了\nmode: ${payload.mode}\nreply: ${payload.reply}`;
  } catch (error) {
    els.modelStatus.textContent = `测试失败\n${formatError(error)}`;
  }
}

async function loadModelList() {
  try {
    els.modelStatus.textContent = '在拉模型列表';
    const payload = await api('/api/model-config/models', {
      method: 'POST',
      body: JSON.stringify(getModelConfigFromForm()),
    });
    renderModelList(payload.models, payload.endpoint);
  } catch (error) {
    els.modelStatus.textContent = `拉模型列表失败\n${formatError(error)}`;
    els.modelList.innerHTML = '<div class="empty-state">这次没拉成</div>';
  }
}

function bindEvents() {
  els.refreshTree.addEventListener('click', loadTree);
  els.workspaceForm.addEventListener('submit', switchWorkspace);
  els.pickWorkspace.addEventListener('click', pickWorkspace);
  els.saveFile.addEventListener('click', saveCurrentFile);
  els.codeSearchForm.addEventListener('submit', searchCode);
  els.chatForm.addEventListener('submit', sendChat);
  els.runCommand.addEventListener('click', () => runCommand(false));
  els.runCommandBg.addEventListener('click', () => runCommand(true));
  els.refreshTasks.addEventListener('click', loadTasks);
  els.webSearchForm.addEventListener('submit', handleWebSearch);
  els.webFetchForm.addEventListener('submit', handleWebFetch);
  els.saveModelConfig.addEventListener('click', saveModelConfig);
  els.testModelConfig.addEventListener('click', testModelConfig);
  els.loadModelList.addEventListener('click', loadModelList);
}

async function bootstrap() {
  bindEvents();
  await Promise.all([loadSummary(), loadTree(), loadChatHistory(), loadTasks(), loadModelConfig()]);
  setInterval(loadTasks, 3000);
}

bootstrap().catch(error => {
  els.commandOutput.textContent = error.message;
});
