# ComfyUI Cloud Bridge 使用纪律 (v0.3.4)

1. **独立可用，按需复用 `colab-monitor`**：本插件 100% 独立可用（支持任意本地、局域网、AutoDL、RunPod、Kaggle 或通过 `cloud_scripts/colab_quickstart.ipynb` 独立启动的 Colab 实例）。若用户同时安装了 `colab-monitor` 且选择全自动 Colab 模式，直接复用其 MCP 工具，绝不另写 Colab 认证逻辑。
2. **默认公网隧道认证与安全确认**：
   - `start_comfyui_cloud.sh` 与 `colab_quickstart.ipynb` 暴露 `trycloudflare.com` 公网隧道时**默认强制开启 HTTP Basic Auth** 且 ComfyUI 默认仅监听 `127.0.0.1`（防止 AutoDL/RunPod 8188 端口直通绕过密码）；重跑启动单元会自动复用旧密码或按新密码重启认证代理，仅在明确传入 `--insecure-no-auth` 时才关闭认证。
   - 通过 HTTP 或 `comfyui_apply_recipe` 安装第三方节点仓库（可能执行仓库内 `install.py`）必须征得用户明确确认并传 `confirm_install_nodes: true`。
3. **动静分离与环境配方**：
   - 轻资产（参考图/音频、小体积 LoRA、私有画风底座 `checkpoints/drive`、工作流 JSON、环境配方 `recipes/`）与**默认直写成品**（挂载 Drive 时默认传 `--output-directory $DRIVE_ROOT/outputs`，可用 `--no-drive-outputs` 关闭）持久化在 Google Drive 或本地；
   - 大底座模型（视频模型、Text Encoder、VAE）统一通过 `download_models.py`、`comfyui_download_model` 或环境配方在云端临时盘 `/content/ComfyUI/models/` 现场多线程拉取。
4. **零黑屏分工架构（侧栏控制台 + 外部浏览器画布）**：
   - 拿到隧道链接后调用 `comfyui-cloud-bridge_bridge.open_comfyui_bridge` 打开侧栏 **Control Deck 控制台**（实时显存、队列遥控、云端直下模型、搜直链、环境配方还原、报错诊断），画布拖拽与全屏预览由用户在**外部浏览器**打开。
   - 需要加载新节点时，使用 `--restart-comfy` 或等待所有模型下载完成后再调用 `/cloud_bridge/restart` **原位热重启 ComfyUI**，保留原 `trycloudflare.com` 链接不变。
5. **防休眠与成本控制**：
   - **防误杀自动保活铁律**：`colab_quickstart.ipynb` 的 Cell 2 打印完隧道链接与密码后**默认自动原地进入 `colab_keepalive.watch_comfyui(...)` 同进程保活循环**（`AUTO_KEEPALIVE_AFTER_BOOT=True`、`AUTO_STOP_WHEN_IDLE=True`、`MAX_PROBE_FAILURES=5`），无需用户额外点 Cell 3；使用 `colab-monitor` 远程接管跑多镜批跑时，**严禁只用 `setsid` 甩后台让 Jupyter 内核长期处于 `idle`**，必须由内核前台执行批跑或保持活跃内核心跳，防止 Colab 空闲回收误杀正在渲染的 GPU 任务。
   - 停机遵守用户显式指令；确认完工或要求停机时先核实成品已落盘本地/Drive，再释放实例并确认费率归零。
