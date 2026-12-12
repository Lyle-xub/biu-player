"""Biu V2 experimental carrier. Never writes into the live player library."""
import argparse
import base64
import ctypes as C
import gzip
import hashlib
import json
import math
import os
from pathlib import Path
import random
import struct
import subprocess
import tempfile
import time
import uuid
import zlib

import numpy as np
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = Path(__file__).resolve().parent
BLOCK = 96
HEADER = struct.Struct('<4sBBH16sIIII')
GROUP_BLOCKS = 1024
PROFILE = 1  # pinned Wirehair sources from yt-media-storage 70dd531


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def js(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def atomic(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.pending-')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def normalize(library):
    # The main process validates the library before encoding and after decoding.
    require(isinstance(library,dict) and library.get('version')==1,'unsupported library')
    return js(library)


def seal(library, key, parents=(), device_id='biu-video-cloud'):
    raw = normalize(library)
    header_meta = dict(version=2, deviceId=device_id, parents=list(parents),
        createdAt=time.time(), librarySha256=sha(raw), libraryBytes=len(raw))
    envelope = js(header_meta)[:-1] + b',"library":' + raw + b'}'
    nonce = os.urandom(12)
    payload = b'BIU2' + nonce + AESGCM(key).encrypt(nonce, gzip.compress(envelope, compresslevel=6), b'biu-video-v2')
    require(len(payload) >= 192, 'invalid snapshot size')
    metadata = dict(header_meta, library=library)
    return payload, metadata


def unseal(payload, key):
    require(len(payload) >= 192 and payload[:4] == b'BIU2', 'invalid encrypted envelope')
    compressed = AESGCM(key).decrypt(payload[4:16], payload[16:], b'biu-video-v2')
    d = zlib.decompressobj(31)
    plain = d.decompress(compressed)
    require(d.eof and not d.unused_data, 'invalid gzip')
    text = plain.decode('utf-8')
    # Single-pass top-level parse: verify the exact signed library JSON bytes
    # without parsing or re-dumping the library twice.
    decoder = json.JSONDecoder()
    n = len(text)
    at = 0
    while at < n and text[at] in ' \t\r\n':
        at += 1
    require(at < n and text[at] == '{', 'invalid snapshot metadata')
    at += 1
    meta = {}
    raw = None
    while True:
        while at < n and text[at] in ' \t\r\n':
            at += 1
        require(at < n, 'invalid snapshot metadata')
        if text[at] == '}':
            at += 1
            break
        name, at = decoder.raw_decode(text, at)
        require(isinstance(name, str) and name not in meta, 'duplicate snapshot field')
        while at < n and text[at] in ' \t\r\n':
            at += 1
        require(at < n and text[at] == ':', 'invalid snapshot metadata')
        at += 1
        while at < n and text[at] in ' \t\r\n':
            at += 1
        start = at
        val, at = decoder.raw_decode(text, at)
        meta[name] = val
        if name == 'library':
            raw = text[start:at].encode('utf-8')
        while at < n and text[at] in ' \t\r\n':
            at += 1
        require(at < n, 'invalid snapshot metadata')
        if text[at] == '}':
            at += 1
            break
        require(text[at] == ',', 'invalid snapshot metadata')
        at += 1
    while at < n and text[at] in ' \t\r\n':
        at += 1
    require(at == n, 'invalid snapshot metadata')
    require(meta.get('version') == 2 and isinstance(meta.get('parents'), list), 'invalid snapshot metadata')
    lib_val = meta.get('library')
    require(isinstance(lib_val, dict) and lib_val.get('version') == 1, 'unsupported library')
    require(raw is not None, 'missing snapshot library')
    require(len(raw) == meta.get('libraryBytes') and sha(raw) == meta.get('librarySha256'), 'JSON integrity mismatch')
    return raw, meta


_WIREHAIR_CACHE = {}


def wirehair():
    lib_path = os.environ['BIU_WIREHAIR']
    cached = _WIREHAIR_CACHE.get(lib_path)
    if cached is not None:
        return cached
    lib = C.CDLL(lib_path)
    lib.wirehair_init_.argtypes = [C.c_int]
    lib.wirehair_init_.restype = C.c_int
    lib.wirehair_encoder_create.argtypes = [C.c_void_p, C.c_void_p, C.c_uint64, C.c_uint32]
    lib.wirehair_encoder_create.restype = C.c_void_p
    lib.wirehair_decoder_create.argtypes = [C.c_void_p, C.c_uint64, C.c_uint32]
    lib.wirehair_decoder_create.restype = C.c_void_p
    lib.wirehair_encode.argtypes = [C.c_void_p, C.c_uint32, C.c_void_p, C.c_uint32, C.POINTER(C.c_uint32)]
    lib.wirehair_encode.restype = C.c_int
    lib.wirehair_decode.argtypes = [C.c_void_p, C.c_uint32, C.c_void_p, C.c_uint32]
    lib.wirehair_decode.restype = C.c_int
    lib.wirehair_recover.argtypes = [C.c_void_p, C.c_void_p, C.c_uint64]
    lib.wirehair_recover.restype = C.c_int
    lib.wirehair_free.argtypes = [C.c_void_p]
    lib.wirehair_free.restype = None
    require(lib.wirehair_init_(2) == 0, 'Wirehair init failed')
    _WIREHAIR_CACHE[lib_path] = lib
    return lib


_ZERO4 = b'\0\0\0\0'
_CRC_PACK = struct.Struct('<I').pack


def packetize(payload, block=BLOCK, profile=PROFILE):
    lib = wirehair()
    count = max(2, math.ceil(len(payload) / block))
    # BQ03 splits a large snapshot into independent fountain groups. BQ02 remains readable.
    version = 3 if count > 900 else 2
    magic = b'BQ03' if version == 3 else b'BQ02'
    group_size = GROUP_BLOCKS if version == 3 else count
    message = payload.ljust(count * block, b'\0')
    sid = hashlib.sha256(payload).digest()[:16]
    packets = []
    out = C.create_string_buffer(block)
    written = C.c_uint32()
    written_ref = C.byref(written)
    plen = len(payload)
    for start in range(0, count, group_size):
        n = min(group_size, count - start)
        part = message[start * block:(start + n) * block]
        # Wirehair requires at least two source blocks, including the final one-block group.
        if n < 2:
            part = part.ljust(2 * block, b'\0')
        codec = lib.wirehair_encoder_create(None, part, len(part), block)
        require(codec, 'Wirehair encoder initialization failed')
        try:
            for local_index in range(n * 2):
                require(lib.wirehair_encode(codec, 2 if n == 1 and local_index == 1 else local_index, out, block, written_ref) == 0, 'Wirehair encode failed')
                require(written.value == block, 'unexpected symbol size')
                index = start * 2 + local_index
                header = HEADER.pack(magic, version, profile, block, sid, index, count, plen, 0)
                sym = out.raw
                crc = zlib.crc32(sym, zlib.crc32(header))
                packets.append(header[:-4] + _CRC_PACK(crc) + sym)
        finally:
            lib.wirehair_free(codec)
    random.Random(20260904).shuffle(packets)
    return packets


def parse(packet, block=BLOCK, profile=PROFILE):
    if len(packet) != HEADER.size + block:
        return None
    magic, version, packet_profile, size, sid, index, count, length, crc = HEADER.unpack_from(packet)
    mv = memoryview(packet)
    calc = zlib.crc32(mv[40:], zlib.crc32(_ZERO4, zlib.crc32(mv[:36])))
    if calc != crc:
        return None
    require(((magic == b'BQ02' and version == 2) or (magic == b'BQ03' and version == 3)) and packet_profile == profile and size == block, 'unsupported packet format')
    require(192 <= length and count == max(2, math.ceil(length / block)), 'invalid packet bounds')
    require((version == 3 or count <= 64000) and count * 2 <= 0xFFFFFFFF, 'invalid packet bounds')
    require(index < count * 2, 'invalid symbol index')
    return (sid, count, length, version), index, packet[40:]


class StreamDecoder:
    """Incremental single-pass Wirehair decoder across BQ02/BQ03 fountain groups."""

    def __init__(self, expected=None, block=BLOCK, profile=PROFILE):
        self.expected = expected
        self.block = block
        self.profile = profile
        self.group_meta = None
        self.symbols = {}
        self._lib = None
        self._group_size = 0
        self._num_groups = 0
        self._decoders = []
        self._group_counts = []
        self._solved = []
        self._solved_count = 0

    def _init_groups(self, meta):
        sid, count, length, version = meta
        self.group_meta = meta
        self._lib = wirehair()
        self._group_size = GROUP_BLOCKS if version == 3 else count
        self._num_groups = math.ceil(count / self._group_size)
        self._decoders = [None] * self._num_groups
        self._group_counts = [
            min(self._group_size, count - g * self._group_size)
            for g in range(self._num_groups)
        ]
        self._solved = [None] * self._num_groups

    def add_packet(self, packet):
        """Parse and feed one packet. Returns (added, count, payload_or_None)."""
        item = parse(packet, self.block, self.profile)
        if not item:
            return False, None, None
        meta, index, data = item
        if self.group_meta is None:
            if self.expected:
                require(meta[0].hex() == self.expected, 'unexpected snapshot')
            self._init_groups(meta)
        else:
            require(meta == self.group_meta, 'mixed snapshots or contradictory headers')
        existing = self.symbols.get(index)
        if existing is not None:
            require(existing == data, 'conflicting duplicate symbol')
            return False, meta[1], None
        self.symbols[index] = data
        g = index // (self._group_size * 2)
        if self._solved[g] is None:
            n = self._group_counts[g]
            codec = self._decoders[g]
            if codec is None:
                codec = self._lib.wirehair_decoder_create(None, max(2, n) * self.block, self.block)
                require(codec, 'Wirehair decoder initialization failed')
                if n == 1:
                    if self._lib.wirehair_decode(codec, 1, b'\0' * self.block, self.block) != 1:
                        self._lib.wirehair_free(codec)
                        raise ValueError('padding initialization failed')
                self._decoders[g] = codec
            local_index = index - g * self._group_size * 2
            sym_id = 2 if n == 1 and local_index == 1 else local_index
            status = self._lib.wirehair_decode(codec, sym_id, data, self.block)
            require(status in (0, 1), f'Wirehair decode error {status}')
            if status == 0:
                out = C.create_string_buffer(max(2, n) * self.block)
                require(self._lib.wirehair_recover(codec, out, len(out)) == 0, 'Wirehair recovery failed')
                self._solved[g] = out.raw[:n * self.block]
                self._lib.wirehair_free(codec)
                self._decoders[g] = None
                self._solved_count += 1
        if self._solved_count == self._num_groups:
            sid, count, length, _ = self.group_meta
            payload = b''.join(self._solved)[:length]
            require(hashlib.sha256(payload).digest()[:16] == sid, 'ciphertext hash mismatch')
            return True, count, payload
        return True, meta[1], None

    def close(self):
        if self._lib is not None:
            for i, codec in enumerate(self._decoders):
                if codec is not None:
                    self._lib.wirehair_free(codec)
                    self._decoders[i] = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


def recover(packets, expected=None, block=BLOCK, profile=PROFILE):
    groups, symbols = set(), {}
    for packet in packets:
        item = parse(packet, block, profile)
        if not item:
            continue
        group, index, data = item
        groups.add(group)
        require(len(groups) == 1, 'mixed snapshots or contradictory headers')
        if expected:
            require(group[0].hex() == expected, 'unexpected snapshot')
        require(index not in symbols or symbols[index] == data, 'conflicting duplicate symbol')
        symbols[index] = data
    require(groups, 'no valid carrier packets found')
    sid, count, length, version = next(iter(groups))
    require(len(symbols) >= count, f'insufficient symbols: {len(symbols)}/{count}')
    lib = wirehair()
    group_size = GROUP_BLOCKS if version == 3 else count
    num_groups = math.ceil(count / group_size)
    buckets = [[] for _ in range(num_groups)]
    stride = group_size * 2
    for index, data in symbols.items():
        buckets[index // stride].append((index, data))
    recovered = bytearray()
    for g in range(num_groups):
        start = g * group_size
        n = min(group_size, count - start)
        codec = lib.wirehair_decoder_create(None, max(2, n) * block, block)
        require(codec, 'Wirehair decoder initialization failed')
        success = False
        try:
            if n == 1:
                require(lib.wirehair_decode(codec, 1, b'\0' * block, block) == 1, 'padding initialization failed')
            base = start * 2
            for index, data in buckets[g]:
                local_index = index - base
                status = lib.wirehair_decode(codec, 2 if n == 1 and local_index == 1 else local_index, data, block)
                require(status in (0, 1), f'Wirehair decode error {status}')
                if status == 0:
                    success = True
                    break
            require(success, 'not enough independent symbols')
            out = C.create_string_buffer(max(2, n) * block)
            require(lib.wirehair_recover(codec, out, len(out)) == 0, 'Wirehair recovery failed')
            recovered.extend(out.raw[:n * block])
        finally:
            lib.wirehair_free(codec)
    payload = bytes(recovered[:length])
    require(hashlib.sha256(payload).digest()[:16] == sid, 'ciphertext hash mismatch')
    return payload, len(symbols)
