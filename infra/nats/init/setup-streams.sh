#!/bin/sh
# Setup all required NATS JetStream streams for WallpaperDB
# Run this after starting the NATS infrastructure

set -e

NATS_SERVER="${NATS_SERVER:-nats://localhost:4222}"

echo "================================================"
echo "Setting up NATS JetStream streams"
echo "Server: $NATS_SERVER"
echo "================================================"
echo ""

# Existing streams change in place, so events within the limit are kept, and every setup applies the
# configured subjects. The age limit is in whole days; 0 means unlimited.
ensure_stream() {
  local stream_name=$1
  local subjects=$2
  local max_age_days=$3
  local max_age=0
  if [ "$max_age_days" -gt 0 ]; then max_age="${max_age_days}d"; fi

  echo "Checking stream: $stream_name"

  local info
  if info=$(nats stream info "$stream_name" --json --server "$NATS_SERVER" 2>/dev/null); then
    local existing_age
    existing_age=$(printf '%s' "$info" | jq -r '.config.max_age // 0')
    local limit=$((max_age_days * 86400000000000))
    if [ "$existing_age" -ne 0 ] && [ "$limit" -ne 0 ]; then
      if [ "$existing_age" -lt "$limit" ]; then
        echo "  ✗ Stream $stream_name keeps events for less than $max_age_days days. Raise its max age to at least ${max_age}, then run this again." >&2
        return 1
      fi
      echo "  ✓ Stream $stream_name keeps the max age that is already set"
      max_age=""
    fi
    nats stream edit "$stream_name" \
      --subjects "$subjects" \
      ${max_age:+--max-age="$max_age"} \
      --server "$NATS_SERVER" \
      --force
    echo "  ✓ Stream $stream_name subjects and retention updated; gateway startup reconciles its message budget and retained history"
  else
    echo "  → Creating stream $stream_name with subjects: $subjects"
    nats stream add "$stream_name" \
      --subjects "$subjects" \
      --storage file \
      --retention limits \
      --max-msgs=-1 \
      --max-bytes=-1 \
      --max-age="$max_age" \
      --max-msg-size=65536 \
      --discard old \
      --server "$NATS_SERVER" \
      --defaults
    echo "  ✓ Stream $stream_name created successfully"
  fi
  echo ""
}

# Create WALLPAPER stream. Keep publication history for ownership projection rebuilds.
ensure_stream "WALLPAPER" "wallpaper.>" 0

# Profile events hold personal data. Gateway rebuilds its Profiles from User instead of from them.
ensure_stream "PROFILE" "profile.>" 7

# Accepted analysis inputs are retained for late and replayed analyses, and capability snapshots
# for projection rebuilds.
ensure_stream "ASSET" "asset.analysis-input.>,asset.capabilities" 0

# Add more streams here as needed
# Example:
# ensure_stream "ANALYTICS" "analytics.>" 7
# ensure_stream "NOTIFICATIONS" "notifications.>" 7

echo "================================================"
echo "✅ All streams setup complete!"
echo "================================================"
echo ""
echo "View all streams:"
echo "  nats stream list --server $NATS_SERVER"
echo ""
echo "Monitor a stream:"
echo "  nats stream info WALLPAPER --server $NATS_SERVER"
echo ""
