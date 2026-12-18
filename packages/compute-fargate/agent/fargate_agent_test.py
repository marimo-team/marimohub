import base64
from contextlib import contextmanager
import http.client
import importlib.util
import json
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from unittest import mock

try:
    import agent.fargate_agent as _agent_module
except ModuleNotFoundError:
    _spec = importlib.util.spec_from_file_location(
        "fargate_agent", os.path.join(os.path.dirname(__file__), "fargate_agent.py")
    )
    if _spec is None or _spec.loader is None:
        raise
    _agent_module = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_agent_module)

AgentServer = _agent_module.AgentServer
AgentState = _agent_module.AgentState
MAX_FILE_BYTES = _agent_module.MAX_FILE_BYTES
MAX_OUTPUT_BYTES = _agent_module.MAX_OUTPUT_BYTES
check_health = _agent_module.check_health


TOKEN = "t" * 64
AGENT_PATH = os.path.join(os.path.dirname(__file__), "fargate_agent.py")


class AgentTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = AgentState(TOKEN)
        cls.server = AgentServer(("127.0.0.1", 0), cls.state)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def request(self, method, path, payload=None, token=TOKEN):
        body = None if payload is None else json.dumps(payload).encode()
        headers = {"Authorization": f"Bearer {token}"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.base + path, data=body, headers=headers, method=method)
        with urllib.request.urlopen(request, timeout=5) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None

    def logs_containing(self, process_id, expected):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            _, logs = self.request("GET", f"/processes/{process_id}/logs")
            if expected in logs["stdout"]:
                return logs
            time.sleep(0.02)
        self.fail(f"Process logs did not contain {expected!r}")

    def test_health_requires_auth_and_reports_protocol(self):
        status, body = self.request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["protocolVersion"], 2)
        self.assertTrue(body["lifecycle"])
        request = urllib.request.Request(self.base + "/health", method="GET")
        with self.assertRaises(urllib.error.HTTPError) as failure:
            urllib.request.urlopen(request, timeout=5)
        self.assertEqual(failure.exception.code, 401)

    @unittest.skipUnless(socket.has_ipv6 and getattr(ssl, "HAS_PSK", False), "requires IPv6 and TLS-PSK")
    def test_pod_health_over_ipv6_tls(self):
        token = "ab" * 32
        with AgentServer(("::1", 0), AgentState(token), tls_context=_agent_module.pod_tls_context(token)) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
                context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_2
                context.set_ciphers("ECDHE-PSK-CHACHA20-POLY1305")
                context.set_psk_client_callback(lambda hint: ("marimohub", bytes.fromhex(token)))
                connection = http.client.HTTPSConnection("::1", server.server_port, context=context, timeout=3)
                try:
                    connection.request("GET", "/health", headers={"Authorization": f"Bearer {token}"})
                    response = connection.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertTrue(json.load(response)["ok"])
                finally:
                    connection.close()
            finally:
                server.shutdown()
                thread.join()

    def test_lifecycle_rejects_unauthorized_invalid_and_oversized_requests(self):
        for payload, token, status in [
            ({}, "incorrect", 401),
            ({"sandboxId": "../other", "request": {}}, TOKEN, 400),
            ({"request": "x" * 65536}, TOKEN, 413),
        ]:
            with self.subTest(status=status), self.assertRaises(urllib.error.HTTPError) as failure:
                self.request("POST", "/lifecycle", payload, token)
            self.assertEqual(failure.exception.code, status)

    def lifecycle_fixture(self):
        root = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(root.cleanup)
        patch = mock.patch.object(_agent_module, "BRIDGE_ROOT", root.name)
        patch.start()
        self.addCleanup(patch.stop)
        sandbox_id = "sb-0123456789abcdef"
        directory = os.path.join(root.name, sandbox_id, "lifecycle")
        os.makedirs(directory)
        with open(directory + "/capability.json", "w") as file:
            json.dump({"protocol": 1, "supported": True}, file)
        return directory, {"sandboxId": sandbox_id, "request": {"action": "prepare", "generation": 7}}

    @contextmanager
    def supervisor(self, directory, reply):
        received = []
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(directory + "/control.sock")
            server.listen()

            def respond():
                with server.accept()[0] as connection:
                    with connection.makefile("rb") as stream:
                        received.append(json.loads(stream.readline(65536)))
                    if reply is None:
                        connection.recv(1)
                    else:
                        connection.sendall(reply)

            thread = threading.Thread(target=respond, daemon=True)
            thread.start()
            try:
                yield received
            finally:
                thread.join(timeout=2)
                self.assertFalse(thread.is_alive())
                os.unlink(directory + "/control.sock")

    def test_lifecycle_rechecks_capability_and_forwards_without_spawn(self):
        directory, payload = self.lifecycle_fixture()
        self.assertEqual(self.request("POST", "/lifecycle", payload)[1], {"fallback": True})
        with self.supervisor(directory, b'{"ok":true}\n') as received:
            with mock.patch.object(_agent_module.subprocess, "Popen") as spawn:
                _, body = self.request("POST", "/lifecycle", payload)
                spawn.assert_not_called()
            self.assertEqual(received, [payload["request"]])
            self.assertEqual(json.loads(body["reply"]), {"ok": True})
            with open(directory + "/capability.json", "w") as file:
                json.dump({"protocol": 1, "supported": False}, file)
            self.assertEqual(self.request("POST", "/lifecycle", payload)[1], {"fallback": True})

    def test_lifecycle_declines_invalid_capabilities_before_connecting(self):
        directory, payload = self.lifecycle_fixture()
        for raw in (
            '{', 'null', '{"supported":true,"protocol":true}',
            '{"supported":true,"protocol":2}', '{"supported":1,"protocol":1}',
            '{"supported":true,"protocol":1}' + " " * 4096,
        ):
            with self.subTest(capability=raw[:40]), mock.patch.object(_agent_module, "socket") as sockets:
                with open(directory + "/capability.json", "w") as file:
                    file.write(raw)
                self.assertEqual(_agent_module._lifecycle(payload), {"fallback": True})
                sockets.socket.return_value.__enter__.return_value.connect.assert_not_called()

    def test_lifecycle_never_falls_back_after_dispatch(self):
        directory, payload = self.lifecycle_fixture()
        for reply in (b'{"ok":true}', b"x" * (1024 * 1024), None):
            with self.supervisor(directory, reply) as received:
                with mock.patch.object(_agent_module, "LIFECYCLE_TIMEOUT", 0.1 if reply is None else 2):
                    with self.assertRaises(urllib.error.HTTPError) as failure:
                        self.request("POST", "/lifecycle", payload)
                self.assertGreaterEqual(failure.exception.code, 500)
                self.assertEqual(received, [payload["request"]])

    def test_shell_preserves_stdin_exit_code_and_output_budget(self):
        data = b"binary\x00\xff"
        _, result = self.request("POST", "/shell", {
            "command": "base64; exit 7", "stdinBase64": base64.b64encode(data).decode(),
        })
        self.assertEqual(result["exitCode"], 7)
        self.assertEqual(base64.b64decode(result["stdout"]), data)
        _, result = self.request("POST", "/shell", {"command": "printf toolong", "maxOutputBytes": 2})
        self.assertTrue(result["truncated"])

    def test_shell_rejects_invalid_requests_before_spawn(self):
        cases = [
            ({"command": "true", "stdinBase64": "%%%"}, TOKEN, 400),
            ({"command": "true", "maxOutputBytes": -1}, TOKEN, 400),
            ({"command": "true", "timeoutMs": -1}, TOKEN, 400),
            ({"command": "true"}, "incorrect", 401),
        ]
        for payload, token, status in cases:
            with self.subTest(payload=payload, status=status), mock.patch.object(
                _agent_module.subprocess, "Popen"
            ) as spawn:
                with self.assertRaises(urllib.error.HTTPError) as failure:
                    self.request("POST", "/shell", payload, token=token)
                self.assertEqual(failure.exception.code, status)
                spawn.assert_not_called()

    def test_shell_enforces_body_limit_before_execution(self):
        with mock.patch.object(_agent_module, "MAX_SHELL_BODY_BYTES", 8):
            with self.assertRaises(urllib.error.HTTPError) as failure:
                self.request("POST", "/shell", {"command": "true"})
            self.assertEqual(failure.exception.code, 413)

    def test_shell_accepts_zero_output_and_times_out_a_command(self):
        _, result = self.request("POST", "/shell", {"command": "cat", "stdinBase64": "", "maxOutputBytes": 0})
        self.assertEqual((result["exitCode"], result["stdout"], result["stderr"]), (0, "", ""))
        _, result = self.request("POST", "/shell", {"command": "sleep 5", "timeoutMs": 20})
        self.assertEqual(result["exitCode"], 124)

    def test_shell_completes_with_a_thirty_day_timeout(self):
        _, result = self.request("POST", "/shell", {"command": "printf ok", "timeoutMs": 2_592_000_000})
        self.assertEqual((result["exitCode"], result["stdout"]), (0, "ok"))

    def test_exec_binary_and_timeout(self):
        status, body = self.request("POST", "/exec", {"command": "printf '\\377'", "cwd": os.getcwd()})
        self.assertEqual(status, 200)
        self.assertTrue(body["success"])
        self.assertEqual(body["stdout"].encode("utf-8", errors="replace"), b"\xef\xbf\xbd")
        _, timed = self.request("POST", "/exec", {"command": "sleep 2", "cwd": os.getcwd(), "timeoutMs": 10})
        self.assertFalse(timed["success"])
        self.assertEqual(timed["exitCode"], 124)

    def test_exec_output_overflow_fails_explicitly(self):
        with mock.patch.object(_agent_module, "MAX_OUTPUT_BYTES", 8):
            _, body = self.request(
                "POST",
                "/exec",
                {"command": "printf 123456789", "cwd": os.getcwd()},
            )
        self.assertFalse(body["success"])
        self.assertEqual(body["stdout"], "")
        self.assertIn("output exceeds", body["stderr"])

    def test_exec_timeout_covers_descendants_after_the_shell_exits(self):
        started = time.monotonic()
        _, result = self.request(
            "POST",
            "/exec",
            {"command": "sleep 2 &", "cwd": os.getcwd(), "timeoutMs": 100},
        )
        self.assertFalse(result["success"])
        self.assertEqual(result["exitCode"], 124)
        self.assertLess(time.monotonic() - started, 1.5)

    def test_shell_deadline_covers_pipes_held_by_a_detached_process(self):
        started = time.monotonic()
        _, result = self.request("POST", "/shell", {
            "command": """python3 -c 'import subprocess; subprocess.Popen(["sleep", "3"], start_new_session=True)'""",
            "timeoutMs": 300,
        })
        self.assertEqual(result["exitCode"], 124)
        self.assertLess(time.monotonic() - started, 2)

    def test_invalid_exec_timeout_does_not_start_a_command(self):
        for timeout in [-1, True, 1.5, "invalid"]:
            with self.subTest(timeout=timeout), mock.patch.object(
                _agent_module.subprocess, "Popen", side_effect=AssertionError("unexpected spawn")
            ) as spawn:
                with self.assertRaises(urllib.error.HTTPError) as failure:
                    self.request(
                        "POST",
                        "/exec",
                        {"command": "sleep 10", "cwd": os.getcwd(), "timeoutMs": timeout},
                    )
                self.assertEqual(failure.exception.code, 400)
                spawn.assert_not_called()

    def test_exec_limit_supports_a_maximum_size_workspace_file(self):
        encoded_size = ((MAX_FILE_BYTES + 2) // 3) * 4
        self.assertGreaterEqual(MAX_OUTPUT_BYTES, encoded_size)

    def test_token_is_not_in_child_environment(self):
        _, body = self.request("POST", "/exec", {"command": "printf '%s' \"${MARIMOHUB_AGENT_TOKEN:-}\"", "cwd": os.getcwd()})
        self.assertEqual(body["stdout"], "")

    def test_task_role_endpoint_is_in_child_environment(self):
        name = "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"
        previous = os.environ.get(name)
        os.environ[name] = "/v2/credentials/task"
        try:
            _, body = self.request(
                "POST",
                "/exec",
                {"command": f"printf '%s' \"${{{name}:-}}\"", "cwd": os.getcwd()},
            )
        finally:
            if previous is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = previous
        self.assertEqual(body["stdout"], "/v2/credentials/task")

    def test_binary_file_write_and_read(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "nested", "file.bin")
            content = bytes(range(256))
            encoded = base64.b64encode(content).decode()
            self.request("POST", "/files/write", {"files": [{"path": path, "contentBase64": encoded}]})
            _, body = self.request("GET", "/files/read?path=" + urllib.parse.quote(path, safe=""))
            self.assertEqual(base64.b64decode(body["contentBase64"]), content)

    def test_single_large_file_and_preferred_batch_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "large.bin")
            content = b"a" * (9 * 1024 * 1024)
            status, _ = self.request(
                "POST",
                "/files/write",
                {"files": [{"path": path, "contentBase64": base64.b64encode(content).decode()}]},
            )
            self.assertEqual(status, 200)
            too_many = b"b" * (5 * 1024 * 1024)
            with self.assertRaises(urllib.error.HTTPError) as failure:
                self.request(
                    "POST",
                    "/files/write",
                    {
                        "files": [
                            {"path": path + "-1", "contentBase64": base64.b64encode(too_many).decode()},
                            {"path": path + "-2", "contentBase64": base64.b64encode(too_many).decode()},
                        ]
                    },
                )
            self.assertEqual(failure.exception.code, 413)
            too_large = b"c" * (25 * 1024 * 1024 + 1)
            with self.assertRaises(urllib.error.HTTPError) as failure:
                self.request(
                    "POST",
                    "/files/write",
                    {"files": [{"path": path + "-too-large", "contentBase64": base64.b64encode(too_large).decode()}]},
                )
            self.assertEqual(failure.exception.code, 413)

    def test_env_precedence(self):
        self.request("POST", "/env", {"defaults": {"MH_ENV": "default"}, "forced": {"MH_ENV": "forced"}})
        _, body = self.request(
            "POST",
            "/exec",
            {
                "command": "printf '%s' \"$MH_ENV\"",
                "cwd": os.getcwd(),
                "env": {"MH_ENV": "override"},
            },
        )
        self.assertEqual(body["stdout"], "forced")

    def test_env_patches_preserve_defaults_and_task_environment(self):
        name = "MH_FARGATE_IMAGE_ENV"
        previous = os.environ.get(name)
        os.environ[name] = "image"
        try:
            self.request("POST", "/env", {"defaults": {name: "default"}})
            self.request("POST", "/env", {"forced": {"MH_FARGATE_FORCED": "forced"}})
            _, image = self.request(
                "POST",
                "/exec",
                {"command": f"printf '%s' \"${name}\"", "cwd": os.getcwd()},
            )
            _, fallback = self.request(
                "POST",
                "/exec",
                {
                    "command": "printf '%s' \"$MH_FARGATE_FORCED\"",
                    "cwd": os.getcwd(),
                },
            )
        finally:
            if previous is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = previous
        self.assertEqual(image["stdout"], "image")
        self.assertEqual(fallback["stdout"], "forced")

    def test_server_token_is_not_in_process_environment(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        environment = dict(os.environ)
        environment["MARIMOHUB_AGENT_TOKEN"] = TOKEN
        environment["MARIMOHUB_AGENT_PORT"] = str(port)
        process = subprocess.Popen(
            [sys.executable, AGENT_PATH],
            env=environment,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not check_health(port=port, token=TOKEN):
                time.sleep(0.02)
            self.assertTrue(check_health(port=port, token=TOKEN))
            body = json.dumps(
                {
                    "command": "if [ -r /proc/$PPID/environ ]; then cat /proc/$PPID/environ; else ps eww -p $PPID; fi",
                    "cwd": os.getcwd(),
                }
            ).encode()
            request = urllib.request.Request(
                f"http://127.0.0.1:{port}/exec",
                data=body,
                headers={
                    "Authorization": f"Bearer {TOKEN}",
                    "Content-Type": "application/json",
                },
                method="POST",
            )
            with urllib.request.urlopen(request, timeout=5) as response:
                result = json.load(response)
            self.assertNotIn(TOKEN, result["stdout"])
            self.assertNotIn("MARIMOHUB_AGENT_TOKEN", result["stdout"])
        finally:
            process.terminate()
            process.wait(timeout=5)

    def test_standalone_healthcheck(self):
        self.assertTrue(check_health(port=self.server.server_port, token=TOKEN))
        self.assertFalse(check_health(port=self.server.server_port, token="wrong"))

    def test_process_waits_for_port_and_kills_group(self):
        _, process = self.request(
            "POST",
            "/processes",
            {"command": "python3 -c 'import time; time.sleep(10)'", "cwd": os.getcwd()},
        )
        process_id = process["id"]
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.request("POST", f"/processes/{process_id}/wait-port", {"port": 1, "timeoutMs": 10})
        self.assertIn(failure.exception.code, {408, 409})
        request = urllib.request.Request(
            self.base + f"/processes/{process_id}?signal=TERM",
            headers={"Authorization": f"Bearer {TOKEN}"},
            method="DELETE",
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            self.assertEqual(response.status, 204)

    def test_process_logs_keep_tail_and_duplicate_ids_are_rejected(self):
        _, process = self.request(
            "POST",
            "/processes",
            {
                "processId": "duplicate-id",
                "command": "python3 -c 'import sys; sys.stdout.write(\"x\" * 70000 + \"READY\")'; sleep 10",
                "cwd": os.getcwd(),
            },
        )
        try:
            with self.assertRaises(urllib.error.HTTPError) as failure:
                self.request(
                    "POST",
                    "/processes",
                    {"processId": "duplicate-id", "command": "sleep 1", "cwd": os.getcwd()},
                )
            self.assertEqual(failure.exception.code, 409)
            logs = self.logs_containing(process["id"], "READY")
            self.assertEqual(len(logs["stdout"]), _agent_module.MAX_LOG_BYTES)
        finally:
            self.request("DELETE", f"/processes/{process['id']}")

    def test_process_logs_are_available_before_process_exit(self):
        _, process = self.request(
            "POST",
            "/processes",
            {"command": "printf READY; sleep 10", "cwd": os.getcwd()},
        )
        process_path = f"/processes/{process['id']}"
        try:
            self.logs_containing(process["id"], "READY")
            self.assertIsNone(self.state.processes.get(process["id"])["process"].poll())
        finally:
            self.request("DELETE", process_path)

    def test_process_timeout_cleans_up_finished_process(self):
        _, process = self.request(
            "POST",
            "/processes",
            {"processId": "short-lived", "command": "sleep 10", "cwd": os.getcwd(), "timeoutMs": 20},
        )
        self.state.processes.get(process["id"])["process"].wait(timeout=5)
        _, logs = self.request("GET", f"/processes/{process['id']}/logs")
        self.assertEqual(logs["stdout"], "")
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.request("GET", f"/processes/{process['id']}/logs")
        self.assertEqual(failure.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
