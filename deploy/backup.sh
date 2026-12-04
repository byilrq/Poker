#!/bin/sh
set -eu
umask 077
directory=/var/backups/xian-poker
install -d -m 0700 "$directory"
target="$directory/poker-$(date -u +%Y-%m-%d).sqlite"
tmp=$(mktemp "$directory/.snapshot.XXXXXX")
trap 'rm -f "$tmp"' EXIT
sqlite3 -readonly /var/lib/xian-poker/arena.sqlite ".timeout 5000" ".backup '$tmp'"
test "$(sqlite3 -readonly "$tmp" 'pragma quick_check')" = ok
mv -f "$tmp" "$target"
find "$directory" -maxdepth 1 -type f -name 'poker-????-??-??.sqlite' -mtime +14 -delete

