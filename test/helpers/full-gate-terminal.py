import errno
import importlib.util
import json
import os
import hashlib
import plistlib
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import types
from pathlib import Path


source_path = Path(sys.argv[1])
scenario = sys.argv[2]
source = source_path.read_text()


def require(value, message):
    if not value:
        raise AssertionError(message)


_GATE_TOKEN = b"APERTURE-GATE-INDETERMINATE"
_RELAYED_TOKEN = b"BODY-REPORTED-INDETERMINATE"
_NOTICE = b"full gate rewrote or withheld body output carrying its token; original output retained at "


def relayed(data):
    return data.replace(_GATE_TOKEN, _RELAYED_TOKEN)


def split_notice(stderr):
    stderr = bytes(stderr)
    at = stderr.find(_NOTICE)
    if at < 0:
        return stderr, []
    require(stderr.endswith(b"\n") and stderr.count(_NOTICE) == 1, "retained-output notice was not one line")
    named = stderr[at + len(_NOTICE):-1].decode().split(", ")
    return stderr[:at], named


def namespace():
    scope = {"__file__": str(source_path), "__name__": "terminal_owner_test"}
    exec(compile(source, str(source_path), "exec"), scope)
    scope["_source_write_job_output"] = scope["_write_job_output"]
    accepted = {11: bytearray(), 12: bytearray()}
    calls = []

    def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
        if interrupted is not None and interrupted.is_set():
            return 0
        calls.append((fd, bytes(payload)))
        accepted[fd].extend(payload)
        return len(payload)

    scope["sys"] = types.SimpleNamespace(
        platform="linux",
        executable=sys.executable,
        stdout=types.SimpleNamespace(fileno=lambda: 11),
        stderr=types.SimpleNamespace(fileno=lambda: 12),
    )
    scope["_write_job_output"] = write
    owner = scope["TerminalOutput"]()
    scope["_ACTIVE_TERMINAL_OUTPUT"] = owner
    return scope, owner, accepted, calls


def bounded_namespace():
    scope, owner, accepted, calls = namespace()
    sizes = {11: 0, 12: 0}
    digests = {11: hashlib.sha256(), 12: hashlib.sha256()}
    markers = {11: 0, 12: 0}
    tails = {11: b"", 12: b""}
    last_writes = {}

    def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
        if interrupted is not None and interrupted.is_set():
            return 0
        last_writes[fd] = bytes(payload)
        observed = tails[fd] + bytes(payload)
        markers[fd] += observed.count(b"APERTURE-GATE-INDETERMINATE reason=")
        tails[fd] = observed[-len(b"APERTURE-GATE-INDETERMINATE reason=") + 1:]
        sizes[fd] += len(payload)
        digests[fd].update(payload)
        return len(payload)

    scope["_write_job_output"] = write
    scope["_bounded_marker_counts"] = markers
    scope["_bounded_last_writes"] = last_writes
    return scope, owner, sizes, digests


def reason_order():
    for output_first in (False, True):
        for retirement in (False, True):
            scope, owner, accepted, calls = namespace()
            if output_first:
                owner.fail_output("required stderr unavailable")
            owner.request("timeout", "primary timeout")
            if not output_first:
                owner.fail_output("required stderr unavailable")
            if retirement:
                owner.fail_retirement("required receipt removal failed")
            require(owner.publish(0) == 98, "uncertainty returned a result")
            marker = bytes(accepted[11])
            expected = b"cleanup" if retirement else b"timeout"
            require(b"reason=" + expected + b":" in marker, "arrival order changed precedence")
            require(b"primary timeout" in marker and b"required stderr unavailable" in marker,
                    "primary diagnostic or output uncertainty was lost")
            require(marker.count(b"APERTURE-GATE-INDETERMINATE") == 1, "multiple publications")
            for path in owner.evidence_paths:
                require(Path(path).exists() and str(path).encode() in marker, "retained evidence unnamed")


def required_hold():
    scope, owner, accepted, calls = namespace()
    cursor = {"offset": 0, "source_line_start": True, "output_line_start": True, "retain_output": True}
    owner.request(None, None, stdout_cursor=cursor)
    capture = owner.add_capture("stderr")
    capture.write(b"HELD\n")
    owner.close_captures()
    require(owner.publish(0) == 98, "required prior hold certified raw success")
    require(cursor["retain_output"] and Path(capture.name).exists(), "required evidence was deleted")
    require(b"reason=cleanup:" in accepted[11], "required hold lacked uncertainty")


def replacement_failure():
    scope, owner, accepted, calls = namespace()
    require(owner.prepare_recovery() and owner.stage_recovery(b"PRIOR_VALID\n"), "initial record not staged")
    original = Path(owner.recovery_path).read_bytes()

    class FailedSync:
        def __getattr__(self, name):
            return getattr(os, name)

        def fsync(self, descriptor):
            raise OSError("controlled record sync failure")

    scope["os"] = FailedSync()
    owner.request("timeout", "primary timeout")
    require(owner.publish(98) == 98, "failed replacement passed")
    require(Path(owner.recovery_path).read_bytes() == original, "failed replacement destroyed prior record")
    require(b"reason=timeout:" in accepted[11] and b"record sync failure" in accepted[11],
            "usable channel did not receive the applicable storage refusal")
    require(len(calls) == 1, "replacement failure entered another publisher")
    require(not owner.recovery_staged, "failed selected record was reported staged")
    require(all(Path(path).exists() for path in owner.evidence_paths), "replacement evidence discarded")


def blocked_delivery():
    scope, owner, accepted, calls = namespace()
    owner.request("timeout", "primary timeout", stdout_deadline=10)
    reader, writer = os.pipe()
    error_reader, error_writer = os.pipe()
    try:
        os.set_blocking(writer, False)
        full = False
        for _ in range(128):
            try:
                os.write(writer, b"x" * 65536)
            except BlockingIOError:
                full = True
                break
        require(full, "bounded pipe fill did not reach pressure")
        os.set_blocking(writer, True)
        scope["sys"].stdout = types.SimpleNamespace(fileno=lambda: writer)
        scope["sys"].stderr = types.SimpleNamespace(fileno=lambda: error_writer)
        scope["clock_now"] = lambda: 10
        scope["time"] = types.SimpleNamespace(sleep=lambda seconds: require(False, "expired writer slept"))
        scope["_write_job_output"] = scope["_source_write_job_output"]
        require(owner.publish(98) == 98, "blocked delivery passed")
        require(owner.marker_attempted and owner.recovery_staged, "blocked record not independently staged")
        require(b"reason=timeout:" in Path(owner.recovery_path).read_bytes(), "wrong record retained")
        require(os.get_blocking(writer), "descriptor mode was not restored")
        os.close(error_writer)
        error_writer = None
        with os.fdopen(error_reader, "rb") as errors:
            error_reader = None
            require_undelivered_named(errors.read(), b"timeout", "a blocked declaration")
    finally:
        for descriptor in (writer, reader, error_writer, error_reader):
            if descriptor is not None:
                os.close(descriptor)


def phase_reserve():
    scope, owner, accepted, calls = namespace()
    clock = [0.0]
    sleeps = [0]

    def sleep(seconds):
        sleeps[0] += 1
        require(sleeps[0] <= 1000, "phase relay exceeded fixed attempts")
        clock[0] += seconds

    scope["clock_now"] = lambda: clock[0]
    scope["time"] = types.SimpleNamespace(sleep=sleep)
    scope["_read_job_state"] = lambda *args: None
    scope["_write_job_output"] = scope["_source_write_job_output"]
    owner.set_deadline(10)
    reader, writer = os.pipe()
    try:
        os.set_blocking(writer, False)
        full = False
        for _ in range(128):
            try:
                os.write(writer, b"x" * 65536)
            except BlockingIOError:
                full = True
                break
        require(full, "bounded pipe fill did not reach pressure")
        scope["sys"].stdout = types.SimpleNamespace(fileno=lambda: writer)
        path = Path(tempfile.gettempdir()) / "phase-stdout"
        path.write_bytes(b"READY\n")
        cursor = {"offset": 0, "source_line_start": True, "output_line_start": True}
        state, offset = scope["_wait_job_phase"](
            "unused", None, None, "private", ("ready",), 0, 5, threading.Event(), str(path), cursor
        )
        require(state is None and offset == 0 and clock[0] == 5, "phase consumed cleanup reserve")
        require(owner.deadline == 10, "operation bound replaced terminal bound")

        clock[0] = 0
        sleeps[0] = 0
        cancel_event = threading.Event()

        def cancel_during_write(fd, payload, deadline=None, logical_state=None, interrupted=None):
            cancel_event.set()
            return scope["_source_write_job_output"](
                fd, payload, deadline, logical_state, interrupted=interrupted
            )

        scope["_write_job_output"] = cancel_during_write
        state, offset = scope["_wait_job_phase"](
            "unused", None, None, "private", ("ready",), 0, 5, cancel_event, str(path), cursor
        )
        require(state is None and offset == 0, "cancelled phase published a stale state")
        require(cancel_event.is_set() and clock[0] < 0.1, "blocked output delayed phase cancellation")
    finally:
        os.close(writer)
        os.close(reader)


def public_finalizers(mode):
    scope, owner, accepted, calls = namespace()
    created = []
    original = scope["TerminalOutput"]

    def create():
        selected = original()
        created.append(selected)
        return selected

    scope["TerminalOutput"] = create
    clock = [10]
    scope["clock_now"] = lambda: clock[0]
    events = []
    prior = object()

    def handler(number, value):
        if value is prior and mode == "handler":
            raise OSError("controlled handler restoration failed")
        return prior

    scope["signal"] = types.SimpleNamespace(SIGINT=2, SIGTERM=15, SIGHUP=1, signal=handler)

    class Environment:
        environ = {"APERTURE_GATE_TIME_LEFT_S": "12"}

        def __getattr__(self, name):
            return getattr(os, name)

    scope["os"] = Environment()

    class Storage:
        def __getattr__(self, name):
            return getattr(tempfile, name)

        def mkstemp(self, **kwargs):
            if mode == "creation":
                raise OSError("controlled recovery creation failed")
            if mode == "clock":
                clock[0] += 3
            return tempfile.mkstemp(**kwargs)

    scope["tempfile"] = Storage()
    scope["establish_reaping_contract"] = lambda: events.append("reaping")
    scope["enable_subreaper"] = lambda: None

    class Receipt:
        def __init__(self):
            events.append("receipt")
            if mode == "clock":
                path = created[-1].recovery_path
                require(path is not None and Path(path).exists(), "receipt preceded recovery custody")

        def close(self):
            if mode == "receipt":
                raise OSError("controlled receipt removal failed")

    scope["SupervisorReceipt"] = Receipt

    def body(root, command, environment, started, receipt, interrupted):
        events.append("body")
        selected = created[-1]
        if mode in ("receipt", "handler"):
            selected.set_deadline(started + 12)
        else:
            require(started == 10 and selected.deadline == 22, "preparation restarted caller clock")
        if mode == "clock":
            require(clock[0] == 13, "preparation time was not observed")
            return 17
        selected.request("timeout", "primary timeout")
        return 98

    scope["run_supervised"] = body
    code = scope["run"](["--", "not-executed"])
    marker = bytes(accepted[11])
    if mode == "creation":
        require(events == [] and code == 98, "storage failure started productive work")
        require(b"recovery creation failed" in marker, "creation failure skipped usable refusal channel")
    elif mode == "clock":
        require(code == 17 and clock[0] == 13 and not marker, "clock/result changed")
    elif mode == "handler":
        # Handlers are restored after publication, so a failed restore cannot add or change a declaration.
        require(code == 98 and marker.startswith(_GATE_TOKEN + b" reason=timeout: primary timeout")
                and declarations(marker, bytes(accepted[12])) == [marker[:-1]],
                "handler restoration changed the published declaration: " + repr(marker[:160]))
    else:
        require(code == 98 and b"reason=cleanup:" in marker, "required finalizer lost cleanup precedence")
        require(b"primary timeout" in marker and mode.encode() in marker, "finalizer diagnostic lost")


def retire_fixture_allocation(path, _deadline):
    shutil.rmtree(path)


def linux_output(raw, marked=False, multiple_markers=False, marker_payload_override=None,
                 expected_output=None, expected_no_verdict=None, late_newline=False):
    scope, owner, accepted, calls = namespace()
    scope["_remove_gate_scratch"] = retire_fixture_allocation
    scope["clock_now"] = lambda: 0
    scope["capture_snapshot"] = lambda *args, **kwargs: {"snapshot": "same", "budget": 20, "slowest": 1}
    marker = b"APERTURE-GATE-INDETERMINATE reason=capacity: child\n"
    if marker_payload_override is not None:
        marker_payload = marker_payload_override
    elif multiple_markers:
        marker_payload = marker + b"BETWEEN\n" + marker + b"TAIL\n"
    elif marked:
        marker_payload = marker[:-1] + (b"" if late_newline else b"\nTAIL\n")
    else:
        marker_payload = b""
    stdout_capture = None

    class Process:
        def __init__(self, *args, **kwargs):
            nonlocal stdout_capture
            stdout_capture = kwargs["stdout"]
            kwargs["stdout"].write(b"OUT\n" + marker_payload)
            kwargs["stdout"].flush()
            kwargs["stderr"].write(b"ERR_ONCE\n")
            kwargs["stderr"].flush()

        def poll(self):
            return raw

        def wait(self):
            return raw

    scope["subprocess"] = types.SimpleNamespace(Popen=Process)
    suffix_appended = False

    def wait_for_owned_children(deadline):
        nonlocal suffix_appended
        if late_newline and not suffix_appended:
            stdout_capture.write(b"\nTAIL\n")
            stdout_capture.flush()
            suffix_appended = True
        return True

    scope["wait_for_owned_children"] = wait_for_owned_children
    receipt = types.SimpleNamespace(path="private-receipt", token="private-token")
    result = scope["run_supervised"](
        Path.cwd(), ["not-executed"], {"APERTURE_GATE_TIME_LEFT_S": "20"}, 0, receipt, threading.Event()
    )
    owner.close_captures()
    original = Path(stdout_capture.name).read_bytes()
    require(owner.publish(result) == raw, "coordinator changed raw result")
    stderr, named = split_notice(accepted[12])
    require(stderr == b"ERR_ONCE\n", "ordinary stderr replayed more than once")
    promoted_only = raw == 98 and original.count(_GATE_TOKEN) == 1
    require(bool(named) == (_GATE_TOKEN in original and not promoted_only),
            "retained-output notice did not follow whether body text was altered")
    if named:
        require(stdout_capture.name in named and Path(stdout_capture.name).read_bytes() == original,
                "altered stdout was not retained byte for byte and named")
    if expected_output is not None:
        expected = expected_no_verdict if raw == 98 and expected_no_verdict is not None else expected_output
    elif multiple_markers and raw == 98:
        expected = b"OUT\nBETWEEN\nTAIL\n" + marker
    elif multiple_markers:
        expected = b"OUT\nBETWEEN\nTAIL\n" + relayed(marker + marker)
    else:
        expected = b"OUT\nTAIL\n" + marker if marked else b"OUT\n"
    actual = bytes(accepted[11])
    require(actual == expected, f"stdout/candidate progress changed for result {raw}: {actual!r} != {expected!r}")
    return owner


