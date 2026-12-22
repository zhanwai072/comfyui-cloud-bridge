// Zero-dependency Node 24 MCP App server for comfyui-cloud-bridge (SEP-1865).
// v0.3.1: Control Deck + Cloud Direct Model Downloader + Model Name Resolver + Environment Recipes + Google Drive Workspace.
// IMPORTANT: stdout is strictly reserved for JSON-RPC 2.0 frames; log only to stderr.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  applyCloudRecipe,
  buildCloudRecipe,
  checkWorkflow,
  controlComfyUI,
  downloadModelOnCloud,
  fetchCloudDownloads,
  fetchRecentHistory,
  fetchRecipeStatus,
  listCloudRecipes,
  listCloudWorkflows,
  normalizeBaseUrl,
  probeComfyUI,
  resolveModelsOnCloud,
  restartCloudComfyUI,
  syncOutputsToDrive,
  uploadAsset,
  uploadWorkflow,
} from './comfy_client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const APP_HTML_PATH = process.env.COMFYUI_BRIDGE_APP_HTML || join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');
const APP_URI = 'ui://comfyui-bridge/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseDataDir() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'comfyui-cloud-bridge');
}

const DATA_DIR = parseDataDir();
const RECIPES_DIR = join(DATA_DIR, 'recipes');
mkdirSync(RECIPES_DIR, { recursive: true });
const STATE_FILE = join(DATA_DIR, 'state.json');

function safeRecipeFile(name) {
  const s = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/^[.\s_]+|[.\s_]+$/g, '');
  const base = s || 'recipe';
  return base.toLowerCase().endsWith('.json') ? base : `${base}.json`;
}

function summarizeLocalRecipe(recipe, file) {
  const models = Array.isArray(recipe?.models) ? recipe.models : [];
  return {
    file,
    name: recipe?.name || file.replace(/\.json$/i, ''),
    workflow: recipe?.workflow || '',
    createdAt: recipe?.createdAt || '',
    nodes: Array.isArray(recipe?.nodes) ? recipe.nodes.length : 0,
    models: models.length,
    missingUrl: models.filter(m => m?.source === 'unknown' && !m?.optional).length,
    unresolvedNodes: Array.isArray(recipe?.unresolvedNodes)
      ? recipe.unresolvedNodes.filter(u => !u?.optional).length
      : 0,
    where: 'local',
  };
}

