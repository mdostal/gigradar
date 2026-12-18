#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
harness="${MNEMOSYNE_CHECKOUT:?Set MNEMOSYNE_CHECKOUT to the Mnemosyne checkout}"
export PYTHONPATH="$harness${PYTHONPATH:+:$PYTHONPATH}"
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 PYTHONHASHSEED=0
exec python3 "$harness/bench/memory-backends/run.py" \
  --suite "${GIGRADAR_BENCH_SUITE:-$root/benchmarks/gigradar.yaml}" "$@"
