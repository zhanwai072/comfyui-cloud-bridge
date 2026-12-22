#!/usr/bin/env bash
# Universal cloud GPU bootstrapper: ComfyUI + ComfyUI-Manager + Cloud-Bridge-Helper + Google Drive light assets
# + environment recipe restore + Cloudflare HTTP/2 Tunnel. Works on Colab / Kaggle / AutoDL / RunPod.
#
#  - ComfyUI & cloudflared run detached via setsid so local network hiccups never kill the server.
#  - ComfyUI-Manager: prefers the official pip package + --enable-manager (new ComfyUI), falls back to git clone.
#  - Google Drive (if mounted) is linked as persistent light-asset storage:
#      input/drive, models/loras/drive, models/checkpoints/drive, user/default/workflows, recipes/
#      and ComfyUI --output-directory defaults directly to $DRIVE_ROOT/outputs (opt out with --no-drive-outputs).
#  - ComfyUI listens on 127.0.0.1 by default so exposed platform ports (AutoDL/RunPod 8188) cannot bypass Basic Auth.
#  - --recipe NAME_OR_PATH (repeatable) restores all missing nodes & models BEFORE ComfyUI starts.
#  - --restart-comfy reloads ComfyUI only, keeping the same trycloudflare.com URL.
set -euo pipefail

COMFY_DIR="/content/ComfyUI"
WORK_DIR="/content/comfy_bridge"
LISTEN_HOST="127.0.0.1"
PORT="8188"
MODELS_JSON=""
CUSTOM_NODES=""
DRIVE_ROOT=""
DRIVE_OUTPUTS="1"
INSTALL_MANAGER="1"
AUTH_USER="comfy"
AUTH_PASS=""
AUTH_PASS_EXPLICIT="0"
ALLOW_INSECURE_NO_AUTH="0"
EXTRA_ARGS=""
RESTART_COMFY="0"
RECIPES=()
RECIPE_OPTIONAL="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --comfy-dir)        COMFY_DIR="$2"; shift 2 ;;
    --work-dir)         WORK_DIR="$2"; shift 2 ;;
    --listen)           LISTEN_HOST="$2"; shift 2 ;;
    --port)             PORT="$2"; shift 2 ;;
    --models-json)      MODELS_JSON="$2"; shift 2 ;;
    --nodes)            CUSTOM_NODES="$2"; shift 2 ;;
    --drive-root)       DRIVE_ROOT="$2"; shift 2 ;;
    --drive-outputs)    DRIVE_OUTPUTS="1"; shift 1 ;;
    --no-drive-outputs|--local-outputs) DRIVE_OUTPUTS="0"; shift 1 ;;
    --no-manager)       INSTALL_MANAGER="0"; shift 1 ;;
    --recipe)           RECIPES+=("$2"); shift 2 ;;
    --recipe-optional)  RECIPE_OPTIONAL="1"; shift 1 ;;
    --auth-user)        AUTH_USER="$2"; shift 2 ;;
    --auth-pass)        AUTH_PASS="$2"; AUTH_PASS_EXPLICIT="1"; shift 2 ;;
    --insecure-no-auth) ALLOW_INSECURE_NO_AUTH="1"; shift 1 ;;
    --extra-args)       EXTRA_ARGS="$2"; shift 2 ;;
    --restart-comfy)    RESTART_COMFY="1"; shift 1 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

mkdir -p "$WORK_DIR"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

filtered_pip_install() {
  local req="$1"
  [[ -f "$req" ]] || return 0
  grep -viE '^\s*(torch|torchvision|torchaudio)\s*([=<>!~ ;]|$)' "$req" > "$WORK_DIR/_req.txt" || true
  pip install -q -r "$WORK_DIR/_req.txt" || true
}

echo "[1/7] Checking system tools (aria2c, cloudflared)..."
command -v aria2c >/dev/null 2>&1 || (apt-get -qq update && apt-get -qq install -y aria2 >/dev/null)
if ! command -v cloudflared >/dev/null 2>&1; then
  curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared
  chmod +x /usr/local/bin/cloudflared
