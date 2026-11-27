# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/cryoras/makefun-png-squeeze-v2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/cryoras/makefun-png-squeeze-v2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Stage 2b entry for [the make.fun PNG compression bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).

Losslessly compresses 1280×720 PNG images using exact palette or channel reduction,
PNG filter screening, and Node's built-in zlib. Screens fixed filters, signed-byte
cost, distinct byte pairs, and dictionary-assisted per-row compression. Writes
the best screened representation using the smaller of zlib level 9 and a custom
JavaScript DEFLATE encoder. The custom encoder uses hash chains limited to 64
probes, a greedy parse to estimate Huffman costs, one shortest-path parsing pass,
and dynamic Huffman trees with limited code lengths
in fixed 192 KiB blocks. Every custom stream is inflated and compared before use;
errors fall back to zlib. Diagnostics on stderr show the comparison for each image.
No external dependencies.

Run with Node 22 (with TypeScript stripping support enabled) or newer:

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

For early Node 22 releases that require it, add `--experimental-strip-types`.
Each input directory contains `<id>/image.png`; results use the same paths under
the output directory. The default roots are `/input` and `/output`. Paths only
come from the environment; encoding choices depend exclusively on image bytes
and fixed search rules. The program performs no network access.

Licensed under MIT; see LICENSE.
