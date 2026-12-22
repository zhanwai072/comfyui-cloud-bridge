#!/usr/bin/env python3
"""Colab anti-idle heartbeat for background ComfyUI renders.

Why this exists:
When ComfyUI runs detached via `setsid` on Google Colab, the Jupyter Python
kernel itself shows `kernel=idle` even while the GPU is at 100% utilization,
which can trigger Colab's idle VM reaper mid-render!

Run this script inside an active Colab cell (or `run_colab_code`) so the
Jupyter kernel stays visibly active while ComfyUI has running/pending jobs,
and automatically exits (optionally unassigning the VM) after ComfyUI is
genuinely idle for `--idle-minutes`.
"""
import argparse
import json
import sys
import time
import urllib.request


def get_json(url: str, timeout: float = 5.0):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="Keep Colab kernel active while ComfyUI queue is busy.")
    parser.add_argument("--port", type=int, default=8188, help="Local ComfyUI port (default 8188)")
    parser.add_argument("--interval", type=int, default=45, help="Heartbeat interval in seconds (default 45)")
    parser.add_argument(
        "--idle-minutes",
        type=float,
        default=25.0,
        help="Stop heartbeat after N minutes of zero running/pending ComfyUI jobs (default 25)",
    )
    parser.add_argument(
        "--auto-unassign",
        action="store_true",
        help="Call google.colab.runtime.unassign() when idle timeout is reached",
    )
    args = parser.parse_args()

    base = f"http://127.0.0.1:{args.port}"
    idle_since = None
    print(
        f"[keepalive] Watching ComfyUI at {base} (interval={args.interval}s, "
        f"idle_limit={args.idle_minutes}m, auto_unassign={args.auto_unassign})",
        flush=True,
    )

    while True:
        ts = time.strftime("%H:%M:%S")
        try:
            q = get_json(f"{base}/queue")
            st = get_json(f"{base}/system_stats")
            running = len(q.get("queue_running") or [])
            pending = len(q.get("queue_pending") or [])
            devs = st.get("devices") or []
            vram_txt = ""
            if devs and devs[0].get("vram_total"):
                tot = devs[0]["vram_total"] / (1024**3)
                used = (devs[0]["vram_total"] - devs[0].get("vram_free", 0)) / (1024**3)
                vram_txt = f" | VRAM {used:.1f}/{tot:.1f} GB"

            if running > 0 or pending > 0:
                idle_since = None
                print(f"[{ts}] ACTIVE: running={running}, pending={pending}{vram_txt}", flush=True)
            else:
                if idle_since is None:
                    idle_since = time.time()
                idle_mins = (time.time() - idle_since) / 60.0
                print(
                    f"[{ts}] IDLE ({idle_mins:.1f}/{args.idle_minutes:.1f}m): queue empty{vram_txt}",
                    flush=True,
                )
                if idle_mins >= args.idle_minutes:
                    print(f"[{ts}] Idle limit reached. Exiting keepalive.", flush=True)
                    if args.auto_unassign:
                        try:
                            from google.colab import runtime  # type: ignore

                            print(f"[{ts}] Calling google.colab.runtime.unassign()...", flush=True)
                            runtime.unassign()
                        except Exception as e:
                            print(f"[{ts}] auto_unassign skipped: {e}", flush=True)
                    return 0
        except Exception as exc:
            print(f"[{ts}] WARN: ComfyUI probe error: {exc}", flush=True)

        time.sleep(max(10, args.interval))


if __name__ == "__main__":
    sys.exit(main())
