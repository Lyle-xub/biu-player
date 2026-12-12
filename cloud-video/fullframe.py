"""Full-frame binary carrier, profile 2. 128x72 modules, 360p = 5px/module."""
import argparse
import base64
import json
import math
import os
from pathlib import Path
import subprocess

import numpy as np
from PIL import Image
from reedsolo import RSCodec, ReedSolomonError
import codec

BLOCK = 704
PROFILE = 2
WIDTH, HEIGHT = 128, 72
RS = RSCodec(64)  # Four RS(255,191) words, up to 32 erroneous bytes per word.
PACKET_BYTES = 40 + BLOCK


def layout():
    yy, xx = np.indices((HEIGHT, WIDTH))
    pilots = (xx + yy) % 2 == 0
    reserved = (xx == 0) | (xx == WIDTH-1) | (yy == 0) | (yy == HEIGHT-1)
    for x,y in [(1,1),(WIDTH-10,1),(1,HEIGHT-10),(WIDTH-10,HEIGHT-10)]:
        reserved[y:y+9,x:x+9] = True
        marker = np.ones((9,9),dtype=bool)
        marker[1:8,1:8] = False
        marker[2:7,2:7] = True
        marker[3:6,3:6] = False
        pilots[y:y+9,x:x+9] = marker
    return pilots, reserved, (xx + yy) % 2 == 0


PILOTS, RESERVED, MASK = layout()
_DATA_IDX = np.flatnonzero(~RESERVED)
_DATA_LEN = int(_DATA_IDX.size)
_RESERVED_IDX = np.flatnonzero(RESERVED)
_PILOTS_FLAT = PILOTS.ravel()
_PILOTS_RESERVED = _PILOTS_FLAT[_RESERVED_IDX]
_MASK_DATA = MASK.ravel()[_DATA_IDX]
_MAX_PILOT_ERRORS = int(math.floor(0.15 * _RESERVED_IDX.size))
_POS191 = np.arange(191, dtype=np.intp)[None, :]
_POS255 = np.arange(255, dtype=np.intp)[None, :]
_GF_MUL = None
_ENCODE_U64 = None
_SYND_U64 = None


def _init_gf():
    global _GF_MUL
    if _GF_MUL is not None:
        return _GF_MUL
    exp = np.empty(512, dtype=np.uint8)
    log = np.zeros(256, dtype=np.int16)
    x = 1
    for i in range(255):
        exp[i] = x
        log[x] = i
        x <<= 1
        if x & 0x100:
            x ^= 0x11D
    exp[255:510] = exp[:255]
    mul = np.zeros((256, 256), dtype=np.uint8)
    nz = np.arange(1, 256, dtype=np.int16)
    mul[1:, 1:] = exp[log[nz][:, None] + log[nz][None, :]]
    _GF_MUL = (mul, exp, log)
    return _GF_MUL


def _encode_lut():
    global _ENCODE_U64
    if _ENCODE_U64 is not None:
        return _ENCODE_U64
    mul, exp, _ = _init_gf()
    # Generator polynomial: prod_{j=0..63} (x - 2^j), matching RSCodec(64) (fcr=0, prim=0x11d, generator=2).
    gen = [1]
    for j in range(64):
        root = int(exp[j])
        nxt = [0] * (len(gen) + 1)
        for k, coef in enumerate(gen):
            nxt[k] ^= coef
            nxt[k + 1] ^= int(mul[coef, root])
        gen = nxt
    gen_tail = np.array(gen[1:], dtype=np.uint8)
    # Parity basis for each of the 191 message byte positions via LFSR shifts.
    basis = np.empty((191, 64), dtype=np.uint8)
    state = gen_tail.copy()
    basis[190] = state
    for pos in range(189, -1, -1):
        lead = int(state[0])
        nxt = np.empty(64, dtype=np.uint8)
        nxt[:63] = state[1:]
        nxt[63] = 0
        if lead:
            nxt ^= mul[lead, gen_tail]
        state = nxt
        basis[pos] = state
    # Expand to (191, 256, 64) uint8 -> view as (191, 256, 8) uint64 for 8-byte XOR reduction.
    table = mul[:, basis].transpose(1, 0, 2).copy()
    _ENCODE_U64 = table.view(np.uint64)
    return _ENCODE_U64


