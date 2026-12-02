"""Drive the release binary and installed harness on their own Wayland display.

Run on Omarchy after a release build, with a sibling amos-agent-cli checkout.
The model fixture supplies a blocking question and counts resumed turns.
"""
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
HARNESS = ROOT.parent / "amos-agent-cli"
sys.path.insert(0, str(HARNESS))
import computer_use
import jobs
from private_desktop import PrivateDesktop
from session import Session


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        messages = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"]
        if any("user: Friday" in str(m["content"]) for m in messages):
            self.server.answered += 1
            message = {"content": "The release day is Friday."}
        else:
            if not self.server.first_request.is_set():
                self.server.first_request.set()
                self.server.release.wait(8)
            message = {"tool_calls": [{"id": "ask", "type": "function", "function": {
                "name": "ask_orchestrator",
                "arguments": json.dumps({"question": "Which release day?", "needs_user": True})
            }}]}
        body = json.dumps({"choices": [{"message": message}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The first worker is deliberately interrupted during inference.


def wait_for(read, description, timeout=15):
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline:
        try:
            state = read()
            if state:
                return state
        except ValueError as error:
            last = str(error)
        time.sleep(.15)
    raise AssertionError(f"Timed out waiting for {description}. {last}")


def main():
    with tempfile.TemporaryDirectory(prefix="amos-native-inbox-") as temp, ExitStack() as stack:
        root = Path(temp)
        env = {"XDG_STATE_HOME": temp, "XDG_DATA_HOME": str(root / "data"),
               "XDG_CONFIG_HOME": str(root / "config"), "XDG_CACHE_HOME": str(root / "cache")}
        stack.enter_context(patch.dict(os.environ, env))
        model = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        model.answered = 0
        model.first_request = threading.Event()
        model.release = threading.Event()
        threading.Thread(target=model.serve_forever, daemon=True).start()
        stack.callback(model.server_close)
        stack.callback(model.shutdown)
        config = root / "profiles.json"
        config.write_text(json.dumps({"profiles": {"test": {"model": "worker",
                          "url": f"http://127.0.0.1:{model.server_port}"}}}))
        desktop = PrivateDesktop()
        stack.callback(desktop.close)
        ui_env = desktop.ensure()
        def launch():
            proc = subprocess.Popen([ROOT / "src-tauri/target/release/amos-desktop"], env=ui_env,
                                    stdout=subprocess.DEVNULL)
            stack.callback(close, proc)
            address = wait_for(lambda: next((w["address"] for w in desktop.bind(computer_use.private_windows)()
                                              if w["pid"] == proc.pid), None), "release window")
            return proc, address
        def close(proc):
            if proc.poll() is None:
                proc.terminate()
                proc.wait(5)
        def tree(address):
            return desktop.bind(computer_use.desktop_inspect)(address)
        def click(address, label):
            def lookup():
                content = tree(address)
                return next((match[1] for line in content.splitlines()
                             if (match := re.search(r"\[([0-9a-f]{16})\]", line)) and label in line), None)
            target = wait_for(lookup, label)
            desktop.bind(computer_use.desktop_activate)(address, target)
        first, address = launch()
        click(address, "button Coding")
        session = Session(root / "session.json", load=False)
        children = []
        start_process = subprocess.Popen
        def launch_worker(*args, **kwargs):
            child = start_process(*args, **kwargs)
            children.append(child)
            return child
        with patch.object(jobs.subprocess, "Popen", side_effect=launch_worker):
            job = jobs.create_job(HARNESS / "harness.py", "native-pilot", session.snapshot(),
                                  agent="coding", task="Confirm the release day.", repo=temp, provider="test",
                                  model="worker", profiles=str(config), orchestrator=["test", "coordinator"],
                                  parent_instructions=[], base=None, github=None, web=False, mcp=[], max_turns=8,
                                  keep_awake=False, checks=[])
        directory = jobs.job_directory(job["id"])
        assert model.first_request.wait(8)
        close(first)
        worker = next(child for child in children if "--job-worker" in child.args)
        worker.kill()
        worker.wait(5)
        model.release.set()
        assert jobs.inspect_job(directory)["status"] == "interrupted"
        jobs.launch(directory, HARNESS / "harness.py", resume=True)
        assert jobs.wait_job(directory, 8)["status"] == "awaiting_answer"
        second, address = launch()
        click(address, "button Coding")
        wait_for(lambda: "Which release day?" in tree(address), "restored worker question")
        # Focus the labeled webview field through the accessibility bus.
        focus = """import gi, sys
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi
stack = [Atspi.get_desktop(0)]
while stack:
    node = stack.pop()
    if node.get_role() == Atspi.Role.ENTRY and node.get_name() == 'Which release day?':
        sys.exit(0 if node.grab_focus() else 2)
    stack.extend(child for i in range(node.get_child_count()) if (child := node.get_child_at_index(i)))
sys.exit(1)
"""
        subprocess.run(["/usr/bin/python3", "-c", focus], env=ui_env, check=True)
        desktop.bind(computer_use.desktop_type)(address, "Friday")
        click(address, "button Send answer")
        wait_for(lambda: jobs.read_job(directory)["status"] != "awaiting_answer", "native answer delivery")
        done = jobs.wait_job(directory, 10)
        assert done["status"] == "completed", done
        assert len(done["questions"]) == model.answered == 1
        assert done["questions"][0]["answer"] == "Friday"
        close(second)
        _, address = launch()
        click(address, "button Coding")
        click(address, "Recent answers")
        wait_for(lambda: "Friday" in tree(address), "persisted answer history")
        print(f"Native release UI answered recovered job {job['id']} once, worker completed, and history survived reopening.")


if __name__ == "__main__":
    main()
