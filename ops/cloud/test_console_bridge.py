"""The console bridge exposes Brain's private-namespace console on host loopback only."""

import pathlib
import unittest

HERE = pathlib.Path(__file__).resolve().parent


def directives(name: str) -> list[str]:
    return [line.strip() for line in (HERE / name).read_text().splitlines() if line.strip() and not line.startswith("#")]


class ConsoleBridge(unittest.TestCase):
    def test_socket_listens_on_host_loopback_only(self):
        lines = directives("osborn-brain-console.socket")
        listens = [line for line in lines if line.startswith("Listen")]
        self.assertEqual(listens, ["ListenStream=127.0.0.1:43127"])
        self.assertIn("FreeBind=no", lines)

    def test_socket_lives_and_dies_with_brain(self):
        # A connection while Brain is down would fail the Requisite proxy and leave an Accept=no socket
        # failed for good; instead the listener only exists while Brain runs.
        # BindsTo (not PartOf) also covers a crash or OOM kill, not only explicit stop/restart jobs.
        lines = directives("osborn-brain-console.socket")
        self.assertIn("BindsTo=osborn-brain.service", lines)
        self.assertIn("After=osborn-brain.service", lines)
        self.assertIn("WantedBy=osborn-brain.service", lines)
        self.assertNotIn("WantedBy=sockets.target", lines)

    def test_proxy_joins_brains_private_network_and_is_confined(self):
        lines = directives("osborn-brain-console.service")
        for line in (
            "Requisite=osborn-brain.service",
            "PartOf=osborn-brain.service",
            "PartOf=osborn-brain-console.socket",
            "After=osborn-brain.service",
            "JoinsNamespaceOf=osborn-brain.service",
            "PrivateNetwork=yes",
            "DynamicUser=yes",
            "NoNewPrivileges=yes",
            "CapabilityBoundingSet=",
            "ProtectSystem=strict",
            "ProtectHome=yes",
            "RestrictAddressFamilies=AF_INET AF_UNIX",
            "MemoryMax=64M",
            "TasksMax=16",
            "Slice=osbornbrain.slice",
        ):
            self.assertIn(line, lines)
        pulls_brain = [line for line in lines if line.startswith(("Requires=", "Wants=", "BindsTo=")) and "osborn-brain.service" in line]
        self.assertFalse(pulls_brain, "connecting must never start Brain")
        exec_start = [line for line in lines if line.startswith("ExecStart=")]
        self.assertEqual(exec_start, ["ExecStart=/usr/lib/systemd/systemd-socket-proxyd --exit-idle-time=10min --connections-max=16 127.0.0.1:43127"])

    def test_tunnel_key_line_allows_only_the_console_forward(self):
        template = (HERE / "console-tunnel.authorized_keys.in").read_text().strip()
        options, _, rest = template.partition(" ")
        self.assertEqual(options, 'restrict,port-forwarding,permitopen="127.0.0.1:43127",command="/usr/sbin/nologin"')
        self.assertEqual(rest, "@PUBLIC_KEY@ osborn-brain-console-tunnel")


class TunnelAccount(unittest.TestCase):
    def test_sshd_enforces_local_only_forwarding_to_the_console(self):
        text = (HERE / "sshd-osborn-brain-console.conf").read_text()
        body = [line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith("#")]
        self.assertEqual(body[0], "Match User brain-console")
        self.assertEqual(body[-1], "Match all", "the block must not swallow later global directives")
        for line in (
            "AuthorizedKeysFile /etc/ssh/osborn-brain-console/authorized_keys",
            "AllowTcpForwarding local",
            "PermitOpen 127.0.0.1:43127",
            "PermitListen none",
            "AllowStreamLocalForwarding no",
            "AllowAgentForwarding no",
            "X11Forwarding no",
            "PermitTTY no",
            "PermitUserRC no",
            "GatewayPorts no",
            "ForceCommand /usr/sbin/nologin",
        ):
            self.assertIn(line, body)

    def test_cloud_console_url_is_distinct_from_the_local_one(self):
        script = (HERE.parent.parent / "scripts/cloud-console-tunnel.sh").read_text()
        self.assertIn("brain-cloud.localhost:43127", script)
        self.assertIn("-L '[::1]:43127:127.0.0.1:43127'", script)


if __name__ == "__main__":
    unittest.main()
