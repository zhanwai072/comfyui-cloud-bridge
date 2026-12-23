---
name: comfyui-cloud-bridge
description: Launch cloud ComfyUI on any GPU backend (standalone via colab_quickstart.ipynb/AutoDL/RunPod/Kaggle/LAN, or full-auto Colab via colab-monitor), expose port 8188 via authenticated Cloudflare HTTP/2 Tunnel, manage live GPU/VRAM/queue/downloads/recipes/outputs in Antigravity's Control Deck side pane while opening the full-screen canvas in the external browser, sync workflows/assets, and diagnose errors interactively.
---

# ComfyUI Cloud Bridge (v0.3.4)

Pair **Antigravity's Control Deck side pane** (live GPU/VRAM telemetry, direct-to-cloud `aria2c` model downloads, filename-to-URL resolver, environment recipes, Google Drive light-asset workspace, queue controls, and error feed) with **full-screen external browser ComfyUI**.

## Prerequisites & Modes

- **Standalone Mode (No `colab-monitor` required)**: Users without `colab-monitor` can open `cloud_scripts/colab_quickstart.ipynb` in Google Colab (mounts Google Drive light assets, installs official `comfyui-manager` with `--enable-manager`, enables HTTP Basic Auth by default, launches Cloudflare HTTP/2 tunnel, and runs anti-idle keepalive) OR bring any AutoDL / RunPod / Kaggle / LAN ComfyUI URL and paste it (with optional `AUTH_USER` / `AUTH_PASS`) into `ComfyUI Control Deck`.
- **Full-Auto Colab Mode (Optional)**: If `colab-monitor` is installed, reuse it (`get_colab_status`, `create_colab_runtime`, `run_colab_shell`, `colab_upload_file`, `colab_download_file`, `stop_colab_runtime`). Do not implement custom Colab OAuth.
- **Security & Cost-Safety Defaults (v0.3.4)**: Public quick tunnels (`trycloudflare.com`) enable **HTTP Basic Auth by default** (reusing saved credentials on re-run and restarting `auth_proxy.py` when credentials change; opt out only with `--insecure-no-auth`) and bind ComfyUI to `127.0.0.1` (`--listen 127.0.0.1`) so exposed platform ports (AutoDL/RunPod 8188) cannot bypass auth. When Drive is mounted, ComfyUI defaults to `--output-directory $DRIVE_ROOT/outputs` so renders persist directly to Drive. Installing missing third-party node repositories through `comfyui_apply_recipe` requires explicit `confirm_install_nodes=true`.

## End-to-End Cloud Launch SOP (Colab)

1. **Provision or reuse GPU** via `colab-monitor` (optional) — always call `get_colab_status` first.
2. **Upload bootstrap scripts** (`${PLUGIN_ROOT}/cloud_scripts/`) to `/content/comfy_bridge/`.
3. **Start ComfyUI + Authenticated Cloudflare HTTP/2 Tunnel** (detached via `setsid`):
   ```bash
   bash /content/comfy_bridge/start_comfyui_cloud.sh \
     --comfy-dir /content/ComfyUI \
     --port 8188 \
     --drive-root /content/drive/MyDrive/ComfyUI_Cloud_Assets \
     --recipe my_workflow_recipe
   ```
   - Prints `TUNNEL_URL`, `AUTH_USER`, and `AUTH_PASS`.
   - Pass `--restart-comfy` after installing extra custom nodes to reload only ComfyUI while keeping the tunnel URL intact.
   - Pass `--no-manager` to skip `ComfyUI-Manager`, `--no-drive-outputs` to keep outputs on local disk (otherwise `--output-directory $DRIVE_ROOT/outputs` is enabled automatically when Drive is mounted), `--listen 0.0.0.0` only when you intentionally need external port binding, and `--cpu` auto-applies when no NVIDIA GPU is detected.
