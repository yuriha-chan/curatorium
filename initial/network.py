import base64
import http.client
import ipaddress
import socket
import ssl
from urllib.parse import urlsplit

MAX_RESPONSE = 524_288


def public_address(host, port):
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    ips = [ipaddress.ip_address(a[4][0]) for a in addresses]
    if not ips or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in ips):
        raise ValueError("nonpublic destination")
    return str(ips[0])


def public_http(method, url, body=None, headers=None, *, max_response=MAX_RESPONSE):
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password or parts.fragment:
        raise ValueError("invalid URL")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    if port != (443 if parts.scheme == "https" else 80):
        raise ValueError("unsupported port")
    address = public_address(parts.hostname, port)
    host = parts.hostname
    conn = http.client.HTTPSConnection(host, port, timeout=15) if parts.scheme == "https" else http.client.HTTPConnection(host, port, timeout=15)
    # Pin the approved DNS result while retaining TLS hostname verification.
    def connect():
        raw = socket.create_connection((address, port), 15)
        if parts.scheme == "https":
            try:
                raw = ssl.create_default_context().wrap_socket(raw, server_hostname=host)
            except BaseException:
                raw.close()
                raise
        conn.sock = raw
    conn.connect = connect
    try:
        path = parts.path or "/"
        if parts.query:
            path += "?" + parts.query
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        data = response.read() if max_response is None else response.read(max_response + 1)
        if max_response is not None and len(data) > max_response:
            raise ValueError("response too large")
        return response.status, response.getheader("Content-Type", ""), data
    finally:
        conn.close()


def encode_body(raw):
    return base64.b64encode(raw).decode("ascii")
