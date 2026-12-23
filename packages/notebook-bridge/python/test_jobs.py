import io
import json
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.error import HTTPError
from types import SimpleNamespace
from unittest.mock import Mock, patch

from jobs import Jobs, Run


def visitor_request(token, endpoint="https://hub.test/api/app-jobs/v1"):
    return SimpleNamespace(headers={
        "x-mhub-app-jobs-url": endpoint,
        "x-mhub-app-jobs-credential": token,
    })


def visitor(token, endpoint="https://hub.test/api/app-jobs/v1"):
    return Jobs.from_request(visitor_request(token, endpoint))


def execution_run():
    with patch.dict("os.environ", {
        "MARIMOHUB_RUN_URL": "https://hub.test/api/job-execution/v1",
        "MARIMOHUB_RUN_CREDENTIAL": "run-secret",
    }):
        return Run()


class JobsTest(unittest.TestCase):
    def test_execution_flush_and_acknowledgement_use_only_run_credential(self):
        calls = []

        def respond(request, timeout):
            calls.append((request.full_url, request.headers["Authorization"], json.loads(request.data)))
            return io.BytesIO(b'{"success":true,"data":{}}')

        run = execution_run()
        with patch("jobs.build_opener", return_value=SimpleNamespace(open=respond)):
            run.get_run()
            run.patch_metadata({"report": "s3://results/report", "obsolete": None})
            run.set_diagnostic_summary("Check the date column.")
            run.acknowledge_stop()
        self.assertEqual(
            [url.rsplit("/", 1)[1] for url, _, _ in calls],
            ["get_run", "patch_metadata", "set_diagnostic_summary", "acknowledge_stop"],
        )
        self.assertTrue(all(token == "Bearer run-secret" for _, token, _ in calls))
        self.assertEqual(calls[2][2], {"summary": "Check the date column."})
        self.assertEqual(calls[1][2], {"report": "s3://results/report", "obsolete": None})

    def test_diagnostic_failure_is_propagated_without_retry(self):
        run = execution_run()
        for error in [
            HTTPError("https://hub.test", 400, "invalid", {}, None),
            HTTPError("https://hub.test", 409, "finished", {}, None),
            TimeoutError("response lost"),
        ]:
            with self.subTest(error=error), patch("jobs.build_opener") as opener:
                opener.return_value.open.side_effect = error
                with self.assertRaises(type(error)) as raised:
                    run.set_diagnostic_summary("Check the input.")
                self.assertIs(raised.exception, error)
                opener.return_value.open.assert_called_once()

    def test_failed_flush_does_not_continue_to_acknowledgement(self):
        for status in [403, 409, 503]:
            with self.subTest(status=status):
                run = execution_run()
                error = HTTPError("https://hub.test", status, "failure", {}, None)
                opener = SimpleNamespace(open=Mock(side_effect=error))
                with patch("jobs.build_opener", return_value=opener):
                    with self.assertRaises(HTTPError):
                        run.patch_metadata({"saved": True})
                        run.acknowledge_stop()
                self.assertEqual(opener.open.call_count, 1)
                self.assertTrue(opener.open.call_args.args[0].full_url.endswith("/patch_metadata"))

    def test_helpers_keep_each_visitors_refreshed_credentials(self):
        calls = []

        def respond(request, timeout):
            token = request.headers["Authorization"]
            calls.append((request.full_url, token))
            if request.full_url.endswith("/refresh"):
                data = {"credential": token.removeprefix("Bearer ") + "-renewed"}
            else:
                data = {"triggered_by": token}
            return io.BytesIO(json.dumps({"success": True, "data": data}).encode())

        requests = [visitor_request(token) for token in ["alice", "bob"]]
        app_meta = Mock(side_effect=[SimpleNamespace(request=request) for request in requests])
        with patch.dict("sys.modules", {"marimo": SimpleNamespace(app_meta=app_meta)}):
            alice, bob = Jobs(), Jobs()
        self.assertEqual(app_meta.call_count, 2)
        with patch("jobs.build_opener", return_value=SimpleNamespace(open=respond)):
            self.assertEqual(alice.trigger("job")["triggered_by"], "Bearer alice-renewed")
            self.assertEqual(bob.list_active_runs("job")["triggered_by"], "Bearer bob-renewed")
            self.assertEqual(alice.get_run("job", "run")["triggered_by"], "Bearer alice-renewed-renewed")
        self.assertEqual([url.rsplit("/", 1)[-1] for url, _ in calls], [
            "refresh", "trigger", "refresh", "list_active_runs", "refresh", "get_run",
        ])

    def test_history_returns_one_empty_page_and_preserves_cursor(self):
        client = visitor("alice")
        page = {"items": [], "next_cursor": "continue"}
        with patch.object(client, "_send", side_effect=[
            {"credential": "renewed"}, page,
            {"credential": "renewed-again"}, {"items": [{"run_id": "run"}], "next_cursor": None},
        ]) as send:
            self.assertEqual(client.list_project_runs(tag_key="app", tag_value="demo",
                status="active", triggered_by_me=True, limit=1), page)
            self.assertEqual(send.call_count, 2)
            self.assertEqual(send.call_args.args, ("list_project_runs", {
                "tag_key": "app", "tag_value": "demo", "status": "active",
                "triggered_by_me": True, "limit": 1,
            }))
            result = client.list_project_runs(tag_key="app", tag_value="demo",
                status="active", triggered_by_me=True, limit=1, cursor=page["next_cursor"])
            self.assertIsNone(result["next_cursor"])
            self.assertEqual(send.call_args.args, ("list_project_runs", {
                "tag_key": "app", "tag_value": "demo", "status": "active",
                "triggered_by_me": True, "limit": 1, "cursor": "continue",
            }))

    def test_project_runs_explicit_user_filter(self):
        client = visitor("alice")
        with patch.object(client, "_call", return_value={"items": [], "next_cursor": None}) as call:
            client.list_project_runs(triggered_by="bob", limit=5)
            call.assert_called_once_with("list_project_runs", {"triggered_by": "bob", "limit": 5})

    def test_history_refresh_failure_never_reads_history(self):
        for status in [401, 403, 503]:
            with self.subTest(status=status):
                client = visitor("expired")
                error = HTTPError("https://hub.test", status, "failure", {}, None)
                with patch.object(client, "_send", side_effect=error) as send:
                    with self.assertRaises(HTTPError) as raised:
                        client.list_project_runs(cursor="continue")
                    self.assertIs(raised.exception, error)
                    send.assert_called_once_with("refresh", {})

    def test_history_failure_does_not_retry_or_advance_the_cursor(self):
        for error in [
            HTTPError("https://hub.test", 400, "invalid cursor", {}, None),
            HTTPError("https://hub.test", 403, "revoked", {}, None),
            HTTPError("https://hub.test", 503, "unavailable", {}, None),
            TimeoutError("response lost"),
        ]:
            with self.subTest(error=error):
                client = visitor("original")
                with patch.object(client, "_send", side_effect=[
                    {"credential": "renewed"}, error,
                ]) as send:
                    with self.assertRaises(type(error)) as raised:
                        client.list_project_runs(cursor="continue", limit=1)
                    self.assertIs(raised.exception, error)
                    self.assertEqual(send.call_count, 2)
                    self.assertEqual(send.call_args.args, (
                        "list_project_runs", {"cursor": "continue", "limit": 1},
                    ))

    def test_refresh_failure_never_submits_a_run(self):
        client = visitor("expired")
        for status in [401, 403, 503]:
            with self.subTest(status=status):
                error = HTTPError("https://hub.test", status, "failure", {}, None)
                with patch("jobs.build_opener") as opener:
                    opener.return_value.open.side_effect = error
                    with self.assertRaises(HTTPError):
                        client.trigger("job")
                    opener.return_value.open.assert_called_once()
                    self.assertTrue(opener.return_value.open.call_args.args[0].full_url.endswith("/refresh"))

    def test_uncertain_submission_is_not_retried(self):
        client = visitor("original")
        with patch("jobs.build_opener") as opener:
            opener.return_value.open.side_effect = [
                io.BytesIO(b'{"data":{"credential":"renewed"}}'),
                TimeoutError("response lost after submission"),
            ]
            with self.assertRaises(TimeoutError):
                client.trigger("job")
            self.assertEqual(opener.return_value.open.call_count, 2)

    def test_redirects_do_not_forward_credentials(self):
        paths = []

        class Redirect(BaseHTTPRequestHandler):
            def do_POST(self):
                paths.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/stolen")
                self.end_headers()

            def do_GET(self):
                paths.append(self.path)
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Redirect) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                client = visitor("visitor-secret", f"http://127.0.0.1:{server.server_port}")
                with self.assertRaises(HTTPError) as raised:
                    client.trigger("job")
                self.assertEqual(raised.exception.code, 302)
                self.assertEqual(paths, ["/refresh"])
            finally:
                server.shutdown()
                thread.join()

    def test_explicit_request_does_not_read_marimo_context(self):
        app_meta = Mock(side_effect=AssertionError("unexpected request lookup"))
        with patch.dict("sys.modules", {"marimo": SimpleNamespace(app_meta=app_meta)}):
            visitor("explicit")
        app_meta.assert_not_called()

    def test_default_requires_a_hosted_visitor(self):
        for request in [None, SimpleNamespace(headers={})]:
            app_meta = Mock(return_value=SimpleNamespace(request=request))
            with patch.dict("sys.modules", {"marimo": SimpleNamespace(app_meta=app_meta)}):
                with self.assertRaisesRegex(RuntimeError, "hosted app"):
                    Jobs()

    def test_requires_a_hosted_visitor(self):
        for request in [None, SimpleNamespace(headers={})]:
            with self.assertRaises(RuntimeError):
                Jobs.from_request(request)


if __name__ == "__main__":
    unittest.main()
