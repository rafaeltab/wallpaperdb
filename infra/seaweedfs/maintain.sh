#!/bin/sh
# Bounds how long erased bytes stay in SeaweedFS. Runs in the SeaweedFS image.
#   maintain.sh lifecycle   sets the lifecycle rules of every bucket in S3_BUCKET
#   maintain.sh vacuum      frees the disk space of deleted and overwritten files
#   maintain.sh watch       does both now and then every week
set -eu

S3_URL="${S3_URL:-http://seaweedfs:9000}"
SEAWEEDFS_MASTER="${SEAWEEDFS_MASTER:-seaweedfs:9333}"
WEEK=604800
RETRY=300

s3() {
  curl --fail --silent --show-error --aws-sigv4 'aws:amz:us-east-1:s3' \
    --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" "$@"
}

# Versioning is off, so these rules only matter if somebody turns it on: 6 days, one for the daily
# lifecycle run and 7 until the next vacuum make 14. Never add Expiration.Days. Without versioning
# it deletes live files.
rules='<LifecycleConfiguration><Rule><ID>forget-erased-bytes</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration><NoncurrentVersionExpiration><NoncurrentDays>6</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>'

lifecycle() {
  for bucket in $(printf '%s' "$S3_BUCKET" | tr ',' ' '); do
    s3 --request PUT --data "$rules" "$S3_URL/$bucket?lifecycle" || return 1
    echo "Lifecycle rules set: $bucket"
  done
}

# The default threshold leaves a volume alone until a third of it is garbage. This one finds a single
# erased byte in the largest volume.
vacuum() {
  # The shell waits forever for a master that it can't reach, and its exit status hides failures. A
  # vacuum that worked prints nothing, so the volume list must come first.
  curl --fail --silent --show-error --max-time 10 --output /dev/null \
    "http://$SEAWEEDFS_MASTER/dir/status" || return 1
  # SeaweedFS marks overwritten bytes as deleted about a second after the write.
  sleep 10
  result=$(printf 'lock\nvolume.vacuum -garbageThreshold=0.000000001\nunlock\nvolume.list\n' |
    timeout 21600 weed shell -master="$SEAWEEDFS_MASTER" 2>&1) || true
  case "$result" in
    Topology*) echo "Vacuum finished" ;;
    *) echo "Vacuum failed: $result" >&2; return 1 ;;
  esac
}

case "${1:-}" in
  lifecycle) lifecycle ;;
  vacuum) vacuum ;;
  watch)
    while :; do
      if lifecycle && vacuum; then sleep "$WEEK"; else sleep "$RETRY"; fi
    done
    ;;
  *) echo "Usage: maintain.sh lifecycle|vacuum|watch" >&2; exit 2 ;;
esac
