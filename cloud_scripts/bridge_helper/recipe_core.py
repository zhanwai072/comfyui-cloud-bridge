"""Pure-Python core for ComfyUI Cloud Bridge "environment recipes" + direct-to-cloud downloads.

No ComfyUI imports here, so this module is shared by:
  - the in-process helper node (bridge_helper/__init__.py, exposes /cloud_bridge/* routes)
  - the pre-boot CLI (cloud_scripts/apply_recipe.py) that restores nodes/models BEFORE ComfyUI starts

Security invariants (v0.3.2):
  - All relative paths are stripped, checked for traversal/drive letters, and verified after
    symlink resolution via `ensure_within(...)` against explicit root/Drive allowlists.
  - All URLs are validated (scheme, hostname, no embedded credentials, no leading '-') and
    passed after `--` to subprocess tools (git / aria2c / curl).
  - HF_TOKEN / CIVITAI_TOKEN are only attached to HTTPS requests whose exact parsed hostname
    matches an explicit allowlist, and redirects to other hosts strip Authorization headers.
  - Downloads write to a temporary `.part` file and atomically replace the target only after
    exit code 0 and non-zero file size. Zero-byte / `.part` / `.aria2` files are ignored.
  - Recipes are strictly validated by `validate_recipe(...)` before any filesystem or network op.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

RECIPE_SCHEMA = "comfyui-cloud-bridge/recipe@1"
MODEL_EXTS = (".safetensors", ".gguf", ".ckpt", ".pt", ".pth", ".bin", ".onnx", ".sft")
CORE_FRONTEND_TYPES = {"Note", "MarkdownNote", "Reroute", "PrimitiveNode"}
ALLOWED_MODEL_SUBDIRS = [
    "checkpoints",
    "clip",
    "clip_vision",
    "controlnet",
    "diffusion_models",
    "embeddings",
    "latent_upscale_models",
    "loras",
    "text_encoders",
    "unet",
    "upscale_models",
    "vae",
]
ALLOWED_SUBDIR_SET = set(ALLOWED_MODEL_SUBDIRS)
TEMP_SUFFIXES = (".part", ".aria2", ".tmp")
HF_TRUSTED_HOSTS = ("huggingface.co",)
CIVITAI_TRUSTED_HOSTS = ("civitai.com",)
MANAGER_RAW = "https://raw.githubusercontent.com/ltdrdata/ComfyUI-Manager/main"
UA_HEADERS = {"User-Agent": "comfyui-cloud-bridge/0.3.2"}
TORCH_RE = re.compile(r"^\s*(torch|torchvision|torchaudio)\s*([=<>!~ ;]|$)", re.I)
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
WIN_DRIVE_RE = re.compile(r"^[a-zA-Z]:")

DOWNLOADS: dict = {}
DOWNLOADS_LOCK = threading.Lock()
_SOURCES_LOCK = threading.Lock()
_JSON_CACHE: dict = {}


class RecipeValidationError(ValueError):
    """Raised when a recipe, URL, or path fails validation before execution."""


# ----------------------------------------------------------------------------- security & validation
def is_trusted_host(url: str, trusted_hosts: tuple[str, ...]) -> bool:
    """Strictly check HTTPS scheme + parsed hostname exact match or subdomain match."""
    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
    except Exception:
        return False
    if parsed.scheme.lower() != "https":
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        return False
    return any(host == th or host.endswith("." + th) for th in trusted_hosts)


def validate_url(url: str, allowed_schemes: tuple[str, ...] = ("https", "http"), label: str = "URL") -> str:
    """Validate an external download or git URL (no option injection, valid scheme & host)."""
    u = str(url or "").strip()
    if not u:
        raise RecipeValidationError(f"{label} 不能为空")
    if u.startswith("-") or any(ch in u for ch in ("\x00", "\r", "\n")):
        raise RecipeValidationError(f"{label} 含非法字符或以 '-' 开头：{u[:80]}")
    try:
        parsed = urllib.parse.urlparse(u)
    except Exception as exc:
        raise RecipeValidationError(f"{label} 解析失败：{exc}") from exc
    if parsed.scheme.lower() not in allowed_schemes:
        raise RecipeValidationError(f"{label} 协议不受允许（仅支持 {', '.join(allowed_schemes)}）：{parsed.scheme}")
    if not parsed.hostname:
        raise RecipeValidationError(f"{label} 缺少有效主机名：{u[:80]}")
    if parsed.username or parsed.password:
        raise RecipeValidationError(f"{label} 不允许内嵌用户名或密码")
    return u


def safe_relpath(name: str, strict: bool = False) -> str:
    """Normalize a relative path: strip whitespace FIRST, block traversal / absolute / drive paths."""
    raw = str(name or "").strip()
    if not raw:
        return ""
    if "\x00" in raw or "\r" in raw or "\n" in raw:
        if strict:
            raise RecipeValidationError(f"路径包含控制字符：{raw!r}")
        return ""
    if raw.startswith(("/", "\\")) or WIN_DRIVE_RE.match(raw):
        if strict:
            raise RecipeValidationError(f"不允许使用绝对路径：{raw}")
        return ""
    pieces = re.split(r"[\\/]+", raw)
    clean = []
    for p in pieces:
        p = p.strip()
        if not p or p == ".":
            continue
        if p == "..":
            if strict:
                raise RecipeValidationError(f"不允许路径穿越 ('..')：{raw}")
            continue
        p = re.sub(r'[<>:"|?*\x00-\x1f]', "_", p).strip().rstrip(".")
        if not p or p in (".", ".."):
            if strict:
                raise RecipeValidationError(f"非法路径段：{raw}")
            continue
        clean.append(p)
    return "/".join(clean)


def safe_name(name: str, fallback: str = "recipe") -> str:
    raw = str(name or "").strip()
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", raw).strip(" ._")
    return s or fallback


def ensure_within(candidate: Path, allowed_roots: list[Path], label: str = "路径") -> Path:
    """Resolve symlinks on `candidate` and verify it sits inside one of `allowed_roots`."""
    resolved = Path(os.path.realpath(str(candidate)))
    for root in allowed_roots:
        try:
            r_resolved = Path(os.path.realpath(str(root)))
            if resolved == r_resolved or resolved.is_relative_to(r_resolved):
                return resolved
        except Exception:
            continue
    raise RecipeValidationError(f"{label} 越界（超出允许目录范围）：{candidate}")


def allowed_drive_roots(comfy_root: Path) -> list[Path]:
    root = detect_drive_root(comfy_root)
    return [root] if root else []


def validate_subdir(subdir: str) -> str:
    s = str(subdir or "").strip()
    if s not in ALLOWED_SUBDIR_SET:
        raise RecipeValidationError(f"不支持的模型子目录 '{s}'，可选: {', '.join(ALLOWED_MODEL_SUBDIRS)}")
    return s


def validate_recipe(recipe) -> dict:
    """Validate and normalize a recipe dict BEFORE any filesystem write, git clone, or download."""
    if not isinstance(recipe, dict):
        raise RecipeValidationError(f"配方顶层必须是 JSON 对象，实际为 {type(recipe).__name__}")
    schema = recipe.get("schema")
    if schema is not None and schema != RECIPE_SCHEMA:
        raise RecipeValidationError(f"不支持的配方 schema：{schema!r}（期望 {RECIPE_SCHEMA}）")

    nodes_raw = recipe.get("nodes", [])
    if not isinstance(nodes_raw, list):
        raise RecipeValidationError("配方字段 'nodes' 必须是数组")
    nodes = []
    for i, n in enumerate(nodes_raw):
        if not isinstance(n, dict):
            raise RecipeValidationError(f"nodes[{i}] 必须是对象")
        url_raw = str(n.get("url") or "").strip()
        url = validate_url(url_raw, allowed_schemes=("https",), label=f"nodes[{i}].url") if url_raw else ""
        name = safe_name(n.get("name") or (repo_name(url) if url else ""), fallback="")
        if not name and not url:
            raise RecipeValidationError(f"nodes[{i}] 缺少 name 和 url")
        nodes.append({
            "name": name or repo_name(url),
            "url": url,
            "classes": list(n.get("classes") or []) if isinstance(n.get("classes"), list) else [],
            "optional": bool(n.get("optional")),
        })

    models_raw = recipe.get("models", [])
    if not isinstance(models_raw, list):
        raise RecipeValidationError("配方字段 'models' 必须是数组")
    models = []
    for i, m in enumerate(models_raw):
        if not isinstance(m, dict):
            raise RecipeValidationError(f"models[{i}] 必须是对象")
        fname = safe_relpath(m.get("filename") or "", strict=True)
        if not fname:
            raise RecipeValidationError(f"models[{i}].filename 不能为空或非法")
        subdir_raw = str(m.get("subdir") or "").strip()
        subdir = validate_subdir(subdir_raw) if subdir_raw else guess_subdir_from_name(fname)
        source = str(m.get("source") or "unknown").strip().lower()
        if source not in ("url", "drive", "unknown"):
            raise RecipeValidationError(f"models[{i}].source 非法：{source!r}")
        url_raw = str(m.get("url") or "").strip()
        url = validate_url(url_raw, allowed_schemes=("https", "http"), label=f"models[{i}].url") if url_raw else ""
        if url and source == "unknown":
            source = "url"
        models.append({
            "filename": fname,
            "subdir": subdir,
            "url": url,
            "source": source,
            "via": str(m.get("via") or ""),
            "optional": bool(m.get("optional")),
            "sizeMB": m.get("sizeMB"),
        })

    wf_raw = str(recipe.get("workflow") or "").strip()
    wf_name = safe_relpath(wf_raw, strict=True) if wf_raw else ""
    if wf_name and not wf_name.lower().endswith(".json"):
        raise RecipeValidationError(f"workflow 文件名必须以 .json 结尾：{wf_name}")

    wf_json = recipe.get("workflowJson")
    if wf_json is not None and not isinstance(wf_json, dict):
        raise RecipeValidationError("workflowJson 必须是 JSON 对象或 null")

    return {
        "schema": RECIPE_SCHEMA,
        "name": safe_name(recipe.get("name") or (Path(wf_name).stem if wf_name else "recipe")),
        "createdAt": str(recipe.get("createdAt") or ""),
        "workflow": wf_name,
        "nodes": nodes,
        "models": models,
        "unresolvedNodes": list(recipe.get("unresolvedNodes") or []) if isinstance(recipe.get("unresolvedNodes"), list) else [],
        "workflowJson": wf_json,
        "notes": str(recipe.get("notes") or ""),
    }


# ----------------------------------------------------------------------------- HTTP utils
class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip Authorization header when redirecting to a different host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        old_host = (urllib.parse.urlparse(req.full_url).hostname or "").lower()
        new_host = (urllib.parse.urlparse(newurl).hostname or "").lower()
        if old_host != new_host:
            new_req.headers.pop("Authorization", None)
            new_req.unredirected_hdrs.pop("Authorization", None)
        return new_req


_SAFE_OPENER = urllib.request.build_opener(_SafeRedirectHandler())


def http_json(url: str, timeout: float = 20):
    req = urllib.request.Request(url, headers=UA_HEADERS)
    with _SAFE_OPENER.open(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def cached_json(url: str, timeout: float = 25):
    if url not in _JSON_CACHE:
        _JSON_CACHE[url] = http_json(url, timeout)
    return _JSON_CACHE[url]


def norm_repo(url: str) -> str:
    return re.sub(r"(\.git)?/*$", "", str(url or "").strip()).lower()


def repo_name(url: str) -> str:
    return re.sub(r"\.git$", "", str(url or "").rstrip("/").split("/")[-1]) or "custom_node"


def detect_drive_root(comfy_root: Path):
    env_root = os.environ.get("COMFY_BRIDGE_DRIVE_ROOT", "").strip()
    if env_root and Path(env_root).exists():
        return Path(env_root)
    link = comfy_root / "input" / "drive"
    if link.is_symlink():
        target = link.resolve()
        if target.exists():
            return target.parent
    my_drive = Path("/content/drive/MyDrive")
    if my_drive.exists():
        root = my_drive / "ComfyUI_Cloud_Assets"
        root.mkdir(parents=True, exist_ok=True)
        return root
    return None


# ----------------------------------------------------------------------------- download history
def _sources_file(models_root: Path) -> Path:
    return models_root / ".cloud_bridge_sources.json"


def load_sources(models_root: Path) -> dict:
    try:
        return json.loads(_sources_file(models_root).read_text(encoding="utf-8"))
    except Exception:
        return {}


def record_source(models_root: Path, key: str, url: str):
    with _SOURCES_LOCK:
        data = load_sources(models_root)
        data[key] = url
        try:
            _sources_file(models_root).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass


# ----------------------------------------------------------------------------- downloads
def _auth_headers(url: str) -> list:
    tok = (os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN") or "").strip()
    if tok and is_trusted_host(url, HF_TRUSTED_HOSTS):
        return [f"Authorization: Bearer {tok}"]
    return []


def _with_civitai_token(url: str) -> str:
    tok = os.environ.get("CIVITAI_TOKEN", "").strip()
    if tok and is_trusted_host(url, CIVITAI_TRUSTED_HOSTS):
        parsed = urllib.parse.urlparse(url)
        qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        if "token" not in qs:
            sep = "&" if parsed.query else "?"
            url = f"{url}{sep}token={urllib.parse.quote(tok)}"
    return url


def infer_name_from_url(url: str) -> str:
    name = Path(urllib.parse.unquote(urllib.parse.urlparse(url).path)).name
    cleaned = safe_relpath(name, strict=False)
    return cleaned if cleaned.lower().endswith(MODEL_EXTS) else ""


def _update(job_id: str, **kw):
    with DOWNLOADS_LOCK:
        job = DOWNLOADS.get(job_id)
        if job is not None:
            job.update(kw)
            job["updatedAt"] = time.time()


def get_download(job_id: str):
    with DOWNLOADS_LOCK:
        j = DOWNLOADS.get(job_id)
        return dict(j) if j is not None else None


def run_download(job_id: str, models_root: Path, url: str, subdir: str, relname: str, echo: bool = False):
    part_path = None
    try:
        clean_url = validate_url(url, allowed_schemes=("https", "http"), label="模型下载链接")
        clean_subdir = validate_subdir(subdir)
        dest_root = models_root / clean_subdir
        dest_root.mkdir(parents=True, exist_ok=True)
        allowed = [dest_root]

        if relname:
            clean_rel = safe_relpath(relname, strict=True)
            if not clean_rel:
                raise RecipeValidationError(f"非法文件名：{relname}")
            target = dest_root / clean_rel
            ensure_within(target, allowed, label="目标模型路径")
            work_dir = target.parent
            work_dir.mkdir(parents=True, exist_ok=True)
            part_path = target.with_name(target.name + ".part")
            temp_name = part_path.name
            before = set()
        else:
            target = None
            work_dir = dest_root
            temp_name = None
            before = set(os.listdir(work_dir))

        real_url = _with_civitai_token(clean_url)
        has_aria2 = shutil.which("aria2c") is not None
        _update(job_id, status="running", tool="aria2c" if has_aria2 else "curl")

        if has_aria2:
            cmd = [
                "aria2c", "-x", "16", "-s", "16", "-k", "1M",
                "--continue=true", "--auto-file-renaming=false", "--allow-overwrite=true",
                "--summary-interval=2", "--console-log-level=notice", "-d", str(work_dir),
            ]
            for h in _auth_headers(clean_url):
                cmd += ["--header", h]
            if temp_name:
                cmd += ["-o", temp_name]
            cmd += ["--", real_url]
        else:
            cmd = ["curl", "-fL", "--retry", "3"]
            for h in _auth_headers(clean_url):
                cmd += ["-H", h]
            if part_path is not None:
                cmd += ["-o", str(part_path)]
            else:
                cmd += ["-OJ", "--output-dir", str(work_dir)]
            cmd += ["--", real_url]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        pct_re = re.compile(r"\((\d{1,3})%\)")
        spd_re = re.compile(r"DL:([0-9.]+[A-Za-z]+)")
        size_re = re.compile(r"([0-9.]+[A-Za-z]+/[0-9.]+[A-Za-z]+)")
        last_line, last_echo = "", 0.0
        assert proc.stdout is not None
        for raw in proc.stdout:
            line = raw.strip()
            if not line:
                continue
            last_line = line
            mp, ms, mz = pct_re.search(line), spd_re.search(line), size_re.search(line)
            if mp or ms or mz:
                kw = {}
                if mp:
                    kw["percent"] = int(mp.group(1))
                if ms:
                    kw["speed"] = ms.group(1) + "/s"
                if mz:
                    kw["sizeText"] = mz.group(1)
                _update(job_id, **kw)
                if echo and time.time() - last_echo > 5:
                    print(f"    [{clean_subdir}/{relname or '?'}] {line[:120]}", flush=True)
                    last_echo = time.time()

        rc = proc.wait()
        if rc != 0:
            _update(job_id, status="error", error=f"Exit {rc}: {last_line[-220:]}")
            return

        if part_path is not None and target is not None:
            aria_ctrl = Path(str(part_path) + ".aria2")
            if aria_ctrl.exists():
                _update(job_id, status="error", error="下载未完成（仍存在 .aria2 残留文件）")
                return
            if not part_path.is_file() or part_path.stat().st_size <= 0:
                if part_path.exists():
                    part_path.unlink(missing_ok=True)
                _update(job_id, status="error", error="下载文件不存在或为 0 字节")
                return
            os.replace(part_path, target)
            final = target
        else:
            candidates = [
                work_dir / n for n in os.listdir(work_dir)
                if n not in before and not n.lower().endswith(TEMP_SUFFIXES) and (work_dir / n).is_file()
            ]
            final = max(candidates, key=lambda p: p.stat().st_size) if candidates else None
            if final is None or final.stat().st_size <= 0:
                _update(job_id, status="error", error="下载完成但未发现有效非空文件")
                return

        ensure_within(final, allowed, label="完成文件")
        rel = final.relative_to(dest_root).as_posix()
        record_source(models_root, f"{clean_subdir}/{rel}", clean_url)
        mb = final.stat().st_size / (1024 * 1024)
        _update(job_id, status="done", percent=100, speed="", filename=rel, sizeText=f"{mb:.1f} MB", targetPath=str(final))
    except Exception as exc:
        _update(job_id, status="error", error=str(exc))


def start_download(models_root: Path, url: str, subdir: str, filename: str = "", blocking: bool = False, echo: bool = False) -> dict:
    clean_url = validate_url(url, allowed_schemes=("https", "http"), label="模型下载链接")
    clean_subdir = validate_subdir(subdir)
    relname = safe_relpath(filename, strict=True) if str(filename or "").strip() else infer_name_from_url(clean_url)
    job = {
        "id": uuid.uuid4().hex[:10],
        "url": clean_url,
        "subdir": clean_subdir,
        "filename": relname or "(自动识别文件名)",
        "status": "queued",
        "percent": 0,
        "speed": "",
        "sizeText": "",
        "error": "",
        "createdAt": time.time(),
        "updatedAt": time.time(),
    }
    with DOWNLOADS_LOCK:
        DOWNLOADS[job["id"]] = job
    args = (job["id"], models_root, clean_url, clean_subdir, relname, echo)
    if blocking:
        run_download(*args)
    else:
        threading.Thread(target=run_download, args=args, daemon=True).start()
    with DOWNLOADS_LOCK:
        return dict(DOWNLOADS[job["id"]])


def list_downloads(limit: int = 20) -> list:
    with DOWNLOADS_LOCK:
        return [dict(j) for j in sorted(DOWNLOADS.values(), key=lambda x: x["createdAt"], reverse=True)[:limit]]


# ----------------------------------------------------------------------------- model discovery
def _is_valid_model_file(path: Path) -> bool:
    try:
        return path.is_file() and not path.name.lower().endswith(TEMP_SUFFIXES) and path.stat().st_size > 0
    except Exception:
        return False


def _disk_info(models_root: Path, full: Path) -> dict:
    parts = Path(os.path.relpath(full, models_root)).parts
    sub = parts[0] if len(parts) > 1 else ""
    inner = "/".join(parts[1:]) if len(parts) > 1 else parts[0]
    try:
        size = full.stat().st_size
    except Exception:
        size = 0
    return {"subdir": sub, "relpath": inner, "sizeMB": round(size / 1048576, 1), "inDrive": inner.startswith("drive/")}


def find_on_disk(models_root: Path, filename: str, subdir_hint: str = ""):
    rel = safe_relpath(filename)
    if not rel or not models_root.exists():
        return None
    if subdir_hint and subdir_hint in ALLOWED_SUBDIR_SET:
        cand = models_root / subdir_hint / rel
        if _is_valid_model_file(cand):
            return _disk_info(models_root, cand)
    base = rel.split("/")[-1]
    for dirpath, _dirs, files in os.walk(models_root, followlinks=True):
        if base in files:
            cand = Path(dirpath) / base
            if _is_valid_model_file(cand):
                return _disk_info(models_root, cand)
    return None


TYPE_TO_SUBDIR = {
    "checkpoint": "checkpoints", "checkpoints": "checkpoints",
    "lora": "loras", "loras": "loras",
    "vae": "vae",
    "clip": "text_encoders", "text_encoders": "text_encoders", "t5": "text_encoders",
    "unet": "diffusion_models", "diffusion_model": "diffusion_models", "diffusion_models": "diffusion_models",
    "controlnet": "controlnet",
    "upscale": "upscale_models", "upscale_models": "upscale_models",
    "clip_vision": "clip_vision",
    "embeddings": "embeddings", "embedding": "embeddings",
}


def guess_subdir_from_name(name: str) -> str:
    n = name.lower()
    if "lora" in n:
        return "loras"
    if "vae" in n:
        return "vae"
    if any(k in n for k in ("text_encoder", "t5xxl", "umt5", "clip_l", "clip_g", "qwen", "llava", "gemma")):
        return "text_encoders"
    if "upscal" in n:
        return "latent_upscale_models" if "latent" in n else "upscale_models"
    if "controlnet" in n:
        return "controlnet"
    if any(k in n for k in ("fp8", "fp16", "bf16", "pruned", "unet", "diffusion", "flux", "wan2", "hunyuan", "ltx", "minimax")):
        return "diffusion_models"
    return "checkpoints"


def _guess_subdir_from_manager(entry: dict) -> str:
    save_path = str(entry.get("save_path") or "")
    if save_path and save_path != "default":
        first = save_path.split("/")[0]
        if first in ALLOWED_SUBDIR_SET:
            return first
    return TYPE_TO_SUBDIR.get(str(entry.get("type") or "").lower(), "")


def manager_model_list() -> list:
    try:
        return cached_json(f"{MANAGER_RAW}/model-list.json").get("models", [])
    except Exception:
        return []


def hf_search(basename: str, deadline: float):
    stem = Path(basename).stem
    tokens = [t for t in re.split(r"[_\-.\s]+", stem) if t]
    queries = []
    for n in (3, 2, 1):
        if len(tokens) >= n:
            for joiner in ("-", "_"):
                q = joiner.join(tokens[:n])
                if q not in queries:
                    queries.append(q)
    seen = set()
    for q in queries:
        if time.time() > deadline:
            break
        try:
            res = http_json(
                "https://huggingface.co/api/models?" + urllib.parse.urlencode({"search": q, "limit": 12, "sort": "downloads"}),
                10,
            )
        except Exception:
            continue
        for m in res or []:
            rid = m.get("id") or m.get("modelId")
            if not rid or rid in seen:
                continue
            seen.add(rid)
            if time.time() > deadline:
                break
            try:
                info = http_json(f"https://huggingface.co/api/models/{rid}", 10)
            except Exception:
                continue
            for s in info.get("siblings") or []:
                rf = s.get("rfilename", "")
                if rf.split("/")[-1] == basename:
                    return f"https://huggingface.co/{rid}/resolve/main/{urllib.parse.quote(rf)}", rf
    return "", ""


def resolve_model(models_root: Path, filename: str, subdir_hint: str = "", deadline: float | None = None) -> dict:
    deadline = deadline or (time.time() + 20)
    base = safe_relpath(filename).split("/")[-1]
    res = {"filename": filename, "url": "", "subdir": subdir_hint, "via": "", "onDisk": False}
    disk = find_on_disk(models_root, filename, subdir_hint)
    if disk:
        res["onDisk"] = True
        res["subdir"] = res["subdir"] or disk["subdir"]
    for key, url in load_sources(models_root).items():
        if key.split("/")[-1] == base:
            res.update(url=url, via="本机下载记录")
            res["subdir"] = res["subdir"] or key.split("/")[0]
            return res
    for e in manager_model_list():
        if e.get("filename") == base and e.get("url"):
            res.update(url=e["url"], via="ComfyUI-Manager 模型库")
            res["subdir"] = res["subdir"] or _guess_subdir_from_manager(e)
            return res
    url, rf = hf_search(base, deadline)
    if url:
        res.update(url=url, via="HuggingFace 搜索")
        if not res["subdir"]:
            seg = next((p for p in rf.split("/")[:-1] if p in ALLOWED_SUBDIR_SET), "")
            res["subdir"] = seg or guess_subdir_from_name(base)
    if not res["subdir"]:
        res["subdir"] = guess_subdir_from_name(base)
    return res


# ----------------------------------------------------------------------------- workflow & node analysis
def scan_workflow(wf) -> tuple:
    active, bypassed, models = set(), set(), {}

    def add_model(name, url="", subdir="", optional=False):
        if name in models:
            models[name]["optional"] = models[name]["optional"] and optional
            if url and not models[name]["url"]:
                models[name]["url"] = url
            if subdir and not models[name]["subdir"]:
                models[name]["subdir"] = subdir
            return
        models[name] = {"filename": name, "url": url, "subdir": subdir, "optional": optional}

    if isinstance(wf, dict) and isinstance(wf.get("nodes"), list):
        all_nodes = list(wf["nodes"])
        for sg in (wf.get("definitions") or {}).get("subgraphs") or []:
            all_nodes += sg.get("nodes") or []
        for n in all_nodes:
            if not isinstance(n, dict):
                continue
            t = n.get("type")
            is_off = n.get("mode") in (2, 4)
            if isinstance(t, str) and t not in CORE_FRONTEND_TYPES and not UUID_RE.match(t):
                (bypassed if is_off else active).add(t)
            for m in (n.get("properties") or {}).get("models") or []:
                if isinstance(m, dict) and m.get("name"):
                    add_model(m["name"], m.get("url", ""), m.get("directory", ""), is_off)
            wv = n.get("widgets_values")
            vals = wv if isinstance(wv, list) else (list(wv.values()) if isinstance(wv, dict) else [])
            for v in vals:
                if isinstance(v, str) and v.lower().endswith(MODEL_EXTS):
                    add_model(v, optional=is_off)
    elif isinstance(wf, dict):
        for entry in wf.values():
            if not isinstance(entry, dict):
                continue
            if entry.get("class_type"):
                active.add(entry["class_type"])
            for v in (entry.get("inputs") or {}).values():
                if isinstance(v, str) and v.lower().endswith(MODEL_EXTS):
                    add_model(v)
    bypassed -= active
    return active, bypassed, list(models.values())


def git_remote(path: Path) -> str:
    try:
        r = subprocess.run(["git", "-C", str(path), "remote", "get-url", "origin"], capture_output=True, text=True, timeout=8)
        return r.stdout.strip() if r.returncode == 0 else ""
    except Exception:
        return ""


def installed_repos(comfy_root: Path) -> dict:
    out = {}
    custom = comfy_root / "custom_nodes"
    if not custom.exists():
        return out
    for d in custom.iterdir():
        if d.is_dir() and (d / ".git").exists():
            url = git_remote(d)
            if url:
                out[norm_repo(url)] = d.name
    return out


def load_extension_node_map(comfy_root: Path) -> dict:
    candidates = []
    cache_dir = comfy_root / "user" / "default" / "ComfyUI-Manager" / "cache"
    if cache_dir.exists():
        candidates += sorted(cache_dir.glob("*extension-node-map.json"))
    candidates.append(comfy_root / "custom_nodes" / "ComfyUI-Manager" / "extension-node-map.json")
    for c in candidates:
        try:
            if c.is_file():
                return json.loads(c.read_text(encoding="utf-8"))
        except Exception:
            continue
    try:
        return cached_json(f"{MANAGER_RAW}/extension-node-map.json", 30)
    except Exception:
        return {}


def map_classes_to_repos(class_names, ext_map: dict) -> dict:
    result = {}
    wanted = list(class_names)
    for repo, val in (ext_map or {}).items():
        if not isinstance(val, list) or not val:
            continue
        names = set(val[0]) if isinstance(val[0], list) else set()
        meta = val[1] if len(val) > 1 and isinstance(val[1], dict) else {}
        pattern = meta.get("nodename_pattern")
        for c in wanted:
            if c in result:
                continue
            if c in names:
                result[c] = repo
            elif pattern:
                try:
                    if re.search(pattern, c):
                        result[c] = repo
                except re.error:
                    pass
    return result


# ----------------------------------------------------------------------------- recipe build / apply
def build_recipe(comfy_root: Path, wf_json, workflow_filename: str, recipe_name: str = "", class_module_lookup=None, search_seconds: float = 45) -> dict:
    if not isinstance(wf_json, dict):
        raise RecipeValidationError("工作流内容必须是 JSON 对象")
    models_root = comfy_root / "models"
    custom_dir = comfy_root / "custom_nodes"
    active, bypassed, models = scan_workflow(wf_json)
    repos: dict = {}
    unresolved = []
    need_map = []

    def add_repo(url, name, cls, optional):
        key = norm_repo(url)
        entry = repos.get(key)
        if entry is None:
            entry = repos[key] = {"name": name or repo_name(url), "url": url.strip(), "classes": [], "optional": True}
        entry["classes"].append(cls)
        entry["optional"] = entry["optional"] and optional

    for t in sorted(active | bypassed):
        optional = t not in active
        mod = class_module_lookup(t) if class_module_lookup else None
        if mod == "":
            continue
        if mod:
            url = git_remote(custom_dir / mod)
            if url:
                add_repo(url, mod, t, optional)
                continue
        need_map.append(t)

    if need_map:
        ext_map = load_extension_node_map(comfy_root)
        mapped = map_classes_to_repos(need_map, ext_map)
        for t in need_map:
            if t in mapped:
                add_repo(mapped[t], repo_name(mapped[t]), t, t not in active)
            else:
                unresolved.append({"class": t, "optional": t not in active, "reason": "未在本机或 ComfyUI-Manager 节点库中识别到来源仓库"})

    sources = load_sources(models_root)
    deadline = time.time() + search_seconds
    out_models = []
    for m in models:
        fname = m["filename"]
        disk = find_on_disk(models_root, fname, m.get("subdir", ""))
        entry = {
            "filename": fname,
            "subdir": m.get("subdir") or (disk or {}).get("subdir", ""),
            "url": m.get("url", ""),
            "source": "unknown",
            "via": "工作流内置链接" if m.get("url") else "",
            "optional": bool(m.get("optional")),
            "sizeMB": (disk or {}).get("sizeMB"),
        }
        if disk and disk.get("inDrive"):
            entry.update(source="drive", url="", via="Google Drive 挂载")
        else:
            if not entry["url"]:
                base = safe_relpath(fname).split("/")[-1]
                for key, url in sources.items():
                    if key.split("/")[-1] == base:
                        entry.update(url=url, via="本机下载记录")
                        entry["subdir"] = entry["subdir"] or key.split("/")[0]
                        break
            if not entry["url"] and not entry["optional"] and time.time() < deadline:
                r = resolve_model(models_root, fname, entry["subdir"], min(deadline, time.time() + 15))
                if r.get("url"):
                    entry.update(url=r["url"], via=r.get("via", ""))
                entry["subdir"] = entry["subdir"] or r.get("subdir", "")
            if not entry["subdir"] or entry["subdir"] not in ALLOWED_SUBDIR_SET:
                entry["subdir"] = guess_subdir_from_name(fname)
            entry["source"] = "url" if entry["url"] else "unknown"
        out_models.append(entry)

    name = safe_name(recipe_name or Path(workflow_filename or "workflow").stem)
    return {
        "schema": RECIPE_SCHEMA,
        "name": name,
        "createdAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "workflow": safe_relpath(workflow_filename, strict=False) or "workflow.json",
        "nodes": sorted(repos.values(), key=lambda x: (x["optional"], x["name"].lower())),
        "models": out_models,
        "unresolvedNodes": unresolved,
        "workflowJson": wf_json,
        "notes": "url 为空的模型请手动补充直链；source=drive 表示该模型放在 Google Drive ComfyUI_Cloud_Assets 下，开机自动挂载。",
    }


def summarize_recipe(recipe: dict, file: str, where: str) -> dict:
    models = recipe.get("models") or []
    return {
        "file": file,
        "name": recipe.get("name") or Path(file).stem,
        "workflow": recipe.get("workflow", ""),
        "createdAt": recipe.get("createdAt", ""),
        "nodes": len(recipe.get("nodes") or []),
        "models": len(models),
        "missingUrl": sum(1 for m in models if isinstance(m, dict) and m.get("source") == "unknown" and not m.get("optional")),
        "unresolvedNodes": sum(1 for u in (recipe.get("unresolvedNodes") or []) if isinstance(u, dict) and not u.get("optional")),
        "where": where,
    }


def install_node_repo(comfy_root: Path, url: str, name: str, log=print):
    clean_url = validate_url(url, allowed_schemes=("https",), label="节点仓库 URL")
    custom = comfy_root / "custom_nodes"
    custom.mkdir(parents=True, exist_ok=True)
    dst = custom / safe_name(name, repo_name(clean_url))
    ensure_within(dst, [custom], label="节点安装目录")

    log(f"[node] git clone {clean_url}")
    r = subprocess.run(["git", "clone", "--depth", "1", "--", clean_url, str(dst)], capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        raise RuntimeError(f"git clone 失败 (exit {r.returncode}): {(r.stderr or r.stdout or '').strip()[-240:]}")

    req = dst / "requirements.txt"
    if req.is_file():
        lines = [l for l in req.read_text(encoding="utf-8", errors="ignore").splitlines() if not TORCH_RE.match(l)]
        tmp = dst / ".cb_requirements.txt"
        tmp.write_text("\n".join(lines), encoding="utf-8")
        log(f"[node] pip install requirements for {dst.name}")
        p = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-r", str(tmp)], capture_output=True, text=True, timeout=1500)
        if p.returncode != 0:
            raise RuntimeError(f"pip 依赖安装失败 (exit {p.returncode}): {(p.stderr or p.stdout or '').strip()[-240:]}")

    inst = dst / "install.py"
    if inst.is_file():
        log(f"[node] run install.py for {dst.name}")
        pi = subprocess.run([sys.executable, str(inst)], cwd=str(dst), capture_output=True, text=True, timeout=900)
        if pi.returncode != 0:
            raise RuntimeError(f"install.py 失败 (exit {pi.returncode}): {(pi.stderr or pi.stdout or '').strip()[-240:]}")

    return dst.name


def apply_recipe(comfy_root: Path, recipe: dict, include_optional: bool = False, blocking: bool = False, log=print) -> dict:
    norm = validate_recipe(recipe)
    models_root = comfy_root / "models"
    report = {
        "installedNodes": [],
        "existingNodes": [],
        "failedNodes": [],
        "queuedModels": [],
        "downloadedModels": [],
        "failedModels": [],
        "existingModels": [],
        "driveModels": [],
        "missingDriveModels": [],
        "missingUrlModels": [],
        "workflowRestored": "",
        "needsRestart": False,
        "jobIds": [],
        "jobTargets": {},
    }

    have = installed_repos(comfy_root)
    custom = comfy_root / "custom_nodes"
    existing_dirs = {d.name.lower() for d in custom.iterdir()} if custom.exists() else set()
    for n in norm["nodes"]:
        if n["optional"] and not include_optional:
            continue
        url = n["url"]
        name = n["name"]
        if not url:
            report["failedNodes"].append({"name": name, "error": "缺少仓库 URL"})
            continue
        if norm_repo(url) in have or name.lower() in existing_dirs:
            report["existingNodes"].append(name)
            continue
        try:
            installed = install_node_repo(comfy_root, url, name, log)
            report["installedNodes"].append(installed)
            report["needsRestart"] = True
        except Exception as exc:
            report["failedNodes"].append({"name": name, "error": str(exc)[-240:]})
            log(f"[error] {name}: {exc}")

    wf_name = norm["workflow"]
    if wf_name and norm["workflowJson"] is not None:
        wf_dir = comfy_root / "user" / "default" / "workflows"
        wf_dir.mkdir(parents=True, exist_ok=True)
        allowed_wf = [wf_dir]
        drive_root = detect_drive_root(comfy_root)
        if drive_root:
            allowed_wf.append(drive_root / "workflows")
        target = wf_dir / wf_name
        ensure_within(target, allowed_wf, label="工作流写入路径")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(norm["workflowJson"], ensure_ascii=False), encoding="utf-8")
        report["workflowRestored"] = wf_name
        log(f"[workflow] restored {wf_name}")

    for m in norm["models"]:
        if m["optional"] and not include_optional:
            continue
        fname = m["filename"]
        subdir = m["subdir"]
        label = f"{subdir}/{fname}"
        disk = find_on_disk(models_root, fname, subdir)
        if disk:
            if disk.get("inDrive"):
                report["driveModels"].append(label)
            else:
                report["existingModels"].append(label)
            continue
        if m["source"] == "drive":
            report["missingDriveModels"].append(label)
            log(f"[missing-drive] Drive 中未找到 {label}")
            continue
        url = m["url"]
        if not url:
            report["missingUrlModels"].append(label)
            continue
        log(f"[model] download {label}")
        job = start_download(models_root, url, subdir, fname, blocking=blocking, echo=blocking)
        report["jobIds"].append(job["id"])
        report["jobTargets"][job["id"]] = label
        if blocking:
            if job["status"] == "done":
                report["downloadedModels"].append(label)
            else:
                report["failedModels"].append({"model": label, "error": job.get("error") or f"status={job['status']}"})
                log(f"[error] {label}: {job.get('error') or job['status']}")
        else:
            report["queuedModels"].append(label)

    return report
