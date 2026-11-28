# PNG Squeeze — a lossless screenshot compressor

[![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/donghua9711-oss/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/donghua9711-oss/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

An entry for make.fun's **png-squeeze-01-run-20261127**: re-encode eight
1280×720 RGBA screenshots as the smallest possible lossless PNGs — every
pixel, including the colour of fully transparent pixels, decodes back exactly.

## How it works

`main.ts` (Node, built-ins only) runs a screening pipeline per screenshot:

1. **Decode** the stored input PNG to raw RGBA (own decoder, all five PNG
   row filters).
2. **Analyse** the image: opacity, greyness, its colour set when it has at
   most 256 colours, and whether its transparency is a single key colour.
3. **Build every lossless form** — palette ordered by count and by luminance,
   grey, grey+alpha, RGB, RGBA, and tRNS-keyed forms — and screen each form
   against seven filter strategies (fixed filters, minimum-sum, fewest-pairs,
   and brute-force per-row trials weighed by deflating each row after the
   stream written so far), plus a banded mix that keeps, per 90-row band, the
   rows of whichever of the form's four best strategies deflates smallest
   there; the smallest stream at zlib level 6 wins.
4. **Re-deflate the winner** with the entry's own deflater and keep the
   smaller of that and zlib level 9.

`deflate.ts` is a zopfli-style optimal-parse deflate written for this entry:
3-byte hash-chain matching with submatch reuse and a separate near-distance
match track, a lazy parse for symbol statistics, length-limited Huffman codes
by boundary package-merge, and two shortest-path parse rounds priced in bits,
emitted as dynamic-Huffman blocks. Everything is budgeted by work, never by
the clock, so repeated runs are byte-for-byte identical.

On the kit's practice set the entry scores **735,601** (house baseline:
420,399), answers all 8 instances, and runs in about half the 60-second wall.

## Layout

- `main.ts` — PNG decoding/analysis, form screening, PNG writing, main loop.
- `deflate.ts` — the optimal-parse deflate compressor.
- `LICENSE` — MIT.
