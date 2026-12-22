"""ComfyUI-Cloud-Bridge-Helper (v0.3.3)
Ultra-lightweight ComfyUI custom node that registers cloud-management HTTP endpoints
directly on ComfyUI's existing :8188 server (zero extra ports; works over any Cloudflare
Tunnel / AutoDL / RunPod / Kaggle / LAN URL, no colab-monitor required).

Security & Reliability notes (v0.3.3):
  - All recipe payloads are strictly validated before any write, clone, or download.
  - Installing missing third-party node repositories via POST /cloud_bridge/apply_recipe
    requires explicit `confirm_install_nodes: true`.
  - `_recipe_worker` waits for all queued model downloads to reach terminal states
    before reporting `done`, `partial`, or `error` (and before offering hot restart).
  - Dynamically detects ComfyUI's active `--output-directory` (`folder_paths`) so direct
    Google Drive output mode is accurately reported and never redundantly self-copied.
"""
import asyncio
import importlib.util
import json
import os
import re
import shutil
import sys
import threading
import time
from pathlib import Path

from aiohttp import web
import server

_spec = importlib.util.spec_from_file_location("cloud_bridge_recipe_core", Path(__file__).with_name("recipe_core.py"))
rc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rc)

HELPER_VERSION = "0.3.3"
COMFY_ROOT = Path(__file__).resolve().parents[2]
MODELS_ROOT = COMFY_ROOT / "models"
OUTPUT_ROOT = COMFY_ROOT / "output"
INPUT_ROOT = COMFY_ROOT / "input"
WORKFLOWS_ROOT = COMFY_ROOT / "user" / "default" / "workflows"


def _active_output_root() -> Path:
    try:
        import folder_paths  # type: ignore

        p = Path(folder_paths.get_output_directory())
        if p:
            return p
    except Exception:
        pass
    return OUTPUT_ROOT


def _is_direct_drive_outputs(drive_root) -> bool:
    if not drive_root:
        return False
    try:
        out_real = _active_output_root().resolve()
        drv_out = (drive_root / "outputs").resolve()
        return out_real == drv_out or str(out_real).startswith(str(drv_out) + os.sep)
    except Exception:
        return False

RECIPE_JOB = {"status": "idle", "recipeName": "", "log": [], "report": None, "error": "", "startedAt": 0}
RECIPE_LOCK = threading.Lock()
routes = server.PromptServer.instance.routes