function listLocalRecipes() {
  try {
    return readdirSync(RECIPES_DIR)
      .filter(f => f.toLowerCase().endsWith('.json'))
      .sort()
      .map(file => {
        try {
          const data = JSON.parse(readFileSync(join(RECIPES_DIR, file), 'utf8'));
          return summarizeLocalRecipe(data, file);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function saveLocalRecipe(recipe) {
  const file = safeRecipeFile(recipe?.name || recipe?.workflow || 'recipe');
  const target = join(RECIPES_DIR, file);
  writeFileSync(target, JSON.stringify(recipe, null, 2) + '\n', 'utf8');
  return { file, path: target };
}

function readLocalRecipe(fileOrName) {
  const file = safeRecipeFile(fileOrName);
  const target = join(RECIPES_DIR, file);
  if (!existsSync(target)) return null;
  return JSON.parse(readFileSync(target, 'utf8'));
}

const DEFAULT_STATE = {
  activeUrl: '',
  activeLabel: '',
  activeProvider: 'colab',
  authUser: '',
  authPass: '',
  driveFolderUrl: 'https://drive.google.com/drive/my-drive',
  endpoints: [],
};

function readState() {
  try {
    if (!existsSync(STATE_FILE)) return { ...DEFAULT_STATE };
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return {
      activeUrl: typeof parsed.activeUrl === 'string' ? parsed.activeUrl : '',
      activeLabel: typeof parsed.activeLabel === 'string' ? parsed.activeLabel : '',
      activeProvider: typeof parsed.activeProvider === 'string' ? parsed.activeProvider : 'colab',
      authUser: typeof parsed.authUser === 'string' ? parsed.authUser : '',
      authPass: typeof parsed.authPass === 'string' ? parsed.authPass : '',
      driveFolderUrl:
        typeof parsed.driveFolderUrl === 'string' && parsed.driveFolderUrl.trim()
          ? parsed.driveFolderUrl.trim()
          : DEFAULT_STATE.driveFolderUrl,
      endpoints: Array.isArray(parsed.endpoints) ? parsed.endpoints.slice(0, 12) : [],
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function writeState(next) {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  renameSync(tmp, STATE_FILE);
}

function upsertEndpoint(state, { url, label, provider, authUser, authPass, driveFolderUrl }) {
  const norm = normalizeBaseUrl(url);
  if (!norm) return state;
  const cleanLabel = (label || '').trim() || new URL(norm).host;
  const cleanProvider = (provider || state.activeProvider || 'custom').trim().toLowerCase();
  const list = state.endpoints.filter(e => e.url !== norm);
  list.unshift({
    url: norm,
    label: cleanLabel,
    provider: cleanProvider,
    updatedAt: new Date().toISOString(),
  });
  const next = {
    activeUrl: norm,
    activeLabel: cleanLabel,
    activeProvider: cleanProvider,
    authUser: authUser !== undefined ? String(authUser) : state.authUser,
    authPass: authPass !== undefined ? String(authPass) : state.authPass,
    driveFolderUrl:
      driveFolderUrl !== undefined && String(driveFolderUrl).trim()
        ? String(driveFolderUrl).trim()
        : state.driveFolderUrl,
    endpoints: list.slice(0, 12),
  };
  writeState(next);
  return next;
}

function buildUiMeta() {
  return {
    ui: {
      prefersBorder: false,
    },
  };
}

function publicStateSnapshot(state, probe = null, history = null) {
  return {
    activeUrl: state.activeUrl,
    activeLabel: state.activeLabel,
    activeProvider: state.activeProvider,
    hasAuth: Boolean(state.authPass),
    driveFolderUrl: state.driveFolderUrl,
    endpoints: state.endpoints,
    probe,
    history,
    cloudScriptsDir: join(PLUGIN_ROOT, 'cloud_scripts'),
  };
}

const TOOLS = [
  {
    name: 'open_comfyui_bridge',
    title: 'Open ComfyUI Control Deck',
    description:
      'Open or update the ComfyUI Cloud Bridge Control Deck side-pane in Antigravity. Connects to any ComfyUI URL, displays live GPU/VRAM telemetry, queue controls, direct cloud model downloader (aria2c straight to cloud GPU disk), Google Drive quick-access workspace, recent outputs & errors, and one-click external browser full-screen launch.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'ComfyUI base URL, e.g. https://xxxx.trycloudflare.com or http://127.0.0.1:8188' },
        label: { type: 'string', description: 'Short display label, e.g. Colab A100 · MiniMax-H3' },
        provider: {
          type: 'string',
          enum: ['colab', 'autodl', 'runpod', 'kaggle', 'local', 'custom'],
          description: 'Compute backend label',
        },
        drive_folder_url: { type: 'string', description: 'Optional Google Drive folder URL for 1-click access from Control Deck' },
        auth_user: { type: 'string', description: 'Optional Basic Auth username' },
        auth_pass: { type: 'string', description: 'Optional Basic Auth password' },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'ComfyUI Control Deck', hideFloatingComposer: true },
          { type: 'global', title: 'ComfyUI Bridge' },
        ],
      },
    },
  },
  {
    name: 'comfyui_probe',
    title: 'Probe ComfyUI GPU, Queue & Cloud Helper',
    description: 'Check live reachability, GPU model, VRAM usage, queue counts, helper/Drive mount status, and active cloud model downloads.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional override ComfyUI URL (defaults to active saved URL)' },
      },
    },
  },
  {
    name: 'comfyui_download_model',
    title: 'Direct-Download Model to Cloud ComfyUI Disk',
    description:
      'Trigger a multi-threaded aria2c download directly on the cloud ComfyUI host (never through local PC!) into /content/ComfyUI/models/<subdir>/. Requires ComfyUI-Cloud-Bridge-Helper installed on the cloud instance.',
    inputSchema: {
      type: 'object',
      required: ['model_url', 'subdir'],
      properties: {
        model_url: { type: 'string', description: 'Direct HTTPS model download URL (HuggingFace / Civitai / ModelScope / mirror)' },
        subdir: {
          type: 'string',
          enum: [
            'diffusion_models',
            'loras',
            'text_encoders',
            'vae',
            'checkpoints',
            'controlnet',
            'clip',
            'clip_vision',
            'upscale_models',
            'latent_upscale_models',
            'unet',
            'embeddings',
          ],
          description: 'Target subdirectory inside ComfyUI/models/',
        },
        filename: { type: 'string', description: 'Optional custom filename (auto-inferred from URL if omitted)' },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_check_workflow',
    title: 'Check Workflow Missing Nodes & Models',
    description:
      'Inspect a local ComfyUI workflow JSON against the live remote ComfyUI /object_info API to detect missing active nodes (separating bypassed and frontend-only rgthree nodes) and list all referenced model files.',
    inputSchema: {
      type: 'object',
      required: ['workflow_path'],
      properties: {
        workflow_path: { type: 'string', description: 'Absolute local path to a ComfyUI workflow .json file' },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_upload_asset',
    title: 'Upload Asset to Cloud ComfyUI',
    description: 'Upload a local image, audio, or video reference file directly to the connected ComfyUI input folder over HTTP/HTTPS.',
    inputSchema: {
      type: 'object',
      required: ['file_path'],
      properties: {
        file_path: { type: 'string', description: 'Absolute local path of the image/audio/video asset to upload' },
        subfolder: { type: 'string', description: 'Optional subfolder inside ComfyUI input/' },
        overwrite: { type: 'boolean', description: 'Overwrite existing file with the same name (default true)' },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_upload_workflow',
    title: 'Sync Workflow JSON to Cloud ComfyUI',
    description:
      'Upload a local ComfyUI UI workflow .json file directly into the remote ComfyUI Workflows sidebar (/api/userdata/workflows/) so it opens immediately in the browser canvas.',
    inputSchema: {
      type: 'object',
      required: ['workflow_path'],
      properties: {
        workflow_path: { type: 'string', description: 'Absolute local path to the ComfyUI workflow .json file' },
        remote_name: { type: 'string', description: 'Optional filename in remote workflows/ (defaults to local basename)' },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_control',
    title: 'Control Cloud ComfyUI Queue & VRAM',
    description: 'Send remote control commands to ComfyUI: interrupt current generation, clear pending queue, or free VRAM/unload models.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['interrupt', 'clear_queue', 'free_vram'],
          description: 'Control command to send',
        },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_recent_history',
    title: 'Fetch ComfyUI Execution History & Errors',
    description: 'Fetch recent ComfyUI job statuses, node execution errors/tracebacks, and output image/video view URLs from /history.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Number of recent jobs to inspect (1-25, default 8)' },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_resolve_models',
    title: 'Resolve Model Filename to Download URL',
    description:
      'Look up one or more ComfyUI model filenames (when the user only has the name, not a URL) via cloud download history, ComfyUI-Manager model list, and HuggingFace search.',
    inputSchema: {
      type: 'object',
      required: ['names'],
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Model filenames to resolve, e.g. ["minimax_h3_fl2va_pruned_fp8_scaled.safetensors"]',
        },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_save_recipe',
    title: 'Save Environment Recipe from Workflow',
    description:
      'Analyze a cloud or local ComfyUI workflow JSON into a compact environment recipe (node git repos + model URLs/Drive flags + workflow JSON) and save it locally AND to Google Drive (when mounted) for 1-click restoration on any future cloud instance.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { type: 'string', description: 'Workflow filename inside cloud ComfyUI workflows/' },
        workflow_path: { type: 'string', description: 'Or absolute local path to a workflow .json file' },
        name: { type: 'string', description: 'Optional recipe name' },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_list_recipes',
    title: 'List Saved Environment Recipes',
    description: 'List environment recipes stored locally and in Google Drive (when mounted on cloud ComfyUI).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'comfyui_apply_recipe',
    title: 'Restore Nodes & Models from Environment Recipe',
    description:
      'Install all missing custom nodes and download all missing models defined in a saved environment recipe (from local storage or Google Drive) onto the connected cloud ComfyUI instance. Installing third-party nodes (which may execute install.py) requires confirm_install_nodes=true.',
    inputSchema: {
      type: 'object',
      required: ['recipe_file'],
      properties: {
        recipe_file: { type: 'string', description: 'Recipe filename (e.g. my_workflow.json)' },
        include_optional: { type: 'boolean', description: 'Also restore bypassed/optional nodes and models (default false)' },
        confirm_install_nodes: { type: 'boolean', description: 'Explicit confirmation to clone third-party node repos and run their install.py (default false)' },
        url: { type: 'string', description: 'Optional override ComfyUI URL' },
      },
    },
  },
  {
    name: 'app_save_endpoint',
    title: 'Control Deck App Helper (App Only)',
    description: 'App-only helper to load initial state, save/remove endpoints, resolve model names, manage recipes, and sync Drive.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'load',
            'save',
            'remove',
            'save_drive',
            'sync_drive',
            'downloads',
            'resolve_models',
            'list_workflows',
            'list_recipes',
            'save_recipe',
            'apply_recipe',
            'recipe_status',
            'restart',
          ],
        },
        url: { type: 'string' },
        label: { type: 'string' },
        provider: { type: 'string' },
        drive_folder_url: { type: 'string' },
        auth_user: { type: 'string' },
        auth_pass: { type: 'string' },
        names: { type: 'array', items: { type: 'string' } },
        workflow: { type: 'string' },
        recipe_file: { type: 'string' },
        recipe_name: { type: 'string' },
        where: { type: 'string' },
        include_optional: { type: 'boolean' },
        confirm_install_nodes: { type: 'boolean' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

async function invokeTool(name, args = {}) {
  let state = readState();
  const auth = { user: state.authUser, pass: state.authPass };

  if (name === 'open_comfyui_bridge') {
    if (args.url) {
      state = upsertEndpoint(state, {
        url: args.url,
        label: args.label,
        provider: args.provider,
        authUser: args.auth_user,
        authPass: args.auth_pass,
        driveFolderUrl: args.drive_folder_url,
      });
    } else if (args.drive_folder_url) {
      state.driveFolderUrl = String(args.drive_folder_url).trim();
      writeState(state);
    }
    const targetUrl = state.activeUrl;
    const probe = targetUrl ? await probeComfyUI(targetUrl, { user: state.authUser, pass: state.authPass }) : null;
    const history = probe?.reachable
      ? await fetchRecentHistory(targetUrl, { user: state.authUser, pass: state.authPass }, 8).catch(() => null)
      : null;

    const helperNote = probe?.helper ? ` | 云端直下伴侣 v${probe.helper.helperVersion} 就绪` : '';
    const summary = targetUrl
      ? probe?.reachable
        ? `ComfyUI Control Deck 已连接：${state.activeLabel} (${targetUrl}) | GPU: ${probe.gpuName} (${probe.vramUsedGb ?? '?'} / ${probe.vramTotalGb ?? '?'} GB) | 队列: 运行 ${probe.queueRunning} / 等待 ${probe.queuePending}${helperNote}`
        : `ComfyUI Control Deck 已打开（当前链接暂不可达：${targetUrl}，原因：${probe?.error || '未响应'}）`
      : 'ComfyUI Control Deck 已打开（尚未配置 URL，可在面板中输入任意 Colab / AutoDL / RunPod / 局域网 ComfyUI 链接）';

    return {
      text: summary,
      structured: publicStateSnapshot(state, probe, history),
    };
  }

  if (name === 'comfyui_probe') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const probe = await probeComfyUI(targetUrl, auth);
    const text = probe.reachable
      ? `ComfyUI 在线 (${probe.latencyMs}ms) | GPU: ${probe.gpuName} | VRAM: ${probe.vramUsedGb ?? '?'}/${probe.vramTotalGb ?? '?'} GB | 队列: ${probe.queueRunning} 运行 / ${probe.queuePending} 等待${probe.helper ? ' | 云端直下已就绪' : ''}`
      : `ComfyUI 不可达 (${targetUrl || '未设置 URL'}): ${probe.error}`;
    return { text, structured: probe };
  }

  if (name === 'comfyui_download_model') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const res = await downloadModelOnCloud(targetUrl, auth, {
      modelUrl: args.model_url,
      subdir: args.subdir,
      filename: args.filename || '',
    });
    return {
      text: `已启动云端高速直下：${res.job.filename} → models/${res.job.subdir}/（任务 #${res.job.id}，不经过本地电脑）`,
      structured: res,
    };
  }

  if (name === 'comfyui_resolve_models') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const res = await resolveModelsOnCloud(targetUrl, auth, args.names || []);
    const found = (res.results || []).filter(r => r.url).length;
    const summary = (res.results || [])
      .map(r => (r.url ? `- ${r.filename} -> ${r.subdir}/ (${r.via})\n  ${r.url}` : `- ${r.filename} -> 未搜到公开直链（可能是私有/国内模型，建议放 Google Drive）`))
      .join('\n');
    return {
      text: `检索完成：${found}/${(res.results || []).length} 个模型找到下载直链。\n${summary}`,
      structured: res,
    };
  }

  if (name === 'comfyui_save_recipe') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const payload = { name: args.name || '' };
    if (args.workflow_path) {
      payload.workflow = basename(args.workflow_path);
      payload.workflowJson = JSON.parse(readFileSync(args.workflow_path, 'utf8'));
    } else {
      payload.workflow = args.workflow || '';
    }
    const res = await buildCloudRecipe(targetUrl, auth, payload);
    const savedLocal = saveLocalRecipe(res.recipe);
    const models = res.recipe?.models || [];
    const missUrl = models.filter(m => m.source === 'unknown' && !m.optional).length;
    return {
      text: `已生成环境配方「${res.recipe.name}」：节点仓库 ${res.recipe.nodes.length} 个 · 模型 ${models.length} 个（缺直链 ${missUrl} 个）\n- 本地：${savedLocal.path}${res.driveSavedPath ? `\n- Drive：${res.driveSavedPath}` : '\n- Drive：当前未挂载（仅保存本地）'}`,
      structured: { ...res, localSavedPath: savedLocal.path, localFile: savedLocal.file },
    };
  }

  if (name === 'comfyui_list_recipes') {
    const local = listLocalRecipes();
    let drive = [];
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    if (targetUrl) {
      const r = await listCloudRecipes(targetUrl, auth).catch(() => null);
      if (Array.isArray(r?.recipes)) drive = r.recipes;
    }
    const lines = [
      ...local.map(x => `- [本地] ${x.name} (${x.file}): 节点 ${x.nodes} / 模型 ${x.models}`),
      ...drive.map(x => `- [Drive] ${x.name} (${x.file}): 节点 ${x.nodes} / 模型 ${x.models}`),
    ];
    return {
      text: lines.length ? `共 ${lines.length} 个环境配方：\n${lines.join('\n')}` : '暂无已保存的环境配方。',
      structured: { local, drive },
    };
  }

  if (name === 'comfyui_apply_recipe') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const localRecipe = readLocalRecipe(args.recipe_file);
    const res = await applyCloudRecipe(targetUrl, auth, {
      recipe: localRecipe || undefined,
      recipeFile: args.recipe_file,
      includeOptional: Boolean(args.include_optional),
      confirmInstallNodes: Boolean(args.confirm_install_nodes),
    });
    return {
      text: `已在云端启动配方还原：${res.recipeName || args.recipe_file}（${localRecipe ? '本地配方' : 'Drive 配方'}）`,
      structured: res,
    };
  }

  if (name === 'comfyui_check_workflow') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const report = await checkWorkflow(targetUrl, auth, args.workflow_path);
    const bypassedNote =
      report.missingBypassedNodes.length > 0
        ? `（另有 ${report.missingBypassedNodes.length} 个已禁用/Bypass 节点未装：${report.missingBypassedNodes.join(', ')}）`
        : '';
    const text =
      report.missingNodes.length === 0
        ? `工作流体检通过：全部 ${report.totalNodeTypes} 种启用节点均已安装，引用模型 ${report.referencedModels.length} 个。${bypassedNote}`
        : `工作流缺少 ${report.missingNodes.length}/${report.totalNodeTypes} 种启用节点：${report.missingNodes.join(', ')}；引用模型 ${report.referencedModels.length} 个。${bypassedNote}`;
    return { text, structured: report };
  }

  if (name === 'comfyui_upload_asset') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const res = await uploadAsset(targetUrl, auth, args.file_path, {
      subfolder: args.subfolder,
      overwrite: args.overwrite,
    });
    return {
      text: `已上传素材到云端 ComfyUI input/${res.subfolder ? res.subfolder + '/' : ''}${res.remoteName} (${(res.bytes / 1024).toFixed(1)} KB)`,
      structured: res,
    };
  }

  if (name === 'comfyui_upload_workflow') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const res = await uploadWorkflow(targetUrl, auth, args.workflow_path, args.remote_name || '');
    return {
      text: `已同步工作流到云端左侧「工作流」目录：${res.remotePath} (${(res.bytes / 1024).toFixed(1)} KB)`,
      structured: res,
    };
  }

  if (name === 'comfyui_control') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const res = await controlComfyUI(targetUrl, auth, args.action);
    const labels = {
      interrupt: '已发送中断当前任务指令 (/interrupt)',
      clear_queue: '已清空云端等待队列 (/queue clear)',
      free_vram: '已释放云端显存并卸载缓存模型 (/free)',
    };
    return {
      text: labels[args.action] || `Control ${args.action} OK`,
      structured: res,
    };
  }

  if (name === 'comfyui_recent_history') {
    const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
    const hist = await fetchRecentHistory(targetUrl, auth, args.limit || 8);
    const errCount = hist.runs.filter(r => r.errors.length > 0).length;
    const outCount = hist.runs.reduce((acc, r) => acc + r.outputs.length, 0);
    return {
      text: `最近 ${hist.count} 条记录：${errCount} 条报错，共 ${outCount} 个输出文件。`,
      structured: hist,
    };
  }

  if (name === 'app_save_endpoint') {
    if (args.action === 'save_drive' && args.drive_folder_url) {
      state.driveFolderUrl = String(args.drive_folder_url).trim();
      writeState(state);
      return { text: '已保存 Google Drive 快捷地址', structured: publicStateSnapshot(state, null, null) };
    }
    if (args.action === 'sync_drive') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const res = await syncOutputsToDrive(targetUrl, auth);
      const text =
        res.alreadyDirectToDrive && Number(res.copiedCount || 0) === 0
          ? `成品已默认直写 Google Drive (${res.driveOutputsDir})，无需手动同步`
          : `已同步 ${res.copiedCount} 个输出文件到 Drive (${res.driveOutputsDir})`;
      return {
        text,
        structured: res,
      };
    }
    if (args.action === 'downloads') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const res = await fetchCloudDownloads(targetUrl, auth);
      return { text: 'ok', structured: res };
    }
    if (args.action === 'resolve_models') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const res = await resolveModelsOnCloud(targetUrl, auth, args.names || []);
      return { text: 'ok', structured: res };
    }
    if (args.action === 'list_workflows') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const res = await listCloudWorkflows(targetUrl, auth);
      return { text: 'ok', structured: res };
    }
    if (args.action === 'list_recipes') {
      const local = listLocalRecipes();
      let drive = [];
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      if (targetUrl) {
        const r = await listCloudRecipes(targetUrl, auth).catch(() => null);
        if (Array.isArray(r?.recipes)) drive = r.recipes;
      }
      return { text: 'ok', structured: { local, drive } };
    }
    if (args.action === 'save_recipe') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const res = await buildCloudRecipe(targetUrl, auth, { workflow: args.workflow || '', name: args.recipe_name || '' });
      const savedLocal = saveLocalRecipe(res.recipe);
      const missUrl = (res.recipe?.models || []).filter(m => m.source === 'unknown' && !m.optional).length;
      return {
        text: `已保存配方「${res.recipe.name}」（节点 ${res.recipe.nodes.length} · 模型 ${res.recipe.models.length} · 缺直链 ${missUrl}${res.driveSavedPath ? ' · 已同步 Drive' : ' · 仅本地'}）`,
        structured: { ...res, localSavedPath: savedLocal.path, localFile: savedLocal.file },
      };
    }
    if (args.action === 'apply_recipe') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const localRecipe = args.where === 'drive' ? null : readLocalRecipe(args.recipe_file);
      const res = await applyCloudRecipe(targetUrl, auth, {
        recipe: localRecipe || undefined,
        recipeFile: args.recipe_file || '',
        includeOptional: Boolean(args.include_optional),
        confirmInstallNodes: Boolean(args.confirm_install_nodes),
      });
      return { text: `已启动配方还原：${res.recipeName || args.recipe_file}`, structured: res };
    }
    if (args.action === 'recipe_status') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const res = await fetchRecipeStatus(targetUrl, auth);
      return { text: 'ok', structured: res };
    }
    if (args.action === 'restart') {
      const targetUrl = normalizeBaseUrl(args.url || state.activeUrl);
      const res = await restartCloudComfyUI(targetUrl, auth);
      return { text: '已发送原位热重启指令（隧道链接不变，约 15 秒后点「刷新」）', structured: res };
    }
    if (args.action === 'remove' && args.url) {
      const norm = normalizeBaseUrl(args.url);
      state.endpoints = state.endpoints.filter(e => e.url !== norm);
      if (state.activeUrl === norm) {
        state.activeUrl = state.endpoints[0]?.url || '';
        state.activeLabel = state.endpoints[0]?.label || '';
        state.activeProvider = state.endpoints[0]?.provider || 'colab';
      }
      writeState(state);
    } else if (args.action === 'save' && args.url) {
      state = upsertEndpoint(state, {
        url: args.url,
        label: args.label,
        provider: args.provider,
        authUser: args.auth_user,
        authPass: args.auth_pass,
      });
    }
    const probe = state.activeUrl
      ? await probeComfyUI(state.activeUrl, { user: state.authUser, pass: state.authPass })
      : null;
    const history = probe?.reachable
      ? await fetchRecentHistory(state.activeUrl, { user: state.authUser, pass: state.authPass }, 8).catch(() => null)
      : null;
    return {
      text: 'Endpoint state updated',
      structured: publicStateSnapshot(state, probe, history),
    };
  }

  throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
}

