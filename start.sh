#!/bin/sh
set -eu
if [ "$#" -ne 1 ] && [ "$#" -ne 2 ]; then
  printf '%s\n' 'Usage: sh start.sh /absolute/install/config.json [/absolute/site/site.json]' >&2
  exit 2
fi
umask 077
app_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
if [ "$#" -eq 2 ]; then
  exec node "$app_dir/server.mjs" --config "$1" --site "$2"
fi
exec node "$app_dir/server.mjs" --config "$1"
