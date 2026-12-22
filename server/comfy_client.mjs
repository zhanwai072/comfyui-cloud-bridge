// Zero-dependency ComfyUI REST API client for Node 20+ (v0.3.0).
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

export function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  let u = rawUrl.trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  try {
    const parsed = new URL(u);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function extractOrigin(rawUrl) {
  const norm = normalizeBaseUrl(rawUrl);
  if (!norm) return '';
  try {
    return new URL(norm).origin;
  } catch {
    return '';
  }
}

export function friendlyErrorMessage(err) {
  const raw = err?.message || String(err || '未知错误');
  if (/530|Error 1033|Cloudflare Tunnel error/i.test(raw)) {
    return '云端临时隧道已断开（HTTP 530 / 1033：旧实例可能已关机或空闲回收，请重开实例获取新链接）';
  }
  if (/502|Bad Gateway/i.test(raw)) {
    return '隧道在线，但云端 ComfyUI 正在启动/重启中（HTTP 502），请 10 秒后点「刷新」';
  }
  if (/fetch failed|ECONNRESET|ETIMEDOUT|timeout|socket|TLS|UND_ERR/i.test(raw)) {
    return '本地代理/网络 TLS 波动（已自动重试 5 次仍断开），请再点一次「刷新」重试';
  }
  return raw;
}

function buildHeaders(auth, extra = {}) {
  const headers = { ...extra };
  if (auth?.pass) {
    const user = auth.user || 'comfy';
    headers.Authorization = `Basic ${Buffer.from(`${user}:${auth.pass}`).toString('base64')}`;
  }
  return headers;
}

async function fetchWithRetry(url, init, attempts = 5) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

async function fetchJson(url, auth, timeoutMs = 12000, attempts = 5) {
  const res = await fetchWithRetry(
    url,
    {
      headers: buildHeaders(auth, { Accept: 'application/json' }),
      signal: AbortSignal.timeout(timeoutMs),
    },
    attempts,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 180)}` : ''}`);
  }
  return res.json();
}

export async function probeComfyUI(rawUrl, auth = {}) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) {
    return { reachable: false, baseUrl: '', error: 'URL 为空或格式无效' };
  }
  const t0 = Date.now();
  try {
    const [stats, queue, helper, downloads] = await Promise.all([
      fetchJson(`${baseUrl}/system_stats`, auth, 12000, 5),
      fetchJson(`${baseUrl}/queue`, auth, 10000, 3).catch(() => ({ queue_running: [], queue_pending: [] })),
      fetchJson(`${baseUrl}/cloud_bridge/status`, auth, 6000, 2).catch(() => null),
      fetchJson(`${baseUrl}/cloud_bridge/downloads`, auth, 6000, 2).catch(() => null),
    ]);
    const devices = Array.isArray(stats?.devices) ? stats.devices : [];
    const primaryGpu = devices.find(d => d.type === 'cuda' || d.type === 'mps') || devices[0] || null;
    const vramTotalGb = primaryGpu?.vram_total ? +(primaryGpu.vram_total / 1024 ** 3).toFixed(2) : null;
    const vramFreeGb = primaryGpu?.vram_free ? +(primaryGpu.vram_free / 1024 ** 3).toFixed(2) : null;
    const vramUsedGb =
      vramTotalGb !== null && vramFreeGb !== null ? +(vramTotalGb - vramFreeGb).toFixed(2) : null;

    return {
      reachable: true,
      baseUrl,
      latencyMs: Date.now() - t0,
      comfyVersion: stats?.system?.comfyui_version || stats?.system?.os || 'unknown',
      pytorchVersion: stats?.system?.pytorch_version || 'unknown',
      gpuName: primaryGpu?.name || 'Unknown GPU',
      vramTotalGb,
      vramUsedGb,
      vramFreeGb,
      queueRunning: Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0,
      queuePending: Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0,
      helper: helper?.ok ? helper : null,
      downloads: Array.isArray(downloads?.jobs) ? downloads.jobs : [],
    };
  } catch (err) {
    return {
      reachable: false,
      baseUrl,
      latencyMs: Date.now() - t0,
      error: friendlyErrorMessage(err),
      rawError: err?.message || String(err),
    };
  }
}

