"""Drive stock Pi's native tool-profile picker through a PTY with an offline provider."""
import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import tempfile
import termios
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
PROFILE_EXTENSION = ROOT / 'extensions/tool-profiles/index.ts'
FIXTURE = Path(__file__).with_name('pty-fixture.ts').resolve()
FOOTER = 'Enter to select · Esc to cancel · ↑↓ navigate'.encode()
TOOL_FOOTER = 'Enter toggle · Ctrl+S save · Esc discard · ↑↓ navigate'.encode()
FG = rb'\x1b\[(?:38;[0-9;]+|9[0-7]|3[0-7])m'
RULE = '─'.encode()
COLUMNS = 116

with tempfile.TemporaryDirectory(prefix='tool-profiles-pty-') as work:
    trace = Path(work) / 'trace'
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        env = dict(os.environ, HOME=work, PI_CODING_AGENT_DIR=work, XDG_CONFIG_HOME=work,
                   XDG_CACHE_HOME=work, PI_OFFLINE='1', TERM='xterm-256color', TOOL_PROFILES_TEST_TRACE=str(trace))
        os.execvpe('node', ['node', str(CLI), '--offline', '-ne', '-e', str(PROFILE_EXTENSION), '-e', str(FIXTURE),
                            '--provider', 'tool-profiles-offline', '--model', 'fixture'], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 42, COLUMNS, 0, 0))
    output = bytearray()

    def plain(data=None):
        source = bytes(output) if data is None else data
        return re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', b'', source)

    def screen_rows():
        # Stock fullscreen Pi repaints changed rows with cursor addressing, not newlines.
        data = bytes(output).rpartition(b'\x1b[?2026l')[0].rsplit(b'\x1b[2J', 1)[-1]
        return {int(row): line for row, line in re.findall(
            rb'\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H|\x1b\[\?2026l|$)', data, re.S)}

    def records():
        return trace.read_text().splitlines() if trace.exists() else []

    def wait_for(predicate, timeout=10):
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > deadline:
                lines = [plain(line).decode(errors='replace').strip() for _, line in sorted(screen_rows().items())]
                raise AssertionError(f'{records()[-20:]!r}; {[line for line in lines if line][-20:]!r}')
            if select.select([fd], [], [], .05)[0]:
                try:
                    output.extend(os.read(fd, 65536))
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    raise AssertionError(output.decode(errors='replace')) from error

    def seen(value, start=0, timeout=10):
        encoded = value.encode() if isinstance(value, str) else value
        wait_for(lambda: plain(bytes(output[start:])).find(encoded) != -1, timeout)

    def key(value, delay=.05):
        os.write(fd, value)
        time.sleep(delay)

    def repeat(value, count):
        for _ in range(count):
            key(value, .02)

    def wait_record(value, timeout=10, *, start=0):
        wait_for(lambda: value in records()[start:], timeout)

    def command(text, expected, timeout=10):
        start = len(output)
        key(text.encode() + b'\r')
        seen(expected, start, timeout)

    def picker_visible():
        return any(plain(line).strip() == b'Tool profiles' for line in screen_rows().values())

    def open_picker():
        start = len(output)
        key(b'/profile\r')
        wait_for(lambda: re.search(re.escape(FOOTER) + rb'.*?\x1b\[\?2026l', bytes(output[start:]), re.S))
        return start

    def finish_picker(value):
        key(value)
        wait_for(lambda: not picker_visible())

    def assert_profile(name, profile_id):
        command('/profile show', f'Profile: {name} [{profile_id}]')

    try:
        seen('pty-fixture.ts', timeout=20)

        # Bare /profile opens on the active row with the normal themed picker frame.
        start = open_picker()
        seen('→ ✓ Write', start)
        rows = screen_rows()
        text = {row: plain(line).strip() for row, line in rows.items()}
        title = next(row for row, line in text.items() if line == b'Tool profiles')
        footer = next(row for row, line in text.items() if line == FOOTER)
        assert text[title + 1] == b'>', 'missing search prompt above the list'
        assert b'Delete' in text[footer - 2] and text.get(footer - 1, b'') == b'', 'missing final management row or blank line before footer'
        assert b'Reload' not in b'\n'.join(text.values()), 'unexpected Reload picker row'
        borders = [title - 1, footer + 1]
        assert text[borders[0]] == text[borders[1]] == RULE * COLUMNS, 'missing picker border lines'
        border_colors = [re.search(b'(' + FG + b')' + RULE, rows[row]) for row in borders]
        assert all(border_colors) and border_colors[0].group(1) == border_colors[1].group(1), 'missing matching border color'
        # Pi may render dim as either a foreground color or SGR faint on the default foreground.
        footer_style = re.search(b'(' + FG + rb'|\x1b\[2m)' + re.escape(FOOTER), rows[footer])
        assert footer_style and footer_style.group(1) != border_colors[0].group(1), f'footer is not muted: {rows[footer]!r}'
        picker = b'\n'.join(text.get(row, b'') for row in range(title, footer + 1))
        assert '↑↓ navigate'.encode() in picker
        assert b'Ctrl+S' not in picker
        raw = bytes(output[start:])
        for label in ('→', '✓', 'Write'):
            assert re.search(FG + label.encode(), raw), f'Missing picker color on {label}'

        # Search is live; a no-match query and Escape leave Write active.
        search_start = len(output)
        key(b'j')
        seen('> j', search_start)
        seen('No matching profiles', search_start)
        finish_picker(b'\x1b')
        assert_profile('Write', 'write')
        key(b'profile history marker\r')
        wait_record('request:profile history marker:write=1')
        seen('Offline response complete.')
        wait_record('state:settled:write:-:write=1')

        # Search and Enter choose a built-in; verify the real policy and cached message prefix.
        start = open_picker()
        key(b'k')
        seen('> k', start)
        seen('→   Ask', start)
        finish_picker(b'\r')
        assert_profile('Ask', 'ask')
        start = open_picker()
        key(b'MIN')
        seen('> MIN', start)
        seen('→   Minimal', start)
        finish_picker(b'\r')
        assert_profile('Minimal', 'minimal')
        key(b'minimal tool probe\r')
        wait_record('loadout:minimal tool probe:active=:declared=:prefix=1')
        wait_record('state:settled:minimal:-:write=0')
        start = open_picker()
        repeat(b'\x1b[A', 2)
        seen('→   Write', start)
        finish_picker(b'\r')
        assert_profile('Write', 'write')

        # A direct display-name selector shares the active-profile boundary without opening the picker.
        write_start = len(records())
        command('/profile Write', 'Write')
        wait_record('state:changed:write:-:write=1', start=write_start)

        # The built-in tool editor uses a themed frame and muted footer with arrow navigation.
        start = open_picker()
        repeat(b'\x1b[B', 5)
        seen('→   Edit', start)
        choose_start = len(output)
        key(b'\r')
        seen('Edit which profile?', choose_start)
        wait_for(lambda: any(plain(line).strip() == b'Edit which profile?' for line in screen_rows().values()))
        choice_rows = screen_rows()
        choice_text = {row: plain(line).strip() for row, line in choice_rows.items()}
        choice_title = next(row for row, line in choice_text.items() if line == b'Edit which profile?')
        assert choice_text[choice_title + 2] == b'', 'profile chooser needs a blank row after search'
        assert all(choice_text[choice_title + 3 + offset] for offset in range(3)), 'profile choices must have no blank rows between them'
        key(b'\r')
        wait_for(lambda: any(plain(line).strip() == TOOL_FOOTER for line in screen_rows().values()))
        toggle_rows = screen_rows()
        toggle_text = {row: plain(line).strip() for row, line in toggle_rows.items()}
        toggle_title = next(row for row, line in toggle_text.items() if line == b'Enabled tools')
        toggle_footer = next(row for row, line in toggle_text.items() if line == TOOL_FOOTER)
        assert toggle_text[toggle_title - 1] == toggle_text[toggle_footer + 1] == RULE * COLUMNS
        assert toggle_text[toggle_title + 2] == b'', 'missing blank line after tool search'
        assert toggle_text[toggle_title + 1].startswith(b'>'), 'missing tool search prompt'
        assert toggle_text[toggle_footer - 1] == b'', 'missing blank line before muted tool-editor footer'
        toggle_frame = b'\n'.join(toggle_text.get(row, b'') for row in range(toggle_title - 1, toggle_footer + 1))
        assert '↑↓ navigate'.encode() in toggle_frame, repr(toggle_text)
        toggle_border = re.search(b'(' + FG + b')' + RULE, toggle_rows[toggle_title - 1])
        toggle_footer_style = re.search(b'(' + FG + rb'|\x1b\[2m)' + re.escape(TOOL_FOOTER), toggle_rows[toggle_footer])
        assert toggle_border and toggle_footer_style and toggle_border.group(1) != toggle_footer_style.group(1), 'tool-editor footer is not muted'
        key(b'\x1b')
        wait_for(picker_visible)
        finish_picker(b'\x1b')

        # Create and edit a custom profile without selecting it.
        start = open_picker()
        seen('→ ✓ Write', start)
        repeat(b'\x1b[B', 3)
        seen('→   Create', start)
        name_start = len(output)
        key(b'\r')
        seen('Profile name', name_start)
        tools_start = len(output)
        key(b'\x15Smoke Custom\r')
        seen('Enabled tools', tools_start)
        permissions_start = len(output)
        key(b'\x1b[115;5u')
        seen('Profile permissions', permissions_start)
        repeat(b'j', 3)
        created_start = len(output)
        key(b'\r')
        seen('Created Smoke Custom. It was not selected.', created_start)

        edit_start = len(output)
        repeat(b'\x1b[B', 2)
        seen('→   Edit', edit_start)
        choose_custom_start = len(output)
        key(b'\r')
        seen('Edit which profile?', choose_custom_start)
        repeat(b'\x1b[B', 3)
        edit_name_start = len(output)
        key(b'\r')
        seen('Profile name', edit_name_start)
        edit_tools_start = len(output)
        key(b'\x15Smoke Custom Edited\r')
        seen('Enabled tools', edit_tools_start)
        edit_permissions_start = len(output)
        key(b'\x13')
        seen('Profile permissions', edit_permissions_start)
        repeat(b'j', 3)
        saved_start = len(output)
        key(b'\r')
        seen('Saved Smoke Custom Edited. It was not selected.', saved_start)
        finish_picker(b'\x1b')

        # Start a deliberately held Ask run, queue Write in the picker, and confirm
        # both the visible notice and the actual active-tool set stay Ask until settlement.
        ask_start = len(records())
        command('/profile Ask', 'Ask')
        wait_record('state:changed:ask:-:write=0', start=ask_start)
        hold_start = len(records())
        key(b'hold profile boundary\r')
        wait_record('request:hold profile boundary:write=0', 15)
        start = open_picker()
        key(b'\x1b[A')
        seen('→   Write', start)
        finish_picker(b'\r')
        seen('Ask · Write (queued)', timeout=8)
        wait_record('state:changed:ask:write:write=0', 8)
        wait_record('state:settled:write:-:write=1', 15, start=hold_start)
        key(b'next after queued profile\r')
        wait_record('request:next after queued profile:write=1', 15)
        assert any(line == 'state:changed:ask:write:write=0' for line in records()), records()
        print('Stock Pi PTY tool-profiles smoke passed offline: live search, themed borders and focus, blank line and muted footer, inert Escape, Ask/Minimal/Write selection, Minimal tool exclusion and cache prefix, custom create/edit, and queued Write at settlement.')
    finally:
        os.close(fd)
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