fi

echo "[2/7] Setting up ComfyUI in $COMFY_DIR (preserving native PyTorch/CUDA)..."
[[ -d "$COMFY_DIR/.git" ]] || git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git "$COMFY_DIR"
[[ "$RESTART_COMFY" == "1" ]] || filtered_pip_install "$COMFY_DIR/requirements.txt"
mkdir -p "$COMFY_DIR/custom_nodes"

echo "[3/7] Installing ComfyUI-Manager, Cloud-Bridge-Helper and extra nodes..."
MANAGER_FLAG=""
if [[ "$INSTALL_MANAGER" == "1" ]]; then
  if grep -q "enable-manager" "$COMFY_DIR/comfy/cli_args.py" 2>/dev/null && pip install -q -U --pre comfyui-manager; then
    MANAGER_FLAG="--enable-manager"
    # The pip package replaces the legacy clone; disable it to avoid double-loading
    if [[ -d "$COMFY_DIR/custom_nodes/ComfyUI-Manager" ]]; then
      rm -rf "$COMFY_DIR/custom_nodes/ComfyUI-Manager.disabled"
      mv "$COMFY_DIR/custom_nodes/ComfyUI-Manager" "$COMFY_DIR/custom_nodes/ComfyUI-Manager.disabled"
    fi
    echo "  - ComfyUI-Manager: official pip package (--enable-manager)"
  else
    MGR_DIR="$COMFY_DIR/custom_nodes/ComfyUI-Manager"
    [[ -d "$MGR_DIR" ]] || git clone --depth 1 https://github.com/Comfy-Org/ComfyUI-Manager.git "$MGR_DIR"
    filtered_pip_install "$MGR_DIR/requirements.txt"
    echo "  - ComfyUI-Manager: legacy custom_nodes clone"
  fi
fi

if [[ -f "$SCRIPT_DIR/bridge_helper/__init__.py" ]]; then
  HELPER_DIR="$COMFY_DIR/custom_nodes/ComfyUI-Cloud-Bridge-Helper"
  mkdir -p "$HELPER_DIR"
  cp -f "$SCRIPT_DIR/bridge_helper/__init__.py" "$SCRIPT_DIR/bridge_helper/recipe_core.py" "$HELPER_DIR/"
  echo "  - ComfyUI-Cloud-Bridge-Helper installed"
fi

if [[ -n "$CUSTOM_NODES" ]]; then
  IFS=',' read -ra NODE_URLS <<< "$CUSTOM_NODES"
  for url in "${NODE_URLS[@]}"; do
    url="$(echo "$url" | xargs)"
    [[ -z "$url" ]] && continue
    target="$COMFY_DIR/custom_nodes/$(basename "$url" .git)"
    [[ -d "$target" ]] || git clone --depth 1 "$url" "$target"
    filtered_pip_install "$target/requirements.txt"
  done
fi

echo "[4/7] Linking Google Drive light assets..."
if [[ -z "$DRIVE_ROOT" && -d "/content/drive/MyDrive" ]]; then
  DRIVE_ROOT="/content/drive/MyDrive/ComfyUI_Cloud_Assets"