async function dispatch(req) {
  const method = req.method;
  const params = req.params || {};

  if (method === 'initialize') {
    const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
    const v = params.protocolVersion;
    return {
      protocolVersion: versions.includes(v) ? v : versions[0],
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'comfyui-cloud-bridge', version: '0.3.3' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'resources/list') {
    return {
      resources: [
        {
          uri: APP_URI,
          name: 'ComfyUI Control Deck',
          mimeType: APP_MIME,
          _meta: buildUiMeta(),
        },
      ],
    };
  }
  if (method === 'resources/templates/list') return { resourceTemplates: [] };

  if (method === 'resources/read') {
    if (params.uri === APP_URI) {
      const html = existsSync(APP_HTML_PATH)
        ? readFileSync(APP_HTML_PATH, 'utf8')
        : '<!doctype html><html><body><p>UI bundle missing. Run npm run build in ui/.</p></body></html>';
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: buildUiMeta(),
          },
        ],
      };
    }
    throw Object.assign(new Error(`Resource not found: ${params.uri}`), { rpcCode: -32002 });
  }

  if (method === 'tools/call') {
    try {
      const { text, structured } = await invokeTool(params.name, params.arguments || {});
      return {
        content: [{ type: 'text', text }],
        structuredContent: structured,
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error?.message || String(error) }],
      };
    }
  }

  throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async line => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } }) + '\n',
    );
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(req, 'id')) return;
  let reply;
  try {
    reply = { result: await dispatch(req) };
  } catch (err) {
    reply = { error: { code: err?.rpcCode || -32603, message: err?.message || String(err) } };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...reply }) + '\n');
});
