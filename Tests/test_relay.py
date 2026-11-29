import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("relay", pathlib.Path(__file__).parents[1]/"server/relay.py")
relay = importlib.util.module_from_spec(spec)
import sys
sys.modules[spec.name] = relay
spec.loader.exec_module(relay)


class Transport:
    def __init__(self):
        self.sent = []

    def sendto(self, data, address):
        self.sent.append((data, address))


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.server = relay.Relay(max_rooms=1)
        self.server.transport = Transport()
        self.room = b"r"*16

    def wire(self, kind, role=1, peer=b"a"*16, room=None, body=bytes(16), sequence=1):
        return relay.HEADER.pack(b"SST1", kind, role, 0, room or self.room, peer, sequence)+body

    def join(self, address, role=1, peer=b"a"*16, room=None, group=False, multi=False, target=None):
        self.server.datagram_received(self.wire(relay.HELLO, role, peer, room), address)
        cookie = self.server.transport.sent[-1][0][48:]
        self.server.datagram_received(self.wire(relay.JOIN, role, peer, room, cookie + (target or b""), sequence=relay.MULTI_VERSION if multi else relay.GROUP_VERSION if group else 1), address)
        return next(data for data, _ in reversed(self.server.transport.sent)
                    if relay.HEADER.unpack_from(data)[1] == relay.READY)

    def test_spoofed_join_and_cookie_reuse_from_another_address(self):
        a, b = ("127.0.0.1", 1), ("127.0.0.1", 2)
        self.server.datagram_received(self.wire(relay.JOIN), a)
        self.assertFalse(self.server.peers)
        self.server.datagram_received(self.wire(relay.HELLO), a)
        cookie = self.server.transport.sent[-1][0][48:]
        self.server.datagram_received(self.wire(relay.JOIN, body=cookie), b)
        self.assertFalse(self.server.peers)

    def test_only_registered_sender_reaches_registered_receiver(self):
        a, b, attacker = ("127.0.0.1", 1), ("127.0.0.1", 2), ("127.0.0.1", 3)
        self.join(a)
        self.join(b, 2, b"b"*16)
        audio = self.wire(relay.AUDIO, body=bytes(relay.AUDIO_SIZE-48))
        count = len(self.server.transport.sent)
        self.server.datagram_received(audio, attacker)
        self.assertEqual(count, len(self.server.transport.sent))
        self.server.datagram_received(audio, a)
        self.assertEqual(self.server.transport.sent[-1], (audio, b))
        reflected = self.wire(relay.AUDIO, 2, b"b"*16, body=bytes(relay.AUDIO_SIZE-48))
        count = len(self.server.transport.sent)
        self.server.datagram_received(reflected, b)
        self.assertEqual(count, len(self.server.transport.sent))

    def test_role_conflict_capacity_and_leave(self):
        a, b = ("127.0.0.1", 1), ("127.0.0.1", 2)
        self.join(a)
        self.assertEqual(self.join(b, peer=b"b"*16)[48], 2)
        self.assertEqual(self.join(b, room=b"s"*16)[48], 3)
        self.server.datagram_received(self.wire(relay.LEAVE), a)
        self.assertFalse(self.server.rooms)
        self.assertEqual(self.join(b, peer=b"b"*16)[48], 0)

    def test_new_quality_and_capabilities_only_reach_the_registered_partner(self):
        a, b, attacker = ("127.0.0.1", 1), ("127.0.0.1", 2), ("127.0.0.1", 3)
        self.join(a)
        self.join(b, 2, b"b"*16)
        for size in (192, 812):
            audio = self.wire(relay.ENCODED_AUDIO, body=bytes(size-48))
            before = len(self.server.transport.sent)
            self.server.datagram_received(audio, attacker)
            self.assertEqual(before, len(self.server.transport.sent))
            self.server.datagram_received(audio, a)
            self.assertEqual(self.server.transport.sent[-1], (audio, b))
        for role, identity, source, target in ((1, b"a"*16, a, b), (2, b"b"*16, b, a)):
            caps = self.wire(relay.CAPABILITIES, role, identity, body=bytes(56))
            self.server.datagram_received(caps, source)
            self.assertEqual(self.server.transport.sent[-1], (caps, target))
        before = len(self.server.transport.sent)
        for kind, role, identity, source, size in (
            (relay.ENCODED_AUDIO, 2, b"b"*16, b, 812),
            (relay.ENCODED_AUDIO, 1, b"a"*16, a, 92),
            (relay.ENCODED_AUDIO, 1, b"a"*16, a, 1201),
            (relay.CAPABILITIES, 1, b"a"*16, a, 64),
            (relay.PING, 1, b"a"*16, a, 1048),
        ):
            self.server.datagram_received(self.wire(kind, role, identity, body=bytes(size-48)), source)
        self.assertEqual(before, len(self.server.transport.sent))

    def test_both_peers_can_exchange_roles_without_changing_the_room(self):
        a, b = ("127.0.0.1", 1), ("127.0.0.1", 2)
        self.join(a)
        self.join(b, 2, b"b"*16)
        self.server.datagram_received(self.wire(relay.LEAVE), a)
        self.server.datagram_received(self.wire(relay.LEAVE, 2, b"b"*16), b)
        self.assertEqual(self.join(a, 2)[48], 0)
        self.assertEqual(self.join(b, 1, b"b"*16)[48], 0)
        audio = self.wire(relay.AUDIO, 1, b"b"*16, body=bytes(relay.AUDIO_SIZE-48))
        self.server.datagram_received(audio, b)
        self.assertEqual(self.server.transport.sent[-1], (audio, a))

    def test_expiration_and_malformed_packets(self):
        self.join(("127.0.0.1", 1))
        peer = next(iter(self.server.peers.values()))
        self.server.cleanup(peer.seen+5)
        self.assertFalse(self.server.peers)
        for bad in (b"", bytes(64), bytes(1048), self.wire(relay.AUDIO)):
            self.server.datagram_received(bad, ("127.0.0.1", 3))
        self.assertFalse(self.server.peers)

    def test_introduction_only_after_both_peers_prove_reachability(self):
        a, b = ("127.0.0.1", 10001), ("127.0.0.2", 10002)
        self.join(a)
        self.assertFalse(any(relay.HEADER.unpack_from(data)[1] == relay.ENDPOINT
                             for data, _ in self.server.transport.sent))
        self.join(b, 2, b"b"*16)
        endpoints = [(data, addr) for data, addr in self.server.transport.sent
                     if relay.HEADER.unpack_from(data)[1] == relay.ENDPOINT]
        self.assertEqual(len(endpoints), 2)
        for data, address in endpoints:
            self.assertEqual(len(data), 80)
            self.assertIn(address, (a, b))
            self.assertEqual(data[54:70], b"b"*16 if address == a else b"a"*16)

    def test_group_fanout_is_bounded_and_targeted_relay_does_not_reach_direct_listeners(self):
        sender=("127.0.0.1",10001)
        self.assertEqual(self.join(sender,group=True)[48],0)
        listeners=[]
        for i in range(7):
            address=("127.0.0.1",10002+i);identity=bytes([i+1])*16
            self.assertEqual(self.join(address,2,identity,group=True)[48],0)
            listeners.append((address,identity))
        self.assertEqual(self.join(("127.0.0.1",10009),2,b"z"*16,group=True)[48],3)
        audio=self.wire(relay.AUDIO,body=bytes(relay.AUDIO_SIZE-48))
        target,identity=listeners[2]
        packet=self.wire(relay.FORWARD,body=identity+audio)
        before=len(self.server.transport.sent)
        self.server.datagram_received(packet,sender)
        self.assertEqual(self.server.transport.sent[before:],[(audio,target)])
        before=len(self.server.transport.sent)
        self.server.datagram_received(packet,listeners[0][0])
        self.server.datagram_received(self.wire(relay.FORWARD,body=b"?"*16+audio),sender)
        bad=self.wire(relay.AUDIO,peer=b"?"*16,body=bytes(relay.AUDIO_SIZE-48))
        self.server.datagram_received(self.wire(relay.FORWARD,body=identity+bad),sender)
        self.assertEqual(len(self.server.transport.sent),before)

    def test_selects_independent_sources_for_audio_introductions_and_capabilities(self):
        addr = lambda i: ("127.0.0.1", i)
        a, b, x, y = (c * 16 for c in (b"a", b"b", b"x", b"y"))
        self.join(addr(1), peer=a, multi=True)
        self.join(addr(2), peer=b, multi=True)
        self.join(addr(3), role=2, peer=x, multi=True, target=a)
        at = len(self.server.transport.sent)
        self.join(addr(4), role=2, peer=y, multi=True, target=b)
        introduced = [(data[54:70], address) for data, address in self.server.transport.sent[at:]
                      if relay.HEADER.unpack_from(data)[1] == relay.ENDPOINT]
        self.assertCountEqual(introduced, [(b, addr(4)), (y, addr(2))])
        for kind, size in ((relay.AUDIO, relay.AUDIO_SIZE), (relay.ENCODED_AUDIO, 192), (relay.CAPABILITIES, 104)):
            for sender, endpoint, expected in ((a, 1, 3), (b, 2, 4)):
                packet = self.wire(kind, peer=sender, body=bytes(size-48))
                at = len(self.server.transport.sent)
                self.server.datagram_received(packet, addr(endpoint))
                self.assertEqual(self.server.transport.sent[at:], [(packet, addr(expected))])
        packet = self.wire(relay.AUDIO, peer=a, body=bytes(relay.AUDIO_SIZE-48))
        at = len(self.server.transport.sent)
        self.server.datagram_received(self.wire(relay.FORWARD, peer=a, body=y+packet), addr(1))
        self.assertEqual(len(self.server.transport.sent), at)
        caps = self.wire(relay.CAPABILITIES, role=2, peer=x, body=bytes(56))
        self.server.datagram_received(caps, addr(3))
        self.assertEqual(self.server.transport.sent[at:], [(caps, addr(1))])

    def test_legacy_listener_stays_with_first_sender_and_new_chat_can_select_legacy(self):
        first, old, wildcard, legacy = (bytes([i])*16 for i in range(1,5))
        addr = lambda i: ("127.0.0.1", i)
        self.join(addr(1), peer=first, multi=True)
        self.join(addr(3), role=2, peer=wildcard, group=True)
        self.join(addr(2), peer=old, group=True)
        self.join(addr(4), role=2, peer=legacy, multi=True, target=relay.LEGACY_SENDER)
        for identity, sender, listener in ((first, 1, 3), (old, 2, 4)):
            packet = self.wire(relay.AUDIO, peer=identity, body=bytes(relay.AUDIO_SIZE-48))
            at = len(self.server.transport.sent)
            self.server.datagram_received(packet, addr(sender))
            self.assertEqual(self.server.transport.sent[at:], [(packet, addr(listener))])

    def test_legacy_sender_requires_update_before_accepting_more_than_one_listener(self):
        self.join(("127.0.0.1",1))
        self.assertEqual(self.join(("127.0.0.1",2),2,b"b"*16)[48],0)
        self.assertEqual(self.join(("127.0.0.1",3),2,b"c"*16,group=True)[48],4)


if __name__ == "__main__":
    unittest.main()