def linux_multiple_markers():
    for result in (0, 17, 98):
        linux_output(result, multiple_markers=True)
    marker = b"APERTURE-GATE-INDETERMINATE reason=capacity: child\n"
    for count in (1, 8, 32):
        payload = marker * count
        owner = linux_output(
            17,
            marker_payload_override=payload,
            expected_output=b"OUT\n" + relayed(payload),
            expected_no_verdict=b"OUT\n" + marker,
        )
        staged = [row for row in owner.outputs if "range_count" in row]
        require(len(staged) == 1 and staged[0]["range_count"] == count,
                "marker replay staging grew with the marker count")
    owner = linux_output(
        98,
        marker_payload_override=marker * 32,
        expected_output=b"OUT\n" + relayed(marker * 32),
        expected_no_verdict=b"OUT\n" + marker,
    )
    require(sum(row["name"] == "candidate" for row in owner.outputs) == 1,
            "no-verdict candidate selection grew with the marker count")
    owner = linux_output(17, marker_payload_override=b"", expected_output=b"OUT\n")
    require(not any("range_count" in row for row in owner.outputs),
            "marker-free output created an extra stage")

    chunk_prefix_size = 65536 - 4 - len(marker) // 2
    chunk_prefix = b"x" * (chunk_prefix_size - 1) + b"\n"
    linux_output(
        17,
        marker_payload_override=chunk_prefix + marker + b"TAIL\n",
        expected_output=b"OUT\n" + chunk_prefix + b"TAIL\n" + relayed(marker),
    )
    long_marker = b"APERTURE-GATE-INDETERMINATE reason=" + b"x" * (2 * 65536) + b"\n"
    linux_output(
        17,
        marker_payload_override=long_marker + b"TAIL\n",
        expected_output=b"OUT\nTAIL\n" + relayed(long_marker),
    )

    def replay_history(split_marker):
        scope, owner, accepted, calls = namespace()
        scope["clock_now"] = lambda: 0
        scope["_ACTIVE_TERMINAL_OUTPUT"] = owner
        stdout = owner.add_capture("stdout", replay=False)
        stderr = owner.add_capture("stderr", replay=False)
        stderr.write(b"ERR_ONCE\n")
        stdout.write(b"PREFIX\n")
        if split_marker:
            stdout.write(marker[:-1])
            stdout.flush()
            cursor = {"offset": 0, "source_line_start": True, "output_line_start": True}
            scope["_stream_stdout"](stdout.name, cursor)
            scope["_stream_stdout"](stdout.name, cursor)
            stdout.write(b"\nTAIL\n")
        else:
            stdout.write(marker + b"TAIL\n")
            cursor = {"offset": 0, "source_line_start": True, "output_line_start": True}
        stdout.flush()
        for _ in range(5):
            previous = cursor["offset"]
            scope["_stream_stdout"](stdout.name, cursor, final=True)
            if cursor["offset"] == previous and cursor["offset"] == Path(stdout.name).stat().st_size:
                break
        stderr.flush()
        require(scope["_emit_job_stderr"](
            stderr.name, stdout.name, 17, True, cursor, None
        ), "diverging-prefix output did not stage")
        require(owner.publish(17) == 17, "diverging-prefix result changed")
        return bytes(accepted[11]), cursor

    complete_history, complete_cursor = replay_history(False)
    late_history, late_cursor = replay_history(True)
    expected_history = b"PREFIX\nTAIL\n" + relayed(marker)
    require(complete_history == expected_history and late_history == expected_history,
            "diverging prefixes duplicated or skipped accepted output")
    require((complete_cursor["offset"], complete_cursor["source_line_start"],
             complete_cursor["output_line_start"], complete_cursor["verdict"])
            == (late_cursor["offset"], late_cursor["source_line_start"],
                late_cursor["output_line_start"], late_cursor["verdict"]),
            "late newline did not converge on the same accepted cursor")
    linux_output(17, marked=True, late_newline=True,
                 expected_output=b"OUT\nTAIL\n" + relayed(marker))
    darwin_output("late-newline")

    scope, owner, accepted, calls = namespace()
    capture = owner.add_capture("stdout")
    capture.write(marker)
    capture.flush()
    scope["_ACTIVE_TERMINAL_OUTPUT"] = owner
    cursor = {"offset": 0, "source_line_start": True, "output_line_start": True}
    original_os = scope["os"]
    append_attempts = [0]

    class ShortJournalWrite:
        def __getattr__(self, name):
            return getattr(original_os, name)

        def write(self, descriptor, payload):
            if len(payload) == 16:
                append_attempts[0] += 1
                return original_os.write(descriptor, payload[:8])
            return original_os.write(descriptor, payload)

    scope["os"] = ShortJournalWrite()
    scope["_stream_stdout"](capture.name, cursor, final=True)
    require(cursor["offset"] == 0 and cursor["retain_output"],
            "partial journal append advanced the stdout cursor")
    require(owner.output_complete is False and owner.verdict_range_count == 0,
            "partial journal append was accepted")
    journal_path = owner.verdict_journal_path
    require(journal_path is not None and Path(journal_path).stat().st_size == 8,
            "partial journal evidence was discarded")
    scope["_stream_stdout"](capture.name, cursor, final=True)
    require(append_attempts[0] == 1 and cursor["offset"] == 0,
            "ambiguous journal append was retried or skipped")
    owner.close_captures()
    require(Path(capture.name).exists(), "partial append discarded original capture")

    scope, owner, accepted, calls = namespace()
    stdout = owner.add_capture("stdout")
    stdout.write(marker)
    stdout.flush()
    stderr = owner.add_capture("stderr")
    stderr.write(b"ERR_ONCE\n")
    stderr.flush()
    require(owner.record_verdict_range(0, len(marker)), "stage-failure range setup failed")
    scope["_ACTIVE_TERMINAL_OUTPUT"] = owner
    cursor = {"offset": len(marker), "verdict": (0, len(marker)), "output_line_start": True}

    class FailedStageSync:
        def __getattr__(self, name):
            return getattr(original_os, name)

        def fsync(self, descriptor):
            raise OSError("injected stage sync failure")

    scope["os"] = FailedStageSync()
    require(not scope["_emit_job_stderr"](
        stderr.name, stdout.name, 17, True, cursor, None
    ), "failed combined stage was accepted")
    require(cursor["retain_output"] and owner.output_complete is False,
            "failed combined stage did not poison output custody")
    staged = [row for row in owner.outputs if "range_count" in row]
    require(len(staged) == 1 and Path(staged[0]["path"]).exists(),
            "failed combined stage evidence was discarded")
    require(Path(stdout.name).exists() and Path(owner.verdict_journal_path).exists(),
            "failed combined stage lost its source evidence")
    require(bytes(accepted[11]) == b"", "failed combined stage published duplicate bytes")
    owner.close_captures()


def linux_journal_short_write():
    scope, owner, _, _ = namespace()
    scope["_remove_gate_scratch"] = retire_fixture_allocation
    now = 0
    phases = []
    polls = []
    appends = 0
    marker = b"APERTURE-GATE-INDETERMINATE reason=capacity: "
    original_os = scope["os"]
    stream = scope["_stream_stdout"]

    class ShortJournalWrite:
        def __getattr__(self, name):
            return getattr(original_os, name)

        def write(self, descriptor, payload):
            nonlocal appends
            if len(payload) == 16:
                appends += 1
                return original_os.write(descriptor, payload[:8])
            return original_os.write(descriptor, payload)

    class ExitedBody:
        def __init__(self, *args, **kwargs):
            self.__class__.scratch = Path(kwargs["env"]["DISCORD_SURFACE_GATE_SCRATCH"])
            capture = kwargs["stdout"]
            self.__class__.capture = Path(capture.name)
            capture.write(b"OUT\n" + marker + b"x" * 65536 + b"\n")
            capture.flush()

        def poll(self):
            return 17

        def wait(self):
            return 17

    def sleep(seconds):
        nonlocal now
        now += seconds

    def snapshot(root, environment, phase, deadline, *args, **kwargs):
        phases.append((phase, now))
        if now >= deadline:
            raise TimeoutError("source verification reserve exhausted")
        return {"snapshot": "same", "budget": 20, "slowest": 1}

    def observe_stream(path, cursor, *args, **kwargs):
        polls.append((cursor["offset"], not owner.output_complete))
        return stream(path, cursor, *args, **kwargs)

    scope.update(os=ShortJournalWrite(), subprocess=types.SimpleNamespace(Popen=ExitedBody),
                 clock_now=lambda: now, time=types.SimpleNamespace(sleep=sleep), POLL_SECONDS=1,
                 capture_snapshot=snapshot, wait_for_owned_children=lambda deadline: True,
                 _stream_stdout=observe_stream)
    try:
        result = scope["run_supervised"](
            Path.cwd(), ["not-executed"], {"APERTURE_GATE_TIME_LEFT_S": "20"}, 0,
            types.SimpleNamespace(path="private-receipt", token="private-token"), threading.Event()
        )
    finally:
        owner.close_captures()
    require(owner.publish(result) == 98 and appends == 1 and owner.verdict_range_count == 0,
            "short append was accepted or retried")
    require(phases == [("before", 0), ("after", 0)] and not any(poisoned for _, poisoned in polls),
            f"short append consumed cleanup time or retried a poisoned cursor: {phases}, {len(polls)} polls")
    require(owner.cursor["offset"] == len(b"OUT\n"), "split marker lost its accepted boundary")
    require(not ExitedBody.scratch.exists(), "drained Linux allocation was retained")
    require(ExitedBody.capture.exists() and Path(owner.verdict_journal_path).stat().st_size == 8,
            "short append lost the original capture or partial journal")


def linux_adopted_child_drain():
    def setup():
        scope, _, _, _ = namespace()
        state = {"adopted": False}
        now = [0]

        class ReapingOS:
            WNOHANG = os.WNOHANG

            def __getattr__(self, name):
                return getattr(os, name)

            def waitpid(self, pid, options):
                require(options == os.WNOHANG, "child drain used a blocking wait")
                if pid == -1:
                    if not state["adopted"]:
                        state["adopted"] = True
                        return 101, 0
                    return 0, 0
                if pid == 101:
                    state["adopted"] = True
                    return 101, 0
                if pid == 202:
                    return 0, 0
                raise ChildProcessError

        scope.update(
            os=ReapingOS(),
            direct_children=lambda: [202] if state["adopted"] else [101],
            clock_now=lambda: now[0],
            time=types.SimpleNamespace(sleep=lambda seconds: now.__setitem__(0, now[0] + seconds)),
            POLL_SECONDS=1,
        )
        return scope, state, now

    scope, _, _ = setup()
    require(scope["live_owned_children"]() == [202],
            "drain accepted the first reap without seeing its adopted writer")

    scope, _, now = setup()
    require(scope["wait_for_owned_children"](1) is False,
            "wait reported drain while the adopted writer was live")
    require(now[0] == 1, "adopted writer wait exceeded its caller deadline")

    empty, _, _, _ = namespace()

    class NoChildrenOS:
        WNOHANG = os.WNOHANG

        def __getattr__(self, name):
            return getattr(os, name)

        def waitpid(self, _pid, _options):
            raise ChildProcessError

    empty.update(os=NoChildrenOS(), direct_children=lambda: [], clock_now=lambda: 0,
                 time=types.SimpleNamespace(sleep=lambda _seconds: None), POLL_SECONDS=1)
    require(empty["live_owned_children"]() == [], "an empty child tree did not drain")
    require(empty["wait_for_owned_children"](1) is True, "an empty child tree lost its clean result")

    unavailable, _, _, _ = namespace()

    class ChildStillExistsOS:
        WNOHANG = os.WNOHANG

        def __getattr__(self, name):
            return getattr(os, name)

        def waitpid(self, _pid, _options):
            return 0, 0

    def unreadable_children():
        raise OSError("injected child ownership read failure")

    unavailable.update(os=ChildStillExistsOS(), direct_children=unreadable_children,
                       clock_now=lambda: 0, time=types.SimpleNamespace(sleep=lambda _seconds: None),
                       POLL_SECONDS=1)
    try:
        unavailable["wait_for_owned_children"](1)
    except OSError:
        pass
    else:
        raise AssertionError("unknown child ownership was accepted as drained")


def linux_final_relay_reserve(*, permanent=False):
    scope, owner, _, _ = namespace()
    scope["_remove_gate_scratch"] = retire_fixture_allocation
    now = [0]
    phases = []
    pipe_output = bytearray()
    write_times = []
    stdout_data = b"OUT\nTAIL\n"
    original_os = os

    class BackpressuredOS:
        blocking = True

        def __getattr__(self, name):
            return getattr(original_os, name)

        def get_blocking(self, descriptor):
            require(descriptor == 11, "final relay inspected the wrong descriptor")
            return self.blocking

        def set_blocking(self, descriptor, value):
            require(descriptor == 11, "final relay changed the wrong descriptor")
            self.blocking = value

        def write(self, descriptor, payload):
            require(descriptor == 11, "final relay wrote to the wrong descriptor")
            write_times.append(now[0])
            if permanent:
                if len(write_times) == 1:
                    pipe_output.extend(payload[:4])
                    return 4
                raise BrokenPipeError(errno.EPIPE, "stdout closed after accepting a prefix")
            if now[0] < 19:
                raise BlockingIOError("stdout becomes writable after the verification reserve")
            pipe_output.extend(payload)
            return len(payload)

    class ExitedBody:
        def __init__(self, *args, **kwargs):
            self.scratch = Path(kwargs["env"]["DISCORD_SURFACE_GATE_SCRATCH"])
            self.capture = Path(kwargs["stdout"].name)
            kwargs["stdout"].write(stdout_data)
            kwargs["stdout"].flush()
            kwargs["stderr"].write(b"")
            kwargs["stderr"].flush()

        def poll(self):
            return 0

        def wait(self):
            return 0

    def sleep(seconds):
        now[0] += seconds

    def snapshot(_root, _environment, phase, deadline, _interrupted, *, stop_deadline):
        phases.append((phase, now[0]))
        if phase == "after" and now[0] >= stop_deadline - scope["SNAPSHOT_STOP_RESERVE_SECONDS"]:
            raise TimeoutError("source verification reserve exhausted")
        return {"snapshot": "same", "budget": 20, "slowest": 1}

    scope.update(os=BackpressuredOS(), _write_job_output=scope["_source_write_job_output"],
                 subprocess=types.SimpleNamespace(Popen=ExitedBody),
                 clock_now=lambda: now[0], time=types.SimpleNamespace(sleep=sleep), POLL_SECONDS=1,
                 capture_snapshot=snapshot, wait_for_owned_children=lambda _deadline: True)
    try:
        result = scope["run_supervised"](
            Path.cwd(), ["not-executed"], {"APERTURE_GATE_TIME_LEFT_S": "20"}, 0,
            types.SimpleNamespace(path="private-receipt", token="private-token"), threading.Event()
        )
    finally:
        owner.close_captures()

    cutoff = scope["CLEANUP_RESERVE_SECONDS"]
    reserve = scope["SNAPSHOT_STOP_RESERVE_SECONDS"]
    require(phases == [("before", 0), ("after", now[0])], "source snapshots did not bracket the run")
    require(now[0] < 20 - reserve, "final stdout relay consumed the source verification reserve")
    require(not any(value >= 20 - cutoff for value in write_times),
            "final stdout relay attempted delivery past its verification cutoff")
    expected_output = stdout_data[:4] if permanent else b""
    if permanent:
        require(phases[-1] == ("after", 0) and write_times == [0, 0],
                "permanent stdout failure delayed source verification or retried the closed pipe")
    require(result == 0 and pipe_output == expected_output, "stdout relay lost the accepted prefix or changed the body result")
    require(owner.cursor["offset"] == len(expected_output) and owner.output_complete is False,
            "final relay did not preserve its last accepted offset")
    capture = next(output["path"] for output in owner.outputs if output["name"] == "stdout")
    require(Path(capture).exists() and Path(capture).read_bytes() == stdout_data,
            "final relay discarded the unread stdout capture")


