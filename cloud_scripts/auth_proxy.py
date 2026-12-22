#!/usr/bin/env python3
"""Optional lightweight HTTP + WebSocket Basic Auth reverse proxy for ComfyUI."""
import argparse
import base64
import hmac
from aiohttp import ClientSession, WSMsgType, web


def check_auth(header_val: str, expected_b64: str) -> bool:
    if not header_val or not header_val.startswith("Basic "):
        return False
    supplied = header_val[6:].strip()
    return hmac.compare_digest(supplied, expected_b64)


def make_app(target_port: int, expected_b64: str) -> web.Application:
    target_http = f"http://127.0.0.1:{target_port}"

    async def handle(request: web.Request) -> web.StreamResponse:
        if not check_auth(request.headers.get("Authorization", ""), expected_b64):
            return web.Response(
                status=401,
                text="Unauthorized",
                headers={"WWW-Authenticate": 'Basic realm="ComfyUI Cloud Bridge"'},
            )

        upstream_url = f"{target_http}{request.rel_url}"
        if request.headers.get("Upgrade", "").lower() == "websocket":
            ws_server = web.WebSocketResponse()
            await ws_server.prepare(request)
            async with ClientSession() as session:
                async with session.ws_connect(upstream_url) as ws_client:
                    import asyncio

                    async def c2s():
                        async for msg in ws_server:
                            if msg.type == WSMsgType.TEXT:
                                await ws_client.send_str(msg.data)
                            elif msg.type == WSMsgType.BINARY:
                                await ws_client.send_bytes(msg.data)
                            elif msg.type == WSMsgType.CLOSE:
                                await ws_client.close()

                    async def s2c():
                        async for msg in ws_client:
                            if msg.type == WSMsgType.TEXT:
                                await ws_server.send_str(msg.data)
                            elif msg.type == WSMsgType.BINARY:
                                await ws_server.send_bytes(msg.data)
                            elif msg.type == WSMsgType.CLOSE:
                                await ws_server.close()

                    await asyncio.gather(c2s(), s2c(), return_exceptions=True)
            return ws_server

        body = await request.read()
        fwd_headers = {
            k: v
            for k, v in request.headers.items()
            if k.lower() not in {"host", "authorization", "content-length"}
        }
        async with ClientSession() as session:
            async with session.request(
                request.method, upstream_url, headers=fwd_headers, data=body
            ) as resp:
                resp_headers = {
                    k: v
                    for k, v in resp.headers.items()
                    if k.lower() not in {"transfer-encoding", "content-encoding", "content-length"}
                }
                data = await resp.read()
                return web.Response(status=resp.status, headers=resp_headers, body=data)

    app = web.Application(client_max_size=128 * 1024 * 1024)
    app.router.add_route("*", "/{tail:.*}", handle)
    return app


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--listen-port", type=int, default=8189)
    ap.add_argument("--target-port", type=int, default=8188)
    ap.add_argument("--user", default="comfy")
    ap.add_argument("--password", required=True)
    args = ap.parse_args()
    expected = base64.b64encode(f"{args.user}:{args.password}".encode("utf-8")).decode("ascii")
    web.run_app(make_app(args.target_port, expected), host="127.0.0.1", port=args.listen_port, print=None)


if __name__ == "__main__":
    main()