def _syndrome_lut():
    global _SYND_U64
    if _SYND_U64 is not None:
        return _SYND_U64
    mul, exp, _ = _init_gf()
    pows = (np.arange(254, -1, -1, dtype=np.int32)[:, None] * np.arange(64, dtype=np.int32)[None, :]) % 255
    v = exp[pows]  # (255, 64) uint8
    table = mul[:, v].transpose(1, 0, 2).copy()
    _SYND_U64 = table.view(np.uint64)
    return _SYND_U64


def render_grid(packet):
    """Return raw 128x72 uint8 (0/255) module grid without 1080p upscaling or PNG."""
    codec.require(len(packet) == PACKET_BYTES, 'invalid fullframe packet length')
    padded = np.zeros(4 * 191, dtype=np.uint8)
    padded[:PACKET_BYTES] = np.frombuffer(packet, dtype=np.uint8)
    msgs = padded.reshape(4, 191)
    lut = _encode_lut()
    par = np.bitwise_xor.reduce(lut[_POS191, msgs], axis=1).view(np.uint8)
    words = np.empty((4, 255), dtype=np.uint8)
    words[:, :191] = msgs
    words[:, 191:] = par
    # Column interleave spreads localized image damage over the four RS words.
    bits = np.unpackbits(words.T.ravel()).astype(np.bool_)
    grid = _PILOTS_FLAT.copy()
    blen = bits.size
    if blen >= _DATA_LEN:
        grid[_DATA_IDX] = bits[:_DATA_LEN] ^ _MASK_DATA
    else:
        reps = (_DATA_LEN + blen - 1) // blen
        grid[_DATA_IDX] = np.tile(bits, reps)[:_DATA_LEN] ^ _MASK_DATA
    return (grid.reshape(HEIGHT, WIDTH).astype(np.uint8) * 255)


def render(packet):
    grid = render_grid(packet)
    return Image.fromarray(np.repeat(np.repeat(grid, 15, 0), 15, 1))


def extract_grid(pixels):
    """Sample 360p gray frame into 128x72 boolean module grid, or None if invalid."""
    v = pixels.reshape(HEIGHT, 5, WIDTH, 5)
    # Exact 3x3 integer sum (max 9*255 = 2295), bit-exact with float64 .mean() + linear quantile.
    s = (
        v[:, 1, :, 1].astype(np.uint16) + v[:, 1, :, 2] + v[:, 1, :, 3]
        + v[:, 2, :, 1] + v[:, 2, :, 2] + v[:, 2, :, 3]
        + v[:, 3, :, 1] + v[:, 3, :, 2] + v[:, 3, :, 3]
    )
    # N = 128 * 72 = 9216; indices for q=0.1 -> 921.5 (mid of sorted[921], sorted[922]),
    # q=0.9 -> 8293.5 (mid of sorted[8293], sorted[8294]).
    cs = np.bincount(s.ravel(), minlength=2296).cumsum()
    q = np.searchsorted(cs, (922, 923, 8294, 8295))
    dark2 = int(q[0]) + int(q[1])    # 2 * dark * 9
    light2 = int(q[2]) + int(q[3])   # 2 * light * 9
    # light - dark < 80  <=>  (light2 - dark2) / 18 < 80  <=>  light2 - dark2 < 1440
    if light2 - dark2 < 1440:
        return None
    # levels > (dark + light) / 2  <=>  s / 9 > (dark2 + light2) / 36  <=>  s * 4 > dark2 + light2
    grid = (s * 4) > (dark2 + light2)
    flat = grid.ravel()
    if int(np.count_nonzero(flat[_RESERVED_IDX] != _PILOTS_RESERVED)) > _MAX_PILOT_ERRORS:
        return None
    return flat


def decode_grid(flat):
    """Decode validated 128x72 flat boolean grid into carrier packet bytes."""
    bits = (flat[_DATA_IDX] ^ _MASK_DATA)[:4 * 255 * 8]
    words = np.packbits(bits).reshape(255, 4).T
    synd = np.bitwise_xor.reduce(_syndrome_lut()[_POS255, words], axis=1)
    bad = np.any(synd, axis=1)
    if not np.any(bad):
        return [words[:, :191].tobytes()[:PACKET_BYTES]]
    out = bytearray()
    try:
        for i in range(4):
            if not bad[i]:
                out.extend(words[i, :191].tobytes())
            else:
                out.extend(RS.decode(words[i].tobytes())[0])
    except ReedSolomonError:
        return []
    return [bytes(out[:PACKET_BYTES])]


def read(pixels):
    flat = extract_grid(pixels)
    if flat is None:
        return []
    return decode_grid(flat)