fi
OUTPUT_DIR_ARGS=()
DRIVE_OUTPUTS_MODE="local"
if [[ -n "$DRIVE_ROOT" && -d "$(dirname "$DRIVE_ROOT")" ]]; then
  mkdir -p "$DRIVE_ROOT"/{input,loras,checkpoints,workflows,outputs,recipes}
  mkdir -p "$COMFY_DIR/input" "$COMFY_DIR/models/loras" "$COMFY_DIR/models/checkpoints" "$COMFY_DIR/user/default"
  ln -sfn "$DRIVE_ROOT/input" "$COMFY_DIR/input/drive"
  ln -sfn "$DRIVE_ROOT/loras" "$COMFY_DIR/models/loras/drive"
  ln -sfn "$DRIVE_ROOT/checkpoints" "$COMFY_DIR/models/checkpoints/drive"
  if [[ ! -L "$COMFY_DIR/user/default/workflows" ]]; then
    if [[ -d "$COMFY_DIR/user/default/workflows" ]]; then
      cp -rn "$COMFY_DIR/user/default/workflows/." "$DRIVE_ROOT/workflows/" 2>/dev/null || true
      rm -rf "$COMFY_DIR/user/default/workflows"
    fi
    ln -sfn "$DRIVE_ROOT/workflows" "$COMFY_DIR/user/default/workflows"
  fi
  if [[ "$DRIVE_OUTPUTS" == "1" ]]; then
    OUTPUT_DIR_ARGS=(--output-directory "$DRIVE_ROOT/outputs")
    DRIVE_OUTPUTS_MODE="direct"
    echo "  - Outputs: writing directly to Google Drive ($DRIVE_ROOT/outputs)"
  else
    mkdir -p "$COMFY_DIR/output"
    ln -sfn "$DRIVE_ROOT/outputs" "$COMFY_DIR/output/drive"
    DRIVE_OUTPUTS_MODE="symlink"
    echo "  - Outputs: local disk (prefix 'drive/' or click Control Deck sync to save to Drive)"
  fi
  export COMFY_BRIDGE_DRIVE_ROOT="$DRIVE_ROOT"
  echo "  - Drive root: $DRIVE_ROOT (input / loras / checkpoints / workflows / outputs / recipes)"
else
  echo "  - Google Drive not mounted, skipping."
fi

echo "[5/7] Models & recipes..."
if [[ -n "$MODELS_JSON" && -f "$MODELS_JSON" ]]; then
  python3 "$SCRIPT_DIR/download_models.py" --manifest "$MODELS_JSON" --comfy-dir "$COMFY_DIR"
