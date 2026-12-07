#!/usr/bin/env bash
# Import past calls into callnotes: one file = one call.
# Audio/video files are converted to compact Opus audio first (ffmpeg); .txt/.md files are imported as transcripts.
#
#   CALLNOTES_URL=https://research.example.com CALLNOTES_KEY=<integration key> \
#     scripts/backfill.sh --campaign cmp_... [--date YYYY-MM-DD] [--interviewer NAME] [--interviewee-from-filename] FILE...
set -euo pipefail

usage() { sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
: "${CALLNOTES_URL:?set CALLNOTES_URL}" "${CALLNOTES_KEY:?set CALLNOTES_KEY}"

campaign="" date="" interviewer="" name_from_file=0 files=()
while [ $# -gt 0 ]; do
  case "$1" in
    --campaign) campaign="$2"; shift 2 ;;
    --date) date="$2"; shift 2 ;;
    --interviewer) interviewer="$2"; shift 2 ;;
    --interviewee-from-filename) name_from_file=1; shift ;;
    -h|--help) usage ;;
    *) files+=("$1"); shift ;;
  esac
done
[ ${#files[@]} -gt 0 ] || usage

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
for f in "${files[@]}"; do
  name=$(basename "$f"); stem="${name%.*}"
  args=(-F "source=import" -F "title=$stem")
  [ -n "$campaign" ] && args+=(-F "campaign_id=$campaign")
  [ -n "$date" ] && args+=(-F "occurred_at=$date")
  [ -n "$interviewer" ] && args+=(-F "interviewer=$interviewer")
  if [ "$name_from_file" = 1 ]; then
    person=$(echo "$stem" | perl -pe 's/[-_]+/ /g; s/\b(360p?|720p?|1080p?|recording|call|feedback)\b//gi; s/ +/ /g; s/^ | $//g; s/\b(\w)/\u$1/g')
    args+=(-F "interviewee=$person")
  fi
  case "${name##*.}" in
    txt|md|TXT|MD) args+=(-F "transcript=<$f") ;;
    *)
      out="$tmp/$stem.webm"
      ffmpeg -v error -y -i "$f" -vn -ac 1 -c:a libopus -b:a 32k "$out"
      args+=(-F "file=@$out;type=audio/webm")
      ;;
  esac
  res=$(curl -sS -H "Authorization: Bearer $CALLNOTES_KEY" "${args[@]}" "${CALLNOTES_URL%/}/calls/import")
  echo "$name → $res" | cut -c1-200
  rm -f "$tmp/$stem.webm"
done
