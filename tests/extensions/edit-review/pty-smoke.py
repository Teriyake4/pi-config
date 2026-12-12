"""Exercise stock Pi's live edit-review UI through a PTY using only an offline provider."""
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
REVIEW = ROOT / 'extensions/edit-review/index.ts'
FIXTURE = Path(__file__).with_name('pty-fixture.ts').resolve()
CONTEXT = b''.join(f'const marker{i} = {i}\n'.encode() for i in range(1, 9))
BEFORE = b'const answer = 10\n' + CONTEXT + b'const enabled = false\n'
PROPOSED = b'const answer = 20\n' + CONTEXT + b'const enabled = true\n'
EDITED = PROPOSED.replace(b'answer = 20', b'answer = 30')
MIXED = EDITED.replace(b'answer = 30', b'answer = 10')
ROWS, COLUMNS = 40, 110
BORDER = ('─' * COLUMNS).encode()
MENU_LEGEND = 'Enter select · Esc cancel · ↑↓ navigate'.encode()
HUNK_LEGEND = 'Keep[y] Reject[d] Edit[e] · Apply[enter] · ↑↓ navigate'.encode()
HUNK_SHORTCUTS = 'v diff · r refresh · q/Esc close'.encode()

with tempfile.TemporaryDirectory(prefix='edit-review-pty-') as work:
    trace = Path(work) / 'trace'
    (Path(work) / 'demo.txt').write_bytes(BEFORE)
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        env = dict(os.environ, HOME=work, PI_CODING_AGENT_DIR=work, XDG_CONFIG_HOME=work,
                   XDG_CACHE_HOME=work, PI_OFFLINE='1', PI_PROGRAM_STATUS='1', TERM='xterm-256color', EDIT_REVIEW_TEST_TRACE=str(trace))
        os.execvpe('node', ['node', str(CLI), '--offline', '-ne', '-e', str(REVIEW), '-e', str(FIXTURE),
                            '--provider', 'edit-review-offline', '--model', 'fixture'], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLUMNS, 0, 0))
    output = bytearray()

    def records():
        return trace.read_text().splitlines() if trace.exists() else []

    def clean(data):
        return re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', b'', data)

    def screen_rows():
        rows, columns = ROWS, COLUMNS
        screen = [[' '] * columns for _ in range(rows)]
        row = column = index = 0
        saved = (0, 0)
        data = output.decode(errors='replace')

        def scroll():
            screen.pop(0)
            screen.append([' '] * columns)

        while index < len(data):
            byte = ord(data[index])
            if byte == 0x1b and index + 1 < len(data):
                kind = ord(data[index + 1])
                if kind == ord('['):
                    end = index + 2
                    while end < len(data) and not 0x40 <= ord(data[end]) <= 0x7e:
                        end += 1
                    if end >= len(data):
                        break
                    params = data[index + 2:end].lstrip('?>!')
                    values = [int(part) if part.isdigit() else 0 for part in params.split(';')] if params else []
                    first = values[0] if values else 0
                    second = values[1] if len(values) > 1 else 0
                    final = ord(data[end])
                    if final in (ord('H'), ord('f')):
                        row, column = max(0, first - 1), max(0, second - 1)
                    elif final == ord('G'):
                        column = max(0, first - 1)
                    elif final == ord('d'):
                        row = max(0, first - 1)
                    elif final == ord('A'):
                        row = max(0, row - (first or 1))
                    elif final == ord('B'):
                        row = min(rows - 1, row + (first or 1))
                    elif final == ord('C'):
                        column = min(columns - 1, column + (first or 1))
                    elif final == ord('D'):
                        column = max(0, column - (first or 1))
                    elif final == ord('E'):
                        row = min(rows - 1, row + (first or 1)); column = 0
                    elif final == ord('F'):
                        row = max(0, row - (first or 1)); column = 0
                    elif final == ord('K') and row < rows:
                        mode = first
                        if mode == 2: screen[row][:] = [' '] * columns
                        elif mode == 1: screen[row][:column + 1] = [' '] * min(column + 1, columns)
                        else: screen[row][column:] = [' '] * (columns - column)
                    elif final == ord('J'):
                        mode = first
                        if mode == 2: screen = [[' '] * columns for _ in range(rows)]
                        elif mode == 0:
                            if row < rows: screen[row][column:] = [' '] * (columns - column)
                            for line in range(row + 1, rows): screen[line][:] = [' '] * columns
                    elif final == ord('s'):
                        saved = (row, column)
                    elif final == ord('u'):
                        row, column = saved
                    elif final == ord('S'):
                        for _ in range(first or 1): scroll()
                    index = end + 1
                    continue
                if kind in (ord(']'), ord('P'), ord('^'), ord('_')):
                    end = index + 2
                    while end < len(data):
                        if kind == ord(']') and data[end] == '\x07':
                            end += 1; break
                        if data.startswith('\x1b\\', end):
                            end += 2; break
                        end += 1
                    index = end
                    continue
                index += 2
                continue
            if byte == 13:
                column = 0
            elif byte == 10:
                row += 1
                if row >= rows: scroll(); row = rows - 1
            elif byte == 8:
                column = max(0, column - 1)
            elif byte >= 32 and row < rows:
                # Writing the last column wraps only when the next printable character arrives.
                if column >= columns: column = 0; row += 1
                if row >= rows: scroll(); row = rows - 1
                screen[row][column] = data[index]
                column += 1
            index += 1
        return [''.join(line).rstrip().encode() for line in screen]

    def screen_has(value):
        return any(value in line for line in screen_rows())

    def screen_hunk(mark, content, focused=None):
        rows = screen_rows()
        selector = f'[{mark}] +1 -1'.encode()
        for index, row in enumerate(rows):
            if selector not in row or (focused is not None and row.startswith(b'>') != focused):
                continue
            next_selector = next((offset for offset in range(index + 1, len(rows))
                                  if b'] +1 -1' in rows[offset]), len(rows))
            if content in b'\n'.join(rows[index + 1:next_selector]):
                return True
        return False

    def selector_count_pattern(mark):
        return re.compile(rb'\[' + re.escape(mark.encode()) +
                          rb'\] \x1b\[32m\+1\x1b\[39m \x1b\[31m-1\x1b\[39m')

    def wait_selector_color(start, mark):
        pattern = selector_count_pattern(mark)
        wait_for(lambda: pattern.search(bytes(output[start:])) is not None, 8)

    def wait_for(predicate, timeout=10):
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > deadline:
                lines = [line.strip()[-180:] for line in clean(bytes(output)).decode(errors='replace').splitlines() if re.search('[a-zA-Z]{3,}', line)]
                screen = [line.decode(errors='replace') for line in screen_rows() if line.strip()]
                raise AssertionError(f'{records()[-12:]!r}; {lines[-10:]!r}; screen={screen!r}')
            if select.select([fd], [], [], .05)[0]:
                try:
                    output.extend(os.read(fd, 65536))
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    raise AssertionError(output.decode(errors='replace')) from error

    def send(value):
        os.write(fd, value)

    def visible(start=0):
        return clean(bytes(output[start:]))

    def file_bytes(name, expected):
        path = Path(work) / name
        assert path.is_file() and path.read_bytes() == expected, f'{name} does not contain {expected!r}'

    def wait_for_file(name, expected, timeout=10):
        path = Path(work) / name
        wait_for(lambda: path.is_file() and path.read_bytes() == expected, timeout)

    def pending(name):
        start = len(output)
        send(b'/review status\r')
        wait_for(lambda: re.search(rb'(?:A|M)\s+project:"' + re.escape(name.encode()) + rb'"', visible(start)) is not None, 8)

    def wait_footer(added, removed, start=0, timeout=10):
        raw = re.compile(re.escape('Edits: 1 file · '.encode()) + rb'\x1b\[32m\+' + str(added).encode() +
                          rb'\x1b\[39m \x1b\[31m-' + str(removed).encode() + rb'\x1b\[39m')
        plain = f'Edits: 1 file · +{added} -{removed}'.encode()
        wait_for(lambda: raw.search(bytes(output[start:])) is not None and plain in visible(start), timeout)

    def wait_menu_counts(start, name, added, removed):
        raw = re.compile(re.escape(name.encode()) + rb'[^\r\n]{0,160}?\x1b\[32m\+' + str(added).encode() +
                         rb'\x1b\[39m \x1b\[31m-' + str(removed).encode() + rb'\x1b\[39m')
        wait_for(lambda: raw.search(bytes(output[start:])) is not None, 8)

    def no_pending():
        start = len(output)
        send(b'/review status\r')
        wait_for(lambda: b'No pending proposals in scope.' in visible(start), 8)

    def menu_body(title):
        rows = screen_rows()
        for i in range(1, len(rows) - 1):
            if rows[i] == title and rows[i - 1] == BORDER:
                for j in range(i + 2, len(rows) - 1):
                    if rows[j:j + 2] == [MENU_LEGEND, BORDER] and rows[j - 1] == b'':
                        return rows[i + 1:j - 1]
        return []

    def colored_line(raw, line):
        return re.search(rb'(?:\x1b\[[0-9;:]+m)+' + re.escape(line) + rb'\x1b\[(?:22;)?39m', raw) is not None

    def open_menu(name):
        start = len(output)
        send(b'/review\r')
        title = b'Review pending changes'
        wait_for(lambda: any(name.encode() in row for row in menu_body(title)), 8)
        menu = menu_body(title)
        assert menu[:3] == ['→ Review Changes'.encode(), b'  Keep All', b'  Reject All'], menu
        assert b'project:"' + name.encode() + b'"' not in b'\n'.join(menu)
        return start

    def open_panel(name, first_hunk=b'-const answer = 10'):
        menu_start = open_menu(name)
        if name == 'demo.txt':
            wait_menu_counts(menu_start, name, 2, 2)
        start = len(output)
        send(b'\r')
        wait_for(lambda: b'Edit review' in b'\n'.join(screen_rows()) and name.encode() in b'\n'.join(screen_rows()) and
                 b'Keep[y]' in b'\n'.join(screen_rows()) and b'Reject[d]' in b'\n'.join(screen_rows()) and
                 screen_hunk(' ', first_hunk, focused=True), 8)
        return start

    try:
        wait_for(lambda: b'pty-fixture.ts' in output)
        send(b'stage demo\r')
        wait_for(lambda: b'Working' in visible(), 5)
        assert 'start idle=false' in records()
        wait_for(lambda: any(line.startswith('settled aborted=false') for line in records()))
        assert records().index('end idle=false') < records().index('settled aborted=false idle=true'), records()
        file_bytes('demo.txt', PROPOSED)
        pending('demo.txt')
        wait_footer(2, 2)

        # Preserve stock Pi's idle/working lifecycle checks while live bytes remain visible.
        send(b'follow-up prompt\r')
        wait_for(lambda: len([line for line in records() if line.startswith('settled ')]) >= 2)
        assert records()[-1] == 'settled aborted=false idle=true', records()
        file_bytes('demo.txt', PROPOSED)
        pending('demo.txt')
        osc = re.findall(rb'\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)', bytes(output))
        states = [entry.decode(errors='replace').lower().split('state=', 1)[1].split(':', 1)[0] for entry in osc if 'state=' in entry.decode(errors='replace').lower()]
        assert 'working' in states and 'done' in states and max(i for i, state in enumerate(states) if state == 'working') < max(i for i, state in enumerate(states) if state == 'done'), states

        vim = next((path for path in ('/usr/bin/vim', '/opt/homebrew/bin/vim', '/usr/bin/nvim', '/opt/homebrew/bin/nvim') if os.path.isfile(path)), None)
        if not vim:
            raise AssertionError('Vim/Neovim is required for the live hunk PTY regression.')

        menu_start = len(output)
        panel = open_panel('demo.txt')
        raw_menu = bytes(output[menu_start:panel])
        assert colored_line(raw_menu, BORDER), 'menu border should be themed'
        assert colored_line(raw_menu, MENU_LEGEND), 'menu legend should be themed'
        wait_for(lambda: b'-const answer = 10' in visible(panel) and b'+const answer = 20' in visible(panel) and
                 b'-const enabled = false' in visible(panel) and b'+const enabled = true' in visible(panel) and screen_has(b'Lines '), 8)
        rendered = visible(panel)
        assert b'-const enabled = false' in rendered and b'+const enabled = true' in rendered, rendered[-3000:]
        assert b'Keep[y]' in rendered and b'Reject[d]' in rendered and b'Edit[e]' in rendered, rendered[-3000:]
        assert b'const answer = 10' in rendered and b'const answer = 20' in rendered
        panel_rows = screen_rows()
        panel_screen = b'\n'.join(panel_rows)
        assert panel_rows[:4] == [b'Edit review', HUNK_LEGEND, HUNK_SHORTCUTS, b''], panel_screen.decode(errors='replace')
        # The underlying Pi editor can still draw its own border below the panel.
        status_row = next(i for i, row in enumerate(panel_rows) if row.startswith(b'Lines '))
        panel_content = b'\n'.join(panel_rows[:status_row + 1])
        assert BORDER not in panel_rows[:status_row + 2], 'the hunk panel must not draw an outer border'
        assert panel_screen.count(b'Keep[y]') == 1 and panel_screen.count(b'Reject[d]') == 1, panel_screen.decode(errors='replace')
        assert b'\xe2\x94\x80' in panel_screen, 'same-file hunks should be separated by a divider'
        assert b'Hunk' not in panel_screen and b'@@' not in panel_screen, panel_screen.decode(errors='replace')
        assert b'diff --git ' not in panel_screen, panel_screen.decode(errors='replace')
        assert any(row.strip() == b'[ ] demo.txt' for row in panel_rows[:status_row]), panel_content.decode(errors='replace')
        assert b'project:' not in panel_content and b'"demo.txt"' not in panel_content, panel_content.decode(errors='replace')
        assert b'(whole change)' not in panel_content, panel_content.decode(errors='replace')
        assert b'--- ' not in panel_content and b'+++ ' not in panel_content, panel_content.decode(errors='replace')
        gutter_rows = (
            (rb'^\s*1\s+\|\s+-const answer = 10$', 'old line 1'),
            (rb'^\s+1\s+\|\s+\+const answer = 20$', 'new line 1'),
            (rb'^\s*2\s+2\s+\|\s+const marker1 = 1$', 'line 2 context in first hunk'),
            (rb'^\s*10\s+\|\s+-const enabled = false$', 'old line 10'),
            (rb'^\s+10\s+\|\s+\+const enabled = true$', 'new line 10'),
            (rb'^\s*9\s+9\s+\|\s+const marker8 = 8$', 'line 9 context in second hunk'),
        )
        for pattern, description in gutter_rows:
            assert any(re.search(pattern, row) for row in panel_rows), f'{description} gutter missing: {panel_screen.decode(errors="replace")}'
        unmarked_rows = [row for row in panel_rows if b'[ ] +1 -1' in row]
        assert len(unmarked_rows) == 2, panel_screen.decode(errors='replace')
        assert screen_hunk(' ', b'-const answer = 10', focused=True)
        assert screen_hunk(' ', b'-const enabled = false', focused=False)
        raw_panel = bytes(output[panel:])
        assert len(selector_count_pattern(' ').findall(raw_panel)) >= 2, 'both unmarked selector rows need green/red ANSI counts'
        for shortcut_row in (HUNK_LEGEND, HUNK_SHORTCUTS):
            row_start = raw_panel.index(shortcut_row)
            assert colored_line(raw_panel, shortcut_row), raw_panel[max(0, row_start - 45):row_start + len(shortcut_row) + 45]
        for pattern, label in (
            (rb'\x1b\[31m-const answer = ', 'red removed hunk line'),
            (rb'\x1b\[32m\+const answer = ', 'green added hunk line'),
        ):
            assert re.search(pattern, raw_panel), f'{label} was not ANSI-colored in the live selector'

        # Vim remains an isolated replacement-snippet editor for the focused hunk.
        editor_start = len(output)
        send(b'e')
        wait_for(lambda: b'Opening replacement snippet in Vim' in visible(editor_start), 8)
        time.sleep(.5)
        send(b'\x1b:%s/20/30/\r:wq\r')
        wait_for(lambda: b'Edit review' in visible(editor_start) and b'+const answer = 30' in visible(editor_start), 15)
        file_bytes('demo.txt', EDITED)

        # Enter with no marks and the former Space + Y/D path do not publish changes.
        send(b'\r')
        time.sleep(.2)
        file_bytes('demo.txt', EDITED)
        send(b' YD\r')
        time.sleep(.3)
        file_bytes('demo.txt', EDITED)

        # q and Esc discard a marked Reject and reopen an unmarked selector.
        for cancel in (b'q', b'\x1b'):
            reject_mark = len(output)
            send(b'd')
            wait_for(lambda: screen_hunk('R', b'+const answer = 30', focused=True), 8)
            wait_selector_color(reject_mark, 'R')
            file_bytes('demo.txt', EDITED)
            close_start = len(output)
            send(cancel)
            wait_for(lambda: b'Review pending changes' in visible(close_start), 8)
            file_bytes('demo.txt', EDITED)
            send(b'\x1b')
            time.sleep(.2)
            panel = open_panel('demo.txt', b'+const answer = 30')

        # Mixed per-hunk marks leave bytes untouched until one Enter applies the batch.
        reject_mark = len(output)
        send(b'd')
        wait_for(lambda: screen_hunk('R', b'+const answer = 30', focused=True), 8)
        wait_selector_color(reject_mark, 'R')
        file_bytes('demo.txt', EDITED)
        navigation_start = len(output)
        send(b'j')
        wait_for(lambda: screen_hunk(' ', b'-const enabled = false', focused=True), 8)
        keep_mark = len(output)
        send(b'y')
        wait_for(lambda: screen_hunk('K', b'-const enabled = false', focused=True), 8)
        wait_selector_color(keep_mark, 'K')
        file_bytes('demo.txt', EDITED)
        assert screen_hunk('R', b'+const answer = 30', focused=False)
        assert screen_hunk('K', b'-const enabled = false', focused=True)
        apply_start = len(output)
        send(b'\r')
        wait_for_file('demo.txt', MIXED, 15)
        file_bytes('demo.txt', MIXED)
        no_pending()
        wait_for(lambda: not screen_has(b'Edits: 1 file'), 8)
        undo_start = len(output)
        send(b'/review undo\r')
        wait_for_file('demo.txt', EDITED, 15)
        file_bytes('demo.txt', EDITED)
        pending('demo.txt')
        wait_footer(2, 2, start=undo_start)

        # A new-file proposal makes the menu's removed zero observable as raw red SGR.
        send(b'stage keep\r')
        wait_for(lambda: len([line for line in records() if line.startswith('settled ')]) >= 3)
        file_bytes('demo.txt', EDITED)
        file_bytes('keep.txt', b'kept proposal\n')
        pending('keep.txt')
        menu_start = open_menu('keep.txt')
        wait_menu_counts(menu_start, 'keep.txt', 1, 0)
        send(b'jjjj')
        wait_for(lambda: any(line.startswith('→ '.encode()) and b'keep.txt' in line for line in screen_rows()), 8)
        submenu_start = len(output)
        send(b'\r')
        wait_for(lambda: menu_body(b'keep.txt +1 -0') == ['→ Review'.encode(), b'  Keep', b'  Reject', b'  Back'], 8)
        submenu_title = re.compile(re.escape(b'keep.txt') + rb'[^\r\n]{0,160}?\x1b\[32m\+1\x1b\[39m \x1b\[31m-0\x1b\[39m')
        wait_for(lambda: submenu_title.search(bytes(output[submenu_start:])) is not None, 8)
        raw_submenu = bytes(output[submenu_start:])
        assert colored_line(raw_submenu, MENU_LEGEND), 'submenu legend should be themed'
        file_bytes('keep.txt', b'kept proposal\n')
        send(b'\x1b')
        wait_for(lambda: bool(menu_body(b'Review pending changes')), 8)
        print('Stock Pi edit-review PTY passed offline: themed menus and unframed hunk panel, colored counts and diff rows, live lifecycle, Vim snippet edit, deferred Keep/Reject, and Undo.')
    finally:
        os.close(fd)
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
