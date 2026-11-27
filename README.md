# PNG Squeeze — lossless PNG re-encoder

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/luok5648-sudo/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/luok5648-sudo/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

`main.ts` (Node 22+, standard library only) re-encodes each 1280×720 RGBA
screenshot in the set into the smallest valid PNG it can find, byte-exact
lossless: every pixel, including the RGB of fully transparent pixels, is
preserved. Run it with

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

It reads `$MAKEFUN_INPUT_DIR/<id>/image.png` and writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` (≤ 4 MiB each). A full set of 8 takes
~26 s locally against the 60 s budget. Two runs produce byte-identical
output: fixed candidate sets, no clock, no randomness, no network.

## How it compresses

1. **Decode** the stored RGBA input (inflate + unfilter, all five filters).
2. **Colour-type reduction** — the cheapest exact representation:
   - ≤ 256 distinct RGBA colours → palette (type 3) + `tRNS` if any alpha
     < 255. Palette entries are ordered by a greedy nearest-neighbour walk
     in RGBA space (starting from the most frequent colour) so neighbouring
     pixels get neighbouring indices and the filters see small residuals.
     On grey images the walk orders by luminance, which beats a frequency
     ordering by a wide margin (112,225 vs 178,322 bytes on practice i004).
   - Grey (R == G == B) → type 0 if opaque, type 4 otherwise. A grey image
     with ≤ 256 colours is tried **both** as palette and as grey; the
     smaller wins.
   - Opaque non-grey → RGB (type 2); otherwise RGBA (type 6).
   - Nothing is ever zeroed, quantised or discarded.
3. **Filter search** — six strategies over the whole image: per-row MSAD
   (smallest sum of |signed residual|), all-Paeth, all-Sub, per-row entropy
   (by −log2 frequency under a global table from a first MSAD pass),
   all-None and all-Up. Each filtered image is deflated with zlib level 9
   under both the default and the filtered strategy; the smallest wins.
   The variety matters: on the practice set all-None wins the flat, rich
   and flat-alpha images (raw bytes repeat better than residuals there),
   all-Paeth the rich-alpha one, all-Up and entropy the grey ones.
   All-Avg and per-row fewest-nonzero were tried and never won, so they
   are left out.
4. **Minimal output**: only IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8,
   non-interlaced, a single zlib stream.

## What was tried and dropped

- A from-scratch optimal-parse deflate (hash-chain longest matches +
  shortest-path dynamic programming + dynamic Huffman, iterated):
  it came out **worse than zlib level 9** (≈ 5–10 % larger on palette
  images, ~37 s for the set) and much slower, so it is not used.
  The likely cause is the parse optimising fixed/dynamic cost models that
  do not match the emitted tables. Plain zlib with the right filter and
  colour type wins.
- Z_FILTERED helps the alpha and grey images; Z_DEFAULT wins the rest,
  so both are tried per candidate.

## Practice-set results (kit scorer, `practice/`)

| instance | theme | scale bytes | this program | points |
|----------|-------|------------:|-------------:|-------:|
| i001 | flat  | 13,547 | 12,498 | 718 |
| i002 | rich  | 55,063 | 51,852 | 706 |
| i003 | alpha | 107,892 | 106,935 | 673 |
| i004 | grey  | 110,521 | 110,875 | 665 |
| i005 | flat  | 18,669 | 16,555 | 742 |
| i006 | rich  | 185,295 | 178,848 | 690 |
| i007 | alpha | 64,285 | 60,935 | 701 |
| i008 | grey  | 26,807 | 24,897 | 714 |

Total **701,061 / 1,000,000** (house baseline fixed-paeth: 420,399;
scale compressor ≈ 667,000). All 8 instances pass, pixels exact,
two runs byte-identical, ~26 s per run.

## Files

- `main.ts` — the program (single file, Node stdlib only).
- `LICENSE` — MIT.
- `.makefun/owner.json` — wallet claiming this repository.
