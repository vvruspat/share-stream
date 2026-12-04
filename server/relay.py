#!/usr/bin/env python3
"""Share Stream v1: bounded group UDP introduction/relay; no audio decryption keys."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import logging
import secrets
import struct
import socket
import time
from dataclasses import dataclass

HEADER = struct.Struct("!4sBBH16s16sQ")
CONTROL_SIZE, AUDIO_SIZE = 64, 1048
HELLO, COOKIE, JOIN, READY, AUDIO, PING, PONG, LEAVE = range(1, 9)
ENDPOINT = 9
ENCODED_AUDIO, CAPABILITIES, FORWARD = 12, 13, 14
GROUP_VERSION = 0x53534738
MULTI_VERSION = 0x53534d31
LEGACY_SENDER = bytes(16)
MAX_PARTICIPANTS = 8


@dataclass
class Peer:
    address: tuple
    room: bytes
    identity: bytes
    role: int
    seen: float
    budget_at: float
    group: bool = False
    budget: float = 700
    multi: bool = False
    target: bytes | None = None


class Relay(asyncio.DatagramProtocol):
    def __init__(self, max_rooms=64):
        self.secret = secrets.token_bytes(32)
        self.peers = {}
        self.rooms = {}
        self.max_rooms = max_rooms
        self.transport = None
        self.last_cleanup = 0
        self.global_at = time.monotonic()
        self.global_budget = 20000.0

    def connection_made(self, transport):
        self.transport = transport
        sock = transport.get_extra_info("socket")
        if sock:
            # Several 400-packet/s streams can arrive in a burst between event-loop turns.
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
            except OSError as error:
                logging.warning("Could not enlarge UDP receive buffer: %s", error)
            logging.info("UDP receive buffer: %d bytes", sock.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF))
        logging.info("UDP relay listening on %s", transport.get_extra_info("sockname"))

    def cookie(self, address, role, room, identity, minute):
        message = (f"{address[0]}:{address[1]}:{minute}:".encode()
                   + bytes([role]) + room + identity)
        return hmac.new(self.secret, message, hashlib.sha256).digest()[:16]

    def remove(self, peer):
        self.peers.pop((peer.room, peer.identity), None)
        room = self.rooms.get(peer.room)
        if room and room.get(peer.identity) is peer:
            del room[peer.identity]
            if not room:
                del self.rooms[peer.room]

    def cleanup(self, now):
        if now - self.last_cleanup < 1:
            return
        self.last_cleanup = now
        for peer in list(self.peers.values()):
            if now - peer.seen > 4:
                self.remove(peer)

    @staticmethod
    def subscribed(sender, listener, default):
        if listener.target == LEGACY_SENDER:
            return not sender.multi
        if listener.target is None:
            return sender is default
        return listener.target == sender.identity

    def partners(self, peer, peers):
        default = next((p for p in peers if p.role == 1), None)
        if peer.role == 2:
            return [p for p in peers if p.role == 1 and self.subscribed(p, peer, default)]
        return [p for p in peers if p.role == 2 and self.subscribed(peer, p, default)]

    def reply(self, header, kind, address, status=0):
        _, _, role, _, room, identity, sequence = header
        peers = self.rooms.get(room, {})
        owner = peers.get(identity)
        partners = self.partners(owner, peers.values()) if owner and not status else []
        data = HEADER.pack(b"SST1", kind, role, 0, room, identity, sequence)
        self.transport.sendto(data + bytes([status, len(partners), 1]) + bytes(13), address)
        for partner in partners:
            for a, b in ((owner, partner), (partner, owner)):
                header = HEADER.pack(b"SST1", ENDPOINT, a.role, 0, room, a.identity, 0)
                endpoint = socket.inet_aton(b.address[0]) + struct.pack("!H", b.address[1])
                self.transport.sendto(header + endpoint + b.identity + bytes(10), a.address)

    def datagram_received(self, data, address):
        if len(data) < CONTROL_SIZE or len(data) > 1264:
            return
        now = time.monotonic()
        self.global_budget = min(20000, self.global_budget+(now-self.global_at)*20000)
        self.global_at = now
        if self.global_budget < 1:
            return
        self.global_budget -= 1
        header = HEADER.unpack_from(data)
        magic, kind, role, reserved, room, identity, _ = header
        if magic != b"SST1" or role not in (1, 2) or reserved or kind not in (*range(1, 9), ENCODED_AUDIO, CAPABILITIES, FORWARD):
            return
        if not ((kind == JOIN and role == 2 and header[6] == MULTI_VERSION and len(data) == 80)
                or (kind == AUDIO and len(data) == AUDIO_SIZE)
                or (kind == ENCODED_AUDIO and 93 <= len(data) <= 1200)
                or (kind == CAPABILITIES and len(data) == 104)
                or (kind == FORWARD and 157 <= len(data) <= 1264)
                or (kind not in (AUDIO, ENCODED_AUDIO, CAPABILITIES, FORWARD) and len(data) == CONTROL_SIZE)):
            return
        self.cleanup(now)
        if kind == HELLO:
            token = self.cookie(address, role, room, identity, int(time.time()//60))
            self.transport.sendto(HEADER.pack(b"SST1", COOKIE, role, 0, room, identity, MULTI_VERSION)+token, address)
            return
        if kind == JOIN:
            minute = int(time.time()//60)
            if not any(hmac.compare_digest(data[48:64], self.cookie(address, role, room, identity, m))
                       for m in (minute, minute-1)):
                return
            peers = self.rooms.get(room, {})
            occupant = peers.get(identity)
            multi = header[6] == MULTI_VERSION
            group = multi or header[6] == GROUP_VERSION
            target = data[64:] if len(data) == 80 else None
            if occupant and (occupant.address != address or occupant.role != role or occupant.target != target):
                self.reply(header, READY, address, 2)
                return
            if not occupant:
                others = list(peers.values())
                senders = [p for p in others if p.role == 1]
                if role == 1 and not multi and any(not p.multi for p in senders):
                    self.reply(header, READY, address, 2)
                    return
                peer = Peer(address, room, identity, role, now, now, group=group, multi=multi, target=target)
                all_peers = [*others, peer]
                # Up to eight senders, each with seven independent subscriptions.
                if (len(senders) + (role == 1) > MAX_PARTICIPANTS or
                    sum(p.role == 2 and p.target == target for p in all_peers) > MAX_PARTICIPANTS - 1 or
                    len(all_peers) > MAX_PARTICIPANTS * MAX_PARTICIPANTS or
                    any(len(self.partners(p, all_peers)) >= MAX_PARTICIPANTS for p in all_peers if p.role == 1)):
                    self.reply(header, READY, address, 3)
                    return
                if any(not p.group and len(self.partners(p, all_peers)) > 1 for p in all_peers if p.role == 1):
                    self.reply(header, READY, address, 4)
                    return
            if room not in self.rooms and len(self.rooms) >= self.max_rooms:
                self.reply(header, READY, address, 3)
                return
            if occupant:
                occupant.seen = now
            else:
                self.rooms.setdefault(room, {})[identity] = peer
                self.peers[(room, identity)] = peer
            self.reply(header, READY, address)
            return
        peer = self.peers.get((room, identity))
        if peer is None or peer.address != address or peer.role != role:
            return
        limit = 700 * (MAX_PARTICIPANTS-1 if peer.role == 1 and peer.group else 1)
        peer.budget = min(limit, peer.budget+(now-peer.budget_at)*limit)
        peer.budget_at = now
        if peer.budget < 1:
            return
        peer.budget -= 1
        peer.seen = now
        if kind == PING:
            self.reply(header, PONG, address)
        elif kind == LEAVE:
            self.remove(peer)
        elif kind == CAPABILITIES:
            for partner in self.partners(peer, self.rooms[room].values()):
                self.transport.sendto(data, partner.address)
        elif kind == FORWARD and role == 1 and peer.group:
            target = self.rooms[room].get(data[48:64])
            payload = data[64:]
            if not target or target.role != 2 or len(payload) < 48:
                return
            default = next((p for p in self.rooms[room].values() if p.role == 1), None) if target.target is None else None
            if not self.subscribed(peer, target, default):
                return
            inner = HEADER.unpack_from(payload)
            if inner[:6] != (b"SST1", inner[1], 1, 0, room, identity):
                return
            if not ((inner[1] == AUDIO and len(payload) == AUDIO_SIZE)
                    or (inner[1] == ENCODED_AUDIO and 93 <= len(payload) <= 1200)):
                return
            self.transport.sendto(payload, target.address)
        elif kind in (AUDIO, ENCODED_AUDIO) and role == 1:
            for partner in self.partners(peer, self.rooms[room].values()):
                self.transport.sendto(data, partner.address)


async def main(host, port, max_rooms):
    loop = asyncio.get_running_loop()
    transport, _ = await loop.create_datagram_endpoint(
        lambda: Relay(max_rooms), local_addr=(host, port))
    try:
        await asyncio.Future()
    finally:
        transport.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=48100)
    parser.add_argument("--max-rooms", type=int, default=64)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    try:
        asyncio.run(main(args.host, args.port, args.max_rooms))
    except KeyboardInterrupt:
        pass
