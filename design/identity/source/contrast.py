# SPDX-License-Identifier: AGPL-3.0-only
def _ch(v):
    v = v / 255
    return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
def lum(h):
    h = h.lstrip('#')[:6]
    r, g, b = (int(h[i:i+2], 16) for i in (0, 2, 4))
    return 0.2126*_ch(r) + 0.7152*_ch(g) + 0.0722*_ch(b)
def ratio(a, b):
    x, y = lum(a), lum(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)
def mix(a, b, t):
    """t=0 -> a, t=1 -> b (sRGB per channel)."""
    a = a.lstrip('#'); b = b.lstrip('#')
    ca = [int(a[i:i+2], 16) for i in (0, 2, 4)]; cb = [int(b[i:i+2], 16) for i in (0, 2, 4)]
    return '#' + ''.join(f'{round(x + (y - x) * t):02X}' for x, y in zip(ca, cb))
