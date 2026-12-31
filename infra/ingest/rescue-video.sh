#!/usr/bin/env bash
# Upload the rescued video from the receiver's disk to S3 without exhausting its 406 MB of RAM.
# Keeps the copy on disk. Run as root on the receiver: rescue-video.sh FILE WANT KEY
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME=/root
file="$1"; want="$2"; key="$3"
say() { echo "$*"; logger -t picket-rescue "$*" 2>/dev/null || true; }
[ "$(stat -c %s "$file")" = "$want" ] || { say "unexpected size for $file, not uploading"; exit 5; }
source "${PICKET_ENV:-/etc/picket.env}"
export AWS_CONFIG_FILE="$(mktemp)"
printf '[default]\ns3 =\n  preferred_transfer_client = classic\n  max_concurrent_requests = 3\n  max_queue_size = 50\n  multipart_chunksize = 16MB\n' > "$AWS_CONFIG_FILE"
for a in 1 2 3 4 5; do
  say "upload attempt $a started"
  if err="$(aws s3 cp --only-show-errors --no-progress "$file" "s3://$PICKET_BUCKET/$key" 2>&1)"; then
    say "RESCUED -> s3://$PICKET_BUCKET/$key"; exit 0
  fi
  say "attempt $a failed: ${err:-no output (killed?)}"; sleep $((a * 5))
done
say "giving up; complete copy is still at $file"; exit 6
