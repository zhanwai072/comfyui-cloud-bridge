# ComfyUI Cloud Bridge (`comfyui-cloud-bridge`) · v0.3.4

An Antigravity plugin that pairs a **zero-black-screen Control Deck side pane** (live GPU/VRAM telemetry, direct-to-cloud `aria2c` model downloader, **model-name → URL resolver**, **environment recipes** for 1-click node/model restoration, Google Drive light-asset workspace, queue controls, and error diagnostics) with **full-screen external browser ComfyUI** over **Cloudflare HTTP/2 Tunnel** — supporting **Google Colab, AutoDL, RunPod, Kaggle, or local LAN ComfyUI**.

## Standalone vs. Full-Auto Mode (No `colab-monitor` Required!)

| Mode | Requirements | What You Get |
| :--- | :--- | :--- |
| **Standalone Mode** | Any running ComfyUI URL (`127.0.0.1:8188`, AutoDL, RunPod, Kaggle, or included `cloud_scripts/colab_quickstart.ipynb`) | Paste the URL into **ComfyUI Control Deck** -> AI & side pane immediately provide VRAM/queue telemetry, direct cloud model downloads, recipe save/restore, workflow sync, missing-node checks, and error diagnosis. |
| **Full-Auto Colab Mode (Optional)** | Also install `colab-monitor` | AI can additionally provision Colab GPUs, run remote setup scripts, pull models, and shut down VMs automatically end-to-end. |

## Key Features (v0.3.4)

1. **Environment Recipes (`环境配方`) — Save Once, Restore on Any Fresh Instance**:
   - Analyzes any workflow JSON into a validated recipe (`comfyui-cloud-bridge/recipe@1`) containing custom node git repos, model download URLs (or `source: "drive"` flags), and the workflow JSON itself.
   - Saved **both locally** (`plugin_data/comfyui-cloud-bridge/recipes/`) **and in Google Drive** (`MyDrive/ComfyUI_Cloud_Assets/recipes/`).
   - Restore with **1 click** inside Control Deck (requires explicit confirmation before cloning/running third-party node repos with `install.py`; waits for all queued downloads to reach terminal states before allowing hot-restart!) or **before ComfyUI boots** via `start_comfyui_cloud.sh --recipe <name>`.
2. **Security-Hardened Public Tunnels, Loopback Binding & Token Handling**:
   - `start_comfyui_cloud.sh` and `colab_quickstart.ipynb` enable **HTTP Basic Auth by default** on public quick tunnels (reusing saved credentials across re-runs, and cleanly restarting `auth_proxy.py` whenever credentials change; opt out only with `--insecure-no-auth`).
   - ComfyUI binds to `127.0.0.1` by default (`--listen 127.0.0.1`) so platforms that expose port `8188` directly (e.g. AutoDL/RunPod) cannot bypass Basic Auth; pass `--listen 0.0.0.0` explicitly only when needed.
   - All relative paths are checked against traversal/symlinks via `ensure_within(...)`; URLs are validated and passed after `--`; `HF_TOKEN` / `CIVITAI_TOKEN` are strictly restricted to HTTPS requests matching exact trusted hostnames and stripped on cross-host redirects.
   - Downloads write to `.part` files and atomically rename only on exit code 0 + non-zero file size; zero-byte/`.part`/`.aria2` files are ignored.
3. **Direct-to-Cloud Model Downloader + Name-to-URL Resolver**:
   - Paste a direct HuggingFace / Civitai / ModelScope URL — cloud `aria2c` downloads straight to `ComfyUI/models/<subdir>/` (never touching your local PC) with live progress bars.
   - Only have the **model filename**? Click **「搜直链」** to automatically look it up across local download history, `ComfyUI-Manager`'s model list, and HuggingFace search — or hand it to AI to locate/upload private models.
4. **Official `ComfyUI-Manager` (`--enable-manager`) + Direct-to-Drive Outputs**:
   - `start_comfyui_cloud.sh` prefers the official `pip install -U --pre comfyui-manager` + `--enable-manager` (falling back to legacy `custom_nodes` clone on older ComfyUI) and auto-detects `--cpu` when no GPU is present.
   - Persistent Google Drive workspace:
     - `MyDrive/ComfyUI_Cloud_Assets/outputs` ← **ComfyUI default `--output-directory`** when Drive is mounted (all outputs persist automatically without `drive/` prefix; opt out with `--no-drive-outputs`)
     - `MyDrive/ComfyUI_Cloud_Assets/input` ↔ `ComfyUI/input/drive`
     - `MyDrive/ComfyUI_Cloud_Assets/loras` ↔ `ComfyUI/models/loras/drive`
     - `MyDrive/ComfyUI_Cloud_Assets/checkpoints` ↔ `ComfyUI/models/checkpoints/drive`
     - `MyDrive/ComfyUI_Cloud_Assets/workflows` ↔ `ComfyUI/user/default/workflows`
     - `MyDrive/ComfyUI_Cloud_Assets/recipes` ↔ environment recipes
5. **Automatic Post-Boot Keepalive, Crash Guard & Auto-Stop**:
   - In `colab_quickstart.ipynb`, **Cell 2 automatically enters `colab_keepalive.watch_comfyui(...)` in-kernel** right after printing `TUNNEL_URL / AUTH_USER / AUTH_PASS` (`AUTO_KEEPALIVE_AFTER_BOOT = True`, `AUTO_STOP_WHEN_IDLE = True`, `MAX_PROBE_FAILURES = 5`) — no separate Cell 3 click to forget! Colab will never reclaim the GPU mid-render, and will automatically call `google.colab.runtime.unassign()` once idle or if ComfyUI crashes.
   - `--restart-comfy` and `/cloud_bridge/restart` reload ComfyUI in-place **without changing your `trycloudflare.com` URL**.

## MCP Tools (`comfyui-cloud-bridge_bridge` · 12 User Tools + 1 App-Only Helper)

- `open_comfyui_bridge(url?, label?, provider?, drive_folder_url?, auth_user?, auth_pass?)` — Open/update Control Deck & probe live GPU/VRAM/helper/Drive status
- `comfyui_probe(url?)` — Live telemetry, helper status, and active downloads
- `comfyui_download_model(model_url, subdir, filename?, url?)` — Direct multi-threaded `aria2c` download on cloud disk
- `comfyui_resolve_models(names, url?)` — Look up download URLs from model filenames
- `comfyui_save_recipe` / `comfyui_list_recipes` / `comfyui_apply_recipe` — Environment recipe workflow (`confirm_install_nodes=true` required when installing third-party node repos)
- `comfyui_check_workflow` — Diff local workflow JSON against live `/object_info` (separating active, bypassed, and frontend-only `rgthree` nodes)
- `comfyui_upload_asset` / `comfyui_upload_workflow` — Upload refs/audio/video or sync workflow JSONs
- `comfyui_control` — Remote `interrupt`, `clear_queue`, `free_vram`
- `comfyui_recent_history` — Execution history, tracebacks, and output media URLs
- `app_save_endpoint` *(app-only UI helper)* — Internal state/action RPC used by the Control Deck panel

## Development

```bash
cd ui
npm install
npm run build
```
