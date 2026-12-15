# Python 3, standard library only. Exercise the CLI entry and real remote driver.
import fcntl, http.server, json, os, pathlib, pty, re, select, struct, subprocess
import sys, tempfile, termios, threading, time

mode = sys.argv[2]
payload = json.load(sys.stdin)
snapshots = payload if mode == "refresh" else None
agents = [] if mode == "refresh" else payload
if mode == "changes":
    agents = [[{"id": "helper", "source": "admin", "revision": 1, "token": "set", "listening": True}]]
calls = []
writes = []
release = threading.Event()
finish_create = threading.Event()
read_only = threading.Event()
bot = os.urandom(32).hex().encode()
pending = threading.Event()
escape = "\x1b]52;c;Zg==\x07\x1b[7A"

class Engine(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def write_agent(self):
        dry = self.path.endswith("?dryRun=true")
        data = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        body = json.loads(data) if data else {}
        actor = self.headers.get("Authorization") == "Bearer " + token.decode()
        writes.append((self.command, self.path, self.headers.get("If-Match"), body, actor,
                       self.headers.get("x-agent-core-interface")))
        if read_only.is_set():
            self.reply({"error": "scope-required"}, 403)
            return
        creating = self.command == "POST"
        revision = 0 if creating else agents[0][0]["revision"]
        if not dry:
            revision += 1
            if creating:
                assert finish_create.wait(6)
                agents.append([{"id": body["agent"]["agentId"], "source": "admin", "revision": revision, "token": "set"}])
            elif self.command == "DELETE":
                agents.pop(0)
            else:
                agents[0][0]["revision"] = revision
        self.reply({"ok": True, "revision": revision, "applied": not dry, "change": "narrows", "auditId": "demo"})

    do_PATCH = do_POST = do_DELETE = write_agent

    def do_GET(self):
        calls.append(self.path)
        if mode == "quit":
            pending.set()
            self.connection.recv(1)  # Hold the read until the client disconnects.
            return
        if mode == "refresh":
            at = min(sum(1 for path in calls if path == "/v1/admin/agents") - 1, len(snapshots) - 1)
            current = snapshots[max(0, at)]
        else:
            current = [row for row, *_ in agents]
        if self.path == "/v1/admin/agents":
            items = current
            if mode == "controls" and len(calls) == 1:
                items = [{"source": "file", "id": "alpha" + escape}]
            body = {"items": items}
        else:
            row = next(row for row in current if self.path.endswith("/" + row["id"]))
            if mode == "changes" and not release.is_set():
                pending.set()
                release.wait(5)
            body = {**row, "agent": {"agent": {"agentId": row["id"], "userId": "bot",
                                               "roomScope": {"mode": "channels_only", "roomIds": []}}}}
            if mode == "controls":
                body["agent"]["profile"] = {"model": {"provider": "demo", "id": escape}}
        self.reply(body)

    def reply(self, body, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

def run(case):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    original = termios.tcgetattr(slave)
    env = {"XDG_CONFIG_HOME": str(root), "NO_COLOR": "1", "TERM": "dumb" if case == "dumb" else "xterm"}
    name = "piped" if case == "stdin" else "demo"
    cmd = [sys.argv[1], cli, "agents", "view", "--target", name]
    if case == "json":
        cmd.append("--json")
    if case == "stdin":
        os.write(master, b"unread\n")
    child = subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL if case == "null" else slave,
                             stdout=subprocess.PIPE if case == "pipe" else slave, stderr=slave)
    def screen(marker, keys=b"", footer="q Quit"):
        if keys:
            os.write(master, keys)
        data = b""
        end = time.monotonic() + 5
        while True:
            assert select.select([master], [], [], max(0, end-time.monotonic()))[0], "screen timeout"
            data += os.read(master, 65536)
            assert b"52;c;" not in data and b"\x1b[7A" not in data and token not in data and bot[:12] not in data
            frame = re.sub(rb"\x1b\[[0-9;]+H", b" ", data.split(b"\x1b[2J")[-1])
            text = " ".join(frame.decode(errors="replace").split())
            tail = "q Quit" if footer.startswith("a ") else footer
            if marker in text and footer in text and tail in text:
                return text
            assert child.poll() is None, "view closed before drawing"

    try:
        if mode == "quit":
            assert pending.wait(5)
            os.write(master, b"q")
            try:
                assert child.wait(1) == 0
            except subprocess.TimeoutExpired:
                raise AssertionError("still running after quit") from None
            data = b""
            while select.select([master], [], [], 0)[0]:
                data += os.read(master, 65536)
            assert data.partition(b"\x1b[?1049l")[2] == b"OK        Agents view closed\r\n"
            return
        if mode == "refusals":
            assert child.wait(5) == 64 and not calls and termios.tcgetattr(slave) == original
            data = os.read(master, 4096) if select.select([master], [], [], 0)[0] else b""
            if child.stdout:
                data += child.stdout.read()
            assert b"\x1b" not in data and b"Next" in data
            assert b"agent-core agents list --json --target " + name.encode() in data
            advice = b"save the bot token in a file only you can read and pass --bot-token-file <file>, or use --host-ref"
            if case == "stdin":
                # Piped admin input gets the admin file advice alone: the bot token has another owner.
                assert b"--token-file <file>" in data and b"--bot-token-file" not in data and b"--host-ref" not in data
                assert select.select([slave], [], [], 0)[0] and os.read(slave, 32) == b"unread\n"
            else:
                assert advice in data
            return
        if mode == "changes":
            screen("helper: Listening.")
            question = "Apply to demo? [y/N] _"
            for answer in (b"\r", b"n\r", b"\x1b", b"\x03"):
                if not release.is_set():
                    os.write(master, b"dy\r")
                    assert pending.wait(5)
                    release.set()
                    keys = b""
                else:
                    keys = b"d"
                assert "never used again" in screen(question, keys, "Ctrl-C Cancel")
                screen("Not applied, nothing changed", answer)
                screen("helper: Listening.", b"\r", "a Show all")
            assert agents[0][0]["revision"] == 1 and len(writes) == 4
            assert all(path.endswith("?dryRun=true") for _, path, *_ in writes)

            read_only.set()
            denied = screen("scope-required", b"d")
            assert "write:workspace" in denied and "Apply to" not in denied
            read_only.clear()
            screen("helper: Listening.", b"\r", "a Show all")

            # Run the same edit from the same starting revision through both entry points.
            edit = [sys.argv[1], cli, "agents", "set", "helper", "--target", name, "--rooms", "demo", "--apply", "--json"]
            send, receive = pty.openpty()
            try:
                os.write(send, b"Y\n")
                result = subprocess.run(edit, env=env, stdin=receive, capture_output=True, check=True, timeout=5)
                assert b"Apply to demo? [y/N] " in result.stderr
            finally:
                os.close(send)
                os.close(receive)
            reference = writes[-2:]
            agents[0][0]["revision"] = 1
            plan = screen(question, b"s\rdemo\rp", "Ctrl-C Cancel")
            assert all(line in plan for line in json.loads(result.stdout)["plan"])
            screen("Changed agent helper on demo", b"Y\r")
            assert writes[-2:] == reference and reference[-1][2] == '"rev-1"' and reference[-1][-2:] == (True, None)
            screen("helper: Listening.", b"\r", "a Show all")

            path = root / "bot"
            path.write_bytes(bot)
            path.chmod(0o600)
            screen("Input discarded", b"c\rnewbot\r\rbot\r\rdemo\r\r" + bot + b"\rp", "Esc Back")
            screen("bot-token-file", b"\x1b")
            screen("(path hidden)", b"\r/" + bot, "Esc Discard field")
            screen("bot-token-file", b"\x1b", "Esc Back")
            assert "create admin agent newbot" in screen(question, b"\r" + bytes(path) + b"\rp", "Ctrl-C Cancel")
            screen("Applying change...", b"yes\r", "")
            screen("Waiting for the result...", b"\x03", "")
            finish_create.set()
            screen("Created agent newbot on demo")
            assert writes[-1][0] == "POST" and writes[-1][3]["token"]["value"] == bot.decode()
            screen("Active (1 of 2)", b"\r", "a Show all")
            assert "revision 2" in screen(question, b"d", "Ctrl-C Cancel")
            screen("Removed agent helper on demo", b" YES \r")
            screen("Active (0 of 1)", b"\r", "a Show all")
            assert writes[-1][:3] == ("DELETE", "/v1/admin/agents/helper", '"rev-2"')
        elif mode == "controls":
            screen("reply-invalid")
            screen("alpha: Listening.", b"r", footer="a Show all")
            screen("reply-invalid", b"\r")
            assert len(calls) == 3
        elif mode == "mixed":
            listing = screen("degraded: Listening. The model route is unavailable.", footer="a Show all")
            assert "Active (2 of 8)" in listing and "1 of 2" in listing and "ready: Listening." in listing
            for noise in ("If you have access, ask the agent a question.", "This agent is managed in the registry file.",
                          "This agent is managed on the Agents page.", "Ask the operator to check the model route."):
                assert noise not in listing
            for hidden in ("alpha:", "held-on:", "route-off:", "quiet:", "delta:", "echo:"):
                assert hidden not in listing
            screen("agent-owned-by-file", b"s")
            screen("Active (2 of 8)", b"\r")
            screen("agent-owned-by-page", b"jd")
            screen("Active (2 of 8)", b"\rk")
            assert not writes and len(calls) == 1
            help_text = screen("Keyboard help", b"?")
            assert "a toggles between active agents and all agents." in help_text and "agent-core agents --help" in help_text
            screen("Active (2 of 8)", b"?", footer="a Show all")
            all_list = screen("All (8, 2 active)", b"ja", footer="a Active only")
            assert "5 of 8" in all_list and "alpha: Configured." in all_list
            assert "held-on: Held because another agent uses this bot account." in all_list
            assert "route-off: This agent's model route is disabled." in all_list
            assert "delta: This agent has no token. Add this agent's token." in all_list
            assert "echo: The engine cannot read this agent's token. Ask the operator to replace this agent's token." in all_list
            detail = screen("Bot user: bot", b"\r")
            assert calls[-1] == "/v1/admin/agents/degraded"
            assert "degraded: Listening. The model route is unavailable." in detail
            assert "This agent is managed on the Agents page." in detail and "Ask the operator to check the model route." in detail
            screen("All (8, 2 active)", b"\x1b", footer="a Active only")
            back_active = screen("Active (2 of 8)", b"a", footer="a Show all")
            assert "2 of 2" in back_active
            ready_detail = screen("Bot user: bot", b"k\r")
            assert calls[-1] == "/v1/admin/agents/ready"
            assert "This agent is managed in the registry file." in ready_detail
            assert "If you have access, ask the agent a question." in ready_detail
            screen("Active (2 of 8)", b"\x1b", footer="a Show all")
            s1 = screen("Search: a_", b"/a", footer="Ctrl-C Exit")
            assert "Active (2 of 8)" in s1 and "alpha:" not in s1
            s2 = screen("Search: al_", b"l", footer="Ctrl-C Exit")
            assert "0 matches" in s2 and "No matches. Esc clears the filter." in s2 and "Active (2 of 8)" in s2
            s3 = screen("Search: av_", b"\x7fv", footer="Ctrl-C Exit")
            assert "1 of 1" in s3 and "degraded:" in s3 and "ready:" not in s3
            screen("Bot user: bot", b"\r")
            assert calls[-1] == "/v1/admin/agents/degraded"
            filtered = screen("Search: av", b"\x1b", footer="a Show all")
            assert "Esc Clear" in filtered
            filtered_all = screen("All (8, 2 active)", b"a", footer="a Active only")
            assert "Search: av" in filtered_all and "Esc Clear" in filtered_all
            cleared = screen("5 of 8", b"\x1b", footer="a Active only")
            assert "/ Find an agent" in cleared
        elif mode == "empty":
            empty = screen("No active agents (5 inactive agents). Press a to show all.", footer="a Show all")
            assert "Active (0 of 5)" in empty and "0 shown" in empty and "alpha:" not in empty
            listing = screen("All (5, 0 active)", b"\ra", footer="a Active only")
            assert len(calls) == 1
            for i, (row, summary, *lines) in enumerate(agents):
                assert summary in listing
                detail = screen("Bot user: bot", b"\r" if not i else b"j\r")
                assert summary in detail and calls[-1] == "/v1/admin/agents/" + row["id"]
                assert all(line in detail for line in lines)
                screen("All (5, 0 active)", b"\x1b", footer="a Active only")
            back = screen("No active agents (5 inactive agents). Press a to show all.", b"a", footer="a Show all")
            assert "Active (0 of 5)" in back
        elif mode == "refresh":
            s0 = screen("second: Listening.", footer="a Show all")
            assert "Active (2 of 3)" in s0 and "first: Listening." in s0 and "third:" not in s0
            s1 = screen("Active (1 of 3)", b"jr", footer="a Show all")
            assert "1 of 1" in s1 and "second: Listening." in s1 and "first:" not in s1
            d1 = screen("Bot user: bot", b"\r")
            assert calls[-1] == "/v1/admin/agents/second" and "second: Listening." in d1
            d2 = screen("Not listening.", b"r")
            assert calls[-2] == "/v1/admin/agents" and calls[-1] == "/v1/admin/agents/second"
            s2 = screen("third: Listening.", b"\x1b", footer="a Show all")
            assert "Active (1 of 3)" in s2 and "second:" not in s2
            d3 = screen("Bot user: bot", b"\r")
            assert calls[-1] == "/v1/admin/agents/third"
        else:
            listing = screen("ready: Listening.", footer="a Show all")
            assert "Active (2 of 2)" in listing and "If you have access, ask the agent a question." not in listing
            for i, (row, summary, *lines) in enumerate(agents):
                assert f"{row['id']}: Listening." in listing
                detail = screen("Bot user: bot", b"\r" if not i else b"j\r")
                assert summary in detail and calls[-1] == "/v1/admin/agents/" + row["id"]
                assert all(line in detail for line in lines)
                if i + 1 < len(agents):
                    screen("Active (2 of 2)", b"\x1b", footer="a Show all")
        os.write(master, b"q")
        assert child.wait(5) == 0
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        os.close(master)
        os.close(slave)

with tempfile.TemporaryDirectory() as home, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Engine) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    root = pathlib.Path(home)
    cli = pathlib.Path(__file__).resolve().parents[1] / "main.ts"
    team = next((cli.parents[2] / "teams").glob("*/team.json")).parent.name
    path = root / "synthetic"
    token = os.urandom(32).hex().encode()
    path.write_bytes(token)
    path.chmod(0o600)
    (root / "agent-core").mkdir()
    targets = [{"name": name, "team": team, "driver": "remote",
                "settings": {"admin": f"http://127.0.0.1:{server.server_port}", "token-file": source}}
               for name, source in [("demo", str(path)), ("piped", "-")]]
    (root / "agent-core/targets.json").write_text(json.dumps({"targets": targets}))
    failed = False
    for case in (["pipe", "null", "dumb", "stdin", "json"] if mode == "refusals" else [mode]):
        try:
            run(case)
        except Exception as error:
            print(case, type(error).__name__, sys.exc_info()[2].tb_next.tb_lineno)
            failed = True
    sys.exit(int(failed))