def linux_verifier_cleanup(*, setup_error=False):
    scope, owner, _, _ = namespace()
    allocations = []

    class ExitedBody:
        def __init__(self, *args, **kwargs):
            allocations.append(Path(kwargs["env"]["DISCORD_SURFACE_GATE_SCRATCH"]))
            if setup_error:
                raise OSError("body spawn failed")

        def poll(self):
            return 0

        def wait(self):
            return 0

    def snapshot(_root, _environment, phase, *_args, **_kwargs):
        if phase == "after":
            raise scope["SnapshotCleanupError"]("after verifier cleanup remains uncertain")
        return {"snapshot": "same", "budget": 20, "slowest": 1}

    scope.update(subprocess=types.SimpleNamespace(Popen=ExitedBody),
                 capture_snapshot=snapshot, clock_now=lambda: 0,
                 wait_for_owned_children=lambda _deadline: True,
                 _remove_gate_scratch=retire_fixture_allocation)
    result = scope["run_supervised"](
        Path.cwd(), ["not-executed"], {"APERTURE_GATE_TIME_LEFT_S": "20"}, 0,
        types.SimpleNamespace(path="private-receipt", token="private-token"), threading.Event()
    )
    require(result == 98 and owner.retirement_complete is False, "uncertain verifier cleanup did not decline retirement")
    require(len(allocations) == 1 and allocations[0].is_dir(), "uncertain verifier cleanup retired its scratch")


def linux_incomplete_marker():
    marker = b"APERTURE-GATE-INDETERMINATE reason="
    tail = b"timeout: child"

    def split_capture():
        scope, owner, accepted, _ = namespace()
        scope["clock_now"] = lambda: 0
        capture = owner.add_capture("stdout", replay=False)
        stderr = owner.add_capture("stderr")
        prefix = b"OUT\n"
        partial_marker = b"APERTURE-GATE-INDETERMINATE reas"
        capture.write(prefix + partial_marker)
        capture.flush()
        cursor = {"offset": 0, "source_line_start": True, "output_line_start": True}
        first = scope["_stream_stdout"](capture.name, cursor, deadline=20)
        require(first == len(prefix) and bytes(accepted[11]) == prefix,
                "split marker prefix changed ordinary output")
        capture.write(b"on=" + tail)
        capture.flush()
        final = scope["_stream_stdout"](capture.name, cursor, final=True, deadline=20)
        return scope, owner, accepted, capture, stderr, cursor, final, prefix + marker + tail

    scope, owner, accepted, capture, stderr, cursor, final, data = split_capture()
    require(final is None and bytes(accepted[11]) == b"OUT\n",
            "unterminated marker was relayed as ordinary stdout")
    owner.request("timeout", "parent timeout", stdout_cursor=cursor, stdout_deadline=20)
    require(scope["_emit_job_stderr"](stderr.name, capture.name, 98, True, cursor, 20),
            "timeout output could not be staged")
    staged = next(Path(output["path"]) for output in owner.outputs if output.get("pending_marker"))
    capture.close()
    Path(capture.name).unlink()
    require(owner.publish(98) == 98, "incomplete marker changed the supervisor result")
    require(bytes(accepted[11]).count(marker) == 1, "supervisor published two terminal records")
    require(cursor["offset"] == len(b"OUT\n"), "incomplete marker changed the accepted offset")
    require(staged.read_bytes() == data[len(b"OUT\n"):] and os.fsencode(staged) in accepted[11],
            "incomplete marker range was not retained and reported")
    require(owner.verdict_range_count == 0, "incomplete marker created an unbounded journal entry")
    owner.close_captures()

    for result in (0, 98):
        scope, owner, accepted, capture, stderr, cursor, final, data = split_capture()
        require(final is None and bytes(accepted[11]) == b"OUT\n",
                "normal output relayed an incomplete marker before its result was known")
        require(scope["_stream_stdout"](capture.name, cursor, deadline=20) is None
                and cursor["offset"] == len(b"OUT\n"), "a later phase advanced the pending marker")
        owner.request(None, None, stdout_cursor=cursor, stdout_deadline=20)
        require(scope["_emit_job_stderr"](stderr.name, capture.name, result, True, cursor, 20),
                "normal output could not be staged")
        capture.close()
        Path(capture.name).unlink()
        require(owner.publish(result) == result and bytes(accepted[11]) == relayed(data),
                "normal result did not relay the incomplete marker rewritten")
        require(cursor["offset"] == len(data), "normal relay lost its accepted offset")
        owner.close_captures()

    raw_scope, raw_owner, raw_accepted, _ = namespace()
    raw_scope["clock_now"] = lambda: 0
    raw_data = b"RAW_EXIT_98\n"
    raw_capture = raw_owner.add_capture("stdout", replay=False)
    raw_stderr = raw_owner.add_capture("stderr")
    raw_capture.write(raw_data)
    raw_capture.flush()
    raw_cursor = {"offset": 0, "source_line_start": True, "output_line_start": True}
    raw_final = raw_scope["_stream_stdout"](raw_capture.name, raw_cursor, final=True, deadline=20)
    require(raw_final == len(b"RAW_EXIT_98\n"), "literal raw exit 98 output was withheld")
    require(raw_scope["_emit_job_stderr"](raw_stderr.name, raw_capture.name, 98, True, raw_cursor, 20),
            "literal raw exit 98 output could not be staged")
    require(raw_owner.publish(98) == 98 and bytes(raw_accepted[11]) == b"RAW_EXIT_98\n",
            "literal raw exit 98 was rewritten as a terminal marker")
    raw_owner.close_captures()

    for reason in ("timeout", "cleanup"):
        scoped, selected_owner, selected_accepted, selected_capture, selected_stderr, selected_cursor, selected_final, selected_data = split_capture()
        require(selected_final is None, "incomplete marker was not held for " + reason)
        selected_owner.request(reason, "parent " + reason, stdout_cursor=selected_cursor, stdout_deadline=20)
        require(scoped["_emit_job_stderr"](
            selected_stderr.name, selected_capture.name, 98, True, selected_cursor, 20
        ), "failed output could not be staged for " + reason)
        require(selected_owner.publish(98) == 98, reason + " changed the supervisor result")
        require(bytes(selected_accepted[11]).count(marker) == 1,
                reason + " published an incomplete child marker and a second verdict")
        retained = next(Path(output["path"]) for output in selected_owner.outputs if output.get("pending_marker"))
        require(retained.read_bytes() == selected_data[len(b"OUT\n"):] and os.fsencode(retained) in selected_accepted[11],
                reason + " discarded the incomplete marker evidence")
        selected_owner.close_captures()


_CHILD_MARKER = b"APERTURE-GATE-INDETERMINATE reason="


def complete_records(stdout):
    # A record over 512 bytes reaches stdout shortened, and its locator names the whole line.
    lines = [line for line in bytes(stdout).split(b"\n")[:-1] if line.startswith(_CHILD_MARKER)]
    return [Path(line.rpartition(b"...; full declaration at ")[2].decode()).read_bytes()[:-1]
            if b"...; full declaration at " in line else line for line in lines]


def staged_child_output(child_output, result, fail_stderr=False):
    scope, owner, accepted, _ = namespace()
    scope["clock_now"] = lambda: 0
    relayed = scope["_write_job_output"]

    def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
        if fail_stderr and fd == 12:
            raise OSError(errno.EPIPE, "stderr reader closed")
        return relayed(fd, payload, deadline, logical_state, interrupted=interrupted)

    scope["_write_job_output"] = write
    capture = owner.add_capture("stdout", replay=False)
    stderr = owner.add_capture("stderr", replay=False)
    capture.write(child_output)
    capture.flush()
    stderr.write(b"ERR\n")
    stderr.flush()
    cursor = {"offset": 0, "source_line_start": True, "output_line_start": True}
    while scope["_stream_stdout"](capture.name, cursor, final=True, deadline=20) not in (None, len(child_output)):
        pass
    owner.request(None, None, stdout_cursor=cursor, stdout_deadline=20)
    require(scope["_emit_job_stderr"](stderr.name, capture.name, result, True, cursor, 20),
            "child output could not be staged")
    owner.close_captures()
    return owner, accepted, cursor


def staged_raw_markers(owner):
    rows = [row for row in owner.outputs if "range_count" in row]
    require(len(rows) == 1, "raw child markers were not staged once")
    return rows[0]["path"]


def linux_child_marker_stderr_failure():
    child_marker = _CHILD_MARKER + b"timeout: child\n"
    for label, child_output in (
        ("pending", b"OUT\n" + child_marker[:-1]),
        ("one raw", b"OUT\n" + child_marker),
        ("three raw", b"OUT\n" + child_marker * 3),
    ):
        owner, accepted, _ = staged_child_output(child_output, 17, fail_stderr=True)
        require(owner.publish(17) == 98, label + " stderr failure kept the raw result")
        records = complete_records(accepted[11])
        require(len(records) == 1 and b"reason=cleanup:" in records[0],
                label + " child marker and stderr failure left " + str(len(records))
                + " terminal records: " + repr(bytes(accepted[11])))


def linux_raw_marker_retirement_failure():
    raw = (_CHILD_MARKER + b"capacity: child\n") * 3
    for result in (0, 17):
        owner, accepted, _ = staged_child_output(b"OUT\n" + raw, result)
        withheld = staged_raw_markers(owner)
        owner.fail_retirement("supervisor receipt removal failed: injected")
        require(owner.publish(result) == 98, "retirement failure kept raw result " + str(result))
        records = complete_records(accepted[11])
        require(len(records) == 1 and b"reason=cleanup:" in records[0],
                "retirement failure after raw markers left " + str(len(records)) + " terminal records")
        require(Path(withheld).exists() and Path(withheld).read_bytes() == raw and withheld.encode() in records[0],
                "withheld raw markers were not retained exactly and named")


def linux_raw_marker_reason_withheld():
    raw = (_CHILD_MARKER + b"capacity: child\n") * 3
    for result in (17, 98):
        owner, accepted, cursor = staged_child_output(b"OUT\n" + raw, 17)
        withheld = staged_raw_markers(owner)
        owner.request("timeout", "primary timeout")
        require(owner.output_complete and owner.retirement_complete, "reason case lost its complete flags")
        require(owner.publish(result) == 98, "reason kept raw result " + str(result))
        records = complete_records(accepted[11])
        require(len(records) == 1 and b"reason=timeout:" in records[0],
                "reason with raw markers left " + str(len(records)) + " terminal records")
        require(Path(withheld).exists() and Path(withheld).read_bytes() == raw and withheld.encode() in records[0],
                "withheld raw markers were not retained exactly and named")
        require(cursor["retain_output"], "withheld raw markers left output custody released")


def blocked_stderr_stdout_recoverable():
    scope, owner, accepted, _ = namespace()
    clock = [0.0]
    diagnostics = b"DIAG\n" + _CHILD_MARKER + b"capacity: child\n"
    reader, writer = os.pipe()
    try:
        os.set_blocking(writer, False)
        full = False
        for _ in range(128):
            try:
                os.write(writer, b"x" * 65536)
            except BlockingIOError:
                full = True
                break
        require(full, "bounded pipe fill did not reach pressure")
        os.set_blocking(writer, True)
        relayed = scope["_write_job_output"]

        def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
            if fd == writer:
                return scope["_source_write_job_output"](fd, payload, deadline, logical_state, interrupted=interrupted)
            return relayed(fd, payload, deadline, logical_state, interrupted=interrupted)

        scope["_write_job_output"] = write
        scope["sys"].stderr = types.SimpleNamespace(fileno=lambda: writer)
        scope["clock_now"] = lambda: clock[0]
        scope["time"] = types.SimpleNamespace(sleep=lambda seconds: clock.__setitem__(0, clock[0] + seconds))
        stdout = owner.add_capture("stdout")
        stderr = owner.add_capture("stderr")
        stdout.write(diagnostics)
        stderr.write(b"ERR\n")
        owner.close_captures()
        owner.request(None, None, stdout_deadline=1)
        require(owner.publish(17) == 98, "blocked stderr kept the raw result")
        require(clock[0] >= 1, "blocked stderr did not use up the deadline")
        records = complete_records(accepted[11])
        require(len(records) == 1 and b"reason=cleanup:" in records[0],
                "blocked stderr left " + str(len(records)) + " terminal records")
        require(Path(stdout.name).exists() and Path(stdout.name).read_bytes() == diagnostics and stdout.name.encode() in records[0],
                "stdout diagnostics were not retained exactly and named")
        require(b"reason=cleanup:" in Path(owner.recovery_path).read_bytes(), "terminal record not staged")
    finally:
        os.close(writer)
        os.close(reader)


