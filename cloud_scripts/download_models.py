#!/usr/bin/env python3
"""High-speed parallel model fetcher for cloud ComfyUI ephemeral storage.

Reads a models.json manifest and pulls enabled files directly into
<comfy_dir>/models/<directory>/<filename> using aria2c (16x split) with
atomic `.part` -> final rename and strict hostname token checks.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

HF_TRUSTED_HOSTS = ("huggingface.co",)


def is_trusted_host(url: str, trusted_hosts: tuple[str, ...]) -> bool:
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return False
    if parsed.scheme.lower() != "https":
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    return bool(host) and any(host == th or host.endswith("." + th) for th in trusted_hosts)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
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


_OPENER = urllib.request.build_opener(_SafeRedirectHandler())


def download_one(item: dict, comfy_dir: Path, has_aria2: bool, hf_token: str) -> str:
    url = item["url"].strip()
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme.lower() not in ("https", "http") or not parsed.hostname or url.startswith("-"):
        raise ValueError(f"Invalid model URL: {url}")

    rel_dir = item["directory"].strip().strip("/\\")
    if ".." in Path(rel_dir).parts:
        raise ValueError(f"Invalid directory: {rel_dir}")
    filename = Path(item.get("filename") or urllib.parse.unquote(parsed.path).rstrip("/").split("/")[-1]).name
    dest_dir = comfy_dir / "models" / rel_dir
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest_path = dest_dir / filename
    part_path = dest_dir / f"{filename}.part"

    if dest_path.exists() and dest_path.stat().st_size > 1024 * 1024:
        return f"SKIP {rel_dir}/{filename} ({dest_path.stat().st_size / 1e6:.1f} MB exists)"

    attach_hf = bool(hf_token and is_trusted_host(url, HF_TRUSTED_HOSTS))
    t0 = time.time()
    if has_aria2:
        cmd = [
            "aria2c",
            "--console-log-level=warn",
            "--summary-interval=0",
            "-c",
            "-x", "16",
            "-s", "16",
            "-k", "4M",
            "--dir", str(dest_dir),
            "--out", part_path.name,
        ]
        if attach_hf:
            cmd.append(f"--header=Authorization: Bearer {hf_token}")
        cmd += ["--", url]
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        if res.returncode != 0 or Path(str(part_path) + ".aria2").exists():
            raise RuntimeError(f"aria2c failed for {filename}: {res.stdout[-400:]}")
    else:
        req = urllib.request.Request(url)
        if attach_hf:
            req.add_header("Authorization", f"Bearer {hf_token}")
        with _OPENER.open(req, timeout=300) as r, open(part_path, "wb") as f:
            shutil.copyfileobj(r, f, length=4 * 1024 * 1024)

    if not part_path.is_file() or part_path.stat().st_size <= 0:
        part_path.unlink(missing_ok=True)
        raise RuntimeError(f"Downloaded empty file for {filename}")
    os.replace(part_path, dest_path)

    size_mb = dest_path.stat().st_size / 1e6
    dt = max(0.1, time.time() - t0)
    return f"OK   {rel_dir}/{filename} ({size_mb:.1f} MB in {dt:.1f}s, {size_mb / dt:.1f} MB/s)"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", required=True, help="Path to models JSON manifest")
    ap.add_argument("--comfy-dir", default="/content/ComfyUI")
    ap.add_argument("--workers", type=int, default=3)
    args = ap.parse_args()

    comfy_dir = Path(args.comfy_dir)
    data = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    items = [m for m in data.get("models", []) if m.get("enabled", True)]
    if not items:
        print("[INFO] No enabled models in manifest.")
        return

    has_aria2 = shutil.which("aria2c") is not None
    hf_token = (os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN") or "").strip()
    print(f"[INFO] Fetching {len(items)} model(s) into {comfy_dir}/models (aria2c={has_aria2}, workers={args.workers})")

    t_all = time.time()
    errors = []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futs = {pool.submit(download_one, m, comfy_dir, has_aria2, hf_token): m for m in items}
        for fut in as_completed(futs):
            m = futs[fut]
            try:
                print(" ", fut.result(), flush=True)
            except Exception as exc:
                msg = f"FAIL {m.get('filename') or m.get('url')}: {exc}"
                print(" ", msg, file=sys.stderr, flush=True)
                errors.append(msg)

    print(f"[DONE] Model fetch finished in {time.time() - t_all:.1f}s ({len(errors)} error(s))")
    if errors:
        sys.exit(1)


if __name__ == "__main__":
    main()
