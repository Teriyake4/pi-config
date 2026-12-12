"""Optional POSIX smoke: python3 tests/extensions/subagents/pty-smoke.py.

Requires the project-linked Pi CLI 1.6.0 and its supported Node on PATH.
Native approval cases also require the built filesystem safety binding (`npm run build:native`).
"""

import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import tempfile
import termios
import time
import unicodedata
import unittest

ROOT = Path(__file__).resolve().parents[3]
SDK = ROOT / 'node_modules/@earendil-works/pi-coding-agent'
FIXTURE = Path(__file__).with_name('pty-fixture.ts').resolve()
APPROVAL_FIXTURE = Path(__file__).with_name('pty-native-approval-fixture.ts').resolve()
SGR = re.compile(rb'\x1b\[[0-9;:]*m')
ANSI = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)')
FRAME_START, FRAME_END = b'\x1b[?2026h', b'\x1b[?2026l'
VISIBLE_CURSOR = b'\x1b[?25h' + FRAME_END
CURSOR_POSITION = re.compile(rb'\x1b\[(\d+);(\d+)H' + re.escape(VISIBLE_CURSOR))
# Pi 1.6 fullscreen paints changed rows using CUP to column 1 followed by EL 2.
ROW_WRITE = re.compile(rb'\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H|\x1b\[\?2026l)', re.DOTALL)
ROWS, COLUMNS = 40, 110
ENTER, DOWN, ESCAPE = b'\x1b[13u', b'\x1b[B', b'\x1b[27u'
# Laptop keys: CSI-modified Shift+arrows are what both legacy xterm and Pi's Kitty mode send.
SHIFT_LEFT, SHIFT_UP, SHIFT_DOWN = b'\x1b[1;2D', b'\x1b[1;2A', b'\x1b[1;2B'
CHILD, QUERY, TRANSCRIPT = 'PTY test child', 'pTy-', 'Transcript tail'
BORDER = '─' * 20
FOOTER_CWD = 'agents-footer-workspace'
PICKER_HINT = '↑↓ navigate · Enter open · Esc/Ctrl+C back'
VIEW_HINT = {False: ' enter resume · shift+↑↓ page · shift+← back', True: ' enter steer · x stop · shift+↑↓ page · shift+← back'}
COMPOSER = {False: ' resume › ', True: ' steer › '}
FLEET_SUMMARY = '↓ manage'
NATIVE_FOOTER = (rf'~/{FOOTER_CWD}', r'0\.0%/10k \(auto\)\s+fixture')
CUSTOM_FOOTER = ('PTY custom footer top', 'PTY custom footer middle', 'PTY custom footer bottom')
CUSTOM_FOOTER_EXTRA = ('PTY footer extra one', 'PTY footer extra two')
APPROVAL_CHILD, APPROVAL_COMMAND = 'PTY native approval child', 'printf pty-offline-command'
# Public names (raw agent IDs never appear in the UI).
CHILD_NAME, NESTED_NAME, APPROVAL_NAME = 'pty-child', 'pty-nested', 'approval-child'
CHILD_ROW, APPROVAL_ROW = f'@{CHILD_NAME} {CHILD}', f'@{APPROVAL_NAME} {APPROVAL_CHILD}'
APPROVAL_PAGE = re.compile(r'\[details (\d+)/(\d+) read')
APPROVAL_LOCKED = 'y approve (locked) · d deny · shift+↑↓ page · shift+← back'
APPROVAL_READY = 'y approve · d deny · shift+↑↓ page · shift+← back'


class AgentsPtyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        manifest = SDK / 'package.json'
        if not manifest.is_file():
            raise unittest.SkipTest('Project-linked Pi 1.6.0 SDK is not installed')
        package = json.loads(manifest.read_text())
        if package['version'] != '1.6.0':
            raise unittest.SkipTest(f"Requires Pi 1.6.0, found {package['version']}")
        cls.cli = SDK / package['bin']['pi']
        node = shutil.which('node')
        if not node:
            raise unittest.SkipTest('Node is not on PATH')
        cls.node = os.path.abspath(node)

    def start_pi(self, *, kitty=False, widget=False, custom_footer=False, native_approvals=False, rows=ROWS, columns=COLUMNS):
        self.rows, self.columns = rows, columns
        directory = tempfile.TemporaryDirectory(prefix='agents-pty-')
        self.addCleanup(directory.cleanup)
        work = str(Path(directory.name).resolve())
        cwd = Path(work) / FOOTER_CWD
        cwd.mkdir()
        env = dict(PATH=os.environ['PATH'], HOME=work, XDG_CONFIG_HOME=work, XDG_CACHE_HOME=work,
                   XDG_DATA_HOME=work, TMPDIR=work, PI_CODING_AGENT_DIR=work, PI_OFFLINE='1',
                   PI_TELEMETRY='0', PI_PROGRAM_STATUS='0', PI_TUI_ESC_TIMEOUT='10',
                   PI_HARDWARE_CURSOR='1', TERM='xterm-256color')
        if widget:
            self.trace = Path(work) / 'widget-trace'
            self.trace.touch()
            env['AGENTS_PTY_WIDGET_TRACE'] = str(self.trace)
        if custom_footer:
            env['AGENTS_PTY_CUSTOM_FOOTER'] = '1'
        args = [self.node, str(self.cli), '--offline', '--no-approve', '--no-mcp', '--no-extensions',
                '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
                '--tui-mode', 'fullscreen', '--provider', 'agents-pty-offline', '--model', 'fixture']
        if native_approvals:
            self.approval_trace = Path(work) / 'approval-trace'
            self.approval_trace.touch()
            env['AGENTS_PTY_APPROVAL_TRACE'] = str(self.approval_trace)
            args += ['--extension', str(APPROVAL_FIXTURE)]
        else:
            args += ['--no-session', '--no-tools', '--extension', str(FIXTURE)]
        self.output = bytearray()
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            try:
                os.chdir(cwd)
                os.execve(self.node, args, env)
            except OSError as error:
                os.write(2, f'{error}\n'.encode())
                os._exit(127)
        self.addCleanup(self.stop_pi)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))
        self.expect(b'\x1b[?u', timeout=10, complete_frame=False)
        # Reply as a legacy terminal or agree to Pi's Kitty keyboard protocol query.
        self.keys((b'\x1b[?7u' if kitty else b'') + b'\x1b[?1;2c')
        self.expect('Agents PTY ready', timeout=10)
        self.expect(VISIBLE_CURSOR, timeout=10)
        cursor = list(CURSOR_POSITION.finditer(self.output))[-1]
        self.root_row, self.root_column = int(cursor[1]), int(cursor[2])

    def stop_pi(self):
        try:
            os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        finally:
            os.close(self.fd)
            os.waitpid(self.pid, 0)

    def keys(self, data):
        self.assertEqual(os.write(self.fd, data), len(data))

    def read_output(self, timeout):
        if not select.select([self.fd], [], [], timeout)[0]:
            return None
        try:
            chunk = os.read(self.fd, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            chunk = b''
        self.output.extend(chunk)
        return bool(chunk)

    def recent_output(self):
        recent = ANSI.sub(b'\n', SGR.sub(b'', self.output[-7000:])).decode(errors='replace')
        return '\n'.join([line.strip() for line in recent.splitlines() if line.strip()][-22:])

    def expect(self, value, *, since=0, timeout=4, step='', complete_frame=True):
        options = value if isinstance(value, tuple) else (value,)
        expected = [(option, option.encode() if isinstance(option, str) else option) for option in options]
        deadline = time.monotonic() + timeout
        while True:
            data = self.output[since:]
            if complete_frame:
                start, end = data.find(FRAME_START), data.rfind(FRAME_END)
                data = data[start:end + len(FRAME_END)] if 0 <= start < end else b''
            plain = SGR.sub(b'', data)
            for option, needle in expected:
                if needle in plain:
                    return option
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not self.read_output(remaining):
                break
        self.fail(f'{step + ": " if step else ""}did not see {value!r}; recent Pi output:\n{self.recent_output()}')

    def painted_rows(self, marker=None, since=0):
        if marker is not None:
            self.expect(marker, since=since)
        end = self.output.rfind(FRAME_END) + len(FRAME_END)
        lines = {}
        for match in ROW_WRITE.finditer(self.output[since:end]):
            row = int(match[1])
            text = ANSI.sub(b'', match[2]).decode()
            # This text-only fixture uses ASCII and Pi's single-cell UI glyphs.
            width = sum(2 if unicodedata.east_asian_width(c) in ('W', 'F') else 1
                        for c in text if not unicodedata.combining(c))
            self.assertTrue(1 <= row <= self.rows, f'painted row {row} outside {self.rows} rows')
            self.assertLessEqual(width, self.columns, f'row {row}: {text!r}')
            lines[row] = text.rstrip()
        if marker is not None:
            self.assertTrue(any(marker in line for line in lines.values()), f'{marker!r} not in painted rows: {lines!r}')
        return lines

    def open_agents(self):
        since = len(self.output)
        self.keys(b'/agents\r')
        self.expect(CHILD, since=since, step='open /agents')
        self.expect('↑↓ navigate', since=since, step='render picker controls')
        return since

    def search(self, query):
        since = len(self.output)
        self.keys(query.encode())
        self.expect(query, since=since, step='type into /agents search')
        return since

    def expect_root_editor(self, since, *, draft='', caret=None, step):
        # Each dialog can paint a border. Only proceed on a complete frame with the root editor's caret.
        # The below-editor fleet summary row (when children exist) lifts the bottom-anchored editor by one row.
        column = self.root_column + (len(draft) if caret is None else caret)
        cursors = tuple(f'\x1b[{row};{column}H'.encode() + VISIBLE_CURSOR for row in (self.root_row, self.root_row - 1))
        found = self.expect(cursors, since=since, step=step)
        row = self.root_row - cursors.index(found)
        screen = self.painted_rows()
        fleet = any(FLEET_SUMMARY in text for r, text in screen.items() if r > row)
        self.assertEqual(row, self.root_row - fleet, f'root editor row does not match the fleet row: {screen!r}')
        if draft:
            self.assertEqual(screen.get(row), draft)

    def root_status(self, status='idle'):
        since = len(self.output)
        self.keys(b'/agents status\r')
        self.expect(f'@pty-child [{status}] {CHILD}', since=since, step='submit from the root editor')

    def assert_returns_to_root(self, key, step):
        since = len(self.output)
        self.keys(key)
        self.expect_root_editor(since, step=step)
        self.root_status()
        self.open_agents()

    def check_cancel(self, key, *, kitty=False):
        self.start_pi(kitty=kitty)
        self.open_agents()
        self.expect('No matching children', since=self.search('qzx-missing'))
        self.assert_returns_to_root(key, f'cancel with {key!r}')

    def test_raw_escape(self):
        self.check_cancel(b'\x1b')

    def test_kitty_escape(self):
        self.check_cancel(b'\x1b[27u', kitty=True)

    def test_raw_ctrl_c(self):
        self.check_cancel(b'\x03')

    def test_kitty_ctrl_c(self):
        self.check_cancel(b'\x1b[99;5u', kitty=True)

    def focus_target_child(self):
        # Move off the first matching row so Back must restore the exact focus.
        self.search(QUERY)
        since = len(self.output)
        self.keys(DOWN)
        self.expect(f'→ {CHILD_ROW}', since=since, step='focus the second matching child')

    def open_viewer(self, key, *, name=CHILD_NAME, content=TRANSCRIPT, running=False):
        since = len(self.output)
        self.keys(key)
        self.expect_child_view(since, name=name, content=content, running=running)
        return since

    def expect_child_view(self, since, *, name=CHILD_NAME, content=TRANSCRIPT, running=False):
        self.expect(f'─ {name} ─', since=since, step='open straight into the child viewer')
        self.expect(content, since=since, step='render the requested child content')
        self.expect(VIEW_HINT[running], since=since, step='render viewer key hints')
        self.assertNotIn('F10', '\n'.join(self.painted_rows().values()), 'laptop shortcuts are displayed, not F10')

    def open_composer(self, *, running=False, key=ENTER):
        since = len(self.output)
        self.keys(key)
        self.expect(COMPOSER[running], since=since, step='Enter opens the child composer')
        self.expect('enter send · esc cancel', since=since, step='render composer key hints')
        return since

    def title_row(self, name=CHILD_NAME):
        rows = [row for row, text in self.painted_rows().items() if text.startswith(f'─ {name} ─')]
        self.assertEqual(len(rows), 1, f'missing or ambiguous viewer title: {self.painted_rows()!r}')
        return rows[0]

    def return_to_search(self, key, *, focused=CHILD_ROW):
        since = len(self.output)
        self.keys(key)
        self.expect(QUERY, since=since, step='restore picker query')
        self.expect(f'→ {focused}', since=since, step='restore picked child focus')

    def test_enter_then_back(self):
        self.start_pi(kitty=True)
        self.open_agents()
        self.focus_target_child()
        self.open_viewer(ENTER)
        self.return_to_search(SHIFT_LEFT)
        self.assert_returns_to_root(ESCAPE, 'Escape after Back')

    def test_child_views_keep_exact_actions_search_and_draft(self):
        self.start_pi(kitty=True)
        self.open_agents()
        self.focus_target_child()
        self.open_viewer(ENTER)
        self.open_composer()
        since = len(self.output)
        draft = 'unsent child draft'
        self.keys(draft.encode())
        self.expect(draft, since=since, step='type into the child composer')
        row = self.title_row()
        # The title rule doubles as the Back click target and keeps the draft.
        self.return_to_search(f'\x1b[<0;3;{row}M\x1b[<0;3;{row}m'.encode())
        self.assert_returns_to_root(ESCAPE, 'Escape from restored search')
        self.focus_target_child()
        self.open_viewer(ENTER)
        self.assertNotIn(draft, '\n'.join(self.painted_rows().values()), 'the composer stays hidden until Enter')
        opened = self.open_composer()
        self.expect(draft, since=opened, step='restore unsent child draft after leaving /agents')
        since = len(self.output)
        self.keys(ESCAPE)
        self.expect(VIEW_HINT[False], since=since, step='Esc cancels the draft and hides the composer')
        self.return_to_search(ESCAPE)
        self.open_viewer(ENTER)
        opened = self.open_composer()
        self.assertNotIn(draft, '\n'.join(self.painted_rows(COMPOSER[False].rstrip(), opened).values()), 'Esc dropped the draft')
        self.return_to_search(SHIFT_LEFT)

    def test_fleet_below_editor_opens_exact_child_and_restores_drafts(self):
        self.start_pi(kitty=True, widget=True)
        child_draft = 'unsent fleet child draft'
        # Guard: a nonempty root editor keeps ↓ for itself.
        since = len(self.output)
        self.keys(b'x')
        self.expect_root_editor(since, draft='x', step='type into the root editor')
        since = len(self.output)
        self.keys(DOWN)
        self.expect_root_editor(since, draft='x', step='↓ on a nonempty editor stays in the editor')
        self.assertFalse(any('▸' in text for text in self.painted_rows().values()), 'fleet expanded over a draft')
        since = len(self.output)
        self.keys(b'\x7f')
        self.expect_root_editor(since, step='clear the root draft')

        def expand():
            since = len(self.output)
            self.keys(DOWN)
            self.expect(f'▸ ', since=since, step='↓ on the empty editor expands the fleet')
            rows = [text for text in self.painted_rows().values() if '▸' in text]
            self.assertEqual(len(rows), 1, rows)
            self.assertIn(CHILD_NAME, rows[0])
            self.assertIn('running', rows[0])

        expand()
        since = len(self.output)
        self.keys(ESCAPE)
        self.expect(FLEET_SUMMARY, since=since, step='Esc collapses the fleet')
        self.expect_root_editor(since, step='collapse keeps the root editor')
        expand()
        self.open_viewer(ENTER, running=True)
        self.open_composer(running=True)
        since = len(self.output)
        self.keys(child_draft.encode())
        self.expect(child_draft, since=since, step='edit the child draft opened from the fleet')
        since = len(self.output)
        self.keys(SHIFT_LEFT)
        self.expect_root_editor(since, step='Back returns to the empty root editor')
        expand()
        self.open_viewer(ENTER, running=True)
        opened = self.open_composer(running=True)
        self.expect(child_draft, since=opened, step='restore the child draft')
        self.assertNotIn('child submit', self.trace.read_text().splitlines())

    def footer_rows(self, patterns):
        screen = self.painted_rows()
        footer = {}
        for pattern in patterns:
            matches = [(row, text) for row, text in screen.items() if re.fullmatch(pattern, text)]
            self.assertEqual(len(matches), 1, f'footer line {pattern!r} missing or ambiguous: {screen!r}')
            footer.update(matches)
        self.assertEqual(sorted(footer), list(range(self.rows - len(patterns) + 1, self.rows + 1)))
        return footer

    def check_footer(self, patterns, *, custom_footer=False):
        self.start_pi(kitty=True, custom_footer=custom_footer)
        footer = self.footer_rows(patterns)

        def assert_footer_below_picker(expected):
            # Replay all completed frame updates: unchanged footer rows are not repainted by Pi.
            screen = self.painted_rows()
            self.assertEqual({row: screen.get(row) for row in expected}, expected, '/agents covered the footer')
            controls = [row for row, text in screen.items() if PICKER_HINT in text]
            self.assertEqual(len(controls), 1, 'picker controls should be visible')
            bottom = controls[0] + (screen.get(controls[0] + 1) == '─' * self.columns)
            self.assertLess(bottom, min(expected), 'footer must be below the picker')

        self.expect(PICKER_HINT, since=self.open_agents())
        assert_footer_below_picker(footer)
        query = 'qzx-missing'
        self.expect('No matching children', since=self.search(query))
        assert_footer_below_picker(footer)
        if custom_footer:
            for extra in (CUSTOM_FOOTER_EXTRA, ()):
                since = len(self.output)
                self.keys(b'\x1b[24~')
                self.expect((patterns + extra)[-1], since=since, step='redraw the custom footer at its new height')
                assert_footer_below_picker(self.footer_rows(patterns + extra))
                self.assertTrue(any(query in text for text in self.painted_rows().values()), 'footer resize lost picker search')

        since = len(self.output)
        self.keys(ESCAPE + b'late')  # Buffered text must not leak into the root composer.
        self.expect_root_editor(since, step='close the picker without inserting buffered text')
        after = self.painted_rows()
        self.assertEqual({row: after.get(row) for row in footer}, footer)
        self.assertNotIn(PICKER_HINT, '\n'.join(after.values()))
        self.assertEqual(after[self.root_row], '')
        self.root_status()

    def test_native_footer_stays_below_agents(self):
        self.check_footer(NATIVE_FOOTER)

    def test_changing_height_custom_footer_stays_below_agents(self):
        self.check_footer(CUSTOM_FOOTER, custom_footer=True)

    def test_legacy_shift_arrows_page_jump_and_back_with_border(self):
        # Ordinary (non-Kitty) xterm: Shift+arrows arrive as CSI 1;2 sequences.
        self.start_pi(kitty=False, rows=10, columns=90)
        self.open_agents()
        self.search(QUERY)
        since = len(self.output)
        self.keys(DOWN)
        self.expect(f'→ {CHILD_ROW}', since=since, step='focus the second matching child')
        self.open_viewer(b'\r')
        screen = self.painted_rows()
        hint_row = next(row for row, text in screen.items() if text == VIEW_HINT[False].rstrip())
        self.assertTrue(screen.get(hint_row - 1, '').startswith(BORDER), f'themed rule above the key hint: {screen!r}')
        self.open_composer(key=b'\r')
        draft = 'legacy child draft'
        since = len(self.output)
        self.keys(draft.encode())
        self.expect(draft, since=since, step='type a child draft')
        since = len(self.output)
        self.keys(SHIFT_UP)
        self.expect('Jump to latest', since=since, step='Shift+Up pages the live chat transcript')
        since = len(self.output)
        self.keys(SHIFT_DOWN)
        self.expect(TRANSCRIPT, since=since, step='Shift+Down returns to the tail')
        self.assertNotIn('Jump to latest', '\n'.join(self.painted_rows().values()))
        self.expect(draft, step='paging keeps the child draft')
        self.return_to_search(SHIFT_LEFT)
        since = len(self.output)
        self.keys(b'\x1b')
        self.expect_root_editor(since, step='Escape from search returns to root')
        self.open_agents()
        self.search(QUERY)
        since = len(self.output)
        self.keys(DOWN)
        self.expect(f'→ {CHILD_ROW}', since=since)
        self.open_viewer(b'\r')
        opened = self.open_composer(key=b'\r')
        self.expect(draft, since=opened, step='Shift+Left Back preserved the child draft')

    def test_widget_enter_bursts_do_not_submit_drafts(self):
        self.start_pi(kitty=True, widget=True)
        widget = f'{CHILD_NAME}  {CHILD}'
        row, column = next((row, line.index(CHILD) + 1) for row, line in self.painted_rows(widget).items() if widget in line)
        root_draft, child_draft = 'unsent root draft', 'unsent child draft'
        since = len(self.output)
        caret = len('unsent root ')
        self.keys(root_draft.encode() + b'\x1b[D' * (len(root_draft) - caret))
        self.expect_root_editor(since, draft=root_draft, caret=caret, step='place the caret inside an unsent root draft')
        self.open_viewer(f'\x1b[<0;{column};{row}M\x1b[<0;{column};{row}m'.encode(), running=True)

        self.open_composer(running=True)
        since = len(self.output)
        self.keys(child_draft.encode())
        self.expect(child_draft, since=since, step='arm the next child editor with a real draft')
        since = len(self.output)
        self.keys(SHIFT_LEFT)
        self.expect_root_editor(since, draft=root_draft, caret=caret, step='Back restores the root draft and caret')
        before = self.trace.read_text().splitlines()
        self.assertEqual(before, ['enter'])  # A single deliberate Enter opened the first composer.
        self.open_viewer(f'\x1b[<0;{column};{row}M\x1b[<0;{column};{row}m'.encode(), running=True)
        opened = self.open_composer(running=True, key=ENTER * 3)
        self.expect(child_draft, since=opened, step='burst must not submit the restored draft')
        since = len(self.output)
        self.keys(b' intact')
        self.expect(f'{child_draft} intact', since=since, step='edit the child draft after the burst')
        self.assertEqual(self.trace.read_text().splitlines(), before + ['enter'] * 3)

        since = len(self.output)
        self.keys(SHIFT_LEFT + ENTER * 3)
        self.expect_root_editor(since, draft=root_draft, caret=caret, step='Back then a burst restores the root draft and caret')
        self.assertEqual(self.trace.read_text().splitlines(), before + ['enter'] * 6)
        self.assertNotIn('child submit', self.trace.read_text().splitlines())
        since = len(self.output)
        inserted = 'intact '
        self.keys(inserted.encode())
        self.expect_root_editor(since, draft=root_draft[:caret] + inserted + root_draft[caret:],
                                caret=caret + len(inserted), step='edit at the restored root caret')
        since = len(self.output)
        self.keys(b'\x1b[99;5u')
        self.expect_root_editor(since, step='clear the root draft without submitting it')
        self.root_status('running')
        self.assertEqual(self.trace.read_text().splitlines(), before + ['enter'] * 7)


    def approval_events(self, include_delegation=False):
        # Do not parse a partially appended trace line while the child is active.
        events = [json.loads(line) for line in self.approval_trace.read_text().split('\n')[:-1]]
        # The root delegation decision (and its resolution) is asserted once in start_blocking_approval.
        delegation = {event['id'] for event in events if event['event'] == 'delegate-requested'}
        return events if include_delegation else [event for event in events if event['event'] != 'delegate-requested' and event.get('id') not in delegation]

    def expect_approval_event(self, name, timeout=8):
        deadline = time.monotonic() + timeout
        while True:
            events = self.approval_events(include_delegation=True)
            event = next((event for event in events if event['event'] == name), None)
            if event is not None:
                return event
            remaining = deadline - time.monotonic()
            if remaining <= 0 or self.read_output(min(0.05, remaining)) is False:
                self.fail(f'did not trace {name!r}; events: {events!r}\nrecent Pi output:\n{self.recent_output()}')

    def start_blocking_approval(self):
        self.start_pi(kitty=True, native_approvals=True)
        self.keys(b'Run native approval smoke\r')
        # The root's delegation is approval-gated under the default `command: "prompt"` profile:
        # answer the native No/Yes dialog with Yes before the child's command approval appears.
        delegate = self.expect_approval_event('delegate-requested')
        self.assertEqual(delegate['operation'], 'delegate')
        self.expect('Allow delegate?', step='render root delegation approval')
        self.keys(b'\x1b[B\r')
        request = self.expect_approval_event('requested')
        self.assertEqual(request['operation'], 'command')
        self.assertIs(request['rootIdle'], False, 'the native root must be blocked by its delegate tool call')
        self.assertEqual(self.approval_events(), [request], 'nothing has decided or launched the child command')
        return request

    def expect_approval_details(self, request, since):
        self.expect('Tool: bash', since=since, step='render native Bash approval details')
        self.expect(f'Child: {APPROVAL_NAME}', since=since, step='review the exact child by name')
        self.assertNotIn(request['child'], self.recent_output(), 'raw agent IDs never appear in the approval UI')
        self.expect('[details ', since=since, step='render approval read progress')
        self.expect(' d deny · shift+↑↓ page · shift+← back', since=since, step='render approval key hints')

    def decide_approval(self, request, *, approve):
        showed_command = False
        last_read = 0
        for attempt in range(8):
            lines = [text.strip() for text in self.painted_rows().values()]
            showed_command |= any(APPROVAL_COMMAND in text for text in lines)
            page = next((match for text in lines if (match := APPROVAL_PAGE.search(text))), None)
            self.assertIsNotNone(page, lines)
            read, total = map(int, page.groups())
            self.assertGreater(read, last_read, 'paging did not advance approval details')
            if read == total:
                self.assertIn(APPROVAL_READY, lines, 'approval unlocks only once every detail page was read')
                break
            self.assertGreater(total, 1, 'the approval details must span pages to exercise read-all gating')
            self.assertIn(APPROVAL_LOCKED, lines, 'approval stays locked before all details are read')
            self.assertNotIn(APPROVAL_READY, lines)
            if attempt == 0:
                # y is ignored while locked: nothing resolves and the review stays open.
                self.keys(b'y')
                time.sleep(0.3)
                self.read_output(0.1)
                self.assertEqual(self.approval_events(), [request], 'locked approval must not decide')
            last_read = read
            since = len(self.output)
            self.keys(SHIFT_DOWN)
            self.expect('[details ', since=since, step='page through the exact command request')
        else:
            self.fail('approval details did not reach the last page')
        self.assertTrue(showed_command, 'the ordinary Bash command must be readable before making a decision')
        self.assertEqual(self.approval_events(), [request], 'opening and paging do not decide or launch the command')
        self.keys(b'y' if approve else b'd')

        self.expect_approval_event('root-settled')
        events = self.approval_events()
        self.assertEqual([event['event'] for event in events],
                         ['requested', 'resolved'] + (['backend'] if approve else []) +
                         ['bash-result', 'delegation-result', 'root-settled'])
        self.assertEqual(events[1], {'event': 'resolved', 'id': request['id'],
                                     'outcome': 'approved' if approve else 'denied', 'rootIdle': False})
        if approve:
            self.assertEqual(events[2], {'event': 'backend', 'child': request['child'],
                                         'command': APPROVAL_COMMAND, 'network': 'off'})
        self.assertEqual(events[-3], {'event': 'bash-result', 'isError': not approve,
                                      'text': 'offline backend success' if approve else f'Approval {request["id"]} denied.'})
        self.assertEqual(events[-2], {'event': 'delegation-result', 'isError': False})
        self.assertEqual(events[-1], {'event': 'root-settled', 'aborted': False, 'rootIdle': True})

    def test_native_agents_tree_and_child_actions_during_blocking_prompt(self):
        request = self.start_blocking_approval()
        since = len(self.output)
        self.keys(b'/agents\r')
        self.expect(f'→ {APPROVAL_ROW}', since=since, step='open the real tree during the blocking root prompt')
        self.expect(PICKER_HINT, since=since)
        since = len(self.output)
        self.keys(ESCAPE)
        self.expect_root_editor(since, step='close the tree without stopping the root')
        since = len(self.output)
        self.keys(f'/agents open {APPROVAL_NAME}\r'.encode())
        # Opening a child with a pending approval reviews it before the viewer.
        self.expect(f'─ {APPROVAL_NAME} ─', since=since, step='open the child during the same prompt')
        self.expect_approval_details(request, since)
        self.decide_approval(request, approve=True)

    def use_approvals_shortcut(self, *, approve):
        request = self.start_blocking_approval()
        since = len(self.output)
        self.keys(b'/agents approvals\r')
        child = f'→ {APPROVAL_ROW}'
        view = self.expect(('Tool: bash', child, 'Usage: /agents'), since=since,
                           step='open /agents approvals during the blocking prompt')
        self.assertNotEqual(view, 'Usage: /agents', 'Pi dispatched /agents approvals but the extension rejected it')
        if view == child:
            since = len(self.output)
            self.keys(ENTER)
        self.expect_approval_details(request, since)
        self.decide_approval(request, approve=approve)

    def test_native_approve_through_approvals_shortcut(self):
        self.use_approvals_shortcut(approve=True)

    def test_native_deny_through_approvals_shortcut(self):
        self.use_approvals_shortcut(approve=False)

    def test_native_name_mention_routes_to_saved_child_once(self):
        self.use_approvals_shortcut(approve=False)  # Leave a real, settled native child with a saved conversation.
        self.expect('Offline root completed', step='return to the root after the blocking call')
        before = self.approval_events()
        child = before[0]['child']
        text = 'follow up with exact child'
        mention = f'@{APPROVAL_NAME} {text}'
        since = len(self.output)
        self.keys(mention.encode())
        self.expect(mention, since=since, step='type the child name and message in the root editor')
        since = len(self.output)
        self.keys(ENTER)
        self.expect(f'Sent to @{APPROVAL_NAME} (started).', since=since, timeout=8, step='acknowledge the real child send')
        self.expect_approval_event('mention-settled')
        self.assertEqual(self.approval_events()[len(before):], [
            {'event': 'mention-model', 'text': text, 'childHistory': True},
            {'event': 'mention-settled', 'child': child, 'status': 'completed'},
        ], 'deliver the message once to the saved child without starting another root turn')

    def test_native_approval_widget_preserves_footer_and_root_draft(self):
        request = self.start_blocking_approval()
        marker = 'Needs approval'
        self.expect(marker, step='show the real blocking child in the approval widget')
        draft, caret = 'unsent native root draft', len('unsent native ')
        since = len(self.output)
        self.keys(draft.encode() + b'\x1b[D' * (len(draft) - caret))
        self.expect_root_editor(since, draft=draft, caret=caret, step='place the caret within a busy root draft')
        footer = self.footer_rows((NATIVE_FOOTER[0], r'(?:\S+ )*' + NATIVE_FOOTER[1]))

        def click_approval():
            lines = self.painted_rows()
            hits = [(row, text.index(marker) + 1) for row, text in lines.items()
                    if row < self.root_row and APPROVAL_CHILD in text and marker in text]
            self.assertEqual(len(hits), 1, f'missing or ambiguous approval widget: {lines!r}')
            row, column = hits[0]
            since = len(self.output)
            self.keys(f'\x1b[<0;{column};{row}M\x1b[<0;{column};{row}m'.encode())
            self.expect_approval_details(request, since)

        click_approval()
        screen = self.painted_rows()
        self.assertEqual({row: screen.get(row) for row in footer}, footer, 'approval review covered the footer')
        since = len(self.output)
        self.keys(ESCAPE)
        self.expect_root_editor(since, draft=draft, caret=caret, step='Back restores the busy root draft and caret')
        self.assertEqual(self.approval_events(), [request], 'closing the review must leave the request pending')
        screen = self.painted_rows()
        self.assertEqual({row: screen.get(row) for row in footer}, footer)

        click_approval()
        since = len(self.output)
        self.decide_approval(request, approve=False)
        self.expect_root_editor(since, draft=draft, caret=caret, step='the decision also restores the same draft and caret')
        since = len(self.output)
        self.keys(b'intact ')
        self.expect_root_editor(since, draft=draft[:caret] + 'intact ' + draft[caret:], caret=caret + len('intact '),
                                step='edit at the restored caret without submitting the draft')

    def test_narrow_short_terminal_renders_child_views(self):
        self.start_pi(kitty=True, rows=12, columns=34)
        footer = self.footer_rows(NATIVE_FOOTER)
        opened = self.open_agents()
        self.painted_rows(CHILD, opened)
        self.focus_target_child()
        since = len(self.output)
        self.keys(ENTER)
        self.expect(f'─ {CHILD_NAME} ─', since=since, step='open the viewer in a narrow terminal')

        def title_visible(screen):
            self.assertTrue(any(text.startswith(f'─ {CHILD_NAME} ─') for text in screen.values()), f'title not visible: {screen!r}')

        for composing in (False, True):
            if composing:
                since = len(self.output)
                self.keys(ENTER)
                self.expect(COMPOSER[False].rstrip(), since=since, step='open the composer in a narrow terminal')
            lines, paged = self.painted_rows(), False
            for wrapped in ('W' * (85 % self.columns), 'W' * self.columns):
                for _ in range(6):
                    if wrapped in lines.values():
                        break
                    since = len(self.output)
                    self.keys(SHIFT_UP)
                    self.expect('Jump to latest', since=since, step='page up to a wrapped transcript row')
                    lines, paged = self.painted_rows(), True
                self.assertIn(wrapped, lines.values(), f'wrapped transcript row not visible: {lines!r}')
            if paged:
                since = len(self.output)
                self.keys(b'\x1b[1;2B' * 6)
                self.expect(TRANSCRIPT, since=since, step='page back to the tail')
            if not composing:
                title_visible(self.painted_rows())

        head, tail = 'wrap-head-row', 'draft-last-row-intact'

        def assert_draft_visible(marker):
            screen = self.painted_rows()
            self.assertEqual({row: screen.get(row) for row in footer}, footer)
            self.assertNotIn('Resize terminal', '\n'.join(screen.values()))
            self.assertTrue(any(marker in text for text in screen.values()), f'missing draft text: {screen!r}')

        since = len(self.output)
        self.keys(f'{head} {tail}'.encode())
        self.expect(tail, since=since, step='type a draft wider than the child editor')
        assert_draft_visible(tail)
        self.return_to_search(SHIFT_LEFT)
        since = len(self.output)
        self.keys(ENTER)
        self.expect(f'─ {CHILD_NAME} ─', since=since, step='reopen the viewer')
        since = len(self.output)
        self.keys(ENTER)
        self.expect(tail, since=since, step='restore the wrapped draft in the composer')
        assert_draft_visible(tail)
        if not any(head in line for line in self.painted_rows().values()):
            since = len(self.output)
            self.keys(b'\x1b[97;5u')  # Ctrl+A: reveal the start when only the active wrapped row fits.
            self.expect(head, since=since, step='show the start of the restored draft')
        assert_draft_visible(head)
        since = len(self.output)
        self.keys(b'\x1b[101;5u!')  # Ctrl+E, then edit the end without submitting the draft.
        self.expect(f'{tail}!', since=since, step='edit the end of the restored draft')
        assert_draft_visible(f'{tail}!')
        self.return_to_search(SHIFT_LEFT)
        self.assert_returns_to_root(ESCAPE, 'Escape in a short, narrow terminal')


if __name__ == '__main__':
    unittest.main(verbosity=2)