def linux_post_exit_cancel():
    if sys.platform != "linux":
        return
    scope, owner, accepted, calls = namespace()
    scope["_remove_gate_scratch"] = retire_fixture_allocation
    phases = []
    interrupted = threading.Event()
    actor = None

    with tempfile.TemporaryDirectory(prefix="terminal-adopted-child-") as actor_root:
        actor_path = Path(actor_root) / "actor-exit"
        ready_path = Path(actor_root) / "actor-ready"

        class Process:
            def __init__(self, *args, **kwargs):
                nonlocal actor
                kwargs["stdout"].write(b"OUT\n")
                kwargs["stdout"].flush()
                kwargs["stderr"].write(b"ERR_ONCE\n")
                kwargs["stderr"].flush()
                actor_code = (
                    "import pathlib,signal,sys,time\n"
                    "target=pathlib.Path(sys.argv[1])\n"
                    "ready=pathlib.Path(sys.argv[2])\n"
                    "def stopped(signum, frame):\n"
                    " target.write_text('terminated')\n"
                    " raise SystemExit(0)\n"
                    "signal.signal(signal.SIGTERM, stopped)\n"
                    "ready.write_text('ready')\n"
                    "time.sleep(8)\n"
                    "target.write_text('self-destructed')\n"
                )
                actor = subprocess.Popen(
                    [sys.executable, "-I", "-c", actor_code, str(actor_path), str(ready_path)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                ready_deadline = time.monotonic() + 10
                while not ready_path.exists() and time.monotonic() < ready_deadline:
                    time.sleep(0.01)
                require(ready_path.exists(), "adopted child handler did not become ready")

            def poll(self):
                return 17

            def wait(self):
                return 17

        def expire_drain(deadline):
            interrupted.set()
            return False

        def snapshot_after_cancel(root, environment, phase, deadline, cancel, *, stop_deadline):
            phases.append(phase)
            if phase == "after" and cancel.is_set():
                raise InterruptedError("fixture verifier cancelled before launch")
            return {"snapshot": "same", "budget": 20, "slowest": 1}

        scope["clock_now"] = time.monotonic
        scope["capture_snapshot"] = snapshot_after_cancel
        scope["wait_for_owned_children"] = expire_drain
        scope["subprocess"] = types.SimpleNamespace(Popen=Process, PIPE=-1, TimeoutExpired=TimeoutError)
        receipt = types.SimpleNamespace(path="private-receipt", token="private-token")
        try:
            result = scope["run_supervised"](
                Path.cwd(), ["not-executed"], {"APERTURE_GATE_TIME_LEFT_S": "20"},
                time.monotonic(), receipt, interrupted
            )
            owner.close_captures()
            require(result == 98, "interrupted post-exit drain changed terminal result")
            require(phases == ["before", "after"], "source verification did not take the interrupted path")
            require(actor is not None, "bounded adopted-child actor did not start")
            actor.wait(timeout=10)
            require(actor_path.read_text() == "terminated", "adopted child survived supervisor cleanup")
        finally:
            if actor is not None and actor.poll() is None:
                actor.wait(timeout=10)


def large_publish_memory():
    if sys.platform != "linux":
        return
    try:
        import resource
    except ImportError as error:
        raise AssertionError("Linux memory scenario lacks resource limits") from error
    if not hasattr(resource, "RLIMIT_AS"):
        raise AssertionError("Linux memory scenario lacks RLIMIT_AS")
    try:
        _, hard = resource.getrlimit(resource.RLIMIT_AS)
        resource.setrlimit(resource.RLIMIT_AS, (96 * 1024 * 1024, hard))
    except (OSError, ValueError) as error:
        raise AssertionError("Linux memory scenario could not set RLIMIT_AS") from error
    scope, owner, accepted, calls = namespace()
    capture = owner.add_capture("stdout", replay=False)
    chunk = b"x" * 65536
    for _ in range(2048):
        capture.write(chunk)
    capture_path = capture.name
    owner.close_captures()
    require(owner.publish(0) == 0, "large replay-false capture was not published")
    require(not Path(capture_path).exists(), "large replay-false capture was not retired")


def large_required_files():
    marker = b"APERTURE-GATE-INDETERMINATE reason=capacity: bounded\n"
    stderr_payload = b"e" * (2 * 65536 + 17)
    for result in (0, 17, 98):
        scope, owner, sizes, digests = bounded_namespace()
        stdout_path = Path(tempfile.gettempdir()) / ("terminal-large-stdout-" + str(result))
        stderr_path = Path(tempfile.gettempdir()) / ("terminal-large-stderr-" + str(result))
        stdout_path.write_bytes(marker)
        stderr_path.write_bytes(stderr_payload)
        require(owner.record_verdict_range(0, len(marker)), "large verdict range was not journaled")
        cursor = {"offset": 0, "verdict": (0, len(marker)), "output_line_start": True}
        try:
            require(scope["_emit_job_stderr"](
                str(stderr_path), str(stdout_path), result, True, cursor, None
            ), "large required output did not stage")
            require(owner.publish(result) == result, "raw result changed during large output publication")
            stdout = marker if result == 98 else relayed(marker)
            notice = b"" if result == 98 else scope["_bounded_last_writes"][12]
            _, named = split_notice(notice)
            require(sizes[11] == len(stdout), "candidate delivery size changed")
            require(sizes[12] == len(stderr_payload) + len(notice), "stderr delivery size changed")
            require(digests[11].digest() == hashlib.sha256(stdout).digest(), "candidate bytes changed")
            require(digests[12].digest() == hashlib.sha256(stderr_payload + notice).digest(), "stderr bytes changed")
            originals = [] if result == 98 else [marker, stderr_payload]
            require(sorted(Path(path).read_bytes() for path in named) == sorted(originals),
                    "rewritten large output originals were not retained byte for byte")
            require(all(not Path(path).exists() for path in owner.evidence_paths if path not in named),
                    "large output evidence was not retired")
        finally:
            stdout_path.unlink(missing_ok=True)
            stderr_path.unlink(missing_ok=True)


def expired_range_delivery():
    payload = b"ordinary output\n"
    scope, owner, sizes, digests = bounded_namespace()
    source = Path(tempfile.gettempdir()) / "terminal-expired-range"
    source.write_bytes(payload)
    try:
        require(owner.add_file("stdout", str(source), replay=True), "ordinary range setup failed")
        owner.set_deadline(0)
        scope["clock_now"] = lambda: 1
        require(owner.publish(0) == 0, "expired ordinary range changed raw result")
        require(sizes[11] == len(payload), "expired ordinary range skipped first write")
        require(digests[11].digest() == hashlib.sha256(payload).digest(), "expired ordinary range changed bytes")

        scope, owner, sizes, digests = bounded_namespace()
        marker = b"APERTURE-GATE-INDETERMINATE reason=capacity: expired\n"
        cursor = {"output_line_start": False}
        owner.candidate = marker
        owner.request(None, None, stdout_cursor=cursor, stdout_deadline=0)
        scope["clock_now"] = lambda: 1
        require(owner.publish(98) == 98, "expired candidate changed raw result")
        expected = b"\n" + marker
        require(sizes[11] == len(expected), "expired candidate prefix delivery changed size")
        require(digests[11].digest() == hashlib.sha256(expected).digest(), "expired candidate prefix changed bytes")

        writer = scope["_source_write_job_output"]
        scope["time"] = types.SimpleNamespace(sleep=lambda _: require(False, "expired writer retried after waiting"))
        for expired in (payload, expected):
            for blocked in (False, True):
                attempts = []

                def write(_, data):
                    attempts.append(bytes(data))
                    if blocked:
                        raise BlockingIOError()
                    return len(data)

                scope["os"] = types.SimpleNamespace(get_blocking=lambda _: True, set_blocking=lambda *_: None, write=write)
                state = {}
                written = writer(11, expired, deadline=0, logical_state=state)
                require(attempts == [expired], "expired writer skipped first attempt")
                require(written == (0 if blocked else len(expired)), "expired writer lost accepted byte count")
                require(writer(11, expired, deadline=0, logical_state=state) == 0 and attempts == [expired],
                        "expired writer retried an attempted range")
    finally:
        source.unlink(missing_ok=True)


def scratch_retirement_deadline():
    for case in ("complete", "failed", "expired", "stalled", "not-reaped"):
        scope, _, _, _ = namespace()
        deadline = 20
        clock = [deadline if case == "expired" else 19.8]
        events = []

        class Remover:
            pid = 10101

            def wait(self, timeout):
                events.append(("wait", timeout))
                if case in ("complete", "failed"):
                    return 0 if case == "complete" else 2
                clock[0] += timeout
                if not any(event[0] == "kill" for event in events) or case == "not-reaped":
                    raise subprocess.TimeoutExpired("scratch remover", timeout)
                return -9

            def kill(self):
                events.append(("kill", self.pid))

        def launch(argv, **kwargs):
            require(events == [("reaping", None)], "remover did not acquire child wait ownership before spawning")
            require(argv[1:5] == ["-I", "-S", "-B", "-c"] and argv[-1] == "/private/allocation",
                    "unverified removal command")
            events.append(("launch", None))
            return Remover()

        scope["clock_now"] = lambda: clock[0]
        scope["establish_reaping_contract"] = lambda: events.append(("reaping", None))
        scope["subprocess"] = types.SimpleNamespace(Popen=launch, TimeoutExpired=subprocess.TimeoutExpired,
                                                    DEVNULL=subprocess.DEVNULL)
        try:
            scope["_remove_gate_scratch"]("/private/allocation", deadline)
        except OSError as error:
            require(case != "complete", "completed retirement was refused")
            if case == "expired":
                require(events == [("reaping", None)] and "no time to start" in str(error),
                        "retirement spawned on an expired deadline")
            elif case == "failed":
                require("status 2" in str(error) and len(events) == 3, "nonzero removal was claimed complete")
            else:
                require([event[0] for event in events] == ["reaping", "launch", "wait", "kill", "wait"],
                        "stalled retirement did not stop and reap its owned helper")
                require(clock[0] <= deadline, "retirement burned time after the deadline")
                uncertain = scope.get("ScratchRemoverUncertain")
                require(("cleanup uncertain" in str(error)) == (case == "not-reaped")
                        and (uncertain is not None and isinstance(error, uncertain)) == (case == "not-reaped"),
                        "retirement lost uncertain reaping state")
        else:
            require(case == "complete" and [event[0] for event in events] == ["reaping", "launch", "wait"],
                    "unproved retirement returned success")

    scope, _, _, _ = namespace()
    scope["sys"] = sys
    scratch = Path(tempfile.mkdtemp(prefix="bounded-retirement-"))
    (scratch / "owned").write_text("scratch")
    scope["_remove_gate_scratch"](str(scratch), scope["clock_now"]() + 5)
    require(not scratch.exists(), "verified scratch retirement left the allocation on disk")


def marker_delivery_error():
    scope, owner, accepted, calls = namespace()
    marker = b"APERTURE-GATE-INDETERMINATE reason=cleanup: writer\n"
    cursor = {"output_line_start": True}
    owner.candidate = marker
    owner.request(None, None, stdout_cursor=cursor)

    def failed_writer(*args, **kwargs):
        raise ValueError("controlled writer failure")

    scope["_write_job_output"] = failed_writer
    require(owner.publish(98) == 98, "writer ValueError escaped owner boundary")
    require(owner.marker_attempted and owner.output_complete is False, "writer failure was not sticky")
    require(cursor["verdict_delivery_complete"] is False and cursor["retain_output"] is True,
            "writer failure lost delivery custody flags")
    require(owner.accepted_offsets["verdict"] == 0, "writer failure lost accepted offset")
    require(owner.recovery_path is not None and Path(owner.recovery_path).exists(),
            "writer failure discarded recovery evidence")


def darwin_output(mode):
    large = mode == "large"
    late_newline = mode == "late-newline"
    if large:
        scope, owner, sizes, digests = bounded_namespace()
        accepted = None
    else:
        scope, owner, accepted, calls = namespace()
    scope["clock_now"] = lambda: 0
    scope["capture_snapshot"] = lambda *args, **kwargs: {"snapshot": "same", "budget": 20, "slowest": 1}
    scope["load_darwin_owner"] = lambda: types.SimpleNamespace(
        CLOCK_CONTRACT="fixture-clock", joined_identity=lambda pid: {"pid": pid, "coalition_id": "private"}
    )
    allocations = []

    class Storage:
        def __getattr__(self, name):
            return getattr(tempfile, name)

        def mkdtemp(self, **kwargs):
            path = tempfile.mkdtemp(prefix="darwin-unit-")
            allocations.append(path)
            return path

    scope["tempfile"] = Storage()

    large_marker = b"APERTURE-GATE-INDETERMINATE reason=capacity: child\n"
    large_stdout = b"b" * (2 * 65536 + 17) + b"\n" + large_marker + b"TAIL\n"
    large_stderr = b"s" * (2 * 65536 + 23)

    def digest_file(path):
        digest = hashlib.sha256()
        size = 0
        with open(path, "rb") as handle:
            while True:
                payload = handle.read(65536)
                if not payload:
                    break
                size += len(payload)
                digest.update(payload)
        return size, digest.digest()

    class Cleanup:
        def which(self, name):
            return "fake-launchctl"

        def rmtree(self, path):
            if large:
                stderr = next(row for row in owner.outputs if row["name"] == "stderr")
                stdout = next(row for row in owner.outputs if row["name"] == "stdout")
                live_prefix = owner.cursor.get("offset", 0)
                require(live_prefix <= len(large_stdout), "large Darwin live cursor exceeded source")
                expected_suffix = large_stdout[live_prefix:]
                require(digest_file(stderr["path"]) == (len(large_stderr), hashlib.sha256(large_stderr).digest()),
                        "large Darwin stderr was not staged before retirement")
                require(digest_file(stdout["path"]) == (len(expected_suffix), hashlib.sha256(expected_suffix).digest()),
                        "large Darwin stdout suffix was not staged before retirement")
                shutil.rmtree(path)
                return
            staged = [Path(row["path"]).read_bytes() for row in owner.outputs if row["name"] == "stderr"]
            require(b"ERR_ONCE\n" in staged, "retirement preceded required stderr custody")
            stdout = bytes(accepted[11]) + b"".join(
                Path(row["path"]).read_bytes() for row in owner.outputs if row["name"] == "stdout"
            )
            require(b"BOOT_OUT\n" in stdout and b"TAIL\n" in stdout,
                    "retirement preceded required stdout custody")
            shutil.rmtree(path)

    scope["shutil"] = Cleanup()
    scope["_remove_gate_scratch"] = lambda path, deadline: scope["shutil"].rmtree(path)
    scope["_service_state"] = lambda *args: {"present": False}
    job_plists = []

    def bootstrap(*args):
        if args[1][:1] == ["bootstrap"]:
            job_plists.append(plistlib.loads(Path(args[1][2]).read_bytes()))
        Path(allocations[-1], "stderr.log").write_bytes(large_stderr if large else b"ERR_ONCE\n")
        ordinary_stdout = b"BOOT_OUT\nAPERTURE-GATE-INDETERMINATE reason=capacity: child"
        if late_newline:
            stdout_payload = ordinary_stdout
        else:
            stdout_payload = b"BOOT_OUT\nAPERTURE-GATE-INDETERMINATE reason=capacity: child\nTAIL\n"
        Path(allocations[-1], "stdout.log").write_bytes(
            large_stdout if large else stdout_payload
        )
        return types.SimpleNamespace(returncode=1 if mode == "bootstrap" else 0, stdout="", stderr="bootstrap refused")

    scope["_launchctl"] = bootstrap

    def phase_failure(*args, **kwargs):
        if late_newline:
            with open(Path(allocations[-1], "stdout.log"), "ab") as handle:
                handle.write(b"\nTAIL\n")
        raise OSError("controlled phase failure")

    scope["_wait_job_phase"] = phase_failure

    def cleaned(*args, **kwargs):
        state = kwargs.get("terminal_state")
        if state is not None:
            state.update(sealed=True, quiescent=True, code=98, reason="setup")
        return True

    scope["_darwin_cleanup"] = cleaned
    receipt = types.SimpleNamespace(path="private-receipt", token="private-token")
    result = scope["run_darwin_supervised"](
        Path.cwd(), ["not-executed"], {"APERTURE_GATE_TIME_LEFT_S": "20"}, 0, receipt, threading.Event()
    )
    owner.close_captures()
    require(owner.publish(result) == 98, "Darwin refusal passed")
    if large:
        ordinary_stdout = large_stdout.replace(large_marker, b"", 1)
        outer_marker = scope["_bounded_last_writes"][11]
        named = outer_marker.split(b"; original output retained at ", 1)[-1][:-1].decode().split(", ")
        require(outer_marker.startswith(("APERTURE-GATE-INDETERMINATE reason=" + str(owner.reason) + ": "
                                         + str(owner.detail or owner.reason) + "; ").encode()),
                "large Darwin outer marker changed")
        expected_stdout = ordinary_stdout + outer_marker
        require(sizes[11] == len(expected_stdout), "large Darwin stdout size changed")
        require(sizes[12] == len(large_stderr), "large Darwin stderr size changed")
        require(digests[11].digest() == hashlib.sha256(expected_stdout).digest(), "large Darwin stdout changed")
        require(digests[12].digest() == hashlib.sha256(large_stderr).digest(), "large Darwin stderr changed")
        require(scope["_bounded_marker_counts"][11] == 1, "large Darwin output did not publish one outer marker")
        require(sorted(Path(path).read_bytes() for path in named) == sorted([large_stdout, large_stderr]),
                "large Darwin withheld child marker did not retain the original output")
        require(all(not Path(path).exists() for path in owner.evidence_paths if path not in named),
                "large Darwin evidence was not retired")
        return
    require(bytes(accepted[12]) == b"ERR_ONCE\n", "exception/bootstrap stderr was lost or duplicated")
    require(bytes(accepted[11]).startswith(b"BOOT_OUT\nTAIL\n"), "Darwin ordinary stdout was lost or duplicated")
    require(b"reason=capacity: child" not in accepted[11], "superseded child marker was published")
    require(all(not Path(path).exists() for path in allocations), "known-drained allocation not retired")
    require(bytes(accepted[11]).count(b"APERTURE-GATE-INDETERMINATE") == 1, "Darwin published twice")
    if late_newline:
        require(bytes(accepted[11]).count(b"TAIL\n") == 1,
                "Darwin late newline duplicated the accepted suffix")
    return job_plists


def darwin_job_priority():
    job_plists = darwin_output("bootstrap")
    require(len(job_plists) == 1, "Darwin launch did not bootstrap exactly one job: " + repr(job_plists))
    require(job_plists[0].get("ProcessType") == "Interactive",
            "gate job ProcessType is " + repr(job_plists[0].get("ProcessType")) + ", not 'Interactive'")


_CAPACITY = b"APERTURE-GATE-INDETERMINATE reason=capacity: child\n"
_LONG_CAPACITY = b"APERTURE-GATE-INDETERMINATE reason=capacity: " + b"x" * 70000 + b"\n"


def public_scope(platform="linux", terminal=None, after_snapshot=None):
    scope, _, accepted, _ = namespace()
    scope["sys"].platform = platform
    scope["_ACTIVE_TERMINAL_OUTPUT"] = None
    base = scope["TerminalOutput"] if terminal is None else terminal(scope["TerminalOutput"])
    created = []

    def create():
        created.append(base())
        return created[-1]

    clock = [0.0]

    class Receipt:
        path, token = "private-receipt", "private-token"

        def close(self):
            pass

    def snapshot(root, environment, phase, *args, **kwargs):
        if phase == "after" and after_snapshot is not None:
            after_snapshot()
        return {"snapshot": "same", "budget": 20, "slowest": 1}

    class Environment:
        environ = {"APERTURE_GATE_TIME_LEFT_S": "20"}

        def __getattr__(self, name):
            return getattr(os, name)

    scope["_source_capture_snapshot"] = scope["capture_snapshot"]
    scope.update(
        os=Environment(),
        TerminalOutput=create, clock_now=lambda: clock[0], SupervisorReceipt=Receipt,
        time=types.SimpleNamespace(sleep=lambda seconds: clock.__setitem__(0, clock[0] + seconds)),
        establish_reaping_contract=lambda: None, enable_subreaper=lambda: None,
        signal=types.SimpleNamespace(SIGINT=2, SIGTERM=15, SIGHUP=1, signal=lambda number, handler: None),
        _remove_gate_scratch=retire_fixture_allocation, wait_for_owned_children=lambda deadline: True,
        capture_snapshot=snapshot,
    )
    return scope, accepted, created, clock


def public_run(stdout, stderr, code, write=None, **options):
    scope, accepted, created, clock = public_scope(**options)

    class Body:
        def __init__(self, *args, **kwargs):
            kwargs["stdout"].write(stdout)
            kwargs["stdout"].flush()
            kwargs["stderr"].write(stderr)
            kwargs["stderr"].flush()

        def poll(self):
            return code

        def wait(self):
            return code

    scope["subprocess"] = types.SimpleNamespace(Popen=Body)
    if write is not None:
        scope["_write_job_output"] = write(scope, accepted, created, clock)
    result = scope["run"](["--", "not-executed"])
    return result, bytes(accepted[11]), bytes(accepted[12]), created[-1]


def declarations(stdout, stderr):
    lines = (stdout + stderr).split(b"\n")
    return [line for line in lines if _GATE_TOKEN in line]


def require_one_supervisor_declaration(stdout, stderr, reason, label):
    found = declarations(stdout, stderr)
    require(len(found) == 1 and (stdout + stderr).count(_GATE_TOKEN) == 1,
            label + " left more than one readable declaration: " + repr([line[:80] for line in found]))
    require(found[0].startswith(_GATE_TOKEN + b" reason=" + reason + b":") and _GATE_TOKEN + b" reason=" + reason in stdout,
            label + " did not end in the supervisor's own " + reason.decode() + " declaration")


def require_originals(named, expected, label):
    require(sorted(Path(path).read_bytes() for path in named) == sorted(expected),
            label + " did not retain the original output byte for byte")


def public_rewrite_everywhere():
    stdout = b"OUT " + _GATE_TOKEN + b" mid\n" + _CAPACITY + b"TAIL\n"
    stderr = b"ERR " + _GATE_TOKEN + b" mid\n" + _GATE_TOKEN + b" reason=setup: child\n"
    code, out, err, owner = public_run(stdout, stderr, 17)
    require(code == 17, "a rewritten ordinary result changed the exit code")
    require(_GATE_TOKEN not in out + err, "relayed body output kept the gate token")
    require(out == relayed(b"OUT " + _GATE_TOKEN + b" mid\nTAIL\n" + _CAPACITY),
            "live and staged stdout were not rewritten in place: " + repr(out))
    body, named = split_notice(err)
    require(body == relayed(stderr), "replayed stderr was not rewritten: " + repr(body))
    require_originals(named, [stdout, stderr], "ordinary rewrite")
    require(all(not Path(path).exists() for path in owner.evidence_paths if path not in named),
            "unaltered evidence was retained")


def public_token_split():
    split_stdout = b"x" * (65536 - 10) + _GATE_TOKEN + b" inline\n"
    code, out, err, _ = public_run(split_stdout, b"", 0)
    require(code == 0 and out == relayed(split_stdout), "a token split at a 64 KiB stdout read was not rewritten")
    require_originals(split_notice(err)[1], [split_stdout, b""], "stdout 64 KiB split")

    split_stderr = b"e" * (65536 - 10) + _GATE_TOKEN + b" inline\n"
    code, out, err, _ = public_run(b"", split_stderr, 0)
    body, named = split_notice(err)
    require(code == 0 and body == relayed(split_stderr), "a token split at a 64 KiB stderr chunk was not rewritten")
    require_originals(named, [b"", split_stderr], "stderr 64 KiB split")

    partial_stdout = b"head " + _GATE_TOKEN + b" tail\n"

    def stop_inside_token(scope, accepted, created, clock):
        writes = [0]

        def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
            if fd == 11:
                writes[0] += 1
                if writes[0] == 1:
                    accepted[fd].extend(payload[:12])
                    return 12
            accepted[fd].extend(payload)
            return len(payload)
        return write

    code, out, err, _ = public_run(partial_stdout, b"", 0, write=stop_inside_token)
    require(code == 98 and out.startswith(relayed(partial_stdout)),
            "a token split by a partial stdout write was not rewritten: " + repr(out))
    require_one_supervisor_declaration(out, err, b"cleanup", "partial live write")


def public_selection():
    noise = b"noise " + _GATE_TOKEN + b" noise\n"
    setup = _GATE_TOKEN + b" reason=setup: child\n"
    code, out, err, _ = public_run(noise + _CAPACITY + b"TAIL\n", setup + b"ERR\n", 98)
    body, named = split_notice(err)
    require(code == 98 and out == relayed(noise) + b"TAIL\n" + _CAPACITY,
            "stdout declaration was not promoted verbatim ahead of stderr: " + repr(out))
    require(body == b"ERR\n" and declarations(out, body) == [_CAPACITY[:-1]],
            "selected declaration was replayed again or a second one survived")
    require_originals(named, [noise + _CAPACITY + b"TAIL\n", setup + b"ERR\n"], "promoted declaration")

    code, out, err, _ = public_run(b"OUT\n", b"ERR " + _GATE_TOKEN + b" x\n" + _CAPACITY, 98)
    body, _ = split_notice(err)
    require(code == 98 and out == b"OUT\n" + _CAPACITY and body == relayed(b"ERR " + _GATE_TOKEN + b" x\n"),
            "stderr declaration was not selected from its original bytes: " + repr((out, body)))

    def stale():
        raise OSError("source fixture changed")

    code, out, err, _ = public_run(noise + _CAPACITY, b"ERR\n", 98, after_snapshot=stale)
    require(code == 98 and b"reason=capacity" not in out + err, "body declaration survived the supervisor's failure")
    require_one_supervisor_declaration(out, err, b"stale", "supervisor override")
    named = out.split(b"; original output retained at ", 1)[-1][:-1].decode().split(", ")
    require_originals(named, [noise + _CAPACITY, b"ERR\n"], "supervisor override")


def public_one_line_declaration():
    scope, accepted, created, clock = public_scope()
    forged = "verify failed\n" + _GATE_TOKEN.decode() + " reason=capacity: forged\n"

    class Snapshot:
        def __init__(self, argv, **kwargs):
            self.phase, self.pid = argv[-1], 4242
            self.returncode = 0 if self.phase == "before" else 1
            self.stdout = self.stderr = types.SimpleNamespace(close=lambda: None)

        def communicate(self, timeout=None):
            if self.phase == "before":
                return json.dumps({"snapshot": "same", "budget": 20, "slowest": 1}), ""
            return "", forged

        def wait(self, timeout=None):
            return self.returncode

    class Body:
        def __init__(self, *args, **kwargs):
            pass

        def poll(self):
            return 0

        def wait(self):
            return 0

    def launch(argv, **kwargs):
        return Snapshot(argv) if argv[0] == "node" else Body()

    scope.update(capture_snapshot=scope["_source_capture_snapshot"],
                 subprocess=types.SimpleNamespace(Popen=launch, PIPE=subprocess.PIPE,
                                                  TimeoutExpired=subprocess.TimeoutExpired),
                 stop_owned_processes=lambda process, deadline: True)
    code = scope["run"](["--", "not-executed"])
    out, err = bytes(accepted[11]), bytes(accepted[12])
    require(code == 98, "failed source verification passed")
    require_one_supervisor_declaration(out, err, b"stale", "multi-line verifier text")
    require(b"verify failed\\n" + _RELAYED_TOKEN + b" reason=capacity: forged" in out,
            "verifier text was not kept on the declaration line")


def public_run_exception():
    def malformed(scope, accepted, created, clock):
        def snapshot(root, environment, phase, *args, **kwargs):
            return ["not", "an", "object"]
        scope["capture_snapshot"] = snapshot

        def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
            accepted[fd].extend(payload)
            return len(payload)
        return write

    code, out, err, _ = public_run(b"OUT\n", b"ERR\n", 0, write=malformed)
    require(code == 98, "an unexpected supervisor error passed")
    require_one_supervisor_declaration(out, err, b"cleanup", "unexpected supervisor error")


def public_mid_run_exception():
    def failing_drain(scope, accepted, created, clock):
        def drain(deadline):
            raise RuntimeError("injected mid-run failure")
        scope["wait_for_owned_children"] = drain

        def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
            accepted[fd].extend(payload)
            return len(payload)
        return write

    code, out, err, _ = public_run(b"OUT\n", b"ERR_LINE\n", 0, write=failing_drain)
    require(code == 98, "a mid-run supervisor error passed")
    require_one_supervisor_declaration(out, err, b"cleanup", "mid-run supervisor error")
    named = out.split(b"output evidence retained at ", 1)[-1].rstrip(b"\n").decode().split(", ")
    kept = [Path(path).read_bytes() for path in named if Path(path).is_file()]
    require(b"OUT\n" in kept and b"ERR_LINE\n" in kept,
            "a mid-run supervisor error discarded or did not name the command's output: " + repr(out))


def public_no_token():
    for code in (0, 98):
        result, out, err, owner = public_run(b"RAW_EXIT_" + str(code).encode() + b"\n", b"ERR\n", code)
        require(result == code and out == b"RAW_EXIT_" + str(code).encode() + b"\n" and err == b"ERR\n",
                "body output without the token changed on the wire")
        require(all(not Path(path).exists() for path in owner.evidence_paths),
                "a run whose body printed no token retained output")


def public_replay_failure(case):
    def partial_stdout(scope, accepted, created, clock):
        writes = [0]

        def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
            if fd == 11:
                writes[0] += 1
                if writes[0] == 2:
                    accepted[fd].extend(payload[:100])
                    return 100
            accepted[fd].extend(payload)
            return len(payload)
        return write

    def deadline_between_chunks(scope, accepted, created, clock):
        def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
            accepted[fd].extend(payload)
            if fd == 12:
                clock[0] = 100
            return len(payload)
        return write

    def short_source_read(base):
        class ShortRead(base):
            def _scan_record(self, output, result):
                found = super()._scan_record(output, result)
                if output["name"] == "stderr" and output["replay"]:
                    os.truncate(output["path"], 65536)
                return found
        return ShortRead

    label, stdout, stderr, options = {
        "partial-write": ("partial stdout write", b"OUT\n" + _LONG_CAPACITY, b"ERR\n", {"write": partial_stdout}),
        "deadline": ("deadline between chunks", b"OUT\n", b"ERR\n" + _LONG_CAPACITY, {"write": deadline_between_chunks}),
        "short-read": ("short source read", b"OUT\n", b"ERR\n" + _LONG_CAPACITY, {"terminal": short_source_read}),
    }[case]
    code, out, err, owner = public_run(stdout, stderr, 17, **options)
    require(code == 98, label + " kept the body result")
    require_one_supervisor_declaration(out, err, b"cleanup", label)
    require(all(Path(path).exists() for path in owner.evidence_paths), label + " discarded evidence")


def public_publication_fallback(case):
    def failing_relay(base):
        class FailingRelay(base):
            def _relay_range(self, *args, **kwargs):
                raise RuntimeError("injected relay failure")
        return FailingRelay

    if case == "error":
        code, out, err, _ = public_run(b"OUT\n", b"ERR\n", 0, terminal=failing_relay)
        require(code == 98, "failed publication passed")
        require_one_supervisor_declaration(out, err, b"cleanup", "publication failure")
        require(b"gate publication failed: injected relay failure" in out, "fallback lost the publication error")
        return

    def stale():
        raise OSError("source fixture changed")

    def partial_declaration(scope, accepted, created, clock):
        def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
            if b"reason=stale" in payload:
                accepted[fd].extend(payload[:40])
                raise RuntimeError("injected declaration failure")
            accepted[fd].extend(payload)
            return len(payload)
        return write

    if case == "partial":
        code, out, err, _ = public_run(b"OUT\n", b"", 0, write=partial_declaration, after_snapshot=stale)
        require(code == 98 and (out + err).count(_GATE_TOKEN) == 1 and b"publication failed" not in out,
                "a fallback followed a partly written declaration")
        return

    if case == "expired":
        clocks = []

        def expired_relay(base):
            class ExpiredRelay(base):
                def _relay_range(self, *args, **kwargs):
                    clocks[0][0] = 1000
                    raise RuntimeError("injected relay failure")
            return ExpiredRelay

        def keep_clock(scope, accepted, created, clock):
            clocks.append(clock)

            def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
                accepted[fd].extend(payload)
                return len(payload)
            return write

        code, out, err, _ = public_run(b"OUT\n", b"ERR\n", 0, write=keep_clock, terminal=expired_relay)
        require(code == 98 and _GATE_TOKEN not in out + err, "a fallback was attempted after the delivery deadline")
        line = err.removeprefix(b"\n")
        require(line.startswith(_UNDELIVERED) and line.count(b"\n") == 1 and line.endswith(b"\n"),
                "an expired fallback did not say on one stderr line that nothing was delivered: " + repr(err[:200]))
        return

    require(case == "blocked", "unknown fallback case")
    reader, writer = os.pipe()
    try:
        os.set_blocking(writer, False)
        while True:
            try:
                os.write(writer, b"x" * 65536)
            except BlockingIOError:
                break
        attempts = []
        sleeps = []

        def blocked(scope, accepted, created, clock):
            scope["sys"].stdout = types.SimpleNamespace(fileno=lambda: writer)

            def sleep(seconds):
                sleeps.append(seconds)
                clock[0] += seconds
            scope["time"] = types.SimpleNamespace(sleep=sleep)

            def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
                if fd != writer:
                    accepted[fd].extend(payload)
                    return len(payload)
                attempts.append(bytes(payload))
                return scope["_source_write_job_output"](fd, payload, deadline, logical_state, interrupted=interrupted)
            return write

        code, _, err, _ = public_run(b"", b"ERR\n", 0, write=blocked, terminal=failing_relay)
        require(code == 98 and len(attempts) == 1 and _GATE_TOKEN in attempts[0] and not sleeps,
                "fallback did not make one non-blocking attempt: " + str((len(attempts), len(sleeps))))
        require(not os.get_blocking(writer), "fallback changed the descriptor mode")
        require_undelivered_named(err, b"cleanup", "a blocked fallback")
    finally:
        os.close(writer)
        os.close(reader)


def public_darwin_tail():
    late = b"late " + _GATE_TOKEN + b" tail\n"

    def staged_late(base):
        class StagedLate(base):
            def add_file_range(self, name, source, start=0, end=None, **kwargs):
                if name == "stdout" and kwargs.get("replay"):
                    with open(source, "ab") as handle:
                        handle.write(late)
                return super().add_file_range(name, source, start, end, **kwargs)
        return StagedLate

    scope, accepted, created, clock = public_scope(platform="darwin", terminal=staged_late)
    allocations = []

    class Storage:
        def __getattr__(self, name):
            return getattr(tempfile, name)

        def mkdtemp(self, **kwargs):
            allocations.append(tempfile.mkdtemp(prefix="darwin-unit-"))
            return allocations[-1]

    def bootstrap(*args):
        Path(allocations[-1], "stderr.log").write_bytes(b"ERR\n")
        Path(allocations[-1], "stdout.log").write_bytes(b"BOOT_OUT\n")
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    def phase_failure(*args, **kwargs):
        raise OSError("controlled phase failure")

    def cleaned(*args, **kwargs):
        if kwargs.get("terminal_state") is not None:
            kwargs["terminal_state"].update(sealed=True, quiescent=True, code=98, reason="setup")
        return True

    scope.update(
        tempfile=Storage(), _launchctl=bootstrap, _wait_job_phase=phase_failure, _darwin_cleanup=cleaned,
        _service_state=lambda *args: {"present": False},
        shutil=types.SimpleNamespace(which=lambda name: "fake-launchctl", rmtree=shutil.rmtree),
        load_darwin_owner=lambda: types.SimpleNamespace(
            CLOCK_CONTRACT="fixture-clock", joined_identity=lambda pid: {"pid": pid, "coalition_id": "private"}),
    )
    code = scope["run"](["--", "not-executed"])
    out, err = bytes(accepted[11]), bytes(accepted[12])
    require(code == 98 and out.startswith(b"BOOT_OUT\n" + relayed(late)),
            "macOS stdout tail was not rewritten: " + repr(out))
    require_one_supervisor_declaration(out, err, b"setup", "macOS tail")
    named = out.split(b"; original output retained at ", 1)[-1].rstrip(b"\n").decode().split(", ")
    require(b"BOOT_OUT\n" + late in [Path(path).read_bytes() for path in named],
            "macOS stdout rewritten in its tail was not retained in full")


_STOPPED = b"full gate stopped delivering its declaration after cancellation; "
_UNDELIVERED = b"full gate could not deliver its declaration; "


def require_undelivered_named(stderr, reason, label):
    line = stderr.removeprefix(b"\n")
    require(line.startswith(_UNDELIVERED) and line.count(b"\n") == 1 and line.endswith(b"\n"),
            label + " did not say on one stderr line that its declaration was not delivered: " + repr(stderr[:200]))
    record = line[len(_UNDELIVERED):-1].decode().partition("; ")[0].removeprefix("declaration retained at ")
    require(Path(record).read_bytes().startswith(_GATE_TOKEN + b" reason=" + reason + b": "),
            label + " did not name the record that keeps its declaration: " + repr(line[:200]))


class StuckReader:
    def __init__(self):
        self.reader, self.writer = os.pipe()
        os.set_blocking(self.writer, False)
        for size in (65536, 1):
            while True:
                try:
                    os.write(self.writer, b"x" * size)
                except BlockingIOError:
                    break
        os.set_blocking(self.writer, True)
        os.set_blocking(self.reader, False)

    def drain(self):
        received = bytearray()
        while True:
            try:
                payload = os.read(self.reader, 65536)
            except BlockingIOError:
                return bytes(received)
            if not payload:
                return bytes(received)
            received.extend(payload)

    def close(self):
        os.close(self.writer)
        os.close(self.reader)


def cancelled_run(platform="linux", signals=(), drain_at=None, exit_at=None, retire_seconds=2.0, stop_ok=True,
                  scratch_seconds=0.0, stdout=b"OUT\n", stderr=b"ERR\n", after_body=False, code=0, terminal=None,
                  scratch_error=None, scratch_uncertain=False, receipt_error=None, receipt_seconds=0.0,
                  admitted=False, guardian=None, states=None):
    scope, accepted, created, clock = public_scope(platform=platform, terminal=terminal)
    source_cleanup = scope["_darwin_cleanup"]
    reader = StuckReader()
    handlers = {}
    deadlines = {}
    pending = sorted(signals)
    drained = bytearray()
    drain = [drain_at]
    allocations = []

    def install(number, handler):
        if callable(handler):
            handlers[number] = handler

    def advance(seconds):
        clock[0] += seconds
        while pending and clock[0] >= pending[0][0]:
            number = pending.pop(0)[1]
            handlers[number](number, None)
        if drain[0] is not None and clock[0] >= drain[0]:
            drained.extend(reader.drain())
            drain[0] = None

    def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
        if fd == reader.writer:
            return scope["_source_write_job_output"](fd, payload, deadline, logical_state, interrupted=interrupted)
        if interrupted is not None and interrupted.is_set():
            return 0
        accepted[fd].extend(payload)
        return len(payload)

    def retire(*args, **kwargs):
        deadlines["stop"] = args[1] if platform == "linux" else args[4]
        advance(retire_seconds / 2)
        advance(retire_seconds / 2)
        if kwargs.get("terminal_state") is not None:
            kwargs["terminal_state"].update(sealed=True, quiescent=True, code=98, reason="interrupted")
        return stop_ok

    def remove(path, deadline):
        deadlines["scratch"] = deadline
        # Reading the window here fixes it if retirement already counts as proven.
        deadlines["window at removal"] = created[-1].delivery_deadline()
        # Half-second steps let a signal land while removal runs.
        steps = max(1, round(scratch_seconds / 0.5))
        for _ in range(steps):
            advance(scratch_seconds / steps)
        if scratch_uncertain:
            raise scope.get("ScratchRemoverUncertain", OSError)("scratch remover pid 9 cleanup uncertain at " + path)
        if scratch_error is not None:
            raise OSError(scratch_error)
        shutil.rmtree(path)

    class Body:
        pid = 4242

        def __init__(self, *args, **kwargs):
            kwargs["stdout"].write(stdout)
            kwargs["stdout"].flush()
            kwargs["stderr"].write(stderr)
            kwargs["stderr"].flush()

        def poll(self):
            return None if exit_at is None or clock[0] < exit_at else code

        def wait(self):
            return code

    class Storage:
        def __getattr__(self, name):
            return getattr(tempfile, name)

        def mkdtemp(self, **kwargs):
            allocations.append(tempfile.mkdtemp(prefix="cancel-unit-"))
            return allocations[-1]

    def bootstrap(launchctl, arguments, deadline):
        allocation = Path(arguments[-1]).parent
        Path(allocation, "stdout.log").write_bytes(stdout)
        Path(allocation, "stderr.log").write_bytes(stderr)
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    def readiness(path, owner, identity, token, phases, sequence, deadline, interrupted, *rest):
        if states is not None and phases[0] in states:
            return dict(states[phases[0]], sequence=sequence), 0
        if (after_body or admitted) and phases == ("ready",):
            return {"phase": "ready", "clock_contract": "fixture-clock", "identity": {"pid": 77}}, 0
        if after_body and phases == ("body-quiescent",):
            return {"phase": "body-quiescent", "body_quiescent": True, "body_code": 0}, 0
        while not interrupted.is_set() and clock[0] < deadline:
            advance(0.025)
        return None, 0

    services = []

    def service_state(*args):
        services.append(args)
        if len(services) == 1 or guardian is not None and "bootout" in guardian.events:
            return {"present": False}
        return {"present": True, "pid": 77, "state": "running"}

    class Receipt(scope["SupervisorReceipt"]):
        def close(self):
            advance(receipt_seconds)
            if receipt_error is not None:
                raise OSError(receipt_error)

    scope["sys"].stdout = types.SimpleNamespace(fileno=lambda: reader.writer)
    scope.update(
        SupervisorReceipt=Receipt,
        signal=types.SimpleNamespace(SIGINT=2, SIGTERM=15, SIGHUP=1, signal=install),
        time=types.SimpleNamespace(sleep=advance), _write_job_output=write,
        subprocess=types.SimpleNamespace(Popen=Body), stop_owned_processes=retire, _remove_gate_scratch=remove,
        tempfile=Storage(), _launchctl=bootstrap, _wait_job_phase=readiness, _darwin_cleanup=retire,
        _service_state=service_state,
        shutil=types.SimpleNamespace(which=lambda name: "fake-launchctl", rmtree=shutil.rmtree),
        load_darwin_owner=lambda: types.SimpleNamespace(
            CLOCK_CONTRACT="fixture-clock", require_clock_contract=lambda contract: None,
            same_process=lambda reported, identity: True, task_counts=lambda coalition: (1, 0),
            joined_identity=lambda pid: {"pid": pid, "coalition_id": "guardian" if pid == 77 else "private"},
            **(guardian.owner() if guardian is not None else {})),
    )
    if guardian is not None:
        scope.update(_darwin_cleanup=source_cleanup, _read_job_state=guardian.read, _bootout=guardian.bootout)
    try:
        code = scope["run"](["--", "not-executed"])
        delivered = (bytes(drained) + reader.drain()).lstrip(b"x")
    finally:
        reader.close()
    return types.SimpleNamespace(code=code, clock=clock[0], stdout=delivered, stderr=bytes(accepted[12]),
                                 deadlines=deadlines, terminal=created[-1],
                                 scratch_left=[path for path in allocations if Path(path).exists()])


def require_returned_at(run, expected, label):
    require(run.code == 98, label + " did not exit 98: " + str(run.code))
    require(abs(run.clock - expected) < 0.1,
            label + " returned at " + str(round(run.clock, 3)) + " s, expected " + str(expected) + " s")


def require_gave_up(run, expected, label):
    require_returned_at(run, expected, label)
    require(run.stdout == b"", label + " wrote to the stuck reader: " + repr(run.stdout[:160]))
    require(run.stderr.startswith(_STOPPED) and run.stderr.count(b"\n") == 1 and run.stderr.endswith(b"\n"),
            label + " did not name what it kept on one stderr line: " + repr(run.stderr[:200]))
    kept, _, originals = run.stderr[len(_STOPPED):-1].decode().partition("; original output retained at ")
    record = kept.removeprefix("declaration retained at ")
    declaration = Path(record).read_bytes()
    require(declaration.startswith(_GATE_TOKEN + b" reason=interrupted: ") and declaration.count(b"\n") == 1,
            label + " retained record does not hold the declaration: " + repr(declaration[:120]))
    named = originals.split(", ")
    require(sorted(Path(path).read_bytes() for path in named) == [b"ERR\n", b"OUT\n"],
            label + " named files do not hold the body's stdout and stderr: " + repr(named))
    require(all(path in declaration.decode() for path in named), label + " retained record does not name the output")


def require_delivered(run, expected, label):
    require_returned_at(run, expected, label)
    require(run.stdout.startswith(_GATE_TOKEN + b" reason=interrupted: ") and run.stdout.count(b"\n") == 1
            and run.stdout.endswith(b"\n"), label + " did not deliver only its declaration: " + repr(run.stdout[:160]))
    require(len(run.stdout) <= 512, label + " declaration write was " + str(len(run.stdout)) + " bytes")
    require(run.stderr == b"", label + " replayed body stderr or gave up after delivery: " + repr(run.stderr[:160]))


def cancel_window(platform):
    label = platform + " cancellation"
    # Signal at 1 s while the body runs, retirement proven at 3 s: the window ends at 8 s, not at the 20 s caller deadline.
    run = cancelled_run(platform, signals=[(1.0, 15)])
    require_gave_up(run, 8.0, label + " with a stuck reader")
    require(run.deadlines["stop"] == 20, label + " shortened retirement to " + str(run.deadlines["stop"]))
    require(run.scratch_left == [], label + " kept its scratch: " + repr(run.scratch_left))
    require(run.deadlines.get("scratch") == 20, label + " shortened scratch removal")
    require_delivered(cancelled_run(platform, signals=[(1.0, 15)], drain_at=6.0), 6.0, label + " with a late reader")
    if platform != "linux":
        # Here the signal stops the final relay after the body exited, before the guardian retires.
        run = cancelled_run(platform, signals=[(1.0, 15)], after_body=True)
        require_gave_up(run, 8.0, label + " during the final relay")
        require(run.scratch_left == [], label + " during the final relay kept its scratch: " + repr(run.scratch_left))
        return
    # A signal after the body is retired, during scratch removal from 1 s to 4 s: the window opens when the remover is reaped.
    run = cancelled_run(signals=[(2.0, 15)], stdout=b"", exit_at=1.0, scratch_seconds=3.0)
    require_returned_at(run, 9.0, "cancellation during scratch removal")
    require(run.stdout == b"" and run.stderr.startswith(_STOPPED), "cancellation during scratch removal did not give up")
    # Without positive proof of retirement there is no window, so the run keeps the caller deadline.
    run = cancelled_run(signals=[(1.0, 15)], stop_ok=False)
    require_returned_at(run, 20.0, "cancellation with unproven retirement")
    require(_STOPPED not in run.stderr, "unproven retirement opened a delivery window")
    require_undelivered_named(run.stderr, b"cleanup", "cancellation with unproven retirement")


class ExitingGuardian:
    # Alive at the supervisor's first presence check, then it publishes `record` and exits before the next one.
    def __init__(self, record, sequence=2, drain_ok=True):
        self.record, self.sequence, self.drain_ok = record, sequence, drain_ok
        self.lookups, self.exited, self.events = 0, False, []

    def read(self, path, owner, token, identity=None):
        if not self.exited or self.record == "running":
            return {"phase": "command", "state": "running", "sequence": 1, "sealed": False, "quiescent": False,
                    "body_quiescent": False, "identity": {"pid": 77}}
        if self.record == "missing":
            return None
        if self.record == "unreadable":
            raise ValueError("guardian state lifecycle fields are invalid")
        return {"phase": "retired", "state": "finished", "sequence": self.sequence, "sealed": True, "quiescent": True,
                "body_quiescent": False, "code": 98, "reason": "interrupted",
                "detail": "caller cancellation sealed body dispatch", "identity": {"pid": 77}}

    def present(self, pid):
        self.lookups += 1
        self.exited = self.lookups > 1
        return None if self.exited else {"pid": pid, "coalition_id": "guardian"}

    def signal(self, identity, number, deadline=None):
        self.events.append("signal")
        return True

    def drain(self, resource, deadline, preserve=None, allow_reaped=False):
        self.events.append("drain")
        return self.drain_ok

    def bootout(self, launchctl, service, deadline):
        self.events.append("bootout")
        return True

    def owner(self):
        return {"CapabilityError": OSError, "identity_if_present": self.present,
                "signal_identity": self.signal, "drain": self.drain}


def full_declaration(run):
    at = run.stdout.find(_GATE_TOKEN)
    if at >= 0:
        line = run.stdout[at:].split(b"\n", 1)[0]
        if b"...; full declaration at " in line:
            return Path(line.rpartition(b"...; full declaration at ")[2].decode()).read_bytes()
        return line
    line = run.stderr.removeprefix(b"\n")
    prefix = next((p for p in (_UNDELIVERED, _STOPPED) if line.startswith(p)), None)
    require(prefix is not None, "no declaration was delivered or named: " + repr(run.stderr[:200]))
    return Path(line[len(prefix):-1].decode().partition("; ")[0].removeprefix("declaration retained at ")).read_bytes()


def guardian_exit(record):
    # Interrupted during admission while the guardian runs the body, as on December 17.
    guardian = ExitingGuardian(record)
    run = cancelled_run("darwin", signals=[(1.0, 15)], admitted=True, guardian=guardian)
    try:
        declaration = full_declaration(run)
        if record == "retired":
            require(declaration.startswith(_GATE_TOKEN + b" reason=interrupted: ") and b"custody" not in declaration,
                    "a guardian that retired before it exited was not taken as a confirmed end: " + repr(declaration[:240]))
            require(run.scratch_left == [] and "bootout" in guardian.events,
                    "a confirmed end kept its scratch or left the job loaded: " + repr((run.scratch_left, guardian.events)))
        else:
            require(declaration.startswith(_GATE_TOKEN + b" reason=cleanup: ")
                    and b"guardian/allocation custody retained" in declaration,
                    record + " guardian record did not end as clean-up: " + repr(declaration[:240]))
            require(run.scratch_left and "bootout" not in guardian.events,
                    record + " guardian record released custody: " + repr(guardian.events))
            require(b"prior reason=interrupted" in declaration,
                    record + " clean-up line dropped the interruption: " + repr(declaration[:400]))
    finally:
        for path in run.scratch_left:
            shutil.rmtree(path, ignore_errors=True)


_COMPARED = {"phase": "normal-after-complete", "after": {"snapshot": "same"}, "after_failure": None}


def after_run_wait(case):
    # The body has exited and its output is relayed by 0.5 s, so a signal at 1 s lands in a wait after the run.
    guardian = None
    if case == "check-cancelled-released":
        guardian = ExitingGuardian("retired", sequence=3)
        run = cancelled_run("darwin", signals=[(1.0, 15)], drain_at=0.5, after_body=True, guardian=guardian)
        reason, found = b"interrupted", ()
    elif case == "check-cancelled-drain-refused":
        guardian = ExitingGuardian("retired", sequence=3, drain_ok=False)
        run = cancelled_run("darwin", signals=[(1.0, 15)], drain_at=0.5, after_body=True, guardian=guardian)
        reason, found = b"cleanup", (b"guardian/allocation custody retained", b"prior reason=interrupted")
    elif case == "check-unexpected-state":
        run = cancelled_run("darwin", drain_at=0.5, after_body=True,
                            states={"normal-after-complete": {"phase": "failed", "sealed": True}})
        reason, found = b"setup", (b"did not complete normal verification",)
    else:
        require(case == "retirement-cancelled-guardian-lost", "unknown after-run wait case")
        guardian = ExitingGuardian("missing", sequence=3)
        run = cancelled_run("darwin", signals=[(1.0, 15)], drain_at=0.5, after_body=True, guardian=guardian,
                            states={"normal-after-complete": _COMPARED})
        reason, found = b"cleanup", (b"guardian retains unresolved cleanup ownership", b"prior reason=interrupted")
    try:
        declaration = full_declaration(run)
        require(run.code == 98 and declaration.startswith(_GATE_TOKEN + b" reason=" + reason + b": "),
                case + " declared " + repr(declaration[:240]))
        require(all(text in declaration for text in found), case + " dropped a finding: " + repr(declaration[:400]))
        released = reason != b"cleanup"
        require(released == (run.scratch_left == []), case + " scratch custody was wrong: " + repr(run.scratch_left))
        require(guardian is None or released == ("bootout" in guardian.events),
                case + " job release was wrong: " + repr(guardian.events if guardian else None))
    finally:
        for path in run.scratch_left:
            shutil.rmtree(path, ignore_errors=True)


def prior_reason(case):
    if case == "linux-undrained":
        run = cancelled_run(signals=[(1.0, 15)], stop_ok=False)
    else:
        require(case == "publication-fallback", "unknown prior-reason case")
        run = cancelled_run(terminal=failing_publish, signals=[(1.0, 15)], drain_at=5.0)
    try:
        declaration = full_declaration(run)
        require(declaration.startswith(_GATE_TOKEN + b" reason=cleanup: ") and b"prior reason=interrupted" in declaration,
                case + " clean-up line dropped the interruption: " + repr(declaration[:400]))
    finally:
        for path in run.scratch_left:
            shutil.rmtree(path, ignore_errors=True)


def slow_staging(base):
    class SlowStaging(base):
        def stage_recovery(self, payload):
            staged = super().stage_recovery(payload)
            base.stage_recovery.__globals__["time"].sleep(6.0)
            return staged
    return SlowStaging


def cancel_second_signal():
    run = cancelled_run(signals=[(1.0, 15), (4.0, 2)])
    require_gave_up(run, 4.0, "second signal after retirement")
    # Process retirement is not shortened, and a second signal while it runs leaves the window as it was.
    run = cancelled_run(signals=[(1.0, 15), (2.0, 1)], drain_at=6.0)
    require_delivered(run, 6.0, "second signal before retirement")
    # One during a cleanup step is kept and ends delivery as soon as the step proves retirement.
    failures = []
    for label, expected, options in (
        ("second signal during scratch removal", 6.0,
         dict(signals=[(1.0, 15), (4.0, 2)], scratch_seconds=3.0, drain_at=5.0)),
        ("second signal during receipt removal", 13.0,
         dict(signals=[(1.0, 15), (5.0, 2)], receipt_seconds=10.0, drain_at=10.0)),
        ("second signal during record staging", 9.0,
         dict(signals=[(1.0, 15), (5.0, 2)], drain_at=5.0, terminal=slow_staging)),
    ):
        try:
            run = cancelled_run(**options)
            require_gave_up(run, expected, label)
            require(run.scratch_left == [], label + " kept its scratch: " + repr(run.scratch_left))
        except AssertionError as error:
            failures.append(str(error))
    require(not failures, " | ".join(failures))


def require_fallback_kept(run, expected, label):
    require_returned_at(run, expected, label)
    require(run.stdout == b"", label + " wrote to the stuck reader: " + repr(run.stdout[:160]))
    stopped = run.stderr.removeprefix(b"\n")
    require(stopped.startswith(_STOPPED) and stopped.count(b"\n") == 1 and stopped.endswith(b"\n"),
            label + " did not name what it kept on one stderr line: " + repr(run.stderr[:200]))
    record = stopped[len(_STOPPED):-1].decode().partition("; ")[0].removeprefix("declaration retained at ")
    declaration = Path(record).read_bytes()
    require(declaration.startswith(_GATE_TOKEN + b" reason=cleanup: ") and b"injected publication failure" in declaration,
            label + " retained record does not hold the fallback declaration: " + repr(declaration[:160]))


def require_fallback_delivered(run, expected, label):
    require_returned_at(run, expected, label)
    line = run.stdout.removeprefix(b"\n")
    require(line.startswith(_GATE_TOKEN + b" reason=cleanup: gate publication failed: injected publication failure")
            and line.count(b"\n") == 1 and line.endswith(b"\n") and len(run.stdout) <= 512,
            label + " did not deliver only its fallback declaration: " + repr(run.stdout[:160]))


def failing_publish(base):
    class FailingPublish(base):
        def publish(self, result):
            raise RuntimeError("injected publication failure")
    return FailingPublish


def cancel_after_window():
    # Cleanup can take longer than five seconds, so the window opens only after the last step that can change the line.
    for platform in ("linux", "darwin"):
        run = cancelled_run(platform, signals=[(1.0, 15)], scratch_seconds=10.0)
        require_gave_up(run, 18.0, platform + " stuck reader after a slow scratch removal")
    run = cancelled_run(signals=[(1.0, 15)], receipt_seconds=10.0, drain_at=10.0)
    require_delivered(run, 13.0, "publication after a slow receipt removal")
    run = cancelled_run(signals=[(1.0, 15)], receipt_seconds=10.0)
    require_gave_up(run, 18.0, "stuck reader after a slow receipt removal")
    run = cancelled_run(signals=[(1.0, 15)], drain_at=5.0, terminal=slow_staging)
    require_delivered(run, 9.0, "publication after slow record staging")
    run = cancelled_run(signals=[(1.0, 15), (8.0, 2)], scratch_seconds=3.0)
    require_gave_up(run, 8.0, "second signal after scratch removal")

    # The fallback follows the same window, record and stderr line as the main path.
    run = cancelled_run(terminal=failing_publish, signals=[(1.0, 15)])
    require_fallback_kept(run, 8.0, "publication fallback with a stuck reader")
    run = cancelled_run(terminal=failing_publish, signals=[(1.0, 15)], drain_at=5.0)
    require_fallback_delivered(run, 5.0, "publication fallback with a late reader")
    run = cancelled_run(terminal=failing_publish, signals=[(1.0, 15)], scratch_seconds=10.0, drain_at=10.0)
    require_fallback_delivered(run, 13.0, "publication fallback after a slow scratch removal")
    run = cancelled_run(terminal=failing_publish, signals=[(1.0, 15), (15.0, 2)], scratch_seconds=10.0)
    require_fallback_kept(run, 15.0, "publication fallback after a second signal")


def cancel_slow_scratch_removal():
    # Signal at 1 s, processes retired at 3 s, scratch removal until 13 s, and a reader writable from 2 s.
    for platform in ("linux", "darwin"):
        label = platform + " cancellation with a slow scratch removal"
        run = cancelled_run(platform, signals=[(1.0, 15)], scratch_seconds=10.0, drain_at=2.0)
        require(run.deadlines["window at removal"] is None, label + " fixed its window before the remover was owned")
        require_delivered(run, 13.0, label)
        require(run.scratch_left == [] and run.deadlines["scratch"] == 20, label + " shortened or skipped scratch removal")


def cancel_during_fallback_staging():
    failure = "injected publication failure " + "x" * 600

    def slow_fallback(base):
        class SlowFallback(base):
            def publish(self, result):
                raise RuntimeError(failure)

            def stage_recovery(self, payload):
                staged = super().stage_recovery(payload)
                # The supervisor's own clock moves 6 s while the long fallback line is synced to its record.
                base.stage_recovery.__globals__["time"].sleep(6.0)
                return staged
        return SlowFallback

    label = "fallback staging longer than the window"
    # Retirement at 3 s, staging from 3 s to 9 s and a reader that drains at 5 s: the window opens at 9 s.
    run = cancelled_run(signals=[(1.0, 15)], drain_at=5.0, terminal=slow_fallback)
    require_returned_at(run, 9.0, label)
    line = run.stdout.removeprefix(b"\n")
    require(line.startswith(_GATE_TOKEN + b" reason=cleanup: ") and line.count(b"\n") == 1 and len(run.stdout) <= 512,
            label + " did not deliver its shortened fallback line: " + repr(run.stdout[:160]))
    record = line[:-1].rpartition(b"...; full declaration at ")[2].decode()
    require(failure.encode() in Path(record).read_bytes(), label + " retained record does not hold the fallback line")
    # The second signal lands at 5 s while the line is staged, and is acted on when staging ends at 9 s.
    run = cancelled_run(signals=[(1.0, 15), (5.0, 2)], drain_at=5.0, terminal=slow_fallback)
    require_fallback_kept(run, 9.0, "a second signal during fallback staging")


def cancel_scratch_failure():
    failure = "injected scratch removal failure"
    runs = []
    try:
        for platform in ("linux", "darwin"):
            label = platform + " cancellation with a failed scratch removal"
            # The processes are gone at 3 s, so the failed removal leaves the window ending at 8 s.
            runs.append(cancelled_run(platform, signals=[(1.0, 15)], scratch_error=failure))
            run = runs[-1]
            require_returned_at(run, 8.0, label)
            require(run.stdout == b"" and run.stderr.startswith(_STOPPED) and run.stderr.count(b"\n") == 1,
                    label + " did not give up on one stderr line: " + repr(run.stderr[:200]))
            record = run.stderr[len(_STOPPED):-1].decode().partition("; ")[0].removeprefix("declaration retained at ")
            require(failure.encode() in Path(record).read_bytes(), label + " retained record does not name the failure")
        runs.append(cancelled_run(signals=[(1.0, 15), (4.0, 2)], scratch_error=failure))
        require_returned_at(runs[-1], 4.0, "second signal after a failed scratch removal")
        runs.append(cancelled_run(signals=[(1.0, 15)], receipt_error="injected receipt removal failure"))
        require_returned_at(runs[-1], 8.0, "cancellation with a failed receipt removal")
        # A remover that was reaped but failed proves retirement, and the line carries the cleanup reason.
        runs.append(cancelled_run(signals=[(1.0, 15)], scratch_error=failure, drain_at=2.0))
        run = runs[-1]
        require_returned_at(run, 3.0, "a failed scratch removal with a reader")
        require(run.stdout.startswith(_GATE_TOKEN + b" reason=cleanup: ") and run.stdout.count(b"\n") == 1,
                "a failed scratch removal did not deliver its cleanup line: " + repr(run.stdout[:160]))
        line = run.stdout[:-1]
        if b"...; full declaration at " in line:
            line = Path(line.rpartition(b"...; full declaration at ")[2].decode()).read_bytes()
        require(failure.encode() in line, "a failed scratch removal line does not name the failure")
        # A remover that may still be running proves nothing, so no window opens.
        for platform in ("linux", "darwin"):
            label = platform + " cancellation with an uncertain scratch remover"
            runs.append(cancelled_run(platform, signals=[(1.0, 15)], scratch_uncertain=True))
            require_returned_at(runs[-1], 20.0, label)
            require(_STOPPED not in runs[-1].stderr, label + " opened a delivery window")
    finally:
        for run in runs:
            for path in run.scratch_left:
                shutil.rmtree(path, ignore_errors=True)


def promoted_declaration_size():
    for label, line in (
        ("a long promoted declaration", _LONG_CAPACITY),
        ("a promoted declaration with no detail separator", _GATE_TOKEN + b" reason=" + b"y" * 2000 + b"\n"),
        ("a promoted declaration with an invalid byte inside a token",
         _GATE_TOKEN + b" reason=capacity: \rAPERTURE-GATE-\xffINDETERMINATE reason=fake " + b"y" * 2000 + b"\n"),
    ):
        code, out, err, owner = public_run(b"OUT\n" + line, b"ERR\n", 98)
        # Shortening keeps every byte before the cut, so it cannot join a token that the whole line does not hold.
        split = [part for part in (out + err).replace(b"\r", b"\n").split(b"\n") if part.startswith(_GATE_TOKEN)]
        require(len(split) == 1, label + " showed " + str(len(split)) + " declarations to a reader that splits on CR")
        found = declarations(out, err)
        require(code == 98 and len(found) == 1 and out.endswith(found[0] + b"\n"),
                label + " did not end stdout in one declaration: " + repr(out[-200:]))
        require(len(found[0]) + 1 <= 512, label + " declaration write was " + str(len(found[0]) + 1) + " bytes")
        shown, _, record = found[0].partition(b"...; full declaration at ")
        require(record and line.startswith(shown), label + " did not keep the line's head and a locator: " + repr(found[0][:200]))
        require(Path(record.decode()).read_bytes() == line, label + " retained record does not hold the whole line")

    owner = namespace()[1]
    for tail, kept in ((b"\xe2\x82", b""), (b"\xc3\xa9", b"\xc3\xa9"), (b"\xff", b"\xff")):
        line = (_GATE_TOKEN + b" reason=capacity: " + b"y" * 600)[:owner._DECLARATION_BYTES - 4 - len(tail)]
        require(owner._fit_declaration(line + tail + b"z" * 100).endswith(b"y" + kept + b"...\n"),
                "a shortened line did not hold back only a character cut at its end: " + repr(tail))

    def cut_after_staging(base):
        class CutAfterStaging(base):
            def stage_recovery_range(self, source, start, end):
                staged = super().stage_recovery_range(source, start, end)
                os.truncate(source, start + 100)
                return staged
        return CutAfterStaging

    code, out, err, _ = public_run(b"OUT\n" + _LONG_CAPACITY, b"ERR\n", 98, terminal=cut_after_staging)
    require(code == 98, "a promoted line cut short after staging kept the body result")
    require_one_supervisor_declaration(out, err, b"cleanup", "a promoted line cut short after staging")


def cancel_during_staging():
    def signal_while_staging(base):
        class SignalWhileStaging(base):
            def stage_recovery_range(self, source, start, end):
                staged = super().stage_recovery_range(source, start, end)
                if not self.cancelled():
                    self.cancel()
                return staged
        return SignalWhileStaging

    for label, line in (
        ("a signal while the command's declaration is saved", _GATE_TOKEN + b" reason=capacity: child\n"),
        ("a signal while a long command declaration is saved", _GATE_TOKEN + b" reason=capacity: " + b"z" * 2000 + b"\n"),
    ):
        # The command's line is chosen before the signal, which lands while the line is copied to its record.
        run = cancelled_run(exit_at=0.0, code=98, stdout=line, stderr=b"", drain_at=3.0, terminal=signal_while_staging)
        require_returned_at(run, 3.0, label)
        require(run.stdout.startswith(_GATE_TOKEN + b" reason=interrupted: ") and run.stdout.count(b"\n") == 1
                and b"reason=capacity" not in run.stdout,
                label + " published the declaration chosen before the signal: " + repr(run.stdout[:200]))
        named = run.stdout.rsplit(b"original output retained at ", 1)[-1][:-1].decode().split(", ")
        require(line in [Path(path).read_bytes() for path in named if Path(path).exists()],
                label + " did not keep and name the command's output: " + repr(named))


def cancel_real_signals():
    import signal as host_signal
    for number in (host_signal.SIGINT, host_signal.SIGTERM, host_signal.SIGHUP):
        previous_handler = host_signal.getsignal(number)
        sent = []

        def signal_during_publication(scope, accepted, created, clock):
            scope["signal"] = host_signal

            def write(fd, payload, deadline=None, logical_state=None, *, interrupted=None):
                if interrupted is not None and interrupted.is_set():
                    return 0
                if fd == 12 and not sent:
                    sent.append(number)
                    os.kill(os.getpid(), number)
                accepted[fd].extend(payload)
                return len(payload)
            return write

        code, out, err, _ = public_run(b"OUT\n", b"ERR\n", 0, write=signal_during_publication)
        label = "signal " + str(int(number)) + " during publication"
        require(sent and code == 98, label + " did not end in no verdict: " + str(code))
        require_one_supervisor_declaration(out, err, b"interrupted", label)
        require(host_signal.getsignal(number) == previous_handler, label + " did not restore the earlier handler")


_TERMINAL_CTRL_C = "\n".join([
    "import os, signal, sys, time",
    "os.killpg(int(os.environ['FIXTURE_TERMINAL_GROUP']), signal.SIGINT)",
    "time.sleep(0.2)",
    "",
])


def stand_in(directory, name, body):
    path = Path(directory, name)
    path.write_text("#!" + sys.executable + " -I\n" + body)
    path.chmod(0o700)
    return str(path)


def cancel_group_signal():
    import signal as host_signal
    # This process leads its own group, which stands in for the terminal's foreground group.
    if os.getpgrp() != os.getpid():
        os.setpgid(0, 0)
    require(os.getpgrp() == os.getpid(), "the scenario does not lead its own process group")
    os.environ["FIXTURE_TERMINAL_GROUP"] = str(os.getpgrp())
    os.environ["FIXTURE_PYTHON"] = sys.executable
    scope, _, _, _ = namespace()
    scope["sys"].platform = sys.platform
    scope["clock_now"] = time.monotonic
    current = []

    def owner():
        current[:] = [scope["TerminalOutput"]()]
        current[0].interrupted = threading.Event()
        current[0].abandoned = threading.Event()
        current[0].retired_at = time.monotonic()
        return current[0]

    previous = host_signal.signal(host_signal.SIGINT, lambda number, frame: current[0].cancel())
    tools = tempfile.mkdtemp(prefix="group-signal-tools-")

    def scratch_removal():
        # The remover takes part of the scratch, then the terminal's Ctrl-C lands, then it removes the rest.
        scope["sys"].executable = stand_in(tools, "python", "\n".join([
            "import os, sys",
            "os.unlink(os.path.join(sys.argv[-1], 'first'))",
        ]) + "\n" + _TERMINAL_CTRL_C + "os.execv(os.environ['FIXTURE_PYTHON'], [os.environ['FIXTURE_PYTHON']] + sys.argv[1:])\n")
        scratch = tempfile.mkdtemp(prefix="group-signal-scratch-")
        for name in ("first", "second"):
            Path(scratch, name).write_bytes(b"scratch\n")
        terminal = owner()
        try:
            terminal.remove_scratch(scratch, time.monotonic() + 20)
        except OSError as error:
            raise AssertionError("a Ctrl-C to the terminal's group cut scratch removal short: " + str(error)) from error
        require(not Path(scratch).exists(), "scratch removal left " + scratch)
        require(terminal.cancelled(), "the Ctrl-C never reached the supervisor during scratch removal")
        require(terminal.retired_at is not None, "a finished remover did not prove retirement")

    def launchctl_call():
        launchctl = stand_in(tools, "launchctl", _TERMINAL_CTRL_C + "print('state = running')\n")
        terminal = owner()
        result = scope["_launchctl"](launchctl, ["print", "gui/0/fixture"], time.monotonic() + 20)
        require(result.returncode == 0 and "state = running" in result.stdout,
                "a Ctrl-C to the terminal's group stopped the launchctl call: " + repr((result.returncode, result.stdout)))
        require(terminal.cancelled(), "the Ctrl-C never reached the supervisor during the launchctl call")

    def coalition_enumeration():
        darwin_spec = importlib.util.spec_from_file_location("group_signal_darwin", source_path.with_name("darwin.py"))
        darwin = importlib.util.module_from_spec(darwin_spec)
        darwin_spec.loader.exec_module(darwin)
        stand_in(tools, "ps", _TERMINAL_CTRL_C)
        os.environ["PATH"] = tools + os.pathsep + os.environ["PATH"]
        terminal = owner()
        try:
            members = darwin._coalition_members(1, darwin.clock_now() + 20)
        except darwin.CapabilityError as error:
            raise AssertionError("a Ctrl-C to the terminal's group stopped coalition enumeration: " + str(error)) from error
        require(members == [] and terminal.cancelled(), "the Ctrl-C never reached the supervisor during enumeration")

    # The macOS process owner needs that platform's process interfaces, so its enumeration runs only there.
    checks = [scratch_removal, launchctl_call] + ([coalition_enumeration] if sys.platform == "darwin" else [])
    failures = []
    try:
        for check in checks:
            try:
                check()
            except AssertionError as error:
                failures.append(str(error))
    finally:
        host_signal.signal(host_signal.SIGINT, previous)
        shutil.rmtree(tools, ignore_errors=True)
    require(not failures, " | ".join(failures))


def cancel_during_declaration():
    capacity = _GATE_TOKEN + b" reason=capacity: child\n"
    label = "a signal while the command's own declaration waits"
    # The command exits 98 at once and its capacity line is chosen, then the signal arrives at 1 s before any byte went out.
    run = cancelled_run(signals=[(1.0, 15)], drain_at=2.0, exit_at=0.0, code=98, stdout=capacity, stderr=b"")
    require_returned_at(run, 2.0, label)
    require(run.stdout.startswith(_GATE_TOKEN + b" reason=interrupted: ") and run.stdout.count(b"\n") == 1
            and b"reason=capacity" not in run.stdout,
            label + " published the declaration chosen before the signal: " + repr(run.stdout[:200]))
    named = run.stdout.rsplit(b"original output retained at ", 1)[-1][:-1].decode().split(", ")
    require(capacity in [Path(path).read_bytes() for path in named if Path(path).exists()],
            label + " did not keep and name the command's output: " + repr(named))
    run = cancelled_run(signals=[(1.0, 15)], exit_at=0.0, code=98, stdout=capacity, stderr=b"")
    require_returned_at(run, 6.0, label + " with a stuck reader")
    require(run.stdout == b"" and run.stderr.startswith(_STOPPED) and run.stderr.count(b"\n") == 1,
            label + " with a stuck reader did not give up on one stderr line: " + repr(run.stderr[:200]))
    kept, _, originals = run.stderr[len(_STOPPED):-1].decode().partition("; original output retained at ")
    require(capacity in [Path(path).read_bytes() for path in originals.split(", ") if path],
            label + " with a stuck reader did not name the command's output: " + repr(run.stderr[:300]))
    record = Path(kept.removeprefix("declaration retained at ")).read_bytes()
    require(record.startswith(_GATE_TOKEN + b" reason=interrupted: "),
            label + " with a stuck reader retained another declaration: " + repr(record[:120]))


def declaration_size():
    declaration_size_with(tempfile.gettempdir())
    # A record path too long to fit beside the reason is named on one stderr line instead.
    deep = Path(tempfile.gettempdir())
    while len(str(deep)) < 560:
        deep = deep / ("d" * 60)
    deep.mkdir(parents=True)
    declaration_size_with(str(deep))


def declaration_size_with(directory):
    previous = tempfile.tempdir
    tempfile.tempdir = directory
    try:
        scope, accepted, created, clock = public_scope()
    finally:
        tempfile.tempdir = previous
    detail = "verify failed: " + "y" * 2000

    class Snapshot:
        def __init__(self, argv, **kwargs):
            self.phase, self.pid = argv[-1], 4242
            self.returncode = 0 if self.phase == "before" else 1
            self.stdout = self.stderr = types.SimpleNamespace(close=lambda: None)

        def communicate(self, timeout=None):
            if self.phase == "before":
                return json.dumps({"snapshot": "same", "budget": 20, "slowest": 1}), ""
            return "", detail

        def wait(self, timeout=None):
            return self.returncode

    class Body:
        def __init__(self, *args, **kwargs):
            pass

        def poll(self):
            return 0

        def wait(self):
            return 0

    def launch(argv, **kwargs):
        return Snapshot(argv) if argv[0] == "node" else Body()

    scope.update(capture_snapshot=scope["_source_capture_snapshot"],
                 subprocess=types.SimpleNamespace(Popen=launch, PIPE=subprocess.PIPE,
                                                  TimeoutExpired=subprocess.TimeoutExpired),
                 stop_owned_processes=lambda process, deadline: True)
    previous = tempfile.tempdir
    tempfile.tempdir = directory
    try:
        code = scope["run"](["--", "not-executed"])
    finally:
        tempfile.tempdir = previous
    out, err = bytes(accepted[11]), bytes(accepted[12])
    require(code == 98 and declarations(out, err) == [out[:-1]], "a long declaration was not one line")
    require(len(out) <= 512, "the declaration write was " + str(len(out)) + " bytes")
    require(out.startswith(_GATE_TOKEN + b" reason=stale: ") and b"verify failed: yyyy" in out,
            "the reason left the declaration line: " + repr(out[:160]))
    if b"; full declaration at " in out:
        require(err == b"", "a fitted locator was also written to stderr: " + repr(err[:160]))
        record = out.rsplit(b"; full declaration at ", 1)[-1][:-1].decode()
    else:
        require(err.startswith(b"full gate declaration retained at ") and err.count(b"\n") == 1,
                "a record path too long for the line was not named on stderr: " + repr(err[:200]))
        record = err[len(b"full gate declaration retained at "):-1].decode()
    full = Path(record).read_bytes()
    require(full.startswith(_GATE_TOKEN + b" reason=stale: ") and detail.encode() in full,
            "the retained record does not hold the full declaration")


with tempfile.TemporaryDirectory(prefix="gate-terminal-unit-") as root:
    previous = tempfile.tempdir
    tempfile.tempdir = root
    try:
        if scenario == "reason-order":
            reason_order()
        elif scenario == "required-hold":
            required_hold()
        elif scenario == "replacement-failure":
            replacement_failure()
        elif scenario == "blocked-delivery":
            blocked_delivery()
        elif scenario == "phase-reserve":
            phase_reserve()
        elif scenario == "large-publish-memory":
            large_publish_memory()
        elif scenario == "large-required-files":
            large_required_files()
        elif scenario == "expired-range-delivery":
            expired_range_delivery()
        elif scenario == "marker-delivery-error":
            marker_delivery_error()
        elif scenario == "scratch-retirement-deadline":
            scratch_retirement_deadline()
        elif scenario == "linux-multiple-markers":
            linux_multiple_markers()
        elif scenario == "linux-journal-short-write":
            linux_journal_short_write()
        elif scenario == "linux-adopted-child-drain":
            linux_adopted_child_drain()
        elif scenario == "linux-final-relay-reserve":
            linux_final_relay_reserve()
        elif scenario == "linux-permanent-relay-failure":
            linux_final_relay_reserve(permanent=True)
        elif scenario in ("linux-verifier-cleanup", "linux-setup-verifier-cleanup"):
            linux_verifier_cleanup(setup_error=scenario == "linux-setup-verifier-cleanup")
        elif scenario == "linux-incomplete-marker":
            linux_incomplete_marker()
        elif scenario == "linux-child-marker-stderr-failure":
            linux_child_marker_stderr_failure()
        elif scenario == "linux-raw-marker-retirement-failure":
            linux_raw_marker_retirement_failure()
        elif scenario == "linux-raw-marker-reason-withheld":
            linux_raw_marker_reason_withheld()
        elif scenario == "blocked-stderr-stdout-recoverable":
            blocked_stderr_stdout_recoverable()
        elif scenario == "linux-post-exit-cancel":
            linux_post_exit_cancel()
        elif scenario == "public-rewrite-everywhere":
            public_rewrite_everywhere()
        elif scenario == "public-darwin-tail":
            public_darwin_tail()
        elif scenario == "public-token-split":
            public_token_split()
        elif scenario == "public-selection":
            public_selection()
        elif scenario == "public-one-line-declaration":
            public_one_line_declaration()
        elif scenario == "public-no-token":
            public_no_token()
        elif scenario == "public-run-exception":
            public_run_exception()
        elif scenario == "public-mid-run-exception":
            public_mid_run_exception()
        elif scenario.startswith("public-replay-"):
            public_replay_failure(scenario.removeprefix("public-replay-"))
        elif scenario.startswith("public-fallback-"):
            public_publication_fallback(scenario.removeprefix("public-fallback-"))
        elif scenario.startswith("finalizer-"):
            public_finalizers(scenario.removeprefix("finalizer-"))
        elif scenario.startswith("cancel-window-"):
            cancel_window(scenario.removeprefix("cancel-window-"))
        elif scenario.startswith("guardian-exit-"):
            guardian_exit(scenario.removeprefix("guardian-exit-"))
        elif scenario.startswith("after-run-"):
            after_run_wait(scenario.removeprefix("after-run-"))
        elif scenario.startswith("prior-reason-"):
            prior_reason(scenario.removeprefix("prior-reason-"))
        elif scenario == "cancel-second-signal":
            cancel_second_signal()
        elif scenario == "cancel-after-window":
            cancel_after_window()
        elif scenario == "cancel-slow-scratch-removal":
            cancel_slow_scratch_removal()
        elif scenario == "cancel-scratch-failure":
            cancel_scratch_failure()
        elif scenario == "promoted-declaration-size":
            promoted_declaration_size()
        elif scenario == "cancel-during-staging":
            cancel_during_staging()
        elif scenario == "cancel-during-fallback-staging":
            cancel_during_fallback_staging()
        elif scenario == "cancel-real-signals":
            cancel_real_signals()
        elif scenario == "cancel-group-signal":
            cancel_group_signal()
        elif scenario == "declaration-size":
            declaration_size()
        elif scenario == "cancel-during-declaration":
            cancel_during_declaration()
        elif scenario.startswith("linux-"):
            value = scenario.removeprefix("linux-")
            linux_output(98 if value == "marked" else int(value), value == "marked")
        elif scenario == "darwin-job-priority":
            darwin_job_priority()
        elif scenario.startswith("darwin-"):
            darwin_output(scenario.removeprefix("darwin-"))
        else:
            raise AssertionError("unknown owner scenario")
    finally:
        tempfile.tempdir = previous
