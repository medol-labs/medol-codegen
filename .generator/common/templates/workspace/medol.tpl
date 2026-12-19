#!/bin/sh
# Project launcher. Only the host shell and Docker are required.
set -eu
cd "$(dirname "$0")"
usage() {
    echo 'Usage: ./medol studio | validate | export [--upgrade] | i18n [locale] | adopt | generate | ownership <file> | doctor | verify | upgrade [--dry-run|--review|--refresh|--apply]'
    echo 'Upgrade --review and --refresh also accept --revisit FILE... for retained files.'
}
action=${1:-help}
case "$action" in
    help|-h|--help) usage; exit 0 ;;
    studio|validate|export|i18n|adopt|generate|ownership|doctor|verify|upgrade) shift ;;
    *) usage >&2; exit 2 ;;
esac
config=.medol/medol.yml
lock=.medol/medol.lock
test -f "$config" || { echo "Missing $config" >&2; exit 1; }
candidate=false
if [ "$action" = upgrade ]; then candidate=true; fi
if [ "$action" = export ] && [ "${1:-}" = --upgrade ]; then candidate=true; shift; fi

# Only read the three plain scalar references in our canonical toolchain block.
image() {
    ref=$(awk -v key="$1:" '
        /^toolchain:/ { section=1; next }
        /^[^[:space:]#]/ { section=0 }
        section && $1==key { print $2 }
    ' "$config")
    if [ -f "$lock" ] && [ "$candidate" = false ]; then
        pinned=$(awk -F'"' -v key="$1" '$2==key {print $4}' "$lock")
        if [ -n "$pinned" ]; then ref=$pinned; fi
    fi
    case "$ref" in
        ""|-*|*:latest|*[!a-zA-Z0-9./_:@-]*) echo "Invalid toolchain.$1" >&2; exit 2 ;;
        *:*) printf '%s\n' "$ref" ;;
        *) echo "Missing image tag for $1" >&2; exit 2 ;;
    esac
}

mode=rw
case "$action" in
    validate|doctor|verify|ownership) mode=ro ;;
    generate|adopt|upgrade) for arg in "$@"; do if [ "$arg" = --dry-run ]; then mode=ro; fi; done ;;
esac
run() {
    exec docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/workspace:$mode" "$@"
}
case "$action" in
    studio)
        [ "$#" -eq 0 ] || exit 2
        tool=$(image editorImage)
        run -p "127.0.0.1:${MEDOL_PORT:-5172}:5172" "$tool" open ;;
    validate|export|i18n)
        if [ "$action" = i18n ]; then [ "$#" -le 1 ] || exit 2; else [ "$#" -eq 0 ] || exit 2; fi
        tool=$(image exporterImage)
        run "$tool" "$action" /workspace "$@" ;;
    *)
        tool=$(image generatorImage)
        run "$tool" gen "$action" "$@" ;;
esac
