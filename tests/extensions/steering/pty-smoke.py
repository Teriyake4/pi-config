"""Drive the installed Pi CLI through a PTY. No network or user config required."""
import errno
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import tempfile
import termios
import time

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
FIXTURE = Path(__file__).with_name('pty-fixture.ts').resolve()

with tempfile.TemporaryDirectory(prefix='steering-pty-') as work:
    trace = Path(work) / 'trace'
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        env = dict(os.environ, HOME=work, PI_CODING_AGENT_DIR=work, XDG_CONFIG_HOME=work,
                   XDG_CACHE_HOME=work, PI_OFFLINE='1', TERM='xterm-256color', STEERING_TEST_TRACE=str(trace))
        os.execvpe('node', ['node', str(CLI), '--offline', '--no-tools', '--no-extensions', '-e', str(FIXTURE), '--no-session',
                           '--provider', 'steering-offline', '--model', 'fixture'], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 110, 0, 0))
    output = bytearray()

    def wait_for(predicate):
        deadline = time.monotonic() + 8
        while not predicate():
            if time.monotonic() > deadline:
                plain = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07', b'\n', bytes(output))
                lines = [line.strip() for line in plain.decode(errors='replace').splitlines() if re.search('[a-zA-Z]{3,}', line)]
                raise AssertionError(f'{records()!r}; {lines[-65:]!r}')
            if select.select([fd], [], [], .05)[0]:
                try:
                    output.extend(os.read(fd, 65536))
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    raise AssertionError(output.decode(errors='replace')) from error

    def seen(value, start=0):
        wait_for(lambda: output.find(value.encode(), start) != -1)

    def keys(value):
        os.write(fd, value)
        time.sleep(.06)

    def records():
        return trace.read_text().splitlines() if trace.exists() else []

    try:
        seen('pty-fixture.ts')
        keys(b'original\r')
        wait_for(lambda: records() == ['request:original'])
        for text, count in [(b'retained', 1), (b'replace me', 2), (b'cancel me', 3)]:
            keys(text + b'\r')
            seen(f'{count} unsent')
        keys(b'\x1bj')
        seen('Unsent follow-ups')
        keys(b'j\r')
        seen('Follow-up #2')
        keys(b'\r')
        seen('Edit follow-up #2')
        keys(b'\x05\x15replacement edited\r')
        seen('replacement edited')
        keys(b'\x1bj')
        keys(b'j')
        keys(b'j\r')
        seen('Follow-up #3')
        offset = len(output)
        keys(b'j\r')
        seen('2 unsent', offset)
        keys(b'\x1bj')
        seen('Unsent follow-ups', offset)
        offset = len(output)
        keys(b'j\r')
        seen('Follow-up #2', offset)
        keys(b'j')
        keys(b'j')
        keys(b'j\r')
        wait_for(lambda: len(records()) >= 6)
        assert records() == ['request:original', 'settled:true', 'request:replacement edited',
                             'settled:false', 'request:retained', 'settled:false'], records()
        offset = len(output)
        keys(b'boundary original\r')
        wait_for(lambda: len(records()) == 7 and records()[-1] == 'request:boundary original')
        keys(b'steered\r')
        seen('1 unsent', offset)
        offset = len(output)
        keys(b'\x1bj')
        seen('Unsent follow-ups', offset)
        offset = len(output)
        keys(b'\r')
        seen('Steer at next boundary', offset)
        keys(b'j')
        keys(b'j\r')
        seen('delivery unconfirmed', offset)
        wait_for(lambda: len(records()) >= 9)
        assert records()[6:] == ['request:boundary original', 'request:steered', 'settled:false'], records()
        offset = len(output)
        keys(b'escape original\r')
        wait_for(lambda: records()[-1] == 'request:escape original')
        keys(b'keep after esc\r')
        seen('#5 keep after esc', offset)
        keys(b'\x1b')
        wait_for(lambda: len(records()) >= 11)
        assert records()[9:] == ['request:escape original', 'settled:true'], records()
        offset = len(output)
        keys(b'\x1bj')
        seen('Unsent follow-ups', offset)
        seen('#5 keep after esc', offset)
        assert records()[-1] == 'settled:true', records()
        keys(b'\x1b')  # Close the queue dialog; there is no active run now.
        keys(b'escape original\r')
        wait_for(lambda: len(records()) == 12)
        offset = len(output)
        keys(b'withhold me\r')
        seen('#6 withhold me', offset)
        offset = len(output)
        keys(b'\x1bj')
        seen('Unsent follow-ups', offset)
        keys(b'j\r')
        seen('Follow-up #6', offset)
        keys(b'j')
        keys(b'j')
        keys(b'j\r')
        seen('start unconfirmed', offset)
        keys(b'\x1bj')
        seen('Resume untouched follow-ups', offset)
        keys(b'j')
        keys(b'j\r')
        seen('This does not retract or retry it', offset)
        keys(b'\r')  # Confirm Yes.
        wait_for(lambda: len(records()) >= 15)
        assert records()[11:] == ['request:escape original', 'settled:true', 'request:keep after esc', 'settled:false'], records()
        print('Stock Pi PTY: queue/edit/cancel, selected interrupt+send, boundary steer, native Esc, and explicit recovery passed.')
    finally:
        os.close(fd)
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
