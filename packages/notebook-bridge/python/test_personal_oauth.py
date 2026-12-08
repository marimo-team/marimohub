from http.client import IncompleteRead
from importlib.util import find_spec
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import personal_oauth as oauth


class PersonalOAuthTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.config_path = self.root / "personal-oauth/iceberg_rest/lake.json"
        self.config_path.parent.mkdir(parents=True)
        self.context_path = self.root / "context.json"
        self.config = {
            "kind": "iceberg_rest", "name": "lake", "session_id": "alice-editor",
            "verification_origins": ["https://login.example"],
            "auth": {
                "client_id": "hub", "scope": "catalog",
                "device_authorization_endpoint": "https://idp.example/device",
                "token_endpoint": "https://idp.example/token",
            },
        }
        self.context = {
            "schema_version": 1, "session_mode": "edit", "exposure_mode": "subdomain",
            "public_url": "https://kernel.example/", "personal_oauth_session": "alice-editor",
        }
        self.config_path.write_text(json.dumps(self.config))
        self.context_path.write_text(json.dumps(self.context))
        env = patch.dict(os.environ, {
            "MARIMOHUB_INTEGRATIONS_DIR": str(self.root),
            "MARIMOHUB_CONTEXT_FILE": str(self.context_path),
            "MARIMOHUB_ICEBERG_REST_LAKE_PERSONAL_OAUTH": str(self.config_path),
        })
        env.start()
        self.addCleanup(env.stop)
        oauth._GRANTS.clear()
        self.addCleanup(oauth._GRANTS.clear)
        self.challenge = {
            "verification_uri": "https://login.example/approve", "device_code": "private-device-code",
            "user_code": "ABCD-1234", "expires_in": 300, "interval": 2,
        }

    def test_rejects_stale_descriptors_and_insecure_direct_kernels(self):
        for patch_context in [
            {"personal_oauth_session": "different-session"}, {"session_mode": "app"},
            {"public_url": "http://kernel.example"}, {"schema_version": 2},
        ]:
            self.context_path.write_text(json.dumps({**self.context, **patch_context}))
            with self.subTest(patch_context), self.assertRaises(oauth.SignInError):
                oauth._descriptor("iceberg_rest", "lake")
        self.context_path.write_text(json.dumps(self.context))
        with patch.dict(os.environ, {"MARIMOHUB_ICEBERG_REST_LAKE_PERSONAL_OAUTH": ""}):
            with self.assertRaises(oauth.SignInError):
                oauth._descriptor("iceberg_rest", "lake")

    def test_polling_uses_provider_interval_and_discards_refresh_token(self):
        responses = [
            self.challenge, {"error": "authorization_pending"}, {"error": "slow_down"},
            {"access_token": "access", "token_type": "Bearer", "expires_in": 600, "refresh_token": "refresh"},
        ]
        output = []
        with patch.object(oauth, "_post", side_effect=responses) as post, patch.object(time, "sleep") as sleep:
            token, expiry = oauth._device_grant(self.config, output.append)
        self.assertEqual(token, "access")
        self.assertGreater(expiry, time.monotonic())
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [2, 2, 7])
        self.assertEqual(post.call_args_list[0].args[1], {"client_id": "hub", "scope": "catalog"})
        self.assertIn("ABCD-1234", "".join(output))
        self.assertNotIn("private-device-code", "".join(output))
        self.assertNotIn("access", "".join(output))

    def test_rejects_untrusted_verification_urls_before_display(self):
        for url in ["http://login.example", "https://login.example.evil",
                    "https://login.example:8443/", "https://login.example:0/approve", "https://evil\\@login.example/"]:
            with self.subTest(url), patch.object(oauth, "_post", return_value={**self.challenge, "verification_uri": url}):
                with self.assertRaises(oauth.SignInError):
                    oauth._device_grant(self.config, lambda _: self.fail("displayed a URL"))

    def test_token_poll_timeouts_back_off_without_restarting_sign_in(self):
        def response(body):
            stream = io.BytesIO(json.dumps(body).encode())
            stream.status = 200
            return stream

        approved = {"access_token": "token", "token_type": "Bearer", "expires_in": 60}
        with patch.object(oauth, "build_opener") as opener, patch.object(time, "sleep") as sleep:
            send = opener.return_value.open
            send.side_effect = [
                response(self.challenge), oauth.URLError(TimeoutError()), TimeoutError(), response(approved),
            ]
            token, _ = oauth._device_grant(self.config, lambda _: None)
        self.assertEqual(token, "token")
        self.assertEqual([entry.args[0] for entry in sleep.call_args_list], [2, 4, 8])
        self.assertEqual([entry.args[0].full_url for entry in send.call_args_list], [
            self.config["auth"]["device_authorization_endpoint"],
            *([self.config["auth"]["token_endpoint"]] * 3),
        ])

    def test_wildcard_displays_full_https_verification_url_and_caps_grant_lifetime(self):
        url = "https://verify.other.example/activate?lang=en#device"
        config = {**self.config, "verification_origins": "*"}
        replies = [{**self.challenge, "verification_uri": url},
                   {"access_token": "access", "token_type": "Bearer", "expires_in": 7200}]
        output = []
        with (patch.object(oauth, "_post", side_effect=replies), patch.object(time, "sleep"),
              patch.object(time, "monotonic", return_value=10)):
            self.assertEqual(oauth._device_grant(config, output.append), ("access", 3610))
        self.assertEqual(output, [f"Open {url} in a separate browser tab and enter ABCD-1234."])

    def test_wildcard_requires_a_safe_https_url_and_an_explicit_policy(self):
        for policy, url in [("*", "http://login.example/"), ("*", "https://user@login.example/"),
                            ("*", "https://login.example/\ntext"), (None, "https://login.example/"),
                            ([], "https://login.example/"), (["*"], "https://login.example/")]:
            config = {**self.config, "verification_origins": policy}
            with self.subTest(policy=policy, url=url), patch.object(oauth, "_post", return_value={**self.challenge, "verification_uri": url}):
                with self.assertRaises(oauth.SignInError):
                    oauth._device_grant(config, lambda _: self.fail("displayed a URL"))

    def test_denial_and_device_expiry(self):
        for replies in [
            [{**self.challenge, "interval": 6, "expires_in": 5}],
            [self.challenge, {"error": "access_denied"}],
            [self.challenge, {"token_type": "bearer", "access_token": "bad\nheader", "expires_in": 300}],
        ]:
            with patch.object(oauth, "_post", side_effect=replies), patch.object(time, "sleep"):
                with self.assertRaises(oauth.SignInError):
                    oauth._device_grant(self.config, lambda _: None)

    def test_challenge_requires_tty(self):
        with patch.object(oauth.sys, "stderr", io.StringIO()), patch.object(oauth, "_post") as request:
            with self.assertRaises(oauth.SignInError):
                oauth._terminal_sign_in("iceberg_rest", "lake")
            request.assert_not_called()

    def test_terminal_delivers_grant_once_over_private_socket(self):
        key = oauth._descriptor("iceberg_rest", "lake")[1]
        directory = self.root / "socket"
        directory.mkdir(mode=0o700)
        approved = threading.Event()

        class Terminal(io.StringIO):
            def isatty(self):
                return True

            def write(self, text):
                if "Approved." in text:
                    approved.set()
                return super().write(text)

        terminal = Terminal()
        with (patch.object(oauth.sys, "stderr", terminal),
              patch.object(oauth, "_socket_dir", return_value=directory),
              patch.object(oauth, "_device_grant", return_value=("access", time.monotonic() + 300))):
            thread = threading.Thread(target=oauth._terminal_sign_in, args=("iceberg_rest", "lake"), daemon=True)
            thread.start()
            self.assertTrue(approved.wait(3))
            grant = oauth._grant("iceberg_rest", "lake", key)
            thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertNotIn("access", terminal.getvalue())
            self.assertFalse((directory / "grant.sock").exists())
            self.assertEqual(oauth._grant("iceberg_rest", "lake", key), grant)
            manager = oauth.CatalogAuth(key, grant)
            self.assertEqual(manager.auth_header(), "Bearer access")
            oauth._GRANTS[key] = "other", time.monotonic() + 300, "another-login"
            with self.assertRaises(oauth.SignInError):
                manager.auth_header()
            oauth._GRANTS[key] = "old", time.monotonic() - 1, grant
            with self.assertRaises(oauth.SignInError):
                oauth._grant("iceberg_rest", "lake", key)

    @unittest.skipUnless(find_spec("pyspark"), "requires PySpark Connect")
    def test_spark_checks_each_rpc_without_setting_a_default_session(self):
        from concurrent.futures import ThreadPoolExecutor
        import grpc
        from pyspark.sql.connect.session import SparkSession

        headers = []
        def receive(request, context):
            headers.append(dict(context.invocation_metadata()).get("authorization"))
            return b"ok"

        with ThreadPoolExecutor(max_workers=1) as workers:
            server = grpc.server(workers)
            server.add_generic_rpc_handlers((grpc.method_handlers_generic_handler(
                "test", {"read": grpc.unary_unary_rpc_method_handler(receive)}),))
            port = server.add_secure_port("localhost:0", grpc.local_server_credentials())
            server.start()
            try:
                default = SparkSession.getActiveSession()
                with patch.object(grpc, "ssl_channel_credentials", grpc.local_channel_credentials):
                    session = oauth._spark({"remote": f"sc://localhost:{port}/;use_ssl=true"}, "key", "login")
                channel = session.client._channel
                self.addCleanup(channel.close)
                self.assertIs(SparkSession.getActiveSession(), default)
                self.assertIsNot(SparkSession._default_session, session)
                rpc = channel.unary_unary("/test/read")
                oauth._GRANTS["key"] = "alice", time.monotonic() + 10, "login"
                self.assertEqual(rpc(b"", timeout=3), b"ok")
                for expiry, reference in [(time.monotonic() - 1, "login"), (time.monotonic() + 10, "bob-login")]:
                    oauth._GRANTS["key"] = "other", expiry, reference
                    with self.assertRaises(grpc.RpcError):
                        rpc(b"", timeout=3)
                self.assertEqual(headers, ["Bearer alice"])
            finally:
                server.stop(0).wait()

    @unittest.skipUnless(find_spec("pyiceberg"), "requires PyIceberg")
    def test_iceberg_file_io_accepts_only_vended_credentials(self):
        from pyiceberg.catalog.rest import RestCatalog
        with (patch("pyiceberg.io.load_file_io") as load, patch.object(RestCatalog, "_fetch_config"),
              patch.object(RestCatalog, "_create_session")):
            catalog = oauth._iceberg("lake", {"uri": "https://lake.example"}, "key", "login")
            for field in ["s3.signer", "s3.signer.uri", "s3.signer.endpoint"]:
                with self.assertRaises(oauth.SignInError):
                    catalog._load_file_io({field: "signing-service"})
                catalog.properties[field] = "signing-service"
                with self.assertRaises(oauth.SignInError):
                    catalog._load_file_io()
                del catalog.properties[field]
            load.assert_not_called()
            catalog._load_file_io({"s3.session-token": "vended"}, "s3://bucket/table")
            options, location = load.call_args.args
            self.assertEqual(location, "s3://bucket/table")
            self.assertEqual(options["s3.session-token"], "vended")
            self.assertNotIn("auth", options)
            self.assertNotIn("auth.manager", options)

    def test_no_challenge_without_explicit_terminal_command(self):
        key = oauth._descriptor("iceberg_rest", "lake")[1]
        with patch.object(oauth, "_socket_dir", return_value=self.root), patch.object(oauth, "_post") as request:
            with self.assertRaisesRegex(oauth.SignInError, "marimohub.personal_oauth iceberg_rest lake"):
                oauth._grant("iceberg_rest", "lake", key)
            request.assert_not_called()

    def test_invalid_http_responses_never_issue_a_grant(self):
        token = {"access_token": "private-marker", "token_type": "Bearer", "expires_in": 300}
        for status, body in [
            (400, json.dumps({**token, "error": None}).encode()),
            (400, json.dumps(token).encode()), (503, b"private-marker"),
            (200, json.dumps({**token, "error": "authorization_pending"}).encode()),
            (302, b"redirect"), (200, b"not json"), (200, b"[]"),
            (200, b"x" * (oauth._MAX_RESPONSE + 1)),
        ]:
            with self.subTest(status=status, body_size=len(body)):
                response = io.BytesIO(body)
                response.status = status
                with patch.object(oauth, "build_opener") as opener:
                    opener.return_value.open.return_value = response
                    with self.assertRaises(oauth.SignInError) as error:
                        oauth._post("https://idp.example/token", {}, 1)
                    self.assertNotIn("private-marker", str(error.exception))
                    self.assertTrue(response.closed)

    def test_truncated_provider_response_is_sanitized(self):
        with patch.object(oauth, "build_opener") as opener:
            opener.return_value.open.return_value.read.side_effect = IncompleteRead(b"private-marker")
            with self.assertRaises(oauth.SignInError) as error:
                oauth._post("https://idp.example/token", {}, 1)
            self.assertNotIn("private-marker", str(error.exception))

    def test_discards_token_received_after_device_deadline(self):
        challenge = {**self.challenge, "expires_in": 4}
        clock = [0]

        def post(url, fields, timeout):
            if url.endswith("/device"):
                return challenge
            clock[0] = 5
            return {"access_token": "late", "token_type": "Bearer", "expires_in": 300}

        with (patch.object(oauth, "_post", side_effect=post),
              patch.object(time, "monotonic", side_effect=lambda: clock[0]),
              patch.object(time, "sleep")):
            with self.assertRaisesRegex(oauth.SignInError, "expired"):
                oauth._device_grant(self.config, lambda _: None)

    def test_duplicate_sign_in_and_cancellation_release_terminal_lock(self):
        with oauth._sign_in_lock(self.root):
            with self.assertRaisesRegex(oauth.SignInError, "already running"):
                with oauth._sign_in_lock(self.root):
                    self.fail("second sign-in acquired the lock")
        with (patch.object(oauth.sys.stderr, "isatty", return_value=True),
              patch.object(oauth, "_socket_dir", return_value=self.root),
              patch.object(oauth, "_device_grant", side_effect=KeyboardInterrupt)):
            with self.assertRaises(KeyboardInterrupt):
                oauth._terminal_sign_in("iceberg_rest", "lake")
        self.assertFalse((self.root / "grant.sock").exists())
        with oauth._sign_in_lock(self.root):
            self.assertFalse(oauth._GRANTS)

    def test_config_replacement_during_approval_prevents_handoff(self):
        def approve(config, display):
            self.config_path.write_text(json.dumps({**config, "verification_origins": []}))
            return "unused", time.monotonic() + 30

        with (patch.object(oauth.sys.stderr, "isatty", return_value=True),
              patch.object(oauth, "_socket_dir", return_value=self.root),
              patch.object(oauth, "_device_grant", side_effect=approve)):
            with self.assertRaisesRegex(oauth.SignInError, "changed"):
                oauth._terminal_sign_in("iceberg_rest", "lake")
        self.assertFalse((self.root / "grant.sock").exists())

    def test_corrupt_handoff_never_installs_grant(self):
        expiry = time.monotonic() + 30
        invalid = [None, [], ["token", float("inf")], ["token", float("nan")],
                   ["", expiry], ["bad\nheader", expiry], ["token", expiry + 3600]]
        payloads = [json.dumps(item).encode() for item in invalid]
        payloads.append(json.dumps(["token", expiry]).encode() + b" " * oauth._MAX_RESPONSE)
        for raw in payloads:
            with self.subTest(size=len(raw)), patch.object(oauth, "_socket_dir", return_value=self.root):
                with patch.object(oauth.socket, "socket") as socket_type:
                    client = socket_type.return_value.__enter__.return_value
                    client.makefile.return_value = io.BytesIO(raw)
                    oauth._GRANTS["key"] = "previous-account", expiry, "old-login"
                    with self.assertRaises(oauth.SignInError):
                        oauth._grant("iceberg_rest", "lake", "key")
                    self.assertNotIn("key", oauth._GRANTS)

    def test_context_changed_while_waiting_for_notebook(self):
        waiting, observer = oauth.socket.socketpair()
        observer.settimeout(1)
        self.addCleanup(observer.close)
        self.addCleanup(waiting.close)

        def accept():
            self.context_path.unlink()
            return waiting, None

        with (patch.object(oauth.sys, "stderr", io.StringIO()) as terminal,
              patch.object(terminal, "isatty", return_value=True),
              patch.object(oauth, "_socket_dir", return_value=self.root),
              patch.object(oauth, "_device_grant", return_value=("private-marker", time.monotonic() + 30)),
              patch.object(oauth.socket.socket, "accept", side_effect=accept)):
            with self.assertRaises(oauth.SignInError):
                oauth._terminal_sign_in("iceberg_rest", "lake")
        self.assertEqual(observer.recv(128), b"")
        self.assertFalse((self.root / "grant.sock").exists())
