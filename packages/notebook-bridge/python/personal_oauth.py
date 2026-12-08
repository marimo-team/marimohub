"""Personal Iceberg REST and Spark Connect sessions in an exclusive Hub editor."""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import socket
import stat
import sys
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request

_KINDS = ("iceberg_rest", "pyspark")
_MAX_RESPONSE = 65536
_MAX_TOKEN_LIFETIME = 3600
_DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
_BEARER_TOKEN = re.compile(r"[A-Za-z0-9._~+/=-]{1,16384}")
_GRANTS = {}
_GRANT_LOCK = threading.Lock()


class SignInError(RuntimeError):
    pass


class _ProviderTimeout(SignInError):
    pass


def _origin(url, *, allow_fragment=False):
    if not isinstance(url, str) or not url.isascii() or not url.isprintable() or any(c in url for c in " \\"):
        raise SignInError("Expected an HTTPS URL.")
    try:
        parts = urlsplit(url)
        if parts.scheme == "https" and parts.hostname and parts.username is None and (allow_fragment or not parts.fragment):
            return parts.hostname.lower(), 443 if parts.port is None else parts.port
    except ValueError:
        pass
    raise SignInError("Expected an HTTPS URL without credentials or a fragment.")


def _descriptor(kind, name):
    if kind not in _KINDS or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", name):
        raise SignInError("Invalid integration kind or name.")
    prefix = f"MARIMOHUB_{kind.upper()}_{name.upper().replace('-', '_')}"
    try:
        path = Path(os.environ["MARIMOHUB_INTEGRATIONS_DIR"]) / "personal-oauth" / kind / (name + ".json")
        if os.environ.get(prefix + "_PERSONAL_OAUTH") != str(path):
            raise ValueError
        raw = path.read_bytes()
        descriptor = json.loads(raw)
        context = json.loads(Path(os.environ["MARIMOHUB_CONTEXT_FILE"]).read_bytes())
        if (descriptor["kind"] != kind or descriptor["name"] != name
                or not descriptor["session_id"] or context["personal_oauth_session"] != descriptor["session_id"]
                or context["schema_version"] != 1 or context["session_mode"] != "edit"
                or context["exposure_mode"] not in ("proxy", "subdomain")):
            raise ValueError
        if context["exposure_mode"] == "subdomain":
            _origin(context["public_url"])
    except (OSError, KeyError, ValueError, TypeError, SignInError):
        raise SignInError("Personal sign-in is unavailable for this integration in this editor.") from None
    return descriptor, hashlib.sha256(raw).hexdigest()[:32]


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _read_json(stream):
    raw = stream.read(_MAX_RESPONSE + 1)
    if len(raw) > _MAX_RESPONSE:
        raise ValueError("Response exceeds size limit")
    return json.loads(raw)


def _valid_token(value):
    return isinstance(value, str) and _BEARER_TOKEN.fullmatch(value) is not None


def _post(url, fields, timeout):
    _origin(url)
    request = Request(url, data=urlencode(fields).encode(), headers={"Accept": "application/json"})
    try:
        try:
            response = build_opener(_NoRedirect()).open(request, timeout=timeout)
        except HTTPError as error:
            response = error
        with response:
            if response.status not in (200, 400):
                raise SignInError("The identity provider rejected the OAuth request.")
            result = _read_json(response)
            if not isinstance(result, dict):
                raise ValueError
            if "error" in result:
                if not isinstance(result["error"], str) or not result["error"] or "access_token" in result:
                    raise ValueError
            elif response.status != 200:
                raise ValueError
            return result
    except (HTTPException, OSError, ValueError) as error:
        cause = error.reason if isinstance(error, URLError) else error
        if isinstance(cause, TimeoutError):
            raise _ProviderTimeout("The identity provider request timed out.") from None
        raise SignInError("Could not read the identity provider response.") from None


def _seconds(value):
    if type(value) is not int or value <= 0:
        raise SignInError("The identity provider returned an invalid timeout.")
    return value


