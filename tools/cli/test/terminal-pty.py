import fcntl, os, pathlib, pty, re, select, signal, struct, subprocess, sys, termios, time

fixture = pathlib.Path(__file__).with_name("terminal-fixture.ts")
env = {"PATH": os.environ["PATH"], "TERM": "xterm"}
screen = b"agent-42 | OK"
exit_screen = b"\x1b[?1049l"

def size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def settings(fd):
    return subprocess.check_output(["stty", "-a"], stdin=fd, env=env, stderr=subprocess.DEVNULL)

def read_until(master, marker):
    data = b""
    end = time.monotonic() + 3
    while marker not in data:
        if not select.select([master], [], [], max(0, end - time.monotonic()))[0]:
            raise AssertionError("screen timeout")
        data += os.read(master, 65536)
    return data

def save(name, data):
    if len(sys.argv) == 3:
        with open(sys.argv[2], "ab") as f:
            f.write(name.encode() + b"\n" + data + b"\n")

def run(case, key, code, expected=None):
    master, slave = pty.openpty()
    size(slave, 80, 24)
    child = None
    try:
        before = settings(slave)
        minimal = env.copy()
        if case == "plain": minimal["NO_COLOR"] = "1"
        if case == "dumb": minimal["TERM"] = "dumb"
        if case == "unset": del minimal["TERM"]
        child = subprocess.Popen([sys.argv[1], fixture], env=minimal, start_new_session=True,
            stdin=subprocess.DEVNULL if case == "null" else slave,
            stdout=subprocess.PIPE if case == "pipe" else slave, stderr=slave if code == 3 else subprocess.DEVNULL)
        if code == 64:
            assert child.wait(3) == 64
            data = child.stdout.read() if child.stdout else os.read(master, 1024)
            assert data == b"terminal-required" and settings(slave) == before
            return

        data = read_until(master, b"!")
        assert b"\x1b[?1049h" in data and b"\x1b[?25l" in data and b"\x1b[?7l" in data
        assert not termios.tcgetattr(slave)[3] & (termios.ICANON | termios.ECHO)
        if case == "lost":
            os.close(master)
            master = None
            assert child.wait(3) == 129
            return
        if case in ("quit", "plain"):
            save(case + " 80x24", data)
            os.write(master, b"\x1a\x1b[A\x1b[B\x1b[C\x1b[Djk/\r\t\x1br?\x1b")
            actions = b"updownrightleftdownupsearchenterrefreshhelp!"
            data += read_until(master, b"2:" + actions)
            size(slave, 60, 15)
            child.send_signal(signal.SIGWINCH)
            small = read_until(master, b"agent-core agents list")
            assert b"sample | remote" in small and b"60x15" in small and b"80x24" in small and screen not in small
            save(case + " floor", small)
            # Esc redraws the floor after j has been processed, before the resize.
            os.write(master, b"j\x1b")
            small += read_until(master, b"agent-core agents list")
            size(slave, 80, 24)
            child.send_signal(signal.SIGWINCH)
            restored = read_until(master, b"!")
            assert b"3:" + actions in restored
            data += small + restored
        if isinstance(key, bytes): os.write(master, key)
        else: child.send_signal(key)
        status = child.wait(3)
        data += read_until(master, exit_screen)
        if code == 3:
            while select.select([master], [], [], 0)[0]: data += os.read(master, 65536)
            error = b"TypeError" if case == "draw" else b"Error"
            tail = data.partition(exit_screen)[2]
            if status != code: print("crash exit", status, "escapes after restore", tail.count(b"\x1b"), flush=True)
            if case == "quit-reject": assert tail == b""
            else: assert tail.splitlines() == [b"ERROR " + error]
        assert status == code
        if expected is not None:
            assert re.findall(rb"\d+:\w*!", data) == [b"0:!", *expected]
        assert data.count(b"\x1b[?7h") == 1 and data.index(b"\x1b[?7l") < data.index(b"\x1b[?7h") < data.index(exit_screen)
        save(case + " restore", data[data.index(b"\x1b[?7h"):])
        after = settings(slave)
        save(case + " before", before)
        save(case + " after", after)
        assert before == after and data.count(exit_screen) == data.count(b"\x1b[?25h") == 1
        assert screen in data and b"\x1b[7A" not in data and b"52;c;" not in data
        assert bool(re.search(rb"\x1b\[[0-9;]*m", data)) == (case != "plain")
    finally:
        if child and child.poll() is None:
            child.kill()
            child.wait()
        os.close(slave)
        if master is not None: os.close(master)

failed = False
for case, key, code, *expected in [
    ("quit", b"q", 0), ("plain", b"q", 0), ("interrupt", b"\x03", 130),
    # A trailing q also ends the fixture if the interrupt was lost.
    ("esc-up", b"\x1b\x1b[Aq", 0, [b"1:!", b"1:up!"]),
    ("alt-up", b"\x1b[1;3Aq", 0, [b"0:up!"]),
    ("esc-int", b"\x1b\x03q", 130, [b"1:!", b"1:interrupt!"]),
    ("int", signal.SIGINT, 130), ("term", signal.SIGTERM, 143), ("hup", signal.SIGHUP, 129),
    ("sigquit", signal.SIGQUIT, 128 + signal.SIGQUIT), ("tstp", signal.SIGTSTP, 128 + signal.SIGTSTP),
    ("draw", b"x", 3), ("exception", b"u", 3), ("rejection", b"p", 3), ("two", b"2", 3), ("exit", b"e", 7),
    ("quit-reject", b"z", 3),
    ("lost", None, 129), *((name, None, 64) for name in ("pipe", "null", "dumb", "unset")),
]:
    try:
        run(case, key, code, *expected)
        print(case, code, flush=True)
    except Exception:
        print("failed", case, sys.exc_info()[2].tb_next.tb_lineno, flush=True)
        failed = True
sys.exit(int(failed))