export async function downloadModelOnCloud(rawUrl, auth, { modelUrl, subdir = 'diffusion_models', filename = '' }) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const res = await fetchWithRetry(
    `${baseUrl}/cloud_bridge/download_model`,
    {
      method: 'POST',
      headers: buildHeaders(auth, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ url: modelUrl, subdir, filename }),
      signal: AbortSignal.timeout(15000),
    },
    4,
  );
  const text = await res.text().catch(() => '');
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (res.status === 404) {
    throw new Error(
      '当前云端 ComfyUI 尚未安装 ComfyUI-Cloud-Bridge-Helper 伴侣节点（使用新版 start_comfyui_cloud.sh 或 colab_quickstart.ipynb 启动会自动预装）',
    );
  }
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `云端拉模型失败 (HTTP ${res.status}): ${text.slice(0, 180)}`);
  }
  return data;
}

export async function fetchCloudDownloads(rawUrl, auth) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  return fetchJson(`${baseUrl}/cloud_bridge/downloads`, auth, 10000, 3);
}

export async function syncOutputsToDrive(rawUrl, auth) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const res = await fetchWithRetry(
    `${baseUrl}/cloud_bridge/sync_to_drive`,
    {
      method: 'POST',
      headers: buildHeaders(auth, { 'Content-Type': 'application/json' }),
      body: '{}',
      signal: AbortSignal.timeout(30000),
    },
    3,
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `同步到 Drive 失败 (HTTP ${res.status})`);
  }
  return data;
}

export async function resolveModelsOnCloud(rawUrl, auth, names) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const res = await fetchWithRetry(
    `${baseUrl}/cloud_bridge/resolve_models`,
    {
      method: 'POST',
      headers: buildHeaders(auth, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ names }),
      signal: AbortSignal.timeout(45000),
    },
    3,
  );
  if (res.status === 404) {
    throw new Error('当前云端伴侣版本过旧（需 v0.3.1+ 才支持 /cloud_bridge/resolve_models）');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `模型名检索失败 (HTTP ${res.status})`);
  }
  return data;
}

export async function listCloudWorkflows(rawUrl, auth) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  return fetchJson(`${baseUrl}/cloud_bridge/workflows`, auth, 10000, 3);
}

export async function buildCloudRecipe(rawUrl, auth, { workflow, workflowJson, name = '' }) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const res = await fetchWithRetry(
    `${baseUrl}/cloud_bridge/build_recipe`,
    {
      method: 'POST',
      headers: buildHeaders(auth, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ workflow, workflowJson, name }),
      signal: AbortSignal.timeout(60000),
    },
    2,
  );
  if (res.status === 404) {
    throw new Error('当前云端伴侣版本过旧（需 v0.3.1+ 才支持环境配方）');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `生成环境配方失败 (HTTP ${res.status})`);
  }
  return data;
}

export async function listCloudRecipes(rawUrl, auth) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  return fetchJson(`${baseUrl}/cloud_bridge/recipes`, auth, 10000, 3);
}

export async function applyCloudRecipe(rawUrl, auth, { recipe, recipeFile = '', includeOptional = false, confirmInstallNodes = false }) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const res = await fetchWithRetry(
    `${baseUrl}/cloud_bridge/apply_recipe`,
    {
      method: 'POST',
      headers: buildHeaders(auth, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        recipe,
        recipe_file: recipeFile,
        include_optional: includeOptional,
        confirm_install_nodes: confirmInstallNodes,
      }),
      signal: AbortSignal.timeout(20000),
    },
    2,
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `还原环境配方失败 (HTTP ${res.status})`);
  }
  return data;
}

export async function fetchRecipeStatus(rawUrl, auth) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  return fetchJson(`${baseUrl}/cloud_bridge/recipe_status`, auth, 10000, 3);
}