async def _run(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(None, lambda: fn(*args))


async def _body(request) -> dict:
    try:
        data = await request.json()
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _count_files(path: Path) -> int:
    if not path.exists():
        return 0
    try:
        return sum(len(files) for _d, _s, files in os.walk(path, followlinks=True))
    except Exception:
        return 0


def _manager_mode() -> str:
    if "--enable-manager" in sys.argv:
        return "pip"
    if (COMFY_ROOT / "custom_nodes" / "ComfyUI-Manager").exists():
        return "legacy"
    return "none"


def _class_module_lookup(class_type: str):
    try:
        import nodes
        cls = nodes.NODE_CLASS_MAPPINGS.get(class_type)
    except Exception:
        return None
    if cls is None:
        return None
    mod = str(getattr(cls, "RELATIVE_PYTHON_MODULE", "") or "")
    if mod.startswith("custom_nodes."):
        return mod.split(".", 1)[1]
    return ""


def _list_workflows() -> list:
    out = []
    if WORKFLOWS_ROOT.exists():
        for dirpath, _dirs, files in os.walk(WORKFLOWS_ROOT, followlinks=True):
            for f in files:
                if f.lower().endswith(".json") and not f.startswith("."):
                    out.append(Path(os.path.relpath(Path(dirpath) / f, WORKFLOWS_ROOT)).as_posix())
    return sorted(out)


def _drive_recipes_dir():
    root = rc.detect_drive_root(COMFY_ROOT)
    if not root:
        return None
    d = root / "recipes"
    d.mkdir(parents=True, exist_ok=True)
    return d


@routes.get("/cloud_bridge/status")
async def cb_status(request):
    drive_root = rc.detect_drive_root(COMFY_ROOT)
    rdir = (drive_root / "recipes") if drive_root else None
    active_out = _active_output_root()
    direct_drive_out = _is_direct_drive_outputs(drive_root)
    active_dl = sum(1 for j in rc.list_downloads(100) if j["status"] in ("queued", "running"))
    return web.json_response({
        "ok": True,
        "helperVersion": HELPER_VERSION,
        "hasAria2": shutil.which("aria2c") is not None,
        "allowedSubdirs": rc.ALLOWED_MODEL_SUBDIRS,
        "driveMounted": drive_root is not None,
        "driveRoot": str(drive_root) if drive_root else "",
        "outputDir": str(active_out),
        "directDriveOutputs": direct_drive_out,
        "managerMode": _manager_mode(),
        "counts": {
            "driveInput": _count_files(INPUT_ROOT / "drive"),
            "driveLoras": _count_files(MODELS_ROOT / "loras" / "drive"),
            "driveCheckpoints": _count_files(MODELS_ROOT / "checkpoints" / "drive"),
            "workflows": len(_list_workflows()),
            "outputs": _count_files(active_out),
            "driveRecipes": len(list(rdir.glob("*.json"))) if rdir and rdir.exists() else 0,
        },
        "activeDownloads": active_dl,
        "recipeJob": RECIPE_JOB["status"],
    })


@routes.post("/cloud_bridge/download_model")
async def cb_download_model(request):
    body = await _body(request)
    url = str(body.get("url") or "").strip()
    subdir = str(body.get("subdir") or "diffusion_models").strip()
    filename = str(body.get("filename") or "").strip()
    try:
        job = rc.start_download(MODELS_ROOT, url, subdir, filename)
    except rc.RecipeValidationError as exc:
        return web.json_response({"ok": False, "error": str(exc)}, status=400)
    return web.json_response({"ok": True, "job": job})


@routes.get("/cloud_bridge/downloads")
async def cb_downloads(request):
    return web.json_response({"ok": True, "jobs": rc.list_downloads(20)})


@routes.post("/cloud_bridge/resolve_models")
async def cb_resolve_models(request):
    body = await _body(request)
    raw_names = body.get("names")
    if not isinstance(raw_names, list):
        return web.json_response({"ok": False, "error": "names 必须是数组"}, status=400)
    names = [str(n).strip() for n in raw_names if str(n).strip()][:20]
    if not names:
        return web.json_response({"ok": False, "error": "names 不能为空"}, status=400)

    def work():
        deadline = time.time() + 40
        return [rc.resolve_model(MODELS_ROOT, n, "", min(deadline, time.time() + 20)) for n in names]

    results = await _run(work)
    return web.json_response({"ok": True, "results": results})


@routes.post("/cloud_bridge/sync_to_drive")
async def cb_sync_to_drive(request):
    drive_root = rc.detect_drive_root(COMFY_ROOT)
    if not drive_root:
        return web.json_response({"ok": False, "error": "当前云端未挂载 Google Drive（/content/drive/MyDrive 不存在）"}, status=400)

    def work():
        dst_dir = (drive_root / "outputs").resolve()
        dst_dir.mkdir(parents=True, exist_ok=True)
        already_direct = _is_direct_drive_outputs(drive_root)
        copied = []
        exts = {".mp4", ".webm", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".wav", ".mp3", ".flac"}
        # Sync from active output dir (if not already Drive) and fallback local COMFY_ROOT/output
        scan_roots = []
        for cand in (_active_output_root(), OUTPUT_ROOT):
            try:
                resolved = cand.resolve()
            except Exception:
                continue
            if resolved == dst_dir or str(resolved).startswith(str(dst_dir) + os.sep):
                continue
            if resolved not in scan_roots and resolved.exists():
                scan_roots.append(resolved)
        for root in scan_roots:
            for p in root.rglob("*"):
                if not p.is_file() or "drive" in p.parts or p.suffix.lower() not in exts:
                    continue
                if p.stat().st_size <= 0:
                    continue
                dst = dst_dir / p.name
                if not dst.exists() or dst.stat().st_size != p.stat().st_size:
                    shutil.copy2(p, dst)
                    copied.append(p.name)
        return {
            "ok": True,
            "driveOutputsDir": str(dst_dir),
            "alreadyDirectToDrive": already_direct,
            "copiedCount": len(copied),
            "files": copied[:30],
        }

    return web.json_response(await _run(work))


@routes.get("/cloud_bridge/workflows")
async def cb_workflows(request):
    return web.json_response({"ok": True, "workflows": await _run(_list_workflows)})


@routes.post("/cloud_bridge/build_recipe")
async def cb_build_recipe(request):
    body = await _body(request)
    try:
        wf_name = rc.safe_relpath(body.get("workflow") or "", strict=True)
    except rc.RecipeValidationError as exc:
        return web.json_response({"ok": False, "error": str(exc)}, status=400)

    wf_json = body.get("workflowJson")
    recipe_name = str(body.get("name") or "").strip()
    if wf_json is None:
        if not wf_name:
            return web.json_response({"ok": False, "error": "请提供 workflow（云端工作流文件名）或 workflowJson"}, status=400)
        allowed_wf = [WORKFLOWS_ROOT]
        drive_root = rc.detect_drive_root(COMFY_ROOT)
        if drive_root:
            allowed_wf.append(drive_root / "workflows")
        path = WORKFLOWS_ROOT / wf_name
        try:
            rc.ensure_within(path, allowed_wf, label="工作流读取路径")
        except rc.RecipeValidationError as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)
        if not path.is_file():
            return web.json_response({"ok": False, "error": f"云端找不到工作流 {wf_name}"}, status=404)
        try:
            wf_json = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            return web.json_response({"ok": False, "error": f"工作流 JSON 解析失败：{exc}"}, status=400)

    def work():
        recipe = rc.build_recipe(COMFY_ROOT, wf_json, wf_name or "workflow.json", recipe_name, _class_module_lookup)
        saved = ""
        rdir = _drive_recipes_dir()
        if rdir:
            target = rdir / f"{recipe['name']}.json"
            rc.ensure_within(target, [rdir], label="配方写入路径")
            target.write_text(json.dumps(recipe, ensure_ascii=False, indent=2), encoding="utf-8")
            saved = str(target)
        return recipe, saved

    try:
        recipe, saved = await _run(work)
    except rc.RecipeValidationError as exc:
        return web.json_response({"ok": False, "error": str(exc)}, status=400)
    except Exception as exc:
        return web.json_response({"ok": False, "error": f"生成配方失败：{exc}"}, status=500)
    return web.json_response({"ok": True, "recipe": recipe, "driveSavedPath": saved})


