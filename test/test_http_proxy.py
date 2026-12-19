import datetime
import http.server
import json
import os
from pathlib import Path
import socket
import socketserver
import ssl
import subprocess
import tempfile
import threading
import unittest
from contextlib import contextmanager
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

import http_proxy
import network
import sdk
import shell


HOST = "proxy-fixture.invalid"
PAYLOAD = b"download-contents\n" * 70000


class Origin(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(len(PAYLOAD)))
        self.end_headers()
        self.wfile.write(PAYLOAD)

    def do_POST(self):
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            chunks = []
            while True:
                length = int(self.rfile.readline().split(b";")[0], 16)
                if length == 0:
                    self.rfile.readline()
                    break
                chunks.append(self.rfile.read(length))
                self.rfile.read(2)
            body = b"".join(chunks)
        else:
            body = self.rfile.read(int(self.headers["Content-Length"]))
        response = json.dumps({"path": self.path, "host": self.headers["Host"],
                               "authorization": self.headers.get("Authorization"),
                               "proxy_authorization": self.headers.get("Proxy-Authorization"),
                               "length": len(body)}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)


@contextmanager
def server(handler, context=None):
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler) as listener:
        listener.daemon_threads = True
        if context:
            listener.socket = context.wrap_socket(listener.socket, server_side=True)
        thread = threading.Thread(target=listener.serve_forever, daemon=True)
        thread.start()
        try:
            yield listener.server_address[1]
        finally:
            listener.shutdown()
            thread.join()


def client_env(port):
    proxy = "http://127.0.0.1:" + str(port)
    return {**os.environ, "http_proxy": proxy, "https_proxy": proxy,
            "HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "NO_PROXY": "", "no_proxy": ""}


def curl(port, url, *args, env=None):
    return subprocess.run(["curl", "--disable", "--silent", "--show-error", "--fail", "--max-time", "10",
                           *args, url], env=client_env(port) if env is None else env, capture_output=True)


def certificate(directory):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, HOST)])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(HOST)]), critical=False)
            .sign(key, hashes.SHA256()))
    cert_path, key_path = Path(directory) / "cert.pem", Path(directory) / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert_path, key_path)
    return context, cert_path