4. **Prevent Colab Idle VM Reclamation & Crash Credit Burn (Mandatory!)**:
   - **Notebook Mode**: `colab_quickstart.ipynb` Cell 2 now **automatically enters `colab_keepalive.watch_comfyui(...)` in-kernel** right after printing `TUNNEL_URL / AUTH_PASS` (`AUTO_KEEPALIVE_AFTER_BOOT=True`, `AUTO_STOP_WHEN_IDLE=True`, `MAX_PROBE_FAILURES=5`) — do NOT tell the user to remember a separate Cell 3 click.
   - **Full-Auto `colab-monitor` Mode**: NEVER leave the Colab Jupyter kernel `idle` for >15–20 minutes while running `setsid` background batch renders! Either run batch scripts in the foreground kernel cell or keep `watch_comfyui(...)` / periodic kernel heartbeats active while ComfyUI jobs are running.
5. **Open Control Deck & External Canvas**:
   - Call `comfyui-cloud-bridge_bridge.open_comfyui_bridge(url="https://xxxx.trycloudflare.com", label="Colab A100 · ComfyUI", provider="colab", auth_user="comfy", auth_pass="<AUTH_PASS>", drive_folder_url="https://drive.google.com/drive/folders/...")`.
   - Open the full-screen canvas in the external browser via **↗ 在外部浏览器全屏打开画布**.
6. **Co-create, Save Recipes & Troubleshoot**:
   - Check missing nodes before running: `comfyui_check_workflow(workflow_path="...")`.
   - Save reusable workflow environment recipes (local + Drive): `comfyui_save_recipe`.
   - Restore missing nodes/models on a fresh instance (after user confirmation): `comfyui_apply_recipe(..., confirm_install_nodes=true)`.

## Tools Reference (`comfyui-cloud-bridge_bridge` · 12 User Tools + 1 App-Only Helper)

- `open_comfyui_bridge(url?, label?, provider?, drive_folder_url?, auth_user?, auth_pass?)`: Open/update the Control Deck side-pane and probe live GPU/VRAM/queue/helper/history state.
- `comfyui_probe(url?)`: Fetch `/system_stats`, `/queue`, helper/Drive status, and active downloads.
- `comfyui_download_model(model_url, subdir, filename?, url?)`: Start a multi-threaded `aria2c` download directly onto cloud `ComfyUI/models/<subdir>/` (atomic `.part` -> target rename, strict hostname token checks).
- `comfyui_resolve_models(names, url?)`: Resolve one or more model filenames (when only the name is known) via download history, `ComfyUI-Manager` model list, and HuggingFace search.
- `comfyui_check_workflow(workflow_path, url?)`: Diff a local workflow JSON against live `/object_info` (separating active, bypassed, and frontend-only `rgthree` nodes) and list referenced models.
- `comfyui_upload_asset(file_path, subfolder?, overwrite?, url?)`: Upload a local image, audio, or video reference file into remote `input/`.
- `comfyui_upload_workflow(workflow_path, remote_name?, url?)`: Sync a local UI workflow `.json` directly into remote `Workflows` sidebar (`/api/userdata/workflows/`).
- `comfyui_save_recipe(workflow?, workflow_path?, name?, url?)`: Build a validated environment recipe (node repos + model URLs/Drive flags + workflow JSON) and save locally and to Drive (when mounted).
- `comfyui_list_recipes(url?)`: List saved environment recipes from local storage and Google Drive.
- `comfyui_apply_recipe(recipe_file, include_optional?, confirm_install_nodes?, url?)`: Restore missing nodes and models from a saved recipe (requires `confirm_install_nodes=true` to install third-party node repos).
- `comfyui_control(action, url?)`: Send `interrupt`, `clear_queue`, or `free_vram` directly to ComfyUI.
- `comfyui_recent_history(limit?, url?)`: Fetch recent job statuses, execution error tracebacks, and output media URLs.
- `app_save_endpoint(...)` *(app-only UI helper, `visibility: ["app"]`)*: Internal RPC used by Control Deck for state load/save/remove, Drive shortcut/sync, workflow listing, download/recipe polling, and in-place restart.