def _device_grant(config, display):
    auth = config["auth"]
    fields = {key: auth[key] for key in ("client_id", "scope", "resource", "audience") if auth.get(key)}
    challenge = _post(auth["device_authorization_endpoint"], fields, 10)
    if "error" in challenge:
        raise SignInError("The identity provider rejected the device challenge.")
    url = challenge.get("verification_uri")
    allowed = config.get("verification_origins")
    origin = _origin(url, allow_fragment=allowed == "*")
    if allowed != "*" and (not isinstance(allowed, list) or origin not in {_origin(item) for item in allowed}):
        raise SignInError("The verification site is outside the approved origins.")
    code = challenge.get("user_code")
    device = challenge.get("device_code")
    if (not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9 -]{1,128}", code)
            or not isinstance(device, str) or not device):
        raise SignInError("The identity provider returned an invalid device challenge.")
    deadline = time.monotonic() + min(900, _seconds(challenge.get("expires_in")))
    interval = _seconds(challenge.get("interval", 5))
    display(f"Open {url} in a separate browser tab and enter {code}.")
    while deadline - time.monotonic() > interval:
        time.sleep(interval)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            result = _post(auth["token_endpoint"], {
                "grant_type": _DEVICE_GRANT, "device_code": device, "client_id": auth["client_id"],
            }, min(10, remaining))
        except _ProviderTimeout:
            interval *= 2
            continue
        if time.monotonic() >= deadline:
            break
        error = result.get("error")
        if error == "slow_down":
            interval += 5
        elif error == "authorization_pending":
            continue
        elif error:
            raise SignInError("Device sign-in expired, was denied, or is unavailable.")
        else:
            token = result.get("access_token")
            if str(result.get("token_type")).lower() != "bearer" or not _valid_token(token):
                raise SignInError("The identity provider returned an invalid bearer token.")
            return token, time.monotonic() + min(_MAX_TOKEN_LIFETIME, _seconds(result.get("expires_in")))
    raise SignInError("Device sign-in expired.")


def _socket_dir(key):
    # Both processes run as the editor Unix user. Only socket names and locks live on disk.
    directory = Path("/tmp") / f"mhub-oauth-{os.getuid()}-{key}"
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SignInError("Personal sign-in requires a private socket directory.")
    return directory


@contextmanager
def _sign_in_lock(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SignInError("Sign-in is already running for this integration.") from None
        yield
    finally:
        os.close(fd)


def _terminal_sign_in(kind, name):
    if not sys.stderr.isatty():
        raise SignInError("Start personal sign-in in an interactive editor terminal.")
    config, key = _descriptor(kind, name)
    directory = _socket_dir(key)
    path = directory / "grant.sock"

    def display(message):
        print(message, file=sys.stderr, flush=True)

    with _sign_in_lock(directory):
        grant = _device_grant(config, display)
        if _descriptor(kind, name)[1] != key:
            raise SignInError("The integration changed during sign-in.")
        path.unlink(missing_ok=True)
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(path))
            try:
                server.listen(1)
                server.settimeout(min(90, max(0, grant[1] - time.monotonic())))
                display("Approved. Run the connection snippet in the notebook within 90 seconds.")
                peer, _ = server.accept()
                with peer:
                    if _descriptor(kind, name)[1] != key or time.monotonic() >= grant[1]:
                        raise SignInError("The integration changed or the grant expired. Sign in again.")
                    peer.settimeout(2)
                    peer.sendall(json.dumps(grant).encode())
            finally:
                path.unlink(missing_ok=True)


def _active_grant(key):
    item = _GRANTS.get(key)
    if item and time.monotonic() < item[1]:
        return item
    _GRANTS.pop(key, None)
    return None


def _grant(kind, name, key):
    path = _socket_dir(key) / "grant.sock"
    with _GRANT_LOCK:
        try:
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(2)
                client.connect(str(path))
                with client.makefile("rb") as stream:
                    payload = _read_json(stream)
                if not isinstance(payload, list) or len(payload) != 2:
                    raise ValueError
                token, expiry = payload
                now = time.monotonic()
                if (not _valid_token(token) or type(expiry) not in (int, float)
                        or not now < expiry <= now + _MAX_TOKEN_LIFETIME):
                    raise ValueError
                _GRANTS[key] = token, expiry, secrets.token_hex(16)
        except (ConnectionRefusedError, FileNotFoundError):
            pass
        except (OSError, ValueError):
            _GRANTS.pop(key, None)
            raise SignInError("Could not receive the approved grant. Sign in again.") from None
        item = _active_grant(key)
        if item:
            return item[2]
        command = shlex.join([sys.executable, "-m", "marimohub.personal_oauth", kind, name])
        raise SignInError(f"Run this in the same editor's terminal, approve access, then rerun this cell: {command}")