@routes.get("/cloud_bridge/recipes")
async def cb_recipes(request):
    def work():
        rdir = _drive_recipes_dir()
        items = []
        if rdir:
            for p in sorted(rdir.glob("*.json")):
                try:
                    data = json.loads(p.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        items.append(rc.summarize_recipe(data, p.name, "drive"))
                except Exception:
                    continue
        return items

    return web.json_response({"ok": True, "recipes": await _run(work)})


def _recipe_worker(recipe: dict, include_optional: bool):
    def log(msg):
        with RECIPE_LOCK:
            RECIPE_JOB["log"].append(f"{time.strftime('%H:%M:%S')} {msg}")
            RECIPE_JOB["log"] = RECIPE_JOB["log"][-60:]

    try:
        report = rc.apply_recipe(COMFY_ROOT, recipe, include_optional=include_optional, blocking=False, log=log)
        job_ids = list(report.get("jobIds") or [])
        job_targets = report.get("jobTargets") or {}
        pending = set(job_ids)
        if pending:
            log(f"等待 {len(pending)} 个模型下载完成...")
        while pending:
            for jid in list(pending):
                j = rc.get_download(jid)
                if not j:
                    pending.discard(jid)
                    continue
                if j["status"] in ("done", "error"):
                    pending.discard(jid)
                    label = job_targets.get(jid, j.get("filename", jid))
                    if j["status"] == "done":
                        report["downloadedModels"].append(label)
                        log(f"[model-ok] {label} ({j.get('sizeText', '')})")
                    else:
                        report["failedModels"].append({"model": label, "error": j.get("error", "failed")})
                        log(f"[model-fail] {label}: {j.get('error', '')}")
            if pending:
                with RECIPE_LOCK:
                    RECIPE_JOB["report"] = report
                time.sleep(1.5)

        report["queuedModels"] = []
        has_issues = bool(
            report["failedNodes"]
            or report["failedModels"]
            or report["missingUrlModels"]
            or report["missingDriveModels"]
        )
        has_success = bool(
            report["installedNodes"]
            or report["existingNodes"]
            or report["downloadedModels"]
            or report["existingModels"]
            or report["driveModels"]
            or report["workflowRestored"]
        )
        if has_issues and has_success:
            final_status = "partial"
            log("配方还原部分完成（有失败或缺失项，请检查报告）")
        elif has_issues:
            final_status = "error"
            log("配方还原失败（请检查日志）")
        else:
            final_status = "done"
            log("配方还原全部完成" + ("（新节点需热重启 ComfyUI 生效）" if report.get("needsRestart") else ""))

        with RECIPE_LOCK:
            RECIPE_JOB.update(status=final_status, report=report)
    except Exception as exc:
        log(f"[fatal] {exc}")
        with RECIPE_LOCK:
            RECIPE_JOB.update(status="error", error=str(exc))


@routes.post("/cloud_bridge/apply_recipe")
async def cb_apply_recipe(request):
    body = await _body(request)
    with RECIPE_LOCK:
        if RECIPE_JOB["status"] == "running":
            return web.json_response({"ok": False, "error": "已有配方正在还原中，请稍候"}, status=409)

    raw_recipe = body.get("recipe")
    if raw_recipe is None:
        try:
            fname = rc.safe_relpath(body.get("recipe_file") or "", strict=True)
        except rc.RecipeValidationError as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)
        rdir = _drive_recipes_dir()
        if not fname or not rdir:
            return web.json_response({"ok": False, "error": "请提供 recipe 对象，或 Drive recipes/ 下存在的 recipe_file"}, status=400)
        rpath = rdir / fname
        try:
            rc.ensure_within(rpath, [rdir], label="配方读取路径")
        except rc.RecipeValidationError as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)
        if not rpath.is_file():
            return web.json_response({"ok": False, "error": f"Drive 找不到配方文件：{fname}"}, status=404)
        try:
            raw_recipe = json.loads(rpath.read_text(encoding="utf-8"))
        except Exception as exc:
            return web.json_response({"ok": False, "error": f"配方 JSON 解析失败：{exc}"}, status=400)

    try:
        recipe = rc.validate_recipe(raw_recipe)
    except rc.RecipeValidationError as exc:
        return web.json_response({"ok": False, "error": f"配方校验未通过：{exc}"}, status=400)

    include_opt = bool(body.get("include_optional"))
    have = rc.installed_repos(COMFY_ROOT)
    custom_dir = COMFY_ROOT / "custom_nodes"
    existing_dirs = {d.name.lower() for d in custom_dir.iterdir()} if custom_dir.exists() else set()
    to_install = [
        n["name"]
        for n in recipe["nodes"]
        if (not n["optional"] or include_opt)
        and n["url"]
        and rc.norm_repo(n["url"]) not in have
        and n["name"].lower() not in existing_dirs
    ]
    if to_install and not bool(body.get("confirm_install_nodes")):
        return web.json_response(
            {
                "ok": False,
                "error": f"该配方包含待安装的第三方节点仓库（{', '.join(to_install)}），安装过程可能执行仓库内的 install.py。请确认后传 confirm_install_nodes: true。",
                "requiresConfirmation": True,
                "pendingNodes": to_install,
            },
            status=400,
        )

    with RECIPE_LOCK:
        RECIPE_JOB.update(status="running", recipeName=recipe["name"], log=[], report=None, error="", startedAt=time.time())
    threading.Thread(target=_recipe_worker, args=(recipe, include_opt), daemon=True).start()
    return web.json_response({"ok": True, "started": True, "recipeName": recipe["name"]})


