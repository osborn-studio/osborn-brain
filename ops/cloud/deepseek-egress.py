#!/usr/bin/env python3
"""Fixed DeepSeek relay. One socket-activated Unix connection at a time; Linux only."""
import argparse
import http.client
import http.server
import json
import os
import socket
import socketserver
import ssl
import stat
import struct
import threading
import time

SOCKET = '/run/osborn-brain-egress/deepseek.sock'
REQUEST_LIMIT = 6 * 1024 * 1024
RESPONSE_LIMIT = 2 * 1024 * 1024
DEADLINE = 235
MODELS = ('deepseek-flash', 'deepseek-v4-pro')


def no_duplicates(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError('duplicate_key')
        value[key] = item
    return value


def validate_request(raw):
    if len(raw) > REQUEST_LIMIT:
        raise ValueError('request_limit')
    obj = json.loads(raw.decode('utf-8'), object_pairs_hook=no_duplicates)
    if not isinstance(obj, dict) or set(obj) != {'model', 'messages', 'response_format', 'thinking', 'max_tokens', 'stream'}:
        raise ValueError('invalid_request')
    if obj['model'] not in MODELS or obj['stream'] is not False or type(obj['max_tokens']) is not int or obj['max_tokens'] != 8192:
        raise ValueError('invalid_request')
    if obj['response_format'] != {'type': 'json_object'} or obj['thinking'] != {'type': 'disabled'}:
        raise ValueError('invalid_request')
    messages = obj['messages']
    if not isinstance(messages, list) or len(messages) != 1 or not isinstance(messages[0], dict):
        raise ValueError('invalid_request')
    msg = messages[0]
    if set(msg) != {'role', 'content'} or msg['role'] != 'user' or not isinstance(msg['content'], str) or not 0 < len(msg['content'].encode('utf8')) <= 2 * 1024 * 1024:
        raise ValueError('invalid_request')
    return obj


def read_key(file):
    directory = os.environ.get('CREDENTIALS_DIRECTORY')
    if not directory or not os.path.isabs(directory) or os.path.realpath(directory) != directory or os.fspath(file) != os.path.join(directory, 'deepseek.json'):
        raise ValueError('credential_unavailable')
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        # systemd may use a root-owned 0440 file with a service-UID ACL. The
        # group-read mode bit can be the ACL mask; it is not a public group grant.
        if not stat.S_ISREG(st.st_mode) or st.st_uid not in (0, os.getuid()) or st.st_mode & 0o037 or st.st_nlink != 1 or st.st_size > 4096:
            raise ValueError('credential_unavailable')
        raw = os.read(fd, 4097)
    finally:
        os.close(fd)
    obj = json.loads(raw, object_pairs_hook=no_duplicates)
    key = obj.get('api_key') if isinstance(obj, dict) else None
    if obj.get('provider') != 'deepseek' or obj.get('api_type') != 'standard' or not isinstance(key, str) or not 12 <= len(key) <= 1024 or not all(33 <= ord(c) <= 126 for c in key):
        raise ValueError('credential_unavailable')
    return key


def upstream(raw, key):
    """No redirects, proxy environment, caller-selected host, retries or upstream headers."""
    conn = http.client.HTTPSConnection('api.deepseek.com', timeout=DEADLINE, context=ssl.create_default_context())
    def expire():
        if conn.sock:
            try:
                conn.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        conn.close()
    timer = threading.Timer(DEADLINE, expire)
    timer.daemon = True
    timer.start()
    try:
        conn.request('POST', '/chat/completions', body=raw, headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
        response = conn.getresponse()
        body = response.read(RESPONSE_LIMIT + 1)
        if len(body) > RESPONSE_LIMIT or key.encode() in body:
            raise ValueError('unsafe_response')
        if not response.chunked and response.length != 0:
            raise ValueError('incomplete_response')
        return response.status, body
    finally:
        timer.cancel()
        conn.close()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'
    def log_message(self, *_):
        pass  # Never log prompts, credentials, request lines or raw responses.

    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def reply(self, status, body):
        self.send_response_only(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        try:
            lengths = self.headers.get_all('Content-Length', [])
            expires = self.headers.get_all('X-Osborn-Not-After', [])
            if self.path != '/chat/completions' or len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit() or not 0 < int(lengths[0]) <= REQUEST_LIMIT or self.headers.get('Transfer-Encoding') is not None or self.headers.get('Content-Type') != 'application/json':
                raise ValueError('invalid_request')
            raw = self.rfile.read(int(lengths[0]))
            if len(raw) != int(lengths[0]):
                raise ValueError('truncated_request')
            validate_request(raw)
            now = int(time.time() * 1000)
            if len(expires) != 1 or not expires[0].isascii() or not expires[0].isdigit() or not now < int(expires[0]) <= now + 6000:
                raise ValueError('expired_request')
        except Exception:
            self.reply(400, b'{"error":"invalid_request"}')
            return
        try:
            status, body = upstream(raw, self.server.key)
            self.reply(status, body)
        except Exception:
            self.reply(502, b'{"error":"upstream_outcome_unknown"}')


class Server(socketserver.UnixStreamServer):
    def verify_request(self, request, _address):
        _pid, uid, _gid = struct.unpack('3i', request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        return uid == self.allowed_uid

    def handle_error(self, *_):
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--credential', required=True)
    parser.add_argument('--worker-uid', required=True, type=int)
    args = parser.parse_args()
    if args.worker_uid <= 0 or int(os.environ.get('LISTEN_PID', '0')) != os.getpid() or os.environ.get('LISTEN_FDS') != '1':
        raise ValueError('socket_activation_required')
    sock = socket.socket(fileno=3)
    if sock.family != socket.AF_UNIX or sock.getsockname() != SOCKET or not sock.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
        raise ValueError('invalid_socket')
    key = read_key(args.credential)
    server = Server(SOCKET, Handler, bind_and_activate=False)
    server.socket.close()
    server.socket = sock
    server.key = key
    server.allowed_uid = args.worker_uid
    server.handle_request()
    server.server_close()


def reject_pending_activation():
    """Drain one activated connection on startup failure, preventing relaunch loops."""
    if os.environ.get('LISTEN_PID') != str(os.getpid()) or os.environ.get('LISTEN_FDS') != '1':
        return
    try:
        with socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            if listener.getsockname() != SOCKET or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
                return
            listener.settimeout(0.25)
            with listener.accept()[0] as client:
                client.settimeout(0.25)
                body = b'{"error":"egress_unavailable"}'
                client.sendall(f'HTTP/1.0 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n'.encode() + body)
    except Exception:
        pass


if __name__ == '__main__':
    try:
        main()
    except Exception:
        reject_pending_activation()
        raise SystemExit('egress_start_failed')