fi
if [[ ${#RECIPES[@]} -gt 0 ]]; then
  OPT_FLAG=""
  [[ "$RECIPE_OPTIONAL" == "1" ]] && OPT_FLAG="--include-optional"
  python3 "$SCRIPT_DIR/apply_recipe.py" --comfy-dir "$COMFY_DIR" \
    --drive-recipes "${DRIVE_ROOT:+$DRIVE_ROOT/recipes}" $OPT_FLAG "${RECIPES[@]}" || echo "[WARN] 部分配方项未能自动还原（见上方日志），可在 Control Deck 中补全。"
fi

echo "[6/7] Starting ComfyUI on port $PORT..."
if [[ "$RESTART_COMFY" == "1" ]]; then
  if [[ -f "$WORK_DIR/comfyui.pid" ]] && kill -0 "$(cat "$WORK_DIR/comfyui.pid")" 2>/dev/null; then
    kill "$(cat "$WORK_DIR/comfyui.pid")" 2>/dev/null || true
    sleep 2
  fi
  for p in $(pgrep -f '^python3.*ComfyUI/main\.py' 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
  sleep 1
fi

CPU_FLAG=""
if ! command -v nvidia-smi >/dev/null 2>&1 || ! nvidia-smi >/dev/null 2>&1; then
  CPU_FLAG="--cpu"
  echo "  - No NVIDIA GPU detected; launching with --cpu"
fi

if [[ "$LISTEN_HOST" != "127.0.0.1" && "$LISTEN_HOST" != "localhost" && "$ALLOW_INSECURE_NO_AUTH" != "1" ]]; then
  echo "[WARN] --listen $LISTEN_HOST binds ComfyUI beyond loopback; if your cloud host exposes port $PORT publicly, it bypasses Basic Auth!" >&2
fi

if [[ -f "$WORK_DIR/comfyui.pid" ]] && kill -0 "$(cat "$WORK_DIR/comfyui.pid")" 2>/dev/null; then
  echo "  - ComfyUI already running (PID $(cat "$WORK_DIR/comfyui.pid"))"
else
  setsid python3 -u "$COMFY_DIR/main.py" $CPU_FLAG $MANAGER_FLAG \
    "${OUTPUT_DIR_ARGS[@]}" \
    --listen "$LISTEN_HOST" --port "$PORT" --enable-cors-header "*" \
    $EXTRA_ARGS >> "$WORK_DIR/comfyui.log" 2>&1 < /dev/null &
  echo $! > "$WORK_DIR/comfyui.pid"
fi

READY=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${PORT}/system_stats" >/dev/null 2>&1; then READY=1; break; fi
  sleep 2
done
if [[ "$READY" != "1" ]]; then
  echo "[ERROR] ComfyUI failed to become ready. Tail of comfyui.log:" >&2
  tail -n 30 "$WORK_DIR/comfyui.log" >&2 || true
  exit 1
fi
echo "  - ComfyUI is live on http://127.0.0.1:${PORT}"

# Enforce Basic Auth on public quick tunnels by default (opt out only with --insecure-no-auth)
if [[ "$ALLOW_INSECURE_NO_AUTH" == "1" ]]; then
  AUTH_PASS=""
elif [[ -z "$AUTH_PASS" ]]; then
  if [[ -f "$WORK_DIR/auth_pass.txt" && -s "$WORK_DIR/auth_pass.txt" ]]; then
    AUTH_PASS="$(tr -d '[:space:]' < "$WORK_DIR/auth_pass.txt")"
    echo "[SEC] Reusing existing Basic Auth password from $WORK_DIR/auth_pass.txt"
  else
    AUTH_PASS="$(python3 -c 'import secrets; print(secrets.token_urlsafe(12))')"
    (umask 077 && printf '%s\n' "$AUTH_PASS" > "$WORK_DIR/auth_pass.txt")
    echo "[SEC] Auto-generated Basic Auth password for public tunnel (saved in $WORK_DIR/auth_pass.txt)"
  fi
elif [[ "$AUTH_PASS_EXPLICIT" == "1" ]]; then
  (umask 077 && printf '%s\n' "$AUTH_PASS" > "$WORK_DIR/auth_pass.txt")
fi

stop_auth_proxy() {
  if [[ -f "$WORK_DIR/auth_proxy.pid" ]]; then
    local old_pid
    old_pid="$(cat "$WORK_DIR/auth_proxy.pid" 2>/dev/null || true)"
    if [[ -n "$old_pid" ]] && kill -0 "$old_pid" 2>/dev/null; then
      kill "$old_pid" 2>/dev/null || true
      for _ in $(seq 1 15); do
        kill -0 "$old_pid" 2>/dev/null || break
        sleep 0.2
      done
      kill -9 "$old_pid" 2>/dev/null || true
    fi
    rm -f "$WORK_DIR/auth_proxy.pid" "$WORK_DIR/auth_proxy.hash"
  fi
}

TUNNEL_TARGET_PORT="$PORT"
if [[ -n "$AUTH_PASS" ]]; then
  PROXY_PORT=$((PORT + 1))
  AUTH_HASH="$(python3 -c 'import hashlib, sys; print(hashlib.sha256("\0".join(sys.argv[1:]).encode()).hexdigest())' "$AUTH_USER" "$AUTH_PASS" "$PROXY_PORT" "$PORT")"
  PREV_HASH=""
  [[ -f "$WORK_DIR/auth_proxy.hash" ]] && PREV_HASH="$(tr -d '[:space:]' < "$WORK_DIR/auth_proxy.hash")"

  PROXY_ALIVE=0
  if [[ -f "$WORK_DIR/auth_proxy.pid" ]] && kill -0 "$(cat "$WORK_DIR/auth_proxy.pid")" 2>/dev/null; then
    PROXY_ALIVE=1
  fi

  if [[ "$PROXY_ALIVE" == "1" && "$PREV_HASH" != "$AUTH_HASH" ]]; then
    echo "[SEC] Auth credentials changed; restarting Basic Auth proxy with new credentials..."
    stop_auth_proxy
    PROXY_ALIVE=0
  fi

  if [[ "$PROXY_ALIVE" != "1" ]]; then
    setsid python3 -u "$SCRIPT_DIR/auth_proxy.py" --listen-port "$PROXY_PORT" --target-port "$PORT" \
      --user "$AUTH_USER" --password "$AUTH_PASS" > "$WORK_DIR/auth_proxy.log" 2>&1 < /dev/null &
    echo $! > "$WORK_DIR/auth_proxy.pid"
    (umask 077 && printf '%s\n' "$AUTH_HASH" > "$WORK_DIR/auth_proxy.hash")
    sleep 1
    if ! kill -0 "$(cat "$WORK_DIR/auth_proxy.pid")" 2>/dev/null; then
      echo "[ERROR] Basic Auth proxy failed to start. Tail of auth_proxy.log:" >&2
      tail -n 20 "$WORK_DIR/auth_proxy.log" >&2 || true
      exit 1
    fi
  fi
  TUNNEL_TARGET_PORT="$PROXY_PORT"
else
  stop_auth_proxy
  echo "[WARN] --insecure-no-auth enabled: public tunnel has NO authentication!" >&2
fi

echo "[7/7] Cloudflare HTTP/2 Tunnel..."
TUNNEL_URL=""
PREV_TUNNEL_PORT=""
[[ -f "$WORK_DIR/tunnel_target_port.txt" ]] && PREV_TUNNEL_PORT="$(tr -d '[:space:]' < "$WORK_DIR/tunnel_target_port.txt")"
if [[ -f "$WORK_DIR/cloudflared.pid" ]] && kill -0 "$(cat "$WORK_DIR/cloudflared.pid")" 2>/dev/null && [[ -f "$WORK_DIR/tunnel_url.txt" ]] && [[ "$PREV_TUNNEL_PORT" == "$TUNNEL_TARGET_PORT" ]]; then
  TUNNEL_URL="$(tr -d '[:space:]' < "$WORK_DIR/tunnel_url.txt")"
  echo "  - Reusing active tunnel: $TUNNEL_URL"
else
  if [[ -f "$WORK_DIR/cloudflared.pid" ]] && kill -0 "$(cat "$WORK_DIR/cloudflared.pid")" 2>/dev/null; then
    kill "$(cat "$WORK_DIR/cloudflared.pid")" 2>/dev/null || true
    sleep 1
  fi
  rm -f "$WORK_DIR/cloudflared.log" "$WORK_DIR/tunnel_url.txt" "$WORK_DIR/tunnel_target_port.txt"
  setsid cloudflared tunnel --url "http://127.0.0.1:${TUNNEL_TARGET_PORT}" --protocol http2 --no-autoupdate \
    > "$WORK_DIR/cloudflared.log" 2>&1 < /dev/null &
  echo $! > "$WORK_DIR/cloudflared.pid"
  for _ in $(seq 1 30); do
    TUNNEL_URL="$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$WORK_DIR/cloudflared.log" | head -n 1 || true)"
    [[ -n "$TUNNEL_URL" ]] && break
    sleep 1
  done
  if [[ -z "$TUNNEL_URL" ]]; then
    echo "[ERROR] Failed to extract trycloudflare.com URL:" >&2
    tail -n 25 "$WORK_DIR/cloudflared.log" >&2 || true
    exit 1
  fi
  echo "$TUNNEL_URL" > "$WORK_DIR/tunnel_url.txt"
  echo "$TUNNEL_TARGET_PORT" > "$WORK_DIR/tunnel_target_port.txt"
fi

echo ""
echo "=========================================="
echo "COMFYUI_READY=true"
echo "TUNNEL_URL=$TUNNEL_URL"
echo "LISTEN_HOST=$LISTEN_HOST"
echo "MANAGER_MODE=${MANAGER_FLAG:-legacy-or-none}"
echo "DRIVE_ROOT=${DRIVE_ROOT:-none}"
echo "DRIVE_OUTPUTS_MODE=$DRIVE_OUTPUTS_MODE"
echo "AUTH_ENABLED=$([[ -n "$AUTH_PASS" ]] && echo true || echo false)"
if [[ -n "$AUTH_PASS" ]]; then
  echo "AUTH_USER=$AUTH_USER"
  echo "AUTH_PASS=$AUTH_PASS"
fi
echo "COMFY_LOG=$WORK_DIR/comfyui.log"
echo "=========================================="
