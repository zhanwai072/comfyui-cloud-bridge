import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface EndpointItem {
  url: string;
  label: string;
  provider: string;
  updatedAt?: string;
}

interface HelperStatus {
  ok: boolean;
  helperVersion?: string;
  hasAria2?: boolean;
  allowedSubdirs?: string[];
  driveMounted?: boolean;
  driveRoot?: string;
  outputDir?: string;
  directDriveOutputs?: boolean;
  managerMode?: string;
  counts?: {
    driveInput?: number;
    driveLoras?: number;
    driveCheckpoints?: number;
    workflows?: number;
    outputs?: number;
    driveRecipes?: number;
  };
  activeDownloads?: number;
  recipeJob?: string;
}

interface DownloadJob {
  id: string;
  url: string;
  subdir: string;
  filename: string;
  status: 'queued' | 'running' | 'done' | 'error';
  percent: number;
  speed?: string;
  sizeText?: string;
  error?: string;
}

interface RecipeSummary {
  file: string;
  name: string;
  workflow?: string;
  createdAt?: string;
  nodes: number;
  models: number;
  missingUrl: number;
  unresolvedNodes: number;
  where: 'local' | 'drive';
}

interface RecipeStatus {
  status: 'idle' | 'running' | 'done' | 'partial' | 'error';
  recipeName?: string;
  log?: string[];
  report?: {
    installedNodes?: string[];
    existingNodes?: string[];
    failedNodes?: Array<{ name: string; error: string }>;
    queuedModels?: string[];
    downloadedModels?: string[];
    failedModels?: Array<{ model: string; error: string }>;
    existingModels?: string[];
    driveModels?: string[];
    missingDriveModels?: string[];
    missingUrlModels?: string[];
    needsRestart?: boolean;
  } | null;
  error?: string;
}

interface ProbeInfo {
  reachable: boolean;
  baseUrl?: string;
  latencyMs?: number;
  comfyVersion?: string;
  gpuName?: string;
  vramUsedGb?: number | null;
  vramTotalGb?: number | null;
  queueRunning?: number;
  queuePending?: number;
  helper?: HelperStatus | null;
  downloads?: DownloadJob[];
  error?: string;
}

interface RunError {
  nodeId?: string;
  nodeType?: string;
  exceptionType?: string;
  message?: string;
}

interface HistoryInfo {
  count: number;
  runs: Array<{
    promptId: string;
    status: string;
    completed?: boolean;
    errors: RunError[];
    outputs: Array<{ kind: string; filename: string; subfolder?: string; viewUrl: string }>;
  }>;
}

interface BridgeState {
  activeUrl: string;
  activeLabel: string;
  activeProvider: string;
  hasAuth: boolean;
  driveFolderUrl: string;
  endpoints: EndpointItem[];
  probe: ProbeInfo | null;
  history: HistoryInfo | null;
}

const DEFAULT_SUBDIRS = [
  'diffusion_models',
  'loras',
  'text_encoders',
  'vae',
  'checkpoints',
  'controlnet',
  'latent_upscale_models',
  'upscale_models',
  'clip',
  'clip_vision',
  'unet',
  'embeddings',
];

const app = new App({ name: 'ComfyUI Control Deck', version: '0.3.3' }, {});
let state: BridgeState = {
  activeUrl: '',
  activeLabel: '',
  activeProvider: 'colab',
  hasAuth: false,
  driveFolderUrl: 'https://drive.google.com/drive/my-drive',
  endpoints: [],
  probe: null,
  history: null,
};
let canMessage = false;
let toastText = '';
let toastTimer: number | null = null;
let autoPoll = false;
let pollTimer: number | null = null;
let dlPollTimer: number | null = null;
let recipePollTimer: number | null = null;
let busyRefresh = false;
let busyDownload = false;
let busyResolve = false;
let busyRecipeSave = false;
let dlUrlDraft = '';
let dlSubdirDraft = 'diffusion_models';
let dlNameDraft = '';
let showDriveEdit = false;
let showAuthEdit = false;
let authUserDraft = 'comfy';
let authPassDraft = '';
let cloudWorkflows: string[] = [];
let selectedWf = '';
let savedRecipes: RecipeSummary[] = [];
let recipeStatus: RecipeStatus = { status: 'idle', log: [] };

function esc(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function notify(msg: string) {
  toastText = msg;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastText = '';
    render();
  }, 4500);
  render();
}

function applySnapshot(sc: Record<string, unknown> | undefined) {
  if (!sc) return;
  if (typeof sc.activeUrl === 'string') {
    state = {
      activeUrl: sc.activeUrl,
      activeLabel: typeof sc.activeLabel === 'string' ? sc.activeLabel : '',
      activeProvider: typeof sc.activeProvider === 'string' ? sc.activeProvider : 'colab',
      hasAuth: Boolean(sc.hasAuth),
      driveFolderUrl:
        typeof sc.driveFolderUrl === 'string' && sc.driveFolderUrl.trim()
          ? sc.driveFolderUrl.trim()
          : state.driveFolderUrl,
      endpoints: Array.isArray(sc.endpoints) ? (sc.endpoints as EndpointItem[]) : state.endpoints,
      probe: sc.probe !== undefined ? (sc.probe as ProbeInfo | null) : state.probe,
      history: sc.history !== undefined ? (sc.history as HistoryInfo | null) : state.history,
    };
  }
}

function syncPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  if (autoPoll && state.activeUrl) {
    pollTimer = window.setInterval(() => {
      void refreshProbe(true);
    }, 15000);
  }
  const hasActiveDl = (state.probe?.downloads || []).some(j => j.status === 'running' || j.status === 'queued');
  if (hasActiveDl && state.activeUrl && dlPollTimer === null) {
    dlPollTimer = window.setInterval(() => {
      void refreshDownloadsOnly();
    }, 4000);
  } else if (!hasActiveDl && dlPollTimer !== null) {
    window.clearInterval(dlPollTimer);
    dlPollTimer = null;
  }
  if (recipeStatus.status === 'running' && state.activeUrl && recipePollTimer === null) {
    recipePollTimer = window.setInterval(() => {
      void refreshRecipeStatus();
    }, 3000);
  } else if (recipeStatus.status !== 'running' && recipePollTimer !== null) {
    window.clearInterval(recipePollTimer);
    recipePollTimer = null;
  }
}

async function openExternal(url: string, msg = '已在外部浏览器打开') {
  if (!url) return;
  try {
    await app.openLink({ url });
    notify(msg);
  } catch (err) {
    notify(`无法打开外部浏览器：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function copyUrl(url: string) {
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    notify('已复制链接到剪贴板');
  } catch {
    notify('剪贴板受限，请手动选中链接复制');
  }
}

async function loadInitialState() {
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'load' },
    });
    applySnapshot(res?.structuredContent as Record<string, unknown> | undefined);
    syncPolling();
    render();
    void loadRecipesAndWorkflows();
  } catch {
    // ignore initial load error
  }
}

async function loadRecipesAndWorkflows() {
  try {
    const rRes = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'list_recipes', url: state.activeUrl },
    });
    const sc = rRes?.structuredContent as { local?: RecipeSummary[]; drive?: RecipeSummary[] } | undefined;
    savedRecipes = [...(sc?.local || []), ...(sc?.drive || [])];
  } catch {
    // ignore
  }
  if (state.activeUrl && state.probe?.reachable && state.probe?.helper) {
    try {
      const wRes = await app.callServerTool({
        name: 'app_save_endpoint',
        arguments: { action: 'list_workflows', url: state.activeUrl },
      });
      const wfs = (wRes?.structuredContent as { workflows?: string[] } | undefined)?.workflows;
      if (Array.isArray(wfs)) {
        cloudWorkflows = wfs;
        if (!selectedWf && wfs.length > 0) selectedWf = wfs[0];
      }
    } catch {
      // ignore
    }
  }
  render();
}

async function saveAndConnect(url: string, label?: string, provider?: string, includeAuth = false) {
  const trimmed = url.trim();
  if (!trimmed) return;
  notify('正在探测云端 ComfyUI（含 5 次自动重试）...');
  try {
    const args: Record<string, unknown> = {
      action: 'save',
      url: trimmed,
      label: label || '',
      provider: provider || 'custom',
    };
    if (includeAuth && authPassDraft.trim()) {
      args.auth_user = authUserDraft.trim() || 'comfy';
      args.auth_pass = authPassDraft.trim();
    }
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: args,
    });
    applySnapshot(res?.structuredContent as Record<string, unknown> | undefined);
    showAuthEdit = false;
    authPassDraft = '';
    syncPolling();
    render();
    if (state.probe?.reachable) {
      notify('ComfyUI 已在线连接');
      void loadRecipesAndWorkflows();
    } else {
      notify(`暂不可达：${state.probe?.error || ''}`);
    }
  } catch (err) {
    notify(`连接失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function refreshProbe(silent = false) {
  if (!state.activeUrl || busyRefresh) return;
  busyRefresh = true;
  if (!silent) render();
  try {
    const [pRes, hRes] = await Promise.all([
      app.callServerTool({ name: 'comfyui_probe', arguments: { url: state.activeUrl } }),
      app.callServerTool({ name: 'comfyui_recent_history', arguments: { url: state.activeUrl, limit: 8 } }).catch(() => null),
    ]);
    if (pRes?.structuredContent) state.probe = pRes.structuredContent as unknown as ProbeInfo;
    if (hRes?.structuredContent) state.history = hRes.structuredContent as unknown as HistoryInfo;
    syncPolling();
    if (!silent) {
      notify(state.probe?.reachable ? `在线 · 延迟 ${state.probe.latencyMs ?? '?'}ms` : state.probe?.error || '无响应');
      void loadRecipesAndWorkflows();
    }
  } catch (err) {
    if (!silent) notify(`刷新失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    busyRefresh = false;
    render();
  }
}

async function refreshDownloadsOnly() {
  if (!state.activeUrl || !state.probe?.reachable) return;
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'downloads', url: state.activeUrl },
    });
    const jobs = (res?.structuredContent as { jobs?: DownloadJob[] } | undefined)?.jobs;
    if (Array.isArray(jobs) && state.probe) {
      state.probe.downloads = jobs;
      syncPolling();
      render();
    }
  } catch {
    // quiet retry
  }
}

async function refreshRecipeStatus() {
  if (!state.activeUrl || !state.probe?.reachable) return;
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'recipe_status', url: state.activeUrl },
    });
    const st = res?.structuredContent as unknown as RecipeStatus | undefined;
    if (st && st.status) {
      recipeStatus = st;
      syncPolling();
      void refreshDownloadsOnly();
      render();
    }
  } catch {
    // quiet
  }
}

async function startCloudModelDownload() {
  if (!state.activeUrl || busyDownload) return;
  const input = dlUrlDraft.trim();
  if (!input) {
    notify('请先粘贴模型直链或模型文件名');
    return;
  }
  if (!/^https?:\/\//i.test(input)) {
    // User pasted a model filename instead of URL — auto-resolve!
    await resolveModelName(input);
    return;
  }
  busyDownload = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'comfyui_download_model',
      arguments: {
        url: state.activeUrl,
        model_url: input,
        subdir: dlSubdirDraft,
        filename: dlNameDraft.trim(),
      },
    });
    if (res?.isError) {
      const msg = res.content?.[0] && 'text' in res.content[0] ? String(res.content[0].text) : '下载启动失败';
      notify(msg);
    } else {
      dlUrlDraft = '';
      dlNameDraft = '';
      const msg = res?.content?.[0] && 'text' in res.content[0] ? String(res.content[0].text) : '已启动云端直下';
      notify(msg);
      await refreshDownloadsOnly();
    }
  } catch (err) {
    notify(`启动云端直下失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    busyDownload = false;
    render();
  }
}

async function resolveModelName(rawName?: string) {
  const name = (rawName ?? dlUrlDraft).trim();
  if (!name) {
    notify('请先在输入框粘贴模型文件名（如 xxx.safetensors）');
    return;
  }
  if (!state.activeUrl || busyResolve) return;
  busyResolve = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'resolve_models', url: state.activeUrl, names: [name] },
    });
    const r = (res?.structuredContent as { results?: Array<{ filename: string; url: string; subdir: string; via: string }> } | undefined)?.results?.[0];
    if (r?.url) {
      dlUrlDraft = r.url;
      dlSubdirDraft = r.subdir || dlSubdirDraft;
      dlNameDraft = r.filename;
      notify(`已在 ${r.via} 找到直链！核对目录后点「云端直下」即可`);
    } else {
      notify(`未在公开库搜到「${name}」，可能是私有/国内模型；可点下方让 AI 帮你搜或从本地/Drive 传`);
    }
  } catch (err) {
    notify(`检索失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    busyResolve = false;
    render();
  }
}

async function saveRecipeFromSelectedWf() {
  if (!state.activeUrl || !selectedWf || busyRecipeSave) return;
  busyRecipeSave = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'save_recipe', url: state.activeUrl, workflow: selectedWf },
    });
    const msg = res?.content?.[0] && 'text' in res.content[0] ? String(res.content[0].text) : '配方已保存';
    notify(msg);
    await loadRecipesAndWorkflows();
  } catch (err) {
    notify(`生成配方失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    busyRecipeSave = false;
    render();
  }
}

async function applyRecipe(file: string, where: string, confirmInstallNodes = false) {
  if (!state.activeUrl) return;
  notify(`正在按配方「${file}」还原缺失节点与模型...`);
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: {
        action: 'apply_recipe',
        url: state.activeUrl,
        recipe_file: file,
        where,
        confirm_install_nodes: confirmInstallNodes,
      },
    });
    if (res?.isError) {
      const msg = res.content?.[0] && 'text' in res.content[0] ? String(res.content[0].text) : '启动失败';
      if (!confirmInstallNodes && msg.includes('confirm_install_nodes')) {
        if (window.confirm(`${msg}\n\n确认信任该配方并允许克隆节点仓库、运行 install.py 吗？`)) {
          await applyRecipe(file, where, true);
        }
        return;
      }
      notify(msg);
      return;
    }
    recipeStatus = { status: 'running', recipeName: file, log: ['已提交后台还原任务，正在等待节点安装与模型下载完成...'] };
    syncPolling();
    render();
  } catch (err) {
    notify(`还原失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function restartCloudComfy() {
  if (!state.activeUrl) return;
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'restart', url: state.activeUrl },
    });
    const msg = res?.content?.[0] && 'text' in res.content[0] ? String(res.content[0].text) : '已发送重启指令';
    notify(msg);
  } catch (err) {
    notify(`重启失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function saveDriveFolderUrl(url: string) {
  const clean = url.trim();
  if (!clean) return;
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'save_drive', drive_folder_url: clean },
    });
    applySnapshot(res?.structuredContent as Record<string, unknown> | undefined);
    showDriveEdit = false;
    notify('已保存 Google Drive 快捷地址');
    render();
  } catch (err) {
    notify(`保存失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function syncOutputsToDriveNow() {
  if (!state.activeUrl) return;
  notify('正在把云端成品同步到 Google Drive...');
  try {
    const res = await app.callServerTool({
      name: 'app_save_endpoint',
      arguments: { action: 'sync_drive', url: state.activeUrl },
    });
    const text = res?.content?.[0] && 'text' in res.content[0] ? String(res.content[0].text) : '同步完成';
    notify(text);
    void refreshProbe(true);
  } catch (err) {
    notify(`同步失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runControl(action: 'interrupt' | 'clear_queue' | 'free_vram') {
  if (!state.activeUrl) return;
  try {
    const res = await app.callServerTool({
      name: 'comfyui_control',
      arguments: { url: state.activeUrl, action },
    });
    const text = res?.content?.[0] && 'text' in res.content[0] ? String(res.content[0].text) : '指令已执行';
    notify(text);
    void refreshProbe(true);
  } catch (err) {
    notify(`控制失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function sendToAI(text: string, toast: string) {
  if (!canMessage) return;
  await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
  notify(toast);
}

async function sendErrorsToAI() {
  if (!canMessage) return;
  await refreshProbe(true);
  const errRuns = (state.history?.runs || []).filter(r => r.errors?.length);
  const msg =
    errRuns.length > 0
      ? `请帮我排查当前云端 ComfyUI (${state.activeUrl}) 的最新报错：\n${errRuns
          .slice(0, 2)
          .map(r =>
            r.errors
              .map(e => `- 节点 #${e.nodeId} (${e.nodeType}) ${e.exceptionType}: ${e.message}`)
              .join('\n'),
          )
          .join('\n')}`
      : `请帮我检查当前云端 ComfyUI (${state.activeUrl}) 的运行状态、后台日志与显存占用，并体检工作流是否缺节点。`;
  await sendToAI(msg, '已把诊断请求发送到左侧对话');
}

function renderVramMeter(): string {
  const used = state.probe?.vramUsedGb;
  const total = state.probe?.vramTotalGb;
  if (used == null || total == null || total <= 0) return '';
  const pct = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
  const cls = pct >= 90 ? 'high' : pct >= 70 ? 'mid' : '';
  return `
    <div class="meter-wrap">
      <div class="meter-label">
        <span>VRAM / 内存占用</span>
        <span class="mono">${used.toFixed(2)} / ${total.toFixed(2)} GB (${pct}%)</span>
      </div>
      <div class="meter"><div class="meter-fill ${cls}" style="width:${pct}%"></div></div>
    </div>
  `;
}

function renderCloudDownloader(): string {
  const helper = state.probe?.helper;
  const subdirs = helper?.allowedSubdirs?.length ? helper.allowedSubdirs : DEFAULT_SUBDIRS;
  const jobs = state.probe?.downloads || [];

  return `
    <div class="card">
      <div class="card-head">
        <div class="card-title">
          <span>云端高速直下模型</span>
          <span class="chip ${helper ? 'ok' : 'err'}">${helper ? `伴侣 v${esc(helper.helperVersion || '0.3')} 就绪` : '未检测到伴侣节点'}</span>
        </div>
        ${helper ? `<button class="btn sm" id="btnRefreshDl">刷新进度</button>` : ''}
      </div>
      <div class="muted">粘贴模型直链<b>或纯模型文件名</b>，直接由云端 <code>aria2c</code> 多线程落盘到 <code>ComfyUI/models/</code>（<b>不经过本地电脑</b>；下完在画布按 <b>R</b> 刷新）。</div>
      ${
        helper
          ? `
            <form class="dl-form" id="dlForm">
              <div class="row">
                <input class="url-input" id="dlUrlInput" style="flex:1;min-width:160px;" type="text" placeholder="粘贴 https://... 直链，或纯文件名 xxx.safetensors" value="${esc(dlUrlDraft)}" />
                <button class="btn sm" type="button" id="btnResolveName" ${busyResolve ? 'disabled' : ''}>${busyResolve ? '搜索中...' : '搜直链'}</button>
              </div>
              <div class="row">
                <select class="select-input" id="dlSubdirSelect">
                  ${subdirs
                    .map(s => `<option value="${esc(s)}" ${s === dlSubdirDraft ? 'selected' : ''}>models/${esc(s)}/</option>`)
                    .join('')}
                </select>
                <input class="url-input" id="dlNameInput" style="flex:1;min-width:100px;" type="text" placeholder="可选：文件名" value="${esc(dlNameDraft)}" />
                <button class="btn primary" type="submit" ${busyDownload ? 'disabled' : ''}>${busyDownload ? '提交中...' : '云端直下'}</button>
              </div>
              ${canMessage ? `<div class="row"><button class="btn sm" type="button" id="btnAiFindModel">只有模型名搜不到？让 AI 搜直链 / 从本地或 Drive 传</button></div>` : ''}
            </form>
            ${
              jobs.length > 0
                ? `<div class="run-list">
                    ${jobs
                      .slice(0, 6)
                      .map(
                        j => `
                          <div class="run-item ${j.status === 'error' ? 'has-err' : ''}">
                            <div class="card-head">
                              <span class="mono" style="font-size:11.5px;font-weight:600;word-break:break-all;">${esc(j.subdir)}/${esc(j.filename)}</span>
                              <span class="chip ${j.status === 'done' ? 'ok' : j.status === 'error' ? 'err' : 'busy'}">${
                                j.status === 'done'
                                  ? `完成 ${esc(j.sizeText || '')}`
                                  : j.status === 'error'
                                    ? '失败'
                                    : `${j.percent}% ${esc(j.speed || '')}`
                              }</span>
                            </div>
                            ${
                              j.status === 'running' || j.status === 'queued'
                                ? `<div class="meter"><div class="meter-fill" style="width:${Math.max(3, j.percent)}%"></div></div>`
                                : ''
                            }
                            ${j.error ? `<div class="err-box">${esc(j.error)}</div>` : ''}
                          </div>
                        `,
                      )
                      .join('')}
                  </div>`
                : ''
            }
          `
          : `<div class="muted">提示：用新版 <code>start_comfyui_cloud.sh</code> 或 <code>colab_quickstart.ipynb</code> 启动即自动安装；或点下方让 AI 一键补装。</div>
             ${canMessage ? `<div class="row"><button class="btn sm primary" id="btnInstallHelper">让 AI 一键给当前云端装上伴侣节点</button></div>` : ''}`
      }
    </div>
  `;
}

function renderRecipesCard(): string {
  const helper = state.probe?.helper;
  const ok = Boolean(state.probe?.reachable && helper);
  return `
    <div class="card">
      <div class="card-head">
        <div class="card-title">
          <span>环境配方（一键保存 / 还原）</span>
          <span class="chip">${savedRecipes.length} 份</span>
        </div>
        <button class="btn sm" id="btnRefreshRecipes">刷新</button>
      </div>
      <div class="muted">把工作流所需的<b>节点仓库 + 模型直链/Drive 标记 + 工作流本体</b>存成轻巧 JSON（同时存本地与 Google Drive）。下次开新实例点一下即可自动补齐全部缺失节点与模型。</div>
      ${
        ok && cloudWorkflows.length > 0
          ? `<div class="row">
              <select class="select-input" id="wfSelect" style="flex:1;min-width:140px;">
                ${cloudWorkflows
                  .map(w => `<option value="${esc(w)}" ${w === selectedWf ? 'selected' : ''}>${esc(w)}</option>`)
                  .join('')}
              </select>
              <button class="btn primary sm" id="btnSaveRecipe" ${busyRecipeSave ? 'disabled' : ''}>${busyRecipeSave ? '分析中...' : '保存为配方'}</button>
            </div>`
          : ok
            ? `<div class="muted">云端 workflows/ 暂未发现工作流 JSON。</div>`
            : ''
      }
      ${
        savedRecipes.length > 0
          ? `<div class="run-list">
              ${savedRecipes
                .map(
                  r => `
                    <div class="run-item">
                      <div class="card-head">
                        <span style="font-weight:600;font-size:12px;">${esc(r.name)} <span class="chip">${r.where === 'drive' ? 'Drive' : '本地'}</span></span>
                        <button class="btn sm primary" data-apply-recipe="${esc(r.file)}" data-where="${esc(r.where)}" ${!ok || recipeStatus.status === 'running' ? 'disabled' : ''}>一键还原</button>
                      </div>
                      <div class="muted">节点 ${r.nodes} · 模型 ${r.models}${r.missingUrl > 0 ? ` · <span style="color:#f59e0b;">缺直链 ${r.missingUrl}</span>` : ''}</div>
                    </div>
                  `,
                )
                .join('')}
            </div>`
          : `<div class="muted">还没有保存过配方，选一个工作流点「保存为配方」试试。</div>`
      }
      ${
        recipeStatus.status !== 'idle'
          ? `<div class="run-item ${recipeStatus.status === 'error' ? 'has-err' : ''}">
              <div class="card-head">
                <span style="font-weight:600;">还原进度：${esc(recipeStatus.recipeName || '')}</span>
                <span class="chip ${recipeStatus.status === 'done' ? 'ok' : recipeStatus.status === 'error' ? 'err' : 'busy'}">${esc(recipeStatus.status)}</span>
              </div>
              ${(recipeStatus.log || []).length > 0 ? `<div class="log-box">${esc((recipeStatus.log || []).slice(-10).join('\n'))}</div>` : ''}
              ${recipeStatus.report?.needsRestart && recipeStatus.status !== 'running' ? `<div class="row"><button class="btn sm primary" id="btnRestartComfy">热重启 ComfyUI 让新节点生效（链接不变）</button></div>` : ''}
              ${recipeStatus.error ? `<div class="err-box">${esc(recipeStatus.error)}</div>` : ''}
            </div>`
          : ''
      }
    </div>
  `;
}

function renderDriveWorkspace(): string {
  const helper = state.probe?.helper;
  const mounted = Boolean(helper?.driveMounted);
  const directOut = Boolean(helper?.directDriveOutputs);
  const c = helper?.counts || {};
  return `
    <div class="card">
      <div class="card-head">
        <div class="card-title">
          <span>Google Drive 轻资产工作区</span>
          <span class="chip ${mounted ? 'ok' : ''}">${mounted ? '云端已挂载' : '网页直达'}</span>
          ${directOut ? `<span class="chip ok">成品直写 Drive</span>` : ''}
        </div>
        <button class="btn sm" id="btnToggleDriveEdit">${showDriveEdit ? '收起设置' : '改目录链接'}</button>
      </div>
      <div class="muted">${
        directOut
          ? '已开启 <code>--output-directory</code> 直写 Google Drive，默认出片自动持久化到 <code>outputs/</code>；参考素材、小 LoRA、私有底座与配方同样常驻 Drive。'
          : '参考图、参考音频、小体积 LoRA、私有底座（<code>checkpoints/drive</code>）与环境配方存进 Google Drive 持久化，大底座模型继续走云端高速直下。'
      }</div>
      ${
        mounted
          ? `<div class="row">
              <span class="chip">参考素材 ${c.driveInput ?? 0}</span>
              <span class="chip">LoRA ${c.driveLoras ?? 0}</span>
              <span class="chip">私有底座 ${c.driveCheckpoints ?? 0}</span>
              <span class="chip">配方 ${c.driveRecipes ?? 0}</span>
              <span class="chip">工作流 ${c.workflows ?? 0}</span>
              <span class="chip">输出 ${c.outputs ?? 0}</span>
            </div>`
          : ''
      }
      <div class="row">
        <button class="btn primary sm" id="btnOpenDrive">↗ 一键打开 Google Drive</button>
        ${mounted ? `<button class="btn sm" id="btnSyncDrive">${directOut ? '补同步本地残留成品' : '把云端成品同步进 Drive'}</button>` : ''}
        ${canMessage ? `<button class="btn sm" id="btnAiSyncDrive">让 AI 同步参考图/成品到 Drive</button>` : ''}
      </div>
      ${
        showDriveEdit
          ? `<form class="url-form" id="driveForm" style="margin-top:4px;">
              <input class="url-input" id="driveUrlInput" type="text" placeholder="粘贴你的 Google Drive 项目文件夹链接" value="${esc(state.driveFolderUrl)}" />
              <button class="btn primary sm" type="submit">保存</button>
            </form>`
          : ''
      }
    </div>
  `;
}

function renderHistory(): string {
  const runs = state.history?.runs || [];
  if (runs.length === 0) {
    return `<div class="muted">暂无最近执行记录（外部浏览器或 AI 提交队列后点「刷新」即可查看出片与报错）。</div>`;
  }
  return `
    <div class="run-list">
      ${runs
        .map(r => {
          const hasErr = r.errors && r.errors.length > 0;
          const shortId = r.promptId.slice(0, 8);
          return `
            <div class="run-item ${hasErr ? 'has-err' : ''}">
              <div class="card-head">
                <span class="mono" style="font-size:11.5px;font-weight:600;">#${esc(shortId)}</span>
                <span class="chip ${hasErr ? 'err' : 'ok'}">${hasErr ? '报错' : esc(r.status || '完成')}</span>
              </div>
              ${
                hasErr
                  ? r.errors
                      .map(
                        e =>
                          `<div class="err-box">[${esc(e.nodeType || 'Node')} #${esc(e.nodeId || '?')}] ${esc(e.exceptionType || '')}: ${esc(e.message || '')}</div>`,
                      )
                      .join('')
                  : ''
              }
              ${
                r.outputs && r.outputs.length > 0
                  ? `<div class="row">
                      ${r.outputs
                        .map(
                          o =>
                            `<button class="btn sm" data-open-out="${esc(o.viewUrl)}" title="在外部浏览器查看/下载">↗ ${esc(o.filename)}</button>`,
                        )
                        .join('')}
                    </div>`
                  : ''
              }
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;
  const ok = Boolean(state.probe?.reachable);
  const running = state.probe?.queueRunning ?? 0;
  const pending = state.probe?.queuePending ?? 0;
  const errCount = (state.history?.runs || []).filter(r => r.errors?.length).length;

  root.innerHTML = `
    <div class="hud">
      <div class="brand">
        <span class="dot ${state.activeUrl ? (ok ? 'ok' : 'err') : ''}"></span>
        <span>ComfyUI Control Deck</span>
        <span class="ver">v0.3.3</span>
      </div>
      <form class="url-form" id="urlForm">
        <input class="url-input" id="urlInput" type="text" placeholder="粘贴 https://xxx.trycloudflare.com 或 http://127.0.0.1:8188" value="${esc(state.activeUrl)}" />
        <button class="btn sm" type="button" id="btnToggleAuth" title="设置 Basic Auth 账号密码">${state.hasAuth ? '已设认证' : '认证'}</button>
        <button class="btn primary" type="submit">连接</button>
      </form>
      ${state.activeUrl ? `<button class="btn" id="btnRefresh" ${busyRefresh ? 'disabled' : ''}>${busyRefresh ? '探测中...' : '刷新'}</button>` : ''}
    </div>
    ${
      showAuthEdit
        ? `<div class="hud" style="border-top:0;">
            <input class="url-input" id="authUserInput" style="max-width:130px;" type="text" placeholder="用户名 (comfy)" value="${esc(authUserDraft)}" />
            <input class="url-input" id="authPassInput" type="password" placeholder="粘贴启动日志里的 AUTH_PASS 密码" value="${esc(authPassDraft)}" />
            <button class="btn primary sm" type="button" id="btnSaveAuth">带认证连接</button>
          </div>`
        : ''
    }

    <div class="deck">
      ${
        state.activeUrl
          ? `
            <div class="card">
              <div class="card-head">
                <div class="card-title">
                  <span>${esc(state.activeLabel || '云端 ComfyUI 实例')}</span>
                  <span class="chip ${ok ? 'ok' : 'err'}">${ok ? `在线 · ${state.probe?.latencyMs ?? '?'}ms` : '离线 / 暂不可达'}</span>
                  ${state.hasAuth ? `<span class="chip">Basic Auth</span>` : ''}
                </div>
                <label class="muted" style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
                  <input type="checkbox" id="chkPoll" ${autoPoll ? 'checked' : ''} />
                  15s 自动刷新
                </label>
              </div>

              <div class="url-pill mono">${esc(state.activeUrl)}</div>

              <div class="row">
                <button class="btn accent" id="btnOpenExternal">↗ 在外部浏览器全屏打开画布</button>
                <button class="btn" id="btnCopyUrl">复制链接</button>
              </div>

              ${
                ok
                  ? `
                    <div class="row">
                      <span class="chip">${esc(state.probe?.gpuName || 'GPU')}</span>
                      <span class="chip ${running > 0 ? 'busy' : ''}">运行 ${running} · 排队 ${pending}</span>
                      ${state.probe?.helper?.managerMode ? `<span class="chip">Manager: ${esc(state.probe.helper.managerMode)}</span>` : ''}
                    </div>
                    ${renderVramMeter()}
                    <div class="row">
                      <button class="btn sm" id="btnInterrupt">停止当前</button>
                      <button class="btn sm" id="btnClearQueue">清空队列</button>
                      <button class="btn sm" id="btnFreeVram">释放显存</button>
                      ${canMessage ? `<button class="btn sm ${errCount > 0 ? 'warn' : ''}" id="btnDiagnose">${errCount > 0 ? `发 ${errCount} 条报错给 AI` : '让 AI 排查 / 查日志'}</button>` : ''}
                    </div>
                  `
                  : `<div class="err-box">${esc(state.probe?.error || '连接探测未响应，请点击右上角「刷新」重试')}</div>`
              }
            </div>

            ${ok ? renderCloudDownloader() : ''}
            ${renderRecipesCard()}
            ${renderDriveWorkspace()}

            <div class="card">
              <div class="card-head">
                <div class="card-title">最近出片与报错诊断</div>
                <span class="muted">最近 ${state.history?.count ?? 0} 条</span>
              </div>
              ${renderHistory()}
            </div>
          `
          : `
            <div class="card">
              <div class="card-title">Antigravity × 云端 ComfyUI 控制台</div>
              <div class="muted">支持任意 <b>Colab (Cloudflare HTTP/2)</b>、<b>AutoDL</b>、<b>RunPod</b>、<b>Kaggle</b> 或 <b>本地 ComfyUI</b>。不依赖 <code>colab-monitor</code> 也能独立使用，贴上链接即可直下云端模型、保存/还原环境配方、查显存与排错。</div>
              <div class="row">
                ${canMessage ? `<button class="btn accent" id="btnLaunchColab">让 AI 一键在 Colab 拉起 ComfyUI</button>` : ''}
                <button class="btn" id="btnConnectLocal">连接本地 ComfyUI (127.0.0.1:8188)</button>
              </div>
            </div>
            ${renderRecipesCard()}
            ${renderDriveWorkspace()}
          `
      }

      ${
        canMessage
          ? `
            <div class="card">
              <div class="card-title">快捷 AI 协同指令</div>
              <div class="row">
                <button class="btn sm" id="btnAiLaunch">拉起/重启云端 ComfyUI</button>
                <button class="btn sm" id="btnAiCheckWf">体检工作流缺啥节点</button>
                <button class="btn sm" id="btnAiStopGpu">停机释放 GPU 止损</button>
              </div>
            </div>
          `
          : ''
      }

      ${
        state.endpoints.length > 0
          ? `
            <div class="card">
              <div class="card-title">已保存的 ComfyUI 节点</div>
              <div class="ep-list">
                ${state.endpoints
                  .map(
                    ep => `
                      <div class="ep-item">
                        <div class="ep-meta">
                          <div class="ep-title">${esc(ep.label)} <span class="muted">[${esc(ep.provider)}]</span></div>
                          <div class="ep-url mono">${esc(ep.url)}</div>
                        </div>
                        <div class="row">
                          <button class="btn sm primary" data-use="${esc(ep.url)}" data-label="${esc(ep.label)}" data-provider="${esc(ep.provider)}">接入</button>
                          <button class="btn sm" data-del="${esc(ep.url)}">删</button>
                        </div>
                      </div>
                    `,
                  )
                  .join('')}
              </div>
            </div>
          `
          : ''
      }
    </div>
    ${toastText ? `<div class="toast">${esc(toastText)}</div>` : ''}
  `;

  document.getElementById('urlForm')?.addEventListener('submit', e => {
    e.preventDefault();
    const input = document.getElementById('urlInput') as HTMLInputElement | null;
    if (input?.value) void saveAndConnect(input.value, undefined, undefined, true);
  });
  document.getElementById('btnToggleAuth')?.addEventListener('click', () => {
    showAuthEdit = !showAuthEdit;
    render();
  });
  document.getElementById('authUserInput')?.addEventListener('input', e => {
    authUserDraft = (e.target as HTMLInputElement).value;
  });
  document.getElementById('authPassInput')?.addEventListener('input', e => {
    authPassDraft = (e.target as HTMLInputElement).value;
  });
  document.getElementById('btnSaveAuth')?.addEventListener('click', () => {
    const input = document.getElementById('urlInput') as HTMLInputElement | null;
    const target = (input?.value || state.activeUrl || '').trim();
    if (target) void saveAndConnect(target, undefined, undefined, true);
  });

  document.getElementById('btnRefresh')?.addEventListener('click', () => void refreshProbe(false));
  document.getElementById('chkPoll')?.addEventListener('change', e => {
    autoPoll = Boolean((e.target as HTMLInputElement).checked);
    syncPolling();
    notify(autoPoll ? '已开启 15 秒自动刷新' : '已关闭自动刷新');
  });

  document.getElementById('btnOpenExternal')?.addEventListener('click', () => void openExternal(state.activeUrl, '已在外部浏览器全屏打开 ComfyUI'));
  document.getElementById('btnCopyUrl')?.addEventListener('click', () => void copyUrl(state.activeUrl));
  document.getElementById('btnInterrupt')?.addEventListener('click', () => void runControl('interrupt'));
  document.getElementById('btnClearQueue')?.addEventListener('click', () => void runControl('clear_queue'));
  document.getElementById('btnFreeVram')?.addEventListener('click', () => void runControl('free_vram'));
  document.getElementById('btnDiagnose')?.addEventListener('click', () => void sendErrorsToAI());

  // Downloader
  document.getElementById('dlUrlInput')?.addEventListener('input', e => {
    dlUrlDraft = (e.target as HTMLInputElement).value;
  });
  document.getElementById('dlSubdirSelect')?.addEventListener('change', e => {
    dlSubdirDraft = (e.target as HTMLSelectElement).value;
  });
  document.getElementById('dlNameInput')?.addEventListener('input', e => {
    dlNameDraft = (e.target as HTMLInputElement).value;
  });
  document.getElementById('dlForm')?.addEventListener('submit', e => {
    e.preventDefault();
    void startCloudModelDownload();
  });
  document.getElementById('btnResolveName')?.addEventListener('click', () => void resolveModelName());
  document.getElementById('btnAiFindModel')?.addEventListener('click', () => {
    const q = dlUrlDraft.trim() || '缺失的模型';
    void sendToAI(
      `我只有这个模型名称没有直链：「${q}」（目标目录 models/${dlSubdirDraft}/）。请先帮我去 HuggingFace/ModelScope/Civitai 搜精准直链并用 comfyui_download_model 让云端直接下载；如果是私有/国内模型，请帮我在本地秋葉包或 Google Drive 里找同款并上传。`,
      '已让左侧 AI 帮你搜直链 / 匹配私有模型',
    );
  });
  document.getElementById('btnRefreshDl')?.addEventListener('click', () => void refreshDownloadsOnly());
  document.getElementById('btnInstallHelper')?.addEventListener('click', () => {
    void sendToAI(
      `请帮我在当前云端 ComfyUI (${state.activeUrl}) 安装新版 ComfyUI-Cloud-Bridge-Helper (v0.3.1) 并热重启 ComfyUI（保留原隧道链接）。`,
      '已通知左侧 AI 补装伴侣节点',
    );
  });

  // Recipes
  document.getElementById('wfSelect')?.addEventListener('change', e => {
    selectedWf = (e.target as HTMLSelectElement).value;
  });
  document.getElementById('btnSaveRecipe')?.addEventListener('click', () => void saveRecipeFromSelectedWf());
  document.getElementById('btnRefreshRecipes')?.addEventListener('click', () => void loadRecipesAndWorkflows());
  document.getElementById('btnRestartComfy')?.addEventListener('click', () => void restartCloudComfy());
  root.querySelectorAll<HTMLButtonElement>('[data-apply-recipe]').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = btn.getAttribute('data-apply-recipe') || '';
      const w = btn.getAttribute('data-where') || 'local';
      if (f) void applyRecipe(f, w);
    });
  });

  // Drive
  document.getElementById('btnOpenDrive')?.addEventListener('click', () => {
    void openExternal(state.driveFolderUrl || 'https://drive.google.com/drive/my-drive', '已在外部浏览器打开 Google Drive');
  });
  document.getElementById('btnToggleDriveEdit')?.addEventListener('click', () => {
    showDriveEdit = !showDriveEdit;
    render();
  });
  document.getElementById('driveForm')?.addEventListener('submit', e => {
    e.preventDefault();
    const input = document.getElementById('driveUrlInput') as HTMLInputElement | null;
    if (input?.value) void saveDriveFolderUrl(input.value);
  });
  document.getElementById('btnSyncDrive')?.addEventListener('click', () => void syncOutputsToDriveNow());
  document.getElementById('btnAiSyncDrive')?.addEventListener('click', () => {
    void sendToAI(
      '请帮我把当前项目的参考图/工作流/配方/成品同步到我的 Google Drive 轻资产目录，或者从 Drive 拉取参考图到云端 ComfyUI input/。',
      '已通知左侧 AI 同步 Drive 素材',
    );
  });

  // AI quick actions
  document.getElementById('btnLaunchColab')?.addEventListener('click', () => {
    void sendToAI(
      '请使用 comfyui-cloud-bridge 和 colab-monitor 在 Colab 上启动云端 ComfyUI（带 --enable-manager、直下模型伴侣、环境配方还原与 HTTP/2 隧道），接入右侧 Control Deck。',
      '已通知左侧 AI 拉起云端 ComfyUI',
    );
  });
  document.getElementById('btnConnectLocal')?.addEventListener('click', () => void saveAndConnect('http://127.0.0.1:8188', '本地 ComfyUI', 'local'));
  document.getElementById('btnAiLaunch')?.addEventListener('click', () => {
    void sendToAI('请帮我在云端拉起或热重启 ComfyUI（保留原 Cloudflare 隧道链接），并刷新右侧 Control Deck 状态。', '已发送启动/重启请求');
  });
  document.getElementById('btnAiCheckWf')?.addEventListener('click', () => {
    void sendToAI(
      `请用 comfyui_check_workflow 检查我当前要跑的本地工作流 JSON 在 ${state.activeUrl || '云端 ComfyUI'} 上缺哪些节点或模型，并生成环境配方保存到本地与 Drive。`,
      '已发送工作流体检请求',
    );
  });
  document.getElementById('btnAiStopGpu')?.addEventListener('click', () => {
    void sendToAI('请确认重要成品都已备份到本地和 Google Drive，然后停止当前云端 Colab 实例释放算力并汇报剩余 CU。', '已发送停机止损请求');
  });

  root.querySelectorAll<HTMLButtonElement>('[data-open-out]').forEach(btn => {
    btn.addEventListener('click', () => {
      const outUrl = btn.getAttribute('data-open-out') || '';
      if (outUrl) void openExternal(outUrl, '已在外部浏览器打开输出文件');
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-use]').forEach(btn => {
    btn.addEventListener('click', () => {
      void saveAndConnect(
        btn.getAttribute('data-use') || '',
        btn.getAttribute('data-label') || '',
        btn.getAttribute('data-provider') || 'custom',
      );
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const url = btn.getAttribute('data-del') || '';
      const res = await app.callServerTool({
        name: 'app_save_endpoint',
        arguments: { action: 'remove', url },
      });
      applySnapshot(res?.structuredContent as Record<string, unknown> | undefined);
      syncPolling();
      render();
    });
  });
}

// Register handlers BEFORE connect() per MCP Apps spec
app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof (args as Record<string, unknown>).url === 'string') {
    state.activeUrl = String((args as Record<string, unknown>).url);
  }
  render();
};

app.ontoolresult = result => {
  applySnapshot(result?.structuredContent as Record<string, unknown> | undefined);
  syncPolling();
  render();
  void loadRecipesAndWorkflows();
};

app.onhostcontextchanged = ctx => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  const caps = app.getHostCapabilities();
  canMessage = Boolean((caps as Record<string, unknown> | undefined)?.message);
  render();
  if (!state.activeUrl) {
    await loadInitialState();
  } else {
    void loadRecipesAndWorkflows();
  }
}

void boot();
