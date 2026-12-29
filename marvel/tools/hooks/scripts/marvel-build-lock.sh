#!/bin/bash
# Copyright 2026 Detections AI
# SPDX-License-Identifier: Apache-2.0

MARVEL_BUILD_LOCK_SCRIPT="${BASH_SOURCE[0]}"
if [[ "$MARVEL_BUILD_LOCK_SCRIPT" != /* ]]; then
  MARVEL_BUILD_LOCK_SCRIPT="$PWD/$MARVEL_BUILD_LOCK_SCRIPT"
fi

# Keep this inode next to the build lock directory. Unlinking the guard would
# let staggered callers hold locks on different inodes.
with_build_lock_guard() {
  local wait_seconds=$1 operation=$2
  local -a locker
  if command -v flock >/dev/null 2>&1; then
    locker=(flock -w "$wait_seconds")
  elif command -v lockf >/dev/null 2>&1; then
    locker=(lockf -ks -t "$wait_seconds")
  elif command -v perl >/dev/null 2>&1; then
    # Earlier macOS installations may only have Perl. Inherit the descriptor
    # into the child shell so both mutate the files under the same lock.
    # shellcheck disable=SC2016
    locker=(perl -e '
      use Fcntl qw(LOCK_EX LOCK_NB F_SETFD);
      my ($wait, $file, @command) = @ARGV;
      open(my $guard, ">>", $file) or exit 1;
      fcntl($guard, F_SETFD, 0) or exit 1;
      $SIG{ALRM} = sub { exit 1 };
      alarm($wait);
      flock($guard, LOCK_EX | ($wait ? 0 : LOCK_NB)) or exit 1;
      alarm(0);
      exec { $command[0] } @command or exit 1;
    ' "$wait_seconds")
  else
    return 1
  fi
  "${locker[@]}" "$BUILD_LOCK_DIR.guard" "$BASH" "$MARVEL_BUILD_LOCK_SCRIPT" \
    "$operation" "$BUILD_LOCK_DIR" "$$" "$BUILD_LOCK_STALE_SECONDS" "$BUILD_LOCK_OWNER_MAX_AGE_SECONDS"
}

# A hook deletes the build lock before it lets go of the guard, so a busy guard
# does not mean the build lock is held. Every hold is a few file operations.
acquire_build_lock() {
  with_build_lock_guard 1 acquire
}

release_build_lock() {
  with_build_lock_guard 1 release
}

build_lock_path_is_older_than() {
  local modified
  modified=$(stat -c '%Y' "$1" 2>/dev/null)
  if [[ ! "$modified" =~ ^[0-9]+$ ]]; then
    modified=$(stat -f '%m' "$1" 2>/dev/null)
  fi
  [[ "$modified" =~ ^[0-9]+$ ]] || return 1
  (( $(date +%s) - modified >= $2 ))
}

# $1 is `owner` or `reclaim`, which holds the pid of the hook that took the lock.
# A pid alone cannot be trusted: a hook that died before writing it leaves the
# file empty, and the system can hand a dead hook's pid to another process. No
# build outlives BUILD_LOCK_OWNER_MAX_AGE_SECONDS, so past that the holder is gone.
build_lock_holder_is_gone() {
  local holder_pid
  holder_pid=$(cat "$1" 2>/dev/null) || return 1
  if [[ "$holder_pid" =~ ^[0-9]+$ ]] && ! kill -0 "$holder_pid" 2>/dev/null; then
    return 0
  fi
  build_lock_path_is_older_than "$1" "$BUILD_LOCK_OWNER_MAX_AGE_SECONDS"
}

# Linking a finished file into place is what takes the lock. Another hook may
# have removed and re-made the directory since this one made it, and `ln` fails
# for all but one of them, where writing the pid in place would succeed for all.
take_new_build_lock() {
  mkdir "$BUILD_LOCK_DIR" 2>/dev/null || return 1
  local owner_draft="${BUILD_LOCK_DIR}.owner.$BUILD_LOCK_OWNER_PID"
  printf '%s\n' "$BUILD_LOCK_OWNER_PID" >"$owner_draft" 2>/dev/null || return 1
  ln "$owner_draft" "$BUILD_LOCK_DIR/owner" 2>/dev/null
  local linked=$?
  rm -f "$owner_draft" 2>/dev/null
  return "$linked"
}

acquire_build_lock_files() {
  local owner="$BUILD_LOCK_DIR/owner"
  local reclaim_claim="$BUILD_LOCK_DIR/reclaim"
  if take_new_build_lock; then
    return 0
  fi

  # A hook that died between claiming a dead owner and deleting it left both
  # files. A live hook holds its claim for milliseconds, so an old one is dropped.
  if [[ -e "$owner" && -e "$reclaim_claim" ]] \
    && build_lock_path_is_older_than "$BUILD_LOCK_DIR" "$BUILD_LOCK_STALE_SECONDS"; then
    rm -f "$reclaim_claim" 2>/dev/null
  fi

  if [[ -e "$owner" ]]; then
    build_lock_holder_is_gone "$owner" || return 1
    # The hard link is the claim: only one hook can make it, and while it exists
    # no other hook may delete the owner.
    ln "$owner" "$reclaim_claim" 2>/dev/null || return 1
    # Another hook may have finished its own reclaim before the link was made,
    # in which case the link names that hook's live owner.
    if ! build_lock_holder_is_gone "$reclaim_claim"; then
      rm -f "$reclaim_claim" 2>/dev/null
      return 1
    fi
    rm -f "$owner" "$reclaim_claim" 2>/dev/null
  elif [[ -e "$reclaim_claim" ]]; then
    rm -f "$reclaim_claim" 2>/dev/null
  else
    build_lock_path_is_older_than "$BUILD_LOCK_DIR" "$BUILD_LOCK_STALE_SECONDS" || return 1
  fi
  rmdir "$BUILD_LOCK_DIR" 2>/dev/null
  take_new_build_lock
}

release_build_lock_files() {
  # A build that outlasts the owner age limit has been reclaimed: the lock is its successor's.
  [[ "$(cat "$BUILD_LOCK_DIR/owner" 2>/dev/null)" == "$BUILD_LOCK_OWNER_PID" ]] || return 0
  rm -f "$BUILD_LOCK_DIR/owner" 2>/dev/null
  rmdir "$BUILD_LOCK_DIR" 2>/dev/null
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  [[ $# -eq 5 && -n "$2" ]] || exit 2
  BUILD_LOCK_DIR=$2
  BUILD_LOCK_OWNER_PID=$3
  BUILD_LOCK_STALE_SECONDS=$4
  BUILD_LOCK_OWNER_MAX_AGE_SECONDS=$5
  case "$1" in
    acquire) acquire_build_lock_files ;;
    release) release_build_lock_files ;;
    *) exit 2 ;;
  esac
fi
