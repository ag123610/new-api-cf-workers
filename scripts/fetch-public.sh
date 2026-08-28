#!/usr/bin/env bash
# Download the prebuilt admin UI from upstream into public/.
# jsDelivr is used as the primary mirror (~40x faster than raw.githubusercontent
# from here); raw.githubusercontent is the fallback.
REPO="YizeHe/new-api-js-cloudflare-workers@main"
RAW="https://raw.githubusercontent.com/YizeHe/new-api-js-cloudflare-workers/main"
LIST="${1:-pubfiles.txt}"

fetch_one() {
  path="$1"
  [ -s "$path" ] && return 0
  mkdir -p "$(dirname "$path")"
  for url in "https://cdn.jsdelivr.net/gh/$REPO/$path" \
             "https://gcore.jsdelivr.net/gh/$REPO/$path" \
             "$RAW/$path"; do
    if curl -sfL --retry 2 --retry-delay 1 --retry-all-errors --max-time 180 \
            -o "$path.part" "$url" && [ -s "$path.part" ]; then
      mv -f "$path.part" "$path"
      return 0
    fi
  done
  rm -f "$path.part"
  echo "FAIL $path" >> fetch-public.failed
  return 1
}
export -f fetch_one
export REPO RAW

rm -f fetch-public.failed
tr -d '\r' < "$LIST" | xargs -P 8 -I{} bash -c 'fetch_one "{}"'

total=$(grep -c . "$LIST")
have=$(tr -d '\r' < "$LIST" | while read -r p; do [ -s "$p" ] && echo x; done | wc -l)
echo "done: $have/$total present"
[ -f fetch-public.failed ] && { echo "failures:"; cat fetch-public.failed; }
exit 0