export async function restartCloudComfyUI(rawUrl, auth) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const res = await fetchWithRetry(
    `${baseUrl}/cloud_bridge/restart`,
    {
      method: 'POST',
      headers: buildHeaders(auth, { 'Content-Type': 'application/json' }),
      body: '{}',
      signal: AbortSignal.timeout(10000),
    },
    2,
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `热重启失败 (HTTP ${res.status})`);
  }
  return data;
}

const FRONTEND_ONLY_NODE_TYPES = new Set([
  'Note',
  'MarkdownNote',
  'Reroute',
  'PrimitiveNode',
  'Fast Bypasser (rgthree)',
  'Fast Groups Bypasser (rgthree)',
  'Fast Muter (rgthree)',
  'Fast Groups Muter (rgthree)',
  'Label (rgthree)',
  'Bookmark (rgthree)',
  'Context (rgthree)',
  'Display Any (rgthree)',
]);

export async function checkWorkflow(rawUrl, auth, workflowPath) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const raw = JSON.parse(readFileSync(workflowPath, 'utf8'));

  const nodeTypes = new Set();
  const bypassedNodeTypes = new Set();
  const frontendOnlyNodes = new Set();
  const modelFiles = new Map();

  if (Array.isArray(raw.nodes)) {
    for (const node of raw.nodes) {
      if (node?.type && typeof node.type === 'string') {
        if (FRONTEND_ONLY_NODE_TYPES.has(node.type)) {
          frontendOnlyNodes.add(node.type);
        } else if (node.mode === 4 || node.mode === 2) {
          bypassedNodeTypes.add(node.type);
        } else {
          nodeTypes.add(node.type);
        }
      }
      if (Array.isArray(node?.properties?.models)) {
        for (const m of node.properties.models) {
          if (m?.name) {
            modelFiles.set(m.name, {
              name: m.name,
              directory: m.directory || '',
              url: m.url || '',
            });
          }
        }
      }
      if (Array.isArray(node?.widgets_values)) {
        for (const v of node.widgets_values) {
          if (typeof v === 'string' && /\.(safetensors|gguf|ckpt|pt|pth|bin|onnx)$/i.test(v)) {
            if (!modelFiles.has(v)) {
              modelFiles.set(v, { name: v, directory: '', url: '' });
            }
          }
        }
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const entry of Object.values(raw)) {
      if (entry?.class_type) nodeTypes.add(entry.class_type);
      if (entry?.inputs && typeof entry.inputs === 'object') {
        for (const v of Object.values(entry.inputs)) {
          if (typeof v === 'string' && /\.(safetensors|gguf|ckpt|pt|pth|bin|onnx)$/i.test(v)) {
            if (!modelFiles.has(v)) modelFiles.set(v, { name: v, directory: '', url: '' });
          }
        }
      }
    }
  }

  const objInfo = await fetchJson(`${baseUrl}/object_info`, auth, 20000, 4);
  const installed = new Set(Object.keys(objInfo || {}));
  const missingNodes = [...nodeTypes].filter(t => !installed.has(t)).sort();
  const missingBypassedNodes = [...bypassedNodeTypes].filter(t => !installed.has(t)).sort();
  const presentCount = nodeTypes.size - missingNodes.length;

  return {
    workflowPath,
    baseUrl,
    totalNodeTypes: nodeTypes.size,
    presentCount,
    missingNodes,
    missingBypassedNodes,
    frontendOnlyNodes: [...frontendOnlyNodes].sort(),
    referencedModels: [...modelFiles.values()],
  };
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export async function uploadAsset(rawUrl, auth, filePath, opts = {}) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const buf = readFileSync(filePath);
  const name = basename(filePath);
  const ext = extname(name).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';

  const form = new FormData();
  form.append('image', new Blob([buf], { type: mime }), name);
  form.append('type', 'input');
  form.append('overwrite', opts.overwrite === false ? 'false' : 'true');
  if (opts.subfolder) form.append('subfolder', String(opts.subfolder));

  const res = await fetchWithRetry(
    `${baseUrl}/upload/image`,
    {
      method: 'POST',
      headers: buildHeaders(auth),
      body: form,
      signal: AbortSignal.timeout(30000),
    },
    4,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Upload failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  return {
    baseUrl,
    localPath: filePath,
    bytes: buf.length,
    remoteName: data.name || name,
    subfolder: data.subfolder || '',
    type: data.type || 'input',
  };
}

export async function uploadWorkflow(rawUrl, auth, workflowPath, remoteName = '') {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const text = readFileSync(workflowPath, 'utf8');
  JSON.parse(text);
  const rawName = (remoteName || basename(workflowPath)).trim();
  const cleanName = rawName.endsWith('.json') ? rawName : `${rawName}.json`;
  const encodedPath = encodeURIComponent(`workflows/${cleanName}`);

  const res = await fetchWithRetry(
    `${baseUrl}/api/userdata/${encodedPath}?overwrite=true`,
    {
      method: 'POST',
      headers: buildHeaders(auth, { 'Content-Type': 'application/json' }),
      body: text,
      signal: AbortSignal.timeout(20000),
    },
    4,
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Upload workflow failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }
  return {
    baseUrl,
    localPath: workflowPath,
    remotePath: `workflows/${cleanName}`,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

export async function controlComfyUI(rawUrl, auth, action) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');

  let path = '';
  let body = null;
  if (action === 'interrupt') {
    path = '/interrupt';
  } else if (action === 'clear_queue') {
    path = '/queue';
    body = JSON.stringify({ clear: true });
  } else if (action === 'free_vram') {
    path = '/free';
    body = JSON.stringify({ unload_models: true, free_memory: true });
  } else {
    throw new Error(`Unsupported control action: ${action}`);
  }

  const res = await fetchWithRetry(
    `${baseUrl}${path}`,
    {
      method: 'POST',
      headers: buildHeaders(auth, body ? { 'Content-Type': 'application/json' } : {}),
      body: body || undefined,
      signal: AbortSignal.timeout(15000),
    },
    4,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Control '${action}' failed (HTTP ${res.status}): ${text.slice(0, 180)}`);
  }
  return { baseUrl, action, ok: true };
}

export async function fetchRecentHistory(rawUrl, auth, limit = 8) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new Error('请先提供有效的 ComfyUI URL');
  const maxItems = Math.max(1, Math.min(25, Number(limit) || 8));
  let hist;
  try {
    hist = await fetchJson(`${baseUrl}/history?max_items=${maxItems}`, auth, 15000, 4);
  } catch {
    hist = await fetchJson(`${baseUrl}/history`, auth, 15000, 4);
  }

  const entries = Object.entries(hist || {}).slice(-maxItems).reverse();
  const runs = entries.map(([promptId, item]) => {
    const statusObj = item?.status || {};
    const messages = Array.isArray(statusObj.messages) ? statusObj.messages : [];
    const errors = [];
    for (const msg of messages) {
      if (Array.isArray(msg) && msg[0] === 'execution_error' && msg[1]) {
        const e = msg[1];
        errors.push({
          nodeId: e.node_id,
          nodeType: e.node_type,
          exceptionType: e.exception_type,
          message: String(e.exception_message || '').slice(0, 600),
        });
      }
    }
    const outputs = [];
    for (const [nodeId, out] of Object.entries(item?.outputs || {})) {
      for (const bucket of ['videos', 'gifs', 'images', 'audio']) {
        if (!Array.isArray(out?.[bucket])) continue;
        for (const f of out[bucket]) {
          if (!f?.filename) continue;
          const q = new URLSearchParams({
            filename: f.filename,
            subfolder: f.subfolder || '',
            type: f.type || 'output',
          });
          outputs.push({
            nodeId,
            kind: bucket,
            filename: f.filename,
            subfolder: f.subfolder || '',
            viewUrl: `${baseUrl}/view?${q.toString()}`,
          });
        }
      }
    }
    return {
      promptId,
      status: statusObj.status_str || (errors.length ? 'error' : 'unknown'),
      completed: Boolean(statusObj.completed),
      errors,
      outputs,
    };
  });

  return { baseUrl, count: runs.length, runs };
}
