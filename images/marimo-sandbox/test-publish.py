import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from uuid import uuid4


COMMAND = Path(__file__).with_name("marimohub")


class PublishCommandTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.review_id = str(uuid4())
        self.status = 201
        case = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                case.authorization = self.headers.get("Authorization")
                case.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                if case.status is None:
                    self.close_connection = True
                    return
                self.send_response(case.status)
                self.end_headers()
                self.wfile.write(json.dumps(case.reply).encode())

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.key_file = Path(directory.name, "publish.json")
        self.review_url = f"http://127.0.0.1:{server.server_port}/prefix/review/{self.review_id}"
        self.reply = {"success": True, "data": {"id": self.review_id, "review_url": self.review_url}}
        self.key_file.write_text(json.dumps({
            "url": f"http://127.0.0.1:{server.server_port}/submit", "key": "mhub_review_test",
        }))
        self.env = {**os.environ, "MARIMOHUB_PUBLISH_REQUEST_FILE": str(self.key_file)}

    def run_command(self, *args, stdin=""):
        return subprocess.run([sys.executable, COMMAND, "publish", "--title", "Review", *args],
                              env=self.env, input=stdin, capture_output=True, text=True, timeout=5)

    def test_multibyte_description_boundary(self):
        body = "🌱" * 32768
        result = self.run_command("--body-file", "-", stdin=body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(self.review_url, result.stdout)
        self.assertEqual(self.authorization, "Bearer mhub_review_test")
        result = self.run_command("--body-file", "-", stdin=body + "a")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.requests, [{"title": "Review", "body": body}])

    def test_missing_publish_key(self):
        self.key_file.unlink()
        result = self.run_command()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("publish configuration", result.stderr)
        self.assertEqual(self.requests, [])

    def test_invalid_context_and_missing_file(self):
        result = self.run_command("--body-file", str(self.key_file.with_name("missing")))
        self.assertIn("Could not read", result.stderr)
        self.key_file.write_text("[]")
        result = self.run_command()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(self.requests, [])

    def test_non_utf8_title_and_stdin(self):
        env = {**self.env, "LC_ALL": "C", "PYTHONUTF8": "0"}
        for args, stdin in [(["--title", b"caf\xe9"], b""), (["--body-file", "-"], b"caf\xe9")]:
            result = subprocess.run([sys.executable, COMMAND, "publish", "--title", "ok", *args],
                                    env=env, input=stdin, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn(b"Traceback", result.stderr)
            self.assertIn(b"UTF-8", result.stderr)
        self.assertEqual(self.requests, [])

    def test_utf8_arguments_and_stdin_in_c_locale(self):
        env = {**self.env, "LC_ALL": "C", "PYTHONUTF8": "0"}
        result = subprocess.run([sys.executable, COMMAND, "publish", "--title", "café".encode(), "--body-file", "-"],
                                env=env, input="Résumé".encode(), capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.requests, [{"title": "café", "body": "Résumé"}])

    def test_hub_rejection(self):
        self.status = 409
        self.reply = {"success": False, "error": {"message": "Session has ended"}}
        result = self.run_command()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Session has ended", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_connection_closed_before_receipt(self):
        self.status = None
        result = self.run_command()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Could not submit the review request", result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(len(self.requests), 1)

    def test_invalid_review_url(self):
        for url in [None, "/relative", "https://elsewhere.example/" + self.review_id]:
            with self.subTest(url=url):
                self.reply["data"]["review_url"] = url
                result = self.run_command()
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_invalid_success_response(self):
        for invalid_id in [None, "", "missing"]:
            with self.subTest(review_id=invalid_id):
                self.reply = {"data": {"id": invalid_id, "review_url": self.review_url}, "success": True}
                result = self.run_command()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("invalid review response", result.stderr)
                self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