@routes.get("/cloud_bridge/recipe_status")
async def cb_recipe_status(request):
    with RECIPE_LOCK:
        return web.json_response({"ok": True, **json.loads(json.dumps(RECIPE_JOB, default=str))})


def _do_restart():
    time.sleep(1.5)
    print("[ComfyUI-Cloud-Bridge-Helper] Restarting ComfyUI in-place...", flush=True)
    os.execv(sys.executable, [sys.executable] + sys.argv)


@routes.post("/cloud_bridge/restart")
async def cb_restart(request):
    with RECIPE_LOCK:
        if RECIPE_JOB["status"] == "running":
            return web.json_response({"ok": False, "error": "配方仍在还原/下载中，请等待完成后再热重启"}, status=409)
    active_dl = sum(1 for j in rc.list_downloads(100) if j["status"] in ("queued", "running"))
    if active_dl > 0:
        return web.json_response({"ok": False, "error": f"仍有 {active_dl} 个模型正在下载中，请等待完成后再热重启"}, status=409)
    threading.Thread(target=_do_restart, daemon=True).start()
    return web.json_response({"ok": True, "restarting": True})


NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
print(f"[ComfyUI-Cloud-Bridge-Helper] v{HELPER_VERSION} API routes registered (/cloud_bridge/*)")
