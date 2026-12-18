"""Drives an interactive Claude Code session in a pseudo-terminal: send text and keys, wait for screen text."""
import os, pty, re, select, struct, fcntl, termios, time, signal

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]|[\x00-\x08\x0e-\x1f]")

class TUI:
    def __init__(self, args, cwd, rows=50, cols=200, env=None):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(cwd)
            os.execvpe(args[0], args, {**os.environ, **(env or {}), "TERM": "xterm-256color"})
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.raw = ""
        self.mark = 0

    def pump(self, secs=0.2):
        end = time.time() + secs
        while time.time() < end:
            r, _, _ = select.select([self.fd], [], [], 0.05)
            if r:
                try:
                    data = os.read(self.fd, 65536).decode("utf8", "replace")
                except OSError:
                    return
                self.raw += data

    def text(self, since_mark=True):
        raw = self.raw[self.mark if since_mark else 0:]
        raw = re.sub(r"\x1b\[(\d*)C", lambda m: " " * int(m.group(1) or 1), raw)
        return ANSI.sub("", raw)

    def wait(self, pattern, timeout=180):
        rx = re.compile(pattern, re.S)
        end = time.time() + timeout
        while time.time() < end:
            self.pump(0.3)
            if rx.search(self.text()):
                return True
        return False

    def settle(self, quiet=4, timeout=300):
        """Wait until the screen stops changing for `quiet` seconds."""
        end = time.time() + timeout
        last, since = len(self.raw), time.time()
        while time.time() < end:
            self.pump(0.5)
            if len(self.raw) != last:
                last, since = len(self.raw), time.time()
            elif time.time() - since >= quiet:
                return True
        return False

    def dismiss(self):
        """Closes Claude Code's own offers (such as teaching auto mode) that would take the next keys."""
        if "Teachautomode" in self.text(False)[-3000:].replace(" ", ""):
            os.write(self.fd, b"\x1b"); self.settle(quiet=2, timeout=10)

    def send(self, s, enter=True):
        self.dismiss()
        self.mark = len(self.raw)
        os.write(self.fd, s.encode())
        if enter:
            # A slash command's menu takes a moment to settle; an Enter before that picks the menu's entry and runs nothing
            time.sleep(1.5)
            os.write(self.fd, b"\r")

    def key(self, k):
        os.write(self.fd, {"enter": b"\r", "esc": b"\x1b", "down": b"\x1b[B", "up": b"\x1b[A", "tab": b"\t"}.get(k, k.encode()))

    def close(self):
        try:
            os.kill(self.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
