from sdk import serve
from network import public_http, encode_body
from quota import consume


def handle(source, request):
    if request.get("op") != "request":
        return {"error": "unknown_operation"}
    method = request.get("method", "GET")
    url = request.get("url")
    body = request.get("body")
    if method not in ("GET", "HEAD", "POST") or not isinstance(url, str) or len(url) > 4096:
        return {"error": "invalid_request"}
    if body is not None and (method != "POST" or not isinstance(body, str) or len(body.encode()) > 32768):
        return {"error": "invalid_body"}
    if not consume("source:" + source, [("http-all", 30)]):
        return {"error": "rate_limited"}
    status, content_type, raw = public_http(method, url, None if body is None else body.encode(),
                                           {"Content-Type": "text/plain; charset=utf-8"})
    return {"ok": {"status": status, "content_type": content_type, "body_base64": encode_body(raw)}}


if __name__ == "__main__":
    serve(handle)