class StandardHTTPProxyTest(unittest.TestCase):
    def test_http_streams_downloads_and_chunked_uploads_from_standard_client(self):
        with server(Origin) as origin, server(http_proxy.ProxyRequest) as proxy:
            def dial(host, port):
                self.assertEqual((host, port), (HOST, 80))
                return socket.create_connection(("127.0.0.1", origin))
            with patch.object(http_proxy, "connect_public", side_effect=dial):
                reply = curl(proxy, "http://" + HOST + "/large")
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertEqual(reply.stdout, PAYLOAD)
                with tempfile.TemporaryDirectory() as tmp:
                    upload = Path(tmp) / "body"
                    upload.write_bytes(PAYLOAD)
                    reply = curl(proxy, "http://" + HOST + "/upload?x=1",
                                 "-H", "Host: wrong.invalid", "-H", "Authorization: Bearer test",
                                 "--proxy-header", "Proxy-Authorization: Basic cHJveHk=", "-H", "Transfer-Encoding: chunked",
                                 "--data-binary", "@" + str(upload))
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertEqual(json.loads(reply.stdout), {
                    "path": "/upload?x=1", "host": HOST, "authorization": "Bearer test",
                    "proxy_authorization": None, "length": len(PAYLOAD),
                })

    def test_https_connect_preserves_tls_and_client_certificate_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            tls, cert = certificate(tmp)
            with server(Origin, tls) as origin, server(http_proxy.ProxyRequest) as proxy:
                def dial(host, port):
                    self.assertEqual((host, port), (HOST, 443))
                    return socket.create_connection(("127.0.0.1", origin))
                with patch.object(http_proxy, "connect_public", side_effect=dial):
                    reply = curl(proxy, "https://" + HOST + "/", "--cacert", str(cert))
                    self.assertEqual(reply.returncode, 0, reply.stderr)
                    self.assertEqual(reply.stdout, PAYLOAD)
                    reply = curl(proxy, "https://" + HOST + "/")
                    self.assertNotEqual(reply.returncode, 0)

    def test_blocks_nonpublic_addresses_and_nonstandard_ports(self):
        with patch.object(network.socket, "getaddrinfo", return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 443)),
        ]), patch.object(http_proxy.socket, "create_connection") as dial:
            with self.assertRaisesRegex(ValueError, "nonpublic"):
                http_proxy.connect_public("example.test", 443)
            dial.assert_not_called()
        with server(http_proxy.ProxyRequest) as proxy:
            # A CONNECT request to a different port is rejected before DNS.
            with patch.object(http_proxy, "connect_public") as dial:
                reply = curl(proxy, "https://" + HOST + ":22")
                self.assertNotEqual(reply.returncode, 0)
                dial.assert_not_called()

    def test_shell_passes_the_proxy_environment_to_commands(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "http_proxy": "http://127.0.0.1:3128", "https_proxy": "http://127.0.0.1:3128"}):
            reply = shell.execute('printf "%s %s" "$http_proxy" "$https_proxy"', tmp)
            self.assertEqual(reply["stdout"], "http://127.0.0.1:3128 http://127.0.0.1:3128")

    def test_native_bridge_fails_closed_when_broker_is_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = str(Path(tmp) / "proxy-entry")
            source = Path(__file__).resolve().parents[1] / "priv/proxy_entry.c"
            subprocess.run(["cc", "-O2", "-static", "-pthread", "-Wall", "-Wextra", "-Werror",
                            str(source), "-o", binary], check=True)
            env = {**client_env(3128), "CURATORIUM_SOCKET": str(Path(tmp) / "missing")}
            reply = subprocess.run([binary, "curl", "--disable", "--silent", "--show-error",
                                    "--max-time", "5", "--output", "/dev/null", "--write-out", "%{http_code}",
                                    "http://" + HOST + "/"], env=env, capture_output=True, timeout=10)
            self.assertEqual(reply.returncode, 0, reply.stderr)
            self.assertEqual(reply.stdout, b"502")

    def test_native_bridge_and_broker_stream(self):
        # Real native adapter + Unix-socket handshake + proxy parser + curl.
        # This test also runs on a normal deployment host (no Podman required).
        try:
            broker = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        except OSError as error:
            self.skipTest("Unix sockets unavailable: " + str(error))
        with broker, tempfile.TemporaryDirectory() as tmp:
            try:
                broker.bind(str(Path(tmp) / "broker"))
                broker.listen()
            except OSError as error:
                self.skipTest("Unix socket bind unavailable: " + str(error))
            binary = str(Path(tmp) / "proxy-entry")
            source = Path(__file__).resolve().parents[1] / "priv/proxy_entry.c"
            subprocess.run(["cc", "-O2", "-static", "-pthread", "-Wall", "-Wextra", "-Werror",
                            str(source), "-o", binary], check=True)
            broker.settimeout(10)
            seen = []
            def accept():
                conn, _ = broker.accept()
                reader = conn.makefile("rb")
                seen.append(sdk.read(reader))
                sdk.write(conn, {"ok": True})
                http_proxy.serve_connection("shell", conn, reader)
            with server(Origin) as origin, patch.object(http_proxy, "connect_public",
                    side_effect=lambda host, port: socket.create_connection(("127.0.0.1", origin))):
                thread = threading.Thread(target=accept, daemon=True)
                thread.start()
                env = {**client_env(3128), "CURATORIUM_SOCKET": str(Path(tmp) / "broker")}
                reply = subprocess.run([binary, "curl", "--disable", "--silent", "--show-error",
                                        "--fail", "--max-time", "10", "http://" + HOST + "/"],
                                       env=env, capture_output=True, timeout=15)
                thread.join(timeout=10)
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertEqual(reply.stdout, PAYLOAD)
                self.assertEqual(seen, [{"op": "connect", "to": "http"}])