class CatalogAuth:
    """PyIceberg custom AuthManager. Catalog properties carry only a grant reference."""

    def __init__(self, integration, grant):
        self.integration = integration
        self.grant = grant

    def auth_header(self):
        with _GRANT_LOCK:
            item = _active_grant(self.integration)
            if not item or self.grant != item[2]:
                raise SignInError("The grant expired or was replaced. Sign in again.")
            return f"Bearer {item[0]}"


def _iceberg(name, connection, key, grant):
    from pyiceberg.catalog.rest import RestCatalog
    from pyiceberg.io import load_file_io

    origin = _origin(connection["uri"])

    def _reject_redirect(response, **kwargs):
        if response.is_redirect:
            response.close()
            raise SignInError("Redirects are disabled for personal catalog requests.")
        return response

    class PersonalCatalog(RestCatalog):
        def _load_file_io(self, properties=None, location=None):
            # RestCatalog normally forwards its auth manager to the S3 remote signer.
            options = {**self.properties, **(properties or {})}
            if any(key == "s3.signer" or key.startswith("s3.signer.") for key in options):
                raise SignInError("Personal Iceberg connections require vended storage credentials.")
            options.pop("auth", None)
            options.pop("auth.manager", None)
            return load_file_io(options, location)

        def _create_session(self):
            # A catalog can change its base URI through /v1/config overrides.
            if _origin(self.uri) != origin:
                raise SignInError("The catalog selected an unapproved origin.")
            session = super()._create_session()
            session.hooks["response"].append(_reject_redirect)
            return session

    auth = {"type": "custom", "impl": "marimohub.personal_oauth.CatalogAuth", "custom": {"integration": key, "grant": grant}}
    return PersonalCatalog(name, **connection, auth=auth)


def _spark(connection, key, grant):
    import grpc
    from pyspark.sql.connect.client.core import DefaultChannelBuilder
    from pyspark.sql.connect.session import SparkSession

    auth = CatalogAuth(key, grant)

    def metadata(context, callback):
        try:
            header = auth.auth_header()
        except SignInError as error:
            callback((), error)
        else:
            callback((("authorization", header),), None)

    class PersonalChannel(DefaultChannelBuilder):
        def toChannel(self):
            if not self.use_ssl:
                raise SignInError("Spark Connect requires TLS for personal sign-in.")
            credentials = grpc.composite_channel_credentials(
                grpc.ssl_channel_credentials(), grpc.metadata_call_credentials(metadata)
            )
            return self._secure_channel(self.endpoint, credentials)

    # Builder.create() also installs the personal session as PySpark's default.
    session = SparkSession(connection=PersonalChannel(connection["remote"]))
    if connection.get("app_name"):
        SparkSession.builder.appName(connection["app_name"])._apply_options(session)
    return session


def connect(kind, name):
    """Open a connection with the grant approved in this editor's terminal."""
    config, key = _descriptor(kind, name)
    grant = _grant(kind, name, key)
    if kind == "iceberg_rest":
        return _iceberg(name, config["connection"], key, grant)
    return _spark(config["connection"], key, grant)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Sign in to a Hub integration from this editor.")
    parser.add_argument("kind", choices=_KINDS)
    parser.add_argument("name")
    args = parser.parse_args()
    try:
        _terminal_sign_in(args.kind, args.name)
    except KeyboardInterrupt:
        parser.exit(1, "Sign-in cancelled.\n")
    except (OSError, SignInError) as error:
        parser.exit(1, (str(error) if isinstance(error, SignInError) else "Sign-in handoff failed or timed out.") + "\n")
