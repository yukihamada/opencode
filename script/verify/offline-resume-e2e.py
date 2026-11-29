#!/usr/bin/env python3
"""End-to-end check: a turn started while the network is gone waits and finishes once it is back.

"Network gone" is simulated: the fake OpenAI-compatible server (on this machine's LAN address, so it is
not treated as a local model server) is NOT listening when `sente run` starts, and the independent
hosts are replaced with an unroutable address (SENTE_OFFLINE_ANCHORS). The server starts after --down
seconds. Pass = the run exits 0 with the answer, no error event, and it finished soon after the server
came back. Runs in a throwaway HOME; never touches real config or APIs.

Usage: offline-resume-e2e.py --cmd "<sente command>" --root DIR [--down 20]
"""
import argparse, json, os, shlex, socket, subprocess, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MARK = "OFFLINE_RESUME_OK"


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent; picks the outgoing interface
        return s.getsockname()[0]
    finally:
        s.close()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Handler(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        Handler.calls.append({"t": time.monotonic(), "tools": bool(body.get("tools"))})
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()

        def chunk(delta, finish=None):
            data = {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "local",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())

        chunk({"role": "assistant", "content": MARK if body.get("tools") else "title"})
        chunk({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()
        self.close_connection = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cmd", required=True)
    ap.add_argument("--root", required=True)
    ap.add_argument("--down", type=float, default=20)
    args = ap.parse_args()
    root = Path(args.root).resolve()
    root.mkdir(parents=True, exist_ok=False)
    home, project = root / "home", root / "project"
    (home / ".config" / "sente").mkdir(parents=True)
    project.mkdir()
    port = free_port()
    host = lan_ip()
    config = {
        "model": "fake/local", "small_model": "fake/local", "autoupdate": False, "share": "disabled",
        "permission": {"*": "allow"},
        "provider": {"fake": {"name": "Local fixture", "npm": "@ai-sdk/openai-compatible", "env": [],
            "options": {"apiKey": "local-fixture", "baseURL": f"http://{host}:{port}/v1"},
            "models": {"local": {"id": "local", "name": "Local fixture", "tool_call": True, "attachment": False,
                "reasoning": False, "temperature": False, "release_date": "2025-01-01",
                "limit": {"context": 1000000, "output": 32000}, "cost": {"input": 0, "output": 0}}}}},
    }
    (home / ".config" / "sente" / "sente.json").write_text(json.dumps(config))
    env = {k: os.environ[k] for k in ("PATH", "SHELL") if k in os.environ}
    env.update({"HOME": str(home), "PWD": str(project), "LANG": "ja_JP.UTF-8", "SENTE_DISABLE_AUTOUPDATE": "1",
                "SENTE_OFFLINE_ANCHORS": "10.255.255.1:443"})
    for key, suffix in (("XDG_CONFIG_HOME", ".config"), ("XDG_DATA_HOME", ".local/share"),
                        ("XDG_STATE_HOME", ".local/state"), ("XDG_CACHE_HOME", ".cache")):
        env[key] = str(home / suffix)

    server = {}

    def bring_up():
        time.sleep(args.down)
        server["s"] = ThreadingHTTPServer((host, port), Handler)
        server["up"] = time.monotonic()
        server["s"].serve_forever()

    started = time.monotonic()
    threading.Thread(target=bring_up, daemon=True).start()
    cmd = shlex.split(args.cmd) + ["run", "--pure", "--format", "json", "-m", "fake/local", "offline verification"]
    done = subprocess.run(cmd, cwd=project, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          timeout=args.down + 120)
    end = time.monotonic()
    (root / "stdout.jsonl").write_text(done.stdout)
    (root / "stderr.txt").write_text(done.stderr)
    errors = [l for l in done.stdout.splitlines() if l.startswith("{") and json.loads(l).get("type") == "error"]
    up = server.get("up")
    result = {
        "pass": done.returncode == 0 and MARK in done.stdout and not errors and up is not None and end - up < 15,
        "exit": done.returncode, "elapsed": round(end - started, 1),
        "after_up": round(end - up, 1) if up else None, "main_calls": sum(1 for c in Handler.calls if c["tools"]),
        "error_events": errors[:2],
    }
    print(json.dumps(result, ensure_ascii=False))
    if server.get("s"):
        server["s"].shutdown()
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
