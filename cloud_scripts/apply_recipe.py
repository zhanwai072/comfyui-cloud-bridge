#!/usr/bin/env python3
"""Pre-boot recipe restore for ComfyUI Cloud Bridge (v0.3.3).

Installs every missing custom node and downloads every missing model listed in one or more
environment recipes BEFORE ComfyUI starts, so no restart is needed afterwards.

Usage:
  python3 apply_recipe.py --comfy-dir /content/ComfyUI my_recipe.json [more.json ...]
  python3 apply_recipe.py --comfy-dir /content/ComfyUI --drive-recipes /content/drive/MyDrive/ComfyUI_Cloud_Assets/recipes NAME
"""
import argparse
import importlib.util
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("cloud_bridge_recipe_core", HERE / "bridge_helper" / "recipe_core.py")
rc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rc)


def resolve_recipe_path(item: str, drive_dir: str) -> Path:
    p = Path(item)
    if p.is_file():
        return p
    if drive_dir:
        droot = Path(drive_dir)
        rel = rc.safe_relpath(item, strict=True)
        if not rel:
            raise FileNotFoundError(f"非法配方名：{item}")
        for cand in (droot / rel, droot / f"{rel}.json"):
            rc.ensure_within(cand, [droot], label="Drive 配方路径")
            if cand.is_file():
                return cand
    raise FileNotFoundError(f"找不到配方：{item}")


def main() -> int:
    ap = argparse.ArgumentParser(description="Restore ComfyUI nodes & models from environment recipes")
    ap.add_argument("recipes", nargs="+", help="Recipe JSON paths or names inside --drive-recipes")
    ap.add_argument("--comfy-dir", default="/content/ComfyUI")
    ap.add_argument("--drive-recipes", default="", help="Folder holding recipes (e.g. Drive ComfyUI_Cloud_Assets/recipes)")
    ap.add_argument("--include-optional", action="store_true", help="Also fetch models/nodes only used by bypassed nodes")
    args = ap.parse_args()

    comfy_root = Path(args.comfy_dir)
    failed = 0
    for item in args.recipes:
        try:
            path = resolve_recipe_path(item, args.drive_recipes)
            raw = json.loads(path.read_text(encoding="utf-8"))
            recipe = rc.validate_recipe(raw)
        except Exception as exc:
            print(f"[recipe] 跳过 {item}: {exc}", flush=True)
            failed += 1
            continue

        print(f"[recipe] 还原配方「{recipe['name']}」 ({path})", flush=True)
        try:
            report = rc.apply_recipe(
                comfy_root,
                recipe,
                include_optional=args.include_optional,
                blocking=True,
                log=lambda m: print("  " + m, flush=True),
            )
        except Exception as exc:
            print(f"[recipe] 执行失败 {item}: {exc}", flush=True)
            failed += 1
            continue

        print(
            f"[recipe] 结果：新装节点 {len(report['installedNodes'])} · 已有节点 {len(report['existingNodes'])} · "
            f"失败节点 {len(report['failedNodes'])} · 已下模型 {len(report['downloadedModels'])} · "
            f"失败模型 {len(report['failedModels'])} · 已有模型 {len(report['existingModels'])} · "
            f"Drive 模型 {len(report['driveModels'])} · 缺 Drive 模型 {len(report['missingDriveModels'])} · "
            f"缺链接 {len(report['missingUrlModels'])}",
            flush=True,
        )
        has_err = bool(
            report["failedNodes"]
            or report["failedModels"]
            or report["missingDriveModels"]
            or report["missingUrlModels"]
        )
        if has_err:
            failed += 1
            for f in report["failedNodes"]:
                print(f"  [失败节点] {f['name']}: {f['error']}", flush=True)
            for f in report["failedModels"]:
                print(f"  [失败模型] {f['model']}: {f['error']}", flush=True)
            for m in report["missingDriveModels"]:
                print(f"  [缺 Drive 模型] {m}", flush=True)
            for m in report["missingUrlModels"]:
                print(f"  [缺下载链接] {m}", flush=True)

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
