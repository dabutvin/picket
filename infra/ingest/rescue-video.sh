#!/usr/bin/env bash
# Save an upload whose file was deleted from the FTP home while the camera is still sending it.
# Holds the open file so its data survives, waits for the transfer to end, then copies it to
# RESCUE_DIR and, only if the size is exactly WANT bytes, to S3 under a new name.
# Deletes nothing. Run as root on the receiver: rescue-video.sh NAME WANT KEY
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME=/root
name="$1"; want="$2"; key="$3"; dir="${RESCUE_DIR:-/srv/picket-rescue}"
say() { echo "$*"; logger -t picket-rescue "$*" 2>/dev/null || true; }

src=""
for l in /proc/[0-9]*/fd/*; do
  case "$(readlink "$l" 2>/dev/null)" in *"/$name (deleted)") src="$l"; break;; esac
done
[ -n "$src" ] || { say "no process has a deleted $name open"; exit 3; }
exec 5<"$src" || { say "could not open $src"; exit 4; }
say "holding $src, $(stat -Lc %s /proc/$$/fd/5) bytes so far"
while case "$(readlink "$src" 2>/dev/null)" in *"/$name (deleted)") true;; *) false;; esac; do sleep "${POLL:-5}"; done

size="$(stat -Lc %s /proc/$$/fd/5)"
say "transfer ended at $size bytes (want $want)"
mkdir -p "$dir" && chmod 700 "$dir"
cp /proc/$$/fd/5 "$dir/$name" || { say "copy to disk failed; still holding the file"; sleep infinity; }
[ "$size" = "$want" ] || { say "size mismatch: kept $dir/$name, not uploading"; exit 5; }
source "${PICKET_ENV:-/etc/picket.env}"
for a in 1 2 3 4 5; do
  if err="$(aws s3 cp --only-show-errors --no-progress "$dir/$name" "s3://$PICKET_BUCKET/$key" 2>&1)"; then
    say "RESCUED $name -> s3://$PICKET_BUCKET/$key"; exit 0
  fi
  say "attempt $a failed: $err"; sleep $((a * 5))
done
say "giving up on S3; complete copy is at $dir/$name"; exit 6
