#!/usr/bin/env python3
# Runs a command in a pseudo-terminal for the TUI tests. Usage: pty_driver.py COLS ROWS -- CMD [ARGS...]
# Reads JSON lines on stdin: {"keys": "..."} writes the text to the terminal, {"resize": [c, r]}
# resizes it (the child gets SIGWINCH). Everything the child draws is copied to stdout. Stdlib only.
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import fcntl


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    cmd = sys.argv[sys.argv.index('--') + 1:]
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(cmd[0], cmd)
    set_size(fd, cols, rows)
    os.kill(pid, signal.SIGWINCH)
    stdin = sys.stdin.fileno()
    out = sys.stdout.buffer
    pending = b''
    stdin_open = True
    while True:
        watch = [fd] + ([stdin] if stdin_open else [])
        try:
            ready, _, _ = select.select(watch, [], [], 0.05)
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b''
            if not data:
                break
            out.write(data)
            out.flush()
        if stdin_open and stdin in ready:
            chunk = os.read(stdin, 65536)
            if not chunk:
                stdin_open = False
                os.kill(pid, signal.SIGTERM)
                continue
            pending += chunk
            while b'\n' in pending:
                line, pending = pending.split(b'\n', 1)
                if not line.strip():
                    continue
                msg = json.loads(line)
                if 'keys' in msg:
                    os.write(fd, msg['keys'].encode())
                if 'resize' in msg:
                    set_size(fd, msg['resize'][0], msg['resize'][1])
    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status))


main()
