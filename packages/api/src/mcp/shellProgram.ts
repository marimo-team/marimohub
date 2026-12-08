export function shellProgram(command: string, timeoutSeconds: number): string {
	return `def _run_bash():
    import codecs, os, selectors, signal, subprocess, sys, tempfile, time

    deadline = time.monotonic() + ${timeoutSeconds}
    with tempfile.TemporaryFile() as script:
        script.write(${JSON.stringify(command)}.encode("utf-8"))
        script.seek(0)
        fd = script.fileno()
        proc = subprocess.Popen(["bash", f"/dev/fd/{fd}"], pass_fds=(fd,), stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        with selectors.DefaultSelector() as streams:
            for pipe, target in ((proc.stdout, sys.stdout), (proc.stderr, sys.stderr)):
                decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                streams.register(pipe, selectors.EVENT_READ, (target, decoder))
            while streams.get_map():
                wait = deadline - time.monotonic()
                if wait <= 0:
                    raise TimeoutError("Bash command timed out")
                for key, _ in streams.select(wait):
                    pipe = key.fileobj
                    data = os.read(pipe.fileno(), 65536)
                    target, decoder = key.data
                    text = decoder.decode(data, final=not data)
                    if text:
                        target.write(text)
                        target.flush()
                    if not data:
                        streams.unregister(pipe)
            status = proc.wait(timeout=max(0, deadline - time.monotonic()))
    except BaseException:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
        raise
    finally:
        proc.stdout.close()
        proc.stderr.close()
    if status:
        raise RuntimeError(f"Bash exited with status {status}")

_run_bash()`;
}
