#!/bin/sh
# sum_column.sh — sum the first whitespace-delimited column of a file.
#
# Usage: ./sum_column.sh <file>
# Example:
#   printf '10 apples\n20 oranges\n5 pears\n' > fruit.txt
#   ./sum_column.sh fruit.txt   # -> 35
#
# NOTE: this script ships with ONE known, subtle defect for the mv-build
# worked example. See examples/README.md. Do not "fix" it here — it's the input.

set -eu

file=${1:?usage: sum_column.sh <file>}
[ -r "$file" ] || { echo "sum_column: cannot read $file" >&2; exit 66; }

total=0
while IFS= read -r line; do
  n=${line%% *}          # first field
  case "$n" in
    ''|*[!0-9]*) continue ;;   # skip non-numeric first fields
  esac
  total=$((total + n))
done < "$file"

echo "$total"
