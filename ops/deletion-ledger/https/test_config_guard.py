"""Synthetic checks for the safety comparator; never read a real Caddy config."""
import runpy
from pathlib import Path
import unittest
m = runpy.run_path(str(Path(__file__).with_name('apply-caddy.py')))
eq = m['equivalent_groups']

class GuardTests(unittest.TestCase):
    def test_generated_group_rename_preserves_partition(self):
        a = [{'group':'group10','handler':'a'},{'group':'group10','handler':'b'}]
        b = [{'group':'group11','handler':'a'},{'group':'group11','handler':'b'}]
        self.assertTrue(eq(a,b))
        self.assertFalse(eq(a,[b[0],{'group':'group12','handler':'b'}]))
    def test_merging_groups_is_rejected(self):
        self.assertFalse(eq([{'group':'group1'},{'group':'group2'}],[{'group':'group3'},{'group':'group3'}]))
    def test_changed_headers_or_upstream_are_rejected(self):
        self.assertFalse(eq({'group':'group1','upstream':'original'},{'group':'group2','upstream':'other'}))
        self.assertFalse(eq({'header':{'cache':'no-store'}},{'header':{'cache':'public'}}))
    def test_extra_or_reordered_routes_are_rejected(self):
        self.assertFalse(eq([{'handler':'a'}],[{'handler':'a'},{'handler':'b'}]))
        self.assertFalse(eq([{'handler':'a'},{'handler':'b'}],[{'handler':'b'},{'handler':'a'}]))

    def test_added_route_requires_shared_group_and_exact_upstream(self):
        before=[{'group':'group1','handle':[{'handler':'static_response'}]}]
        fallback={'group':'group2','handle':[{'handler':'static_response'}]}
        route={'group':'group2','match':[{'path':['/v1/deletion-ledger']}], 'handle':[{'handler':'reverse_proxy','upstreams':[{'dial':'brain-ledger-rehearsal-upstream:43218'}]}]}
        m['verify_delta'](before,[route,fallback])
        with self.assertRaises(RuntimeError):m['verify_delta'](before,[{**route,'group':'group3'},fallback])
        bad={**route,'handle':[{'handler':'reverse_proxy','upstreams':[{'dial':'other:43218'}]}]}
        with self.assertRaises(RuntimeError):m['verify_delta'](before,[bad,fallback])
        extra={**route,'handle':route['handle']*2}
        with self.assertRaises(RuntimeError):m['verify_delta'](before,[extra,fallback])

    def test_approval_binds_both_snapshots(self):
        approved=m['approval'](b'original',b'candidate')
        self.assertNotEqual(approved,m['approval'](b'changed',b'candidate'))
        self.assertNotEqual(approved,m['approval'](b'original',b'rejected'))

if __name__ == '__main__':unittest.main()
