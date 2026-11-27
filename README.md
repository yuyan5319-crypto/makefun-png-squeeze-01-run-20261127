# Tiny PNG Squeezer

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/yuyan5319-crypto/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/yuyan5319-crypto/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A single program (`main.ts`, Node 22, standard library only) that re-encodes
each 1280×720 RGBA screenshot of a set as the smallest lossless PNG it can
find, every pixel — including a fully transparent pixel's RGB — decoding
exactly.

## How it works

1. **Decode.** A small built-in PNG decoder (inflate via `node:zlib`, then
   unfilter; colour types 0/2/3/4/6, bit depth 8) reads each input to RGBA.
2. **Pick the lossless form.** Per image it tries every form that can hold the
   pixels exactly: a palette (colour type 3 + tRNS, transparent entries first)
   when there are at most 256 colours, grey (type 0) or grey+alpha (type 4)
   when R == G == B everywhere, RGB (type 2) with a tRNS key when exactly one
   colour is ever transparent, else RGBA (type 6).
3. **Pick the filters.** For every form it tries each fixed filter, the
   minimum-sum heuristic, the fewest-distinct-pairs heuristic, and a
   brute-force choice that weighs each row's five filters by actually
   deflating the row against the 32 KiB written before it. Each candidate is
   weighed by zlib at level 9, plus its PLTE/tRNS chunk overhead.
4. **Pack.** The winner's filtered data is re-deflated once more at level 9
   (default, filtered and fixed strategies) and at level 6, keeping the
   smallest stream — level 6 occasionally beats level 9 on these images.

The work per image is a fixed amount: no clock, no randomness, so two runs
write identical bytes. A set of 8 takes about 25 seconds on one CPU, inside
the 60-second wall.

## Practice score

On the kit's practice set, `grade-local` scores **703,457** (8/8 answered,
passed), against the house baseline fixed-paeth's 420,399:

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat | 12,496 | 718.37 |
| i002 | rich | 52,273 | 700.44 |
| i003 | alpha | 107,626 | 668.31 |
| i004 | grey | 106,248 | 692.44 |
| i005 | flat | 16,552 | 742.25 |
| i006 | rich | 178,840 | 689.89 |
| i007 | alpha | 60,890 | 701.87 |
| i008 | grey | 24,900 | 714.08 |

## How to run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

This writes `out/<id>/image.png` for each instance in the input directory.
