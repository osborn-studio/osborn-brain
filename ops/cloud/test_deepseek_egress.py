"""Synthetic unit checks. No credentials, network calls or systemd mutations."""
import importlib.util
import json
import os
import pathlib
import tempfile
import socket
import threading
import time
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('egress', pathlib.Path(__file__).with_name('deepseek-egress.py'))
egress = importlib.util.module_from_spec(spec)
spec.loader.exec_module(egress)


def request(**updates):
    obj = dict(model='deepseek-flash', messages=[{'role': 'user', 'content': 'synthetic'}], response_format={'type': 'json_object'}, thinking={'type': 'disabled'}, max_tokens=8192, stream=False)
    obj.update(updates)
    return json.dumps(obj).encode()


class EgressTests(unittest.TestCase):
    def test_feedback_capabilities_are_bounded_and_exact(self):
        U = '11111111-1111-4111-8111-111111111111'
        egress.configure_purpose('pa-machine')
        try:
            self.assertEqual(egress.validate_pa_request({'action': 'feedback_pending', 'user_id': U}), {'action': 'feedback_pending', 'user_id': U})
            self.assertEqual(egress.validate_pa_request({'action': 'feedback_replay', 'user_id': U, 'after_event_id': None})['after_event_id'], None)
            for value in [12, 'invalid', {}, True]:
                with self.assertRaises(ValueError):
                    egress.validate_pa_request({'action': 'feedback_replay', 'user_id': U, 'after_event_id': value})
            with self.assertRaises(ValueError):
                egress.validate_pa_request({'action': 'feedback_pending', 'user_id': U, 'owner': 'caller'})
            with self.assertRaises(ValueError):  # protocol 2: the tenant must always be named
                egress.validate_pa_request({'action': 'feedback_pending'})
        finally:
            egress.configure_purpose('deepseek')

    def test_valid_fixed_request(self):
        for model in egress.MODELS:
            self.assertEqual(egress.validate_request(request(model=model))['model'], model)

    def test_reject_expanded_capability(self):
        for update in ({'model': 'other'}, {'tools': []}, {'stream': True}, {'max_tokens': True}, {'max_tokens': 100000}, {'url': 'http://169.254.169.254'}, {'messages': [{'role': 'system', 'content': 'synthetic'}]}, {'response_format': {'type': 'text'}}):
            with self.assertRaises(ValueError):
                egress.validate_request(request(**update))
        with self.assertRaises(ValueError):
            egress.validate_request(b'{"model":"deepseek-flash","model":"other"}')

    def test_size_and_utf8(self):
        with self.assertRaises(ValueError):
            egress.validate_request(request(messages=[{'role': 'user', 'content': 'x' * (2*1024*1024+1)}]))
        with self.assertRaises(ValueError):
            egress.validate_request(b'x' * (egress.REQUEST_LIMIT + 1))
        with self.assertRaises(ValueError):
            egress.validate_request(b'\xff')
        with self.assertRaises(ValueError):
            egress.validate_request(request().decode().encode('utf-16'))

    def test_credential_permissions_and_links(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            directory = os.path.realpath(directory)
            os.environ['CREDENTIALS_DIRECTORY'] = directory
            file = pathlib.Path(directory) / 'deepseek.json'
            file.write_text(json.dumps(dict(provider='deepseek', api_type='standard', api_key='synthetic-secret')))
            file.chmod(0o600)
            self.assertEqual(egress.read_key(file), 'synthetic-secret')
            file.chmod(0o644)
            with self.assertRaises(ValueError):
                egress.read_key(file)
            file.chmod(0o600)
            st = file.stat()
            acl_stat = SimpleNamespace(st_mode=0o100440, st_uid=0, st_nlink=1, st_size=st.st_size)
            with patch.object(egress.os, 'fstat', return_value=acl_stat):
                self.assertEqual(egress.read_key(file), 'synthetic-secret')
            with self.assertRaises(ValueError):
                egress.read_key(pathlib.Path(directory) / 'wrong-name')
            original = file.with_name('original')
            file.rename(original)
            file.symlink_to(original)
            with self.assertRaises(OSError):
                egress.read_key(file)
            file.unlink()
            original.rename(file)
            os.link(file, pathlib.Path(directory) / 'hardlink')
            with self.assertRaises(ValueError):
                egress.read_key(file)

    def test_fixed_upstream_and_response_limit(self):
        class Response:
            status = 200
            chunked = False
            length = 0
            body = b'{"synthetic":true}'
            def read(self, limit):
                self.limit = limit
                return self.body
        class Connection:
            sock = None
            closed = False
            def request(self, *args, **kwargs):
                self.args, self.kwargs = args, kwargs
            def getresponse(self):
                return response
            def close(self):
                self.closed = True
        response, conn = Response(), Connection()
        with patch.object(egress.http.client, 'HTTPSConnection', return_value=conn) as constructor:
            self.assertEqual(egress.upstream(request(), 'synthetic-secret'), (200, response.body))
            self.assertEqual(constructor.call_args.args, ('api.deepseek.com',))
            self.assertEqual(conn.args, ('POST', '/chat/completions'))
            self.assertEqual(conn.kwargs['headers']['Authorization'], 'Bearer synthetic-secret')
            self.assertTrue(conn.closed)
            self.assertEqual(response.limit, egress.RESPONSE_LIMIT + 1)
            for bad in (b'x'*(egress.RESPONSE_LIMIT+1), b'synthetic-secret'):
                response.body = bad
                with self.assertRaises(ValueError):
                    egress.upstream(request(), 'synthetic-secret')
            response.body = b'{}'
            for incomplete in (5, None):
                response.length = incomplete
                with self.assertRaises(ValueError):
                    egress.upstream(request(), 'synthetic-secret')

    def test_http_handler_rejects_forwarding_and_framing(self):
        class SyntheticServer(egress.Server):
            def verify_request(self, *_):
                return True  # OS peer check is tested separately below.
        for suffix, expected, forwarded, deadline in (
            ('/chat/completions', 200, True, 'valid'),
            ('http://169.254.169.254/', 400, False, 'valid'),
            ('/other', 400, False, 'valid'),
            *[('/chat/completions', 400, False, value) for value in ['missing', 'stale', 'future', 'duplicate']],
        ):
            with tempfile.TemporaryDirectory(dir='/tmp') as directory:
                server = SyntheticServer(directory + '/test.sock', egress.Handler)
                server.key = 'synthetic-secret'
                raw = request()
                expiry = int(time.time()*1000) + {'stale':-1000, 'future':60000}.get(deadline, 5000)
                expiry_header = '' if deadline == 'missing' else f'X-Osborn-Not-After: {expiry}\r\n'
                if deadline == 'duplicate': expiry_header *= 2
                thread = threading.Thread(target=server.handle_request, daemon=True)
                with patch.object(egress, 'upstream', return_value=(200, b'{}')) as upstream:
                    thread.start()
                    with socket.socket(socket.AF_UNIX) as client:
                        client.settimeout(3)
                        client.connect(directory + '/test.sock')
                        client.sendall(f'POST {suffix} HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: {len(raw)}\r\n{expiry_header}Authorization: Bearer attacker\r\n\r\n'.encode() + raw)
                        response = b''
                        while chunk := client.recv(8192):
                            response += chunk
                    thread.join(3)
                    self.assertFalse(thread.is_alive())
                    self.assertIn(f'HTTP/1.0 {expected}'.encode(), response)
                    self.assertEqual(upstream.called, forwarded)
                    self.assertNotIn(b'synthetic-secret', response)
                    if forwarded:
                        upstream.assert_called_once_with(raw, 'synthetic-secret')
                server.server_close()

    def test_startup_failure_drains_one_pending_connection(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as directory:
            path = directory + '/test.sock'
            with socket.socket(socket.AF_UNIX) as listener, socket.socket(socket.AF_UNIX) as client:
                listener.bind(path)
                listener.listen(1)
                client.settimeout(3)
                client.connect(path)
                duplicate = socket.fromfd(listener.fileno(), socket.AF_UNIX, socket.SOCK_STREAM)
                class ActivatedListener:
                    def __enter__(self): return self
                    def __exit__(self, *_): duplicate.close()
                    def getsockname(self): return duplicate.getsockname()
                    def getsockopt(self, *_): return 1  # SO_ACCEPTCONN on AF_UNIX is Linux-only.
                    def settimeout(self, seconds): duplicate.settimeout(seconds)
                    def accept(self): return duplicate.accept()
                with patch.object(egress.socket, 'fromfd', return_value=ActivatedListener()), patch.object(egress, 'SOCKET', path), patch.dict(os.environ, LISTEN_PID=str(os.getpid()), LISTEN_FDS='1'):
                    egress.reject_pending_activation()
                self.assertIn(b'503 Service Unavailable', client.recv(1024))

    def test_peer_identity(self):
        class Peer:
            def getsockopt(self, *_):
                return egress.struct.pack('3i', 123, 996, 996)
        class Owner:
            allowed_uid = 996
        # SO_PEERCRED is Linux-specific; do not connect to any real socket here.
        with patch.object(egress.socket, 'SO_PEERCRED', 17, create=True):
            self.assertTrue(egress.Server.verify_request(Owner(), Peer(), None))
            Owner.allowed_uid = 995
            self.assertFalse(egress.Server.verify_request(Owner(), Peer(), None))


class PaEgressTests(unittest.TestCase):
    def setUp(self):
        egress.configure_purpose('pa-machine')

    def tearDown(self):
        egress.configure_purpose('deepseek')

    def test_fixed_authority_and_payloads(self):
        self.assertEqual(egress.HOST, 'www.osbornpa.com')
        self.assertEqual(egress.ENDPOINT, '/api/brain-machine-worker')
        self.assertEqual(egress.SOCKET, '/run/osborn-brain-pa-egress/pa.sock')
        uid = '11111111-1111-4111-8111-111111111111'
        self.assertEqual(egress.validate_request(json.dumps({'action':'claim','request_id':uid,'user_id':uid}).encode())['request_id'], uid)
        # A claim may report the worker's configured model (item 10); only allow-listed models pass.
        self.assertEqual(egress.validate_request(json.dumps({'action':'claim','request_id':uid,'user_id':uid,'model':'deepseek-v4-pro'}).encode())['model'], 'deepseek-v4-pro')
        for model in ('gpt-x', None, 1):
            with self.assertRaises(ValueError):
                egress.validate_request(json.dumps({'action':'claim','request_id':uid,'user_id':uid,'model':model}).encode())
        self.assertEqual(egress.validate_request(json.dumps({'action':'shadow_check','job_id':uid,'grant_id':uid,'user_id':uid}).encode())['grant_id'], uid)
        for action in ('shadow_authorize','shadow_revoke'):
            with self.assertRaises(ValueError): egress.validate_request(json.dumps({'action':action,'job_id':uid,'grant_id':uid,'user_id':uid}).encode())
        with self.assertRaises(ValueError):
            egress.validate_request(request())
        with self.assertRaises(ValueError):
            egress.configure_purpose('arbitrary-proxy')

    def test_protocol_2_operation_matrix_matches_the_shared_fixture(self):
        # The same file drives tests/cloud-machine/transport.test.ts: relay and transport cannot drift.
        fixture = json.loads((pathlib.Path(__file__).resolve().parents[2] / 'tests/fixtures/pa-protocol2-ops.json').read_text())
        for body in fixture['valid']:
            with self.subTest(action=body['action']):
                self.assertEqual(egress.validate_request(json.dumps(body).encode()), body)
        for case in fixture['invalid']:
            with self.subTest(case['name']), self.assertRaises(ValueError):
                egress.validate_request(json.dumps(case['body']).encode())

    def test_duplicate_keys_are_refused(self):
        uid = '11111111-1111-4111-8111-111111111111'
        with self.assertRaises(ValueError):
            egress.validate_request(('{"action":"job","job_id":"%s","user_id":"%s","user_id":"%s"}' % (uid, uid, uid)).encode())

    def test_separate_credential_profile(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            directory = os.path.realpath(directory)
            os.environ['CREDENTIALS_DIRECTORY'] = directory
            file = pathlib.Path(directory) / 'pa-machine.json'
            file.write_text(json.dumps(dict(provider='pa-machine',api_type='worker',api_key='synthetic-worker-token-'*3)))
            file.chmod(0o600)
            self.assertEqual(egress.read_key(file), 'synthetic-worker-token-'*3)
            file.write_text(json.dumps(dict(provider='deepseek',api_type='standard',api_key='synthetic-worker-token-'*3)))
            with self.assertRaises(ValueError):
                egress.read_key(file)

    def test_fixed_upstream(self):
        calls=[]
        class Connection:
            sock=None
            def __init__(self, host, **options): calls.append((host,options['timeout']))
            def request(self, method, target, body, headers): calls.append((method,target,headers))
            def getresponse(self): return SimpleNamespace(status=200,chunked=False,length=0,read=lambda limit:b'{"ok":true}')
            def close(self): pass
        with patch.object(egress.http.client,'HTTPSConnection',Connection):
            self.assertEqual(egress.upstream(b'{}','synthetic-worker-token-'*3),(200,b'{"ok":true}'))
        self.assertEqual(calls[0],('www.osbornpa.com',30))
        self.assertEqual(calls[1][0:2],('POST','/api/brain-machine-worker'))
        # Only the fixed protocol marker travels beside the credential and content type.
        self.assertEqual(calls[1][2],{'Authorization':'Bearer '+'synthetic-worker-token-'*3,'Content-Type':'application/json','X-PA-Machine-Protocol':'2'})


if __name__ == '__main__':
    if len(sys.argv) in (3, 4) and sys.argv[1] == '--serve-synthetic':
        if len(sys.argv) == 4:
            egress.configure_purpose(sys.argv[3])
        class SyntheticServer(egress.Server):
            def verify_request(self, *_):
                return True
        class SyntheticHandler(egress.Handler):
            def do_POST(self):
                if self.headers.get('Authorization') is not None:
                    self.reply(400, b'{}')
                    return
                super().do_POST()
        def synthetic_upstream(raw, key, not_after=None):
            obj = egress.validate_request(raw)
            if egress.PURPOSE == 'jev-shadow':
                return 200, json.dumps({'model': obj['model'], 'answers': {key: {'type': 'choice', 'choice': 'insufficient', 'confidence': 1, 'probabilities': {'supported': 0, 'contradicted': 0, 'insufficient': 1}} for key in obj['questions']}}).encode()
            return 200, json.dumps({'model': obj['model'], 'choices': [{'finish_reason': 'stop', 'message': {'content': '{"answer":"ok"}'}}], 'usage': {'prompt_tokens': 1, 'completion_tokens': 1}}).encode()
        egress.upstream = synthetic_upstream
        with SyntheticServer(sys.argv[2], SyntheticHandler) as server:
            server.key = 'synthetic-secret'
            print('READY', flush=True)
            server.handle_request()
    else:
        unittest.main()
