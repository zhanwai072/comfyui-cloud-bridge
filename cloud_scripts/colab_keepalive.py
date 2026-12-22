#!/usr/bin/env python3
"""Colab anti-idle heartbeat for background ComfyUI renders (v0.3.3).

Why this exists:
When ComfyUI runs detached via `setsid` on Google Colab, the Jupyter Python
kernel itself shows `kernel=idle` even while the GPU is at 100% utilization,
which can trigger Colab's idle VM reaper mid-render!

Run `watch_comfyui(...)` directly inside an active Colab cell (preferred, so
`google.colab.runtime.unassign()` has access to the live Jupyter comm channel)
or invoke via CLI. Exits automatically after `--idle-minutes` of empty queue OR
after `--max-failures` consecutive ComfyUI probe failures (so a crashed server
cannot burn GPU Compute Units forever).
"""
import argparse
import json
import sys
import time
import urllib.request


def get_json(url: str, timeout: float = 5.0):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _try_unassign_colab(ts: str) -> bool:
    try:
        from google.colab import runtime  # type: ignore

        print(f"[{ts}] Calling google.colab.runtime.unassign()...", flush=True)
        runtime.unassign()
        return True
    except Exception as exc:
        print(
            f"[{ts}] auto_unassign skipped (must run in-process inside Colab kernel): {exc}",
            flush=True,
        )
        return False


def watch_comfyui(
    port: int = 8188,
    interval: int = 45,
    idle_minutes: float = 25.0,
    max_failures: int = 5,
    auto_unassign: bool = False,
) -> int:
    """Poll local ComfyUI queue/stats until idle timeout or consecutive probe failures."""
    base = f"http://127.0.0.1:{port}"
    idle_since = None
    consecutive_failures = 0
    max_failures = max(1, int(max_failures))
    sleep_sec = max(5, int(interval))

    print(
        f"[keepalive] Watching ComfyUI at {base} (interval={sleep_sec}s, "
        f"idle_limit={idle_minutes}m, max_failures={max_failures}, "
        f"auto_unassign={auto_unassign})",
        flush=True,
    )

    try:
        while True:
            ts = time.strftime("%H:%M:%S")
            try:
                q = get_json(f"{base}/queue")
                st = get_json(f"{base}/system_stats")
                consecutive_failures = 0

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
                        f"[{ts}] IDLE ({idle_mins:.1f}/{idle_minutes:.1f}m): queue empty{vram_txt}",
                        flush=True,
                    )
                    if idle_mins >= idle_minutes:
                        print(f"[{ts}] Idle limit reached. Exiting keepalive.", flush=True)
                        if auto_unassign:
                            _try_unassign_colab(ts)
                        return 0
            except Exception as exc:
                consecutive_failures += 1
                print(
                    f"[{ts}] WARN ({consecutive_failures}/{max_failures}): ComfyUI probe error: {exc}",
                    flush=True,
                )
                if consecutive_failures >= max_failures:
                    print(
                        f"[{ts}] ERROR: ComfyUI unreachable for {consecutive_failures} consecutive checks. "
                        "Exiting keepalive to avoid wasting GPU credits.",
                        flush=True,
                    )
                    if auto_unassign:
                        _try_unassign_colab(ts)
                    return 1

            time.sleep(sleep_sec)
    except KeyboardInterrupt:
        print("[keepalive] Stopped manually by user (auto_unassign not triggered).", flush=True)
        return 0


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
        "--max-failures",
        type=int,
        default=5,
        help="Exit after N consecutive ComfyUI probe failures so a crashed server stops burning credits (default 5)",
    )
    parser.add_argument(
        "--auto-unassign",
        action="store_true",
        help="Call google.colab.runtime.unassign() when idle timeout or max probe failures is reached",
    )
    args = parser.parse_args()
    return watch_comfyui(
        port=args.port,
        interval=args.interval,
        idle_minutes=args.idle_minutes,
        max_failures=args.max_failures,
        auto_unassign=args.auto_unassign,
    )


if __name__ == "__main__":
    sys.exit(main())
