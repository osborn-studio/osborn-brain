"""Synthetic checks for the personal-site delta guard; never reads a real Caddy config."""
import copy
from pathlib import Path
import runpy
import unittest

m = runpy.run_path(str(Path(__file__).with_name('apply-site.py')))
HOST = 'ledger.osbornpa.com'
UPSTREAM = [{'dial': 'brain-ledger-rehearsal-upstream:43218'}]


def existing():
    return {'apps': {
        'http': {'servers': {'srv0': {'listen': [':443'], 'routes': [
            {'match': [{'host': ['daoplatform.ai']}], 'handle': [{'handler': 'subroute', 'routes': [
                {'group': 'group1', 'handle': [{'handler': 'static_response', 'body': 'portal'}]}]}],
             'terminal': True}]}}},
        'tls': {'automation': {'policies': [{'subjects': ['daoplatform.ai']}]}},
    }}


def ledger_route(upstream=UPSTREAM, path='/v1/deletion-ledger', extra=None):
    proxy = {'handler': 'reverse_proxy', 'upstreams': upstream}
    routes = [
        {'group': 'group2', 'match': [{'path': [path]}],
         'handle': [{'handler': 'subroute', 'routes': [{'handle': [{'handler': 'request_body', 'max_size': 2048}, proxy]}]}]},
        {'group': 'group2', 'handle': [{'handler': 'subroute', 'routes': [{'handle': [{'handler': 'static_response', 'status_code': 404}]}]}]},
    ]
    if extra:
        routes.append(extra)
    return {'match': [{'host': [HOST]}], 'handle': [{'handler': 'subroute', 'routes': routes}], 'terminal': True}


def with_site(before, route=None, subjects=True):
    after = copy.deepcopy(before)
    after['apps']['http']['servers']['srv0']['routes'].insert(0, route or ledger_route())
    if subjects:
        after['apps']['tls']['automation']['policies'][0]['subjects'].insert(0, HOST)
    return after


class SiteDeltaTests(unittest.TestCase):
    def test_exact_added_site_is_accepted(self):
        m['verify_site_delta'](existing(), with_site(existing()))

    def test_site_without_tls_subject_is_accepted(self):
        m['verify_site_delta'](existing(), with_site(existing(), subjects=False))

    def test_any_change_to_existing_routes_is_rejected(self):
        after = with_site(existing())
        after['apps']['http']['servers']['srv0']['routes'][1]['handle'][0]['routes'][0]['handle'][0]['body'] = 'changed'
        with self.assertRaises(RuntimeError):
            m['verify_site_delta'](existing(), after)

    def test_other_tls_changes_are_rejected(self):
        after = with_site(existing())
        after['apps']['tls']['automation']['policies'][0]['subjects'].append('evil.example')
        with self.assertRaises(RuntimeError):
            m['verify_site_delta'](existing(), after)

    def test_wrong_upstream_path_or_extra_proxy_is_rejected(self):
        for route in (ledger_route(upstream=[{'dial': 'other:43218'}]),
                      ledger_route(path='/'),
                      ledger_route(extra={'handle': [{'handler': 'reverse_proxy', 'upstreams': UPSTREAM}]})):
            with self.assertRaises(RuntimeError):
                m['verify_site_delta'](existing(), with_site(existing(), route))

    def test_two_site_routes_or_none_are_rejected(self):
        twice = with_site(with_site(existing()), subjects=False)
        with self.assertRaises(RuntimeError):
            m['verify_site_delta'](existing(), twice)
        with self.assertRaises(RuntimeError):
            m['verify_site_delta'](existing(), existing())

    def test_access_logging_on_the_server_is_rejected(self):
        after = with_site(existing())
        after['apps']['http']['servers']['srv0']['logs'] = {'logger_names': {HOST: 'log0'}}
        with self.assertRaises(RuntimeError):
            m['verify_site_delta'](existing(), after)


class ReviewedSiteTests(unittest.TestCase):
    def test_only_the_reviewed_site_block_is_accepted(self):
        import tempfile
        site = Path(__file__).with_name('site.caddy')
        self.assertEqual(m['reviewed_site'](site), site.read_bytes())
        weakened = site.read_bytes().replace(b'max_size 2048', b'max_size 1048576')
        with tempfile.NamedTemporaryFile(suffix='.caddy') as f:
            f.write(weakened)
            f.flush()
            with self.assertRaises(RuntimeError):
                m['reviewed_site'](Path(f.name))


if __name__ == '__main__':
    unittest.main()
